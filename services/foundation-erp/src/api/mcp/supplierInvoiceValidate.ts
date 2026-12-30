import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { validateInvoice } from "../../domain/p2p/invoice/supplierInvoiceService";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { directWriteAvailability, parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import type { McpTool } from "./registry";

export const supplierInvoiceValidateInputSchema = z.object({
  supplierInvoiceId: z.string().min(1),
  expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1)
}).strict();

type Result = { status: "EXECUTED"; supplierInvoiceId: string; version: number };

function existing(actorId: string, key: string, hash: string): Result | undefined {
  const row = db.prepare(
    `SELECT input_hash, supplier_invoice_id, result_version
     FROM mcp_supplier_invoice_validate WHERE requester_id = ? AND idempotency_key = ?`
  ).get(actorId, key) as { input_hash: string; supplier_invoice_id: string; result_version: number } | undefined;
  if (!row) return undefined;
  if (row.input_hash !== hash) throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to different input");
  return { status: "EXECUTED", supplierInvoiceId: row.supplier_invoice_id, version: row.result_version };
}

function validateContext(supplierInvoiceId: string, expectedVersion: number, actorId: string) {
  if (!db.prepare("SELECT 1 FROM h2r_employee WHERE employee_id = ?").get(actorId)) {
    throw new HttpError(409, "invalid_requester", "Authenticated requester must identify an employee");
  }
  const invoice = db.prepare(
    `SELECT supplier_invoice_id, po_id, supplier_id, state, amount_due, amount_paid,
            invoice_date, due_date, currency_code, version
     FROM p2p_supplier_invoice WHERE supplier_invoice_id = ?`
  ).get(supplierInvoiceId) as {
    supplier_invoice_id: string; po_id: string; supplier_id: string | null; state: string;
    amount_due: number; amount_paid: number; invoice_date: string | null; due_date: string | null;
    currency_code: string | null; version: number
  } | undefined;
  if (!invoice) throw new HttpError(404, "entity_not_found", "Supplier invoice not found");
  if (invoice.state !== "Draft") throw new HttpError(409, "invalid_entity_state", "Supplier invoice must be Draft");
  if (invoice.version !== expectedVersion) throw new HttpError(409, "entity_changed", "Supplier invoice version has changed");
  if (!invoice.supplier_id || !db.prepare("SELECT 1 FROM p2p_supplier WHERE supplier_id = ?").get(invoice.supplier_id)) {
    throw new HttpError(409, "invalid_supplier_invoice_context", "Supplier invoice supplier is invalid");
  }
  if (!Number.isFinite(invoice.amount_due) || invoice.amount_due < 0 || invoice.amount_paid !== 0) {
    throw new HttpError(409, "invalid_supplier_invoice_context", "Supplier invoice amount or payment state is invalid");
  }
  const po = db.prepare(
    "SELECT po_id, requisition_id, supplier_id, state, total_amount, currency_code, legal_entity_id, version FROM p2p_purchase_order WHERE po_id = ?"
  ).get(invoice.po_id) as {
    po_id: string; requisition_id: string | null; supplier_id: string; state: string;
    total_amount: number; currency_code: string | null; legal_entity_id: string | null; version: number
  } | undefined;
  if (!po || po.supplier_id !== invoice.supplier_id) {
    throw new HttpError(409, "invalid_supplier_invoice_context", "Supplier invoice and PO supplier do not match");
  }
  if (!["PartiallyReceived", "FullyReceived"].includes(po.state)) {
    throw new HttpError(409, "invalid_entity_state", "Purchase order must be received");
  }
  if (Math.abs(invoice.amount_due - po.total_amount) > 0.005) {
    throw new HttpError(409, "invalid_supplier_invoice_context", "Supplier invoice amount does not match PO total");
  }
  const receipt = db.prepare(
    "SELECT receipt_id, po_id, state, version FROM p2p_goods_receipt WHERE po_id = ? ORDER BY created_at DESC LIMIT 1"
  ).get(invoice.po_id) as { receipt_id: string; po_id: string; state: string; version: number } | undefined;
  if (!receipt || receipt.state !== "Accepted") {
    throw new HttpError(409, "invalid_supplier_invoice_context", "An Accepted goods receipt is required");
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
  return {
    requesterId, resourceType: "supplier_invoice", supplierInvoiceId: invoice.supplier_invoice_id,
    poId: invoice.po_id, receiptId: receipt.receipt_id, supplierId: invoice.supplier_id,
    amount: invoice.amount_due, ...(invoice.currency_code ? { currency: invoice.currency_code } : {}),
    poVersion: po.version, receiptVersion: receipt.version,
    invoiceVersion: invoice.version, invoiceDate: invoice.invoice_date, dueDate: invoice.due_date
  };
}

const validationLocks = new Map<string, Promise<void>>();

async function validateImpl(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>,
  actorId: string, dryRun: boolean, key?: string
) {
  if (!tool.zodSchema || tool.name !== "p2p_validate_invoice" || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "SupplierInvoice" || tool.action !== "validate" ||
      tool.riskLevel !== "Medium" || tool.stateGuard?.table !== "p2p_supplier_invoice" ||
      tool.stateGuard.idField !== "supplierInvoiceId" || tool.stateGuard.primaryKey !== "supplier_invoice_id" ||
      tool.stateGuard.stateColumn !== "state" || tool.stateGuard.from.length !== 1 ||
      tool.stateGuard.from[0] !== "Draft") {
    throw new HttpError(503, "mcp_tool_not_ready", "Supplier invoice validation contract is unavailable");
  }
  const parsed = supplierInvoiceValidateInputSchema.safeParse(input);
  if (!parsed.success || !tool.zodSchema.safeParse(input).success) {
    throw new HttpError(400, "invalid_input", "Supplier invoice ID and exact version are required");
  }
  if (!dryRun && !key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  const hash = createHash("sha256").update(canonicalJson({ toolName: tool.name, input: parsed.data })).digest("hex");
  if (!dryRun && key) {
    const previous = existing(actorId, key, hash);
    if (previous) return previous;
  }
  const context = validateContext(parsed.data.supplierInvoiceId, parsed.data.expectedVersion, actorId);
  const unchanged = () => {
    if (canonicalJson(validateContext(parsed.data.supplierInvoiceId, parsed.data.expectedVersion, actorId)) !== canonicalJson(context)) {
      throw new HttpError(409, "entity_changed", "Supplier invoice changed while policy was evaluated");
    }
  };
  const preview = {
    tool: tool.name, input: parsed.data, entityType: "SupplierInvoice" as const,
    entityId: parsed.data.supplierInvoiceId, state: "Draft" as const,
    poId: context.poId, receiptId: context.receiptId, supplierId: context.supplierId,
    amount: context.amount
  };
  const policyInput = { actorId, action: "validate", domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", policyInput));
  unchanged();
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    if (!dryRun) throw new HttpError(403, "action_denied", "Supplier invoice validation blocked by Authority");
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, preview, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { actorId, action: "p2p_supplier_invoice_validated", domain: "P2P", context, authorityDecision: authority }));
  unchanged();
  const availability = directWriteAvailability(governance);
  if (dryRun) return { status: "DRY_RUN" as const, availability, preview, authority, governance };
  if (availability === "BLOCKED_GOVERNANCE") throw new HttpError(403, "action_denied", "Supplier invoice validation blocked by Governance");
  if (availability === "NEEDS_APPROVAL") throw new HttpError(503, "mcp_approval_not_ready", "Supplier invoice validation requiring approval is not enabled");
  if (!key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  return db.transaction(() => {
    const previous = existing(actorId, key, hash);
    if (previous) return previous;
    unchanged();
    const invoice = validateInvoice(parsed.data.supplierInvoiceId, {
      type: "user", id: actorId, mcpDirect: { viaMcp: true, decisionSnapshot: { authority, governance } }
    });
    if (invoice.version !== parsed.data.expectedVersion + 1) {
      throw new HttpError(409, "entity_changed", "Supplier invoice changed during validation");
    }
    db.prepare(
      `INSERT INTO mcp_supplier_invoice_validate
       (requester_id, idempotency_key, input_hash, supplier_invoice_id, result_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(actorId, key, hash, parsed.data.supplierInvoiceId, invoice.version, new Date().toISOString());
    return { status: "EXECUTED" as const, supplierInvoiceId: parsed.data.supplierInvoiceId, version: invoice.version };
  }).immediate();
}

export async function validateSupplierInvoiceForMcp(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>,
  actorId: string, dryRun: boolean, key?: string
) {
  if (dryRun || !key) return validateImpl(config, tool, input, actorId, dryRun, key);
  const lockKey = `${actorId}\u0000${key}`;
  const previous = validationLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chain = previous.then(() => gate);
  validationLocks.set(lockKey, chain);
  await previous;
  try {
    return await validateImpl(config, tool, input, actorId, false, key);
  } finally {
    release();
    queueMicrotask(() => {
      if (validationLocks.get(lockKey) === chain) validationLocks.delete(lockKey);
    });
  }
}
