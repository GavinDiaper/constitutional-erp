import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { createSupplierInvoiceFromReceipt } from "../../domain/p2p/invoice/supplierInvoiceService";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { directWriteAvailability, parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import type { McpTool } from "./registry";

export const supplierInvoiceCreateInputSchema = z.object({
  receiptId: z.string().min(1),
  expectedReceiptVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  expectedPoVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  invoiceDate: z.string().date().optional(),
  dueDate: z.string().date().optional(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/).optional()
}).strict();

type Result = {
  status: "EXECUTED"; receiptId: string; supplierInvoiceId: string;
  poId: string; supplierId: string; amountDue: number; currencyCode: string | null
};

function existing(actorId: string, key: string, hash: string): Result | undefined {
  const row = db.prepare(
    `SELECT c.input_hash, c.receipt_id, c.supplier_invoice_id, i.po_id, i.supplier_id, i.amount_due, i.currency_code
     FROM mcp_supplier_invoice_create c
     JOIN p2p_supplier_invoice i ON i.supplier_invoice_id = c.supplier_invoice_id
     WHERE c.requester_id = ? AND c.idempotency_key = ?`
  ).get(actorId, key) as {
    input_hash: string; receipt_id: string; supplier_invoice_id: string; po_id: string;
    supplier_id: string | null; amount_due: number; currency_code: string | null
  } | undefined;
  if (!row) return undefined;
  if (row.input_hash !== hash) throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to different input");
  if (!row.supplier_id) throw new HttpError(500, "invalid_invoice_record", "Stored supplier invoice has no supplier");
  return {
    status: "EXECUTED", receiptId: row.receipt_id, supplierInvoiceId: row.supplier_invoice_id,
    poId: row.po_id, supplierId: row.supplier_id, amountDue: row.amount_due, currencyCode: row.currency_code
  };
}

function invoiceContext(input: z.infer<typeof supplierInvoiceCreateInputSchema>, actorId: string) {
  if (!db.prepare("SELECT 1 FROM h2r_employee WHERE employee_id = ?").get(actorId)) {
    throw new HttpError(409, "invalid_requester", "Authenticated requester must identify an employee");
  }
  const receipt = db.prepare(
    "SELECT receipt_id, po_id, state, version FROM p2p_goods_receipt WHERE receipt_id = ?"
  ).get(input.receiptId) as { receipt_id: string; po_id: string; state: string; version: number } | undefined;
  if (!receipt) throw new HttpError(404, "entity_not_found", "Goods receipt not found");
  if (receipt.state !== "Accepted") throw new HttpError(409, "invalid_entity_state", "Goods receipt must be Accepted");
  if (receipt.version !== input.expectedReceiptVersion) {
    throw new HttpError(409, "entity_changed", "Goods receipt version has changed");
  }
  const po = db.prepare(
    `SELECT po_id, requisition_id, supplier_id, state, total_amount, currency_code, legal_entity_id, version
     FROM p2p_purchase_order WHERE po_id = ?`
  ).get(receipt.po_id) as {
    po_id: string; requisition_id: string | null; supplier_id: string; state: string;
    total_amount: number; currency_code: string | null; legal_entity_id: string | null; version: number
  } | undefined;
  if (!po) throw new HttpError(404, "entity_not_found", "Purchase order not found");
  if (po.version !== input.expectedPoVersion) throw new HttpError(409, "entity_changed", "Purchase order version has changed");
  if (!["PartiallyReceived", "FullyReceived"].includes(po.state)) {
    throw new HttpError(409, "invalid_entity_state", "Purchase order must be received");
  }
  if (!db.prepare("SELECT 1 FROM p2p_supplier WHERE supplier_id = ?").get(po.supplier_id)) {
    throw new HttpError(409, "invalid_purchase_order_context", "Purchase order supplier is invalid");
  }
  if (db.prepare("SELECT 1 FROM p2p_supplier_invoice WHERE po_id = ?").get(po.po_id)) {
    throw new HttpError(409, "invoice_already_created", "A supplier invoice already exists for this purchase order");
  }
  const summary = db.prepare(
    `SELECT COUNT(*) AS count, COALESCE(SUM(line_total), 0) AS total,
            COUNT(CASE WHEN tax_code_id IS NOT NULL OR tax_applicability IS NOT NULL OR tax_rate_percent IS NOT NULL
                       OR tax_amount != 0 OR line_total < 0 THEN 1 END) AS unsupported
     FROM p2p_purchase_order_line WHERE po_id = ?`
  ).get(po.po_id) as { count: number; total: number; unsupported: number };
  if (!Number.isFinite(summary.total) || summary.unsupported ||
      (summary.count > 0 && summary.total !== po.total_amount)) {
    throw new HttpError(409, "invalid_purchase_order_context", "PO line totals or tax details are not supported");
  }
  let requesterId = actorId;
  if (po.requisition_id) {
    const requisition = db.prepare("SELECT requester, state FROM p2p_requisition WHERE requisition_id = ?")
      .get(po.requisition_id) as { requester: string; state: string } | undefined;
    if (!requisition || requisition.state !== "ConvertedToPO") {
      throw new HttpError(409, "invalid_requisition_state", "Requisition must be ConvertedToPO");
    }
    requesterId = requisition.requester;
  }
  const currencyCode = input.currencyCode ?? po.currency_code ?? null;
  return {
    requesterId, resourceType: "supplier_invoice", receiptId: receipt.receipt_id, poId: po.po_id,
    supplierId: po.supplier_id, amount: po.total_amount, ...(currencyCode ? { currency: currencyCode } : {}),
    legalEntityId: po.legal_entity_id, receiptVersion: receipt.version, poVersion: po.version,
    poState: po.state, lineCount: summary.count
  };
}

const supplierInvoiceLocks = new Map<string, Promise<void>>();

async function createImpl(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>,
  actorId: string, dryRun: boolean, key?: string
) {
  if (!tool.zodSchema || tool.name !== "p2p_create_supplier_invoice" || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "SupplierInvoice" || tool.action !== "create" ||
      tool.riskLevel !== "Medium") {
    throw new HttpError(503, "mcp_tool_not_ready", "Supplier invoice creation contract is unavailable");
  }
  const parsed = supplierInvoiceCreateInputSchema.safeParse(input);
  if (!parsed.success || !tool.zodSchema.safeParse(input).success) {
    throw new HttpError(400, "invalid_input", "Accepted receipt context and exact versions are required");
  }
  if (!dryRun && !key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  const hash = createHash("sha256").update(canonicalJson({ toolName: tool.name, input: parsed.data })).digest("hex");
  if (!dryRun && key) {
    const previous = existing(actorId, key, hash);
    if (previous) return previous;
  }
  const context = invoiceContext(parsed.data, actorId);
  const unchanged = () => {
    if (canonicalJson(invoiceContext(parsed.data, actorId)) !== canonicalJson(context)) {
      throw new HttpError(409, "entity_changed", "Receipt or purchase order changed while policy was evaluated");
    }
  };
  const preview = {
    tool: tool.name, input: parsed.data, entityType: "SupplierInvoice" as const,
    entityId: "new", receiptId: parsed.data.receiptId, poId: context.poId,
    supplierId: context.supplierId, amountDue: context.amount, currencyCode: context.currency ?? null
  };
  const policyInput = { actorId, action: "create", domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", policyInput));
  unchanged();
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    if (!dryRun) throw new HttpError(403, "action_denied", "Supplier invoice creation blocked by Authority");
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, preview, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { actorId, action: "p2p_supplier_invoice_created", domain: "P2P", context, authorityDecision: authority }));
  unchanged();
  const availability = directWriteAvailability(governance);
  if (dryRun) return { status: "DRY_RUN" as const, availability, preview, authority, governance };
  if (availability === "BLOCKED_GOVERNANCE") throw new HttpError(403, "action_denied", "Supplier invoice creation blocked by Governance");
  if (availability === "NEEDS_APPROVAL") throw new HttpError(503, "mcp_approval_not_ready", "Supplier invoice creation requiring approval is not enabled");
  if (!key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  return db.transaction(() => {
    const previous = existing(actorId, key, hash);
    if (previous) return previous;
    unchanged();
    const invoice = createSupplierInvoiceFromReceipt(parsed.data.receiptId, {
      invoiceDate: parsed.data.invoiceDate,
      dueDate: parsed.data.dueDate,
      currencyCode: parsed.data.currencyCode
    }, { type: "user", id: actorId, mcpDirect: { viaMcp: true, decisionSnapshot: { authority, governance } } });
    db.prepare(
      `INSERT INTO mcp_supplier_invoice_create
       (requester_id, idempotency_key, input_hash, receipt_id, supplier_invoice_id, receipt_version, po_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(actorId, key, hash, parsed.data.receiptId, invoice.supplier_invoice_id,
      parsed.data.expectedReceiptVersion, parsed.data.expectedPoVersion, new Date().toISOString());
    return {
      status: "EXECUTED" as const, receiptId: parsed.data.receiptId,
      supplierInvoiceId: invoice.supplier_invoice_id, poId: invoice.po_id,
      supplierId: invoice.supplier_id!, amountDue: invoice.amount_due, currencyCode: invoice.currency_code
    };
  }).immediate();
}

export async function createSupplierInvoiceForMcp(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>,
  actorId: string, dryRun: boolean, key?: string
) {
  if (dryRun || !key) return createImpl(config, tool, input, actorId, dryRun, key);
  const lockKey = `${actorId}\u0000${key}`;
  const previous = supplierInvoiceLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chain = previous.then(() => gate);
  supplierInvoiceLocks.set(lockKey, chain);
  await previous;
  try {
    return await createImpl(config, tool, input, actorId, false, key);
  } finally {
    release();
    queueMicrotask(() => {
      if (supplierInvoiceLocks.get(lockKey) === chain) supplierInvoiceLocks.delete(lockKey);
    });
  }
}
