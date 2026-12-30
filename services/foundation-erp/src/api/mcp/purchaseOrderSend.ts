import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { sendPurchaseOrder } from "../../domain/p2p/purchaseOrder/purchaseOrderService";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { directWriteAvailability, parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import type { McpTool } from "./registry";

export const poSendInputSchema = z.object({
  poId: z.string().min(1), expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1)
}).strict();

type Result = { status: "EXECUTED"; poId: string; version: number };

function existing(actorId: string, key: string, hash: string): Result | undefined {
  const row = db.prepare(
    `SELECT input_hash, po_id, result_version
     FROM mcp_po_send WHERE requester_id = ? AND idempotency_key = ?`
  ).get(actorId, key) as { input_hash: string; po_id: string; result_version: number } | undefined;
  if (!row) return undefined;
  if (row.input_hash !== hash) throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to different input");
  return { status: "EXECUTED", poId: row.po_id, version: row.result_version };
}

function poSendContext(poId: string, expectedVersion: number, actorId: string) {
  const row = db.prepare(
    `SELECT po_id, requisition_id, supplier_id, state, total_amount, currency_code,
            legal_entity_id, delivery_address, version, updated_at
     FROM p2p_purchase_order WHERE po_id = ?`
  ).get(poId) as {
    po_id: string; requisition_id: string | null; supplier_id: string; state: string;
    total_amount: number; currency_code: string | null; legal_entity_id: string | null;
    delivery_address: string | null; version: number; updated_at: string
  } | undefined;
  if (!row) throw new HttpError(404, "entity_not_found", "Purchase order not found");
  const parsed = z.object({
    po_id: z.string().min(1), requisition_id: z.string().min(1).nullable(), supplier_id: z.string().min(1),
    state: z.literal("Approved"), total_amount: z.number().finite().nonnegative(),
    currency_code: z.string().length(3).nullable(), legal_entity_id: z.string().nullable(),
    delivery_address: z.string().nullable(), version: z.number().int().positive(), updated_at: z.string().min(1)
  }).safeParse(row);
  if (!parsed.success) throw new HttpError(409, "invalid_entity_state", "Purchase order must be Approved");
  if (row.version !== expectedVersion) throw new HttpError(409, "entity_changed", "Purchase order version has changed");
  if (!db.prepare("SELECT 1 FROM p2p_supplier WHERE supplier_id = ?").get(row.supplier_id)) {
    throw new HttpError(409, "invalid_purchase_order_context", "Purchase order supplier is invalid");
  }
  if (!db.prepare("SELECT 1 FROM h2r_employee WHERE employee_id = ?").get(actorId)) {
    throw new HttpError(409, "invalid_requester", "Authenticated requester must identify an employee");
  }
  const summary = db.prepare(
    `SELECT COUNT(*) AS count, COALESCE(SUM(line_total), 0) AS total,
            COUNT(CASE WHEN tax_code_id IS NOT NULL OR tax_applicability IS NOT NULL OR tax_rate_percent IS NOT NULL
                       OR tax_amount != 0 OR line_total < 0 THEN 1 END) AS unsupported
     FROM p2p_purchase_order_line WHERE po_id = ?`
  ).get(poId) as { count: number; total: number; unsupported: number };
  if (!Number.isFinite(summary.total) || summary.unsupported ||
      (summary.count > 0 && summary.total !== row.total_amount)) {
    throw new HttpError(409, "invalid_purchase_order_context", "PO line totals or tax details are not supported");
  }
  let requesterId = actorId;
  if (row.requisition_id) {
    const requisition = db.prepare("SELECT requester, state FROM p2p_requisition WHERE requisition_id = ?")
      .get(row.requisition_id) as { requester: string; state: string } | undefined;
    if (!requisition || requisition.state !== "ConvertedToPO") {
      throw new HttpError(409, "invalid_requisition_state", "Requisition must be ConvertedToPO");
    }
    requesterId = requisition.requester;
  }
  return {
    requesterId, resourceType: "purchase_order", poId: row.po_id, requisitionId: row.requisition_id,
    supplierId: row.supplier_id, amount: row.total_amount, ...(row.currency_code ? { currency: row.currency_code } : {}),
    legalEntityId: row.legal_entity_id, deliveryAddress: row.delivery_address,
    version: row.version, updatedAt: row.updated_at, lineCount: summary.count
  };
}

const poSendLocks = new Map<string, Promise<void>>();

async function sendImpl(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string, dryRun: boolean, key?: string
) {
  if (!tool.zodSchema || tool.name !== "p2p_send_po" || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "PurchaseOrder" || tool.action !== "send" ||
      tool.riskLevel !== "Medium" || tool.stateGuard?.table !== "p2p_purchase_order" ||
      tool.stateGuard.idField !== "poId" || tool.stateGuard.primaryKey !== "po_id" ||
      tool.stateGuard.stateColumn !== "state" || tool.stateGuard.from.length !== 1 ||
      tool.stateGuard.from[0] !== "Approved") {
    throw new HttpError(503, "mcp_tool_not_ready", "Purchase order send contract is unavailable");
  }
  const parsed = poSendInputSchema.safeParse(input);
  if (!parsed.success || !tool.zodSchema.safeParse(input).success) {
    throw new HttpError(400, "invalid_input", "PO ID and exact version are required");
  }
  if (!dryRun && !key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  const hash = createHash("sha256").update(canonicalJson({ toolName: tool.name, input: parsed.data })).digest("hex");
  if (!dryRun && key) {
    const previous = existing(actorId, key, hash);
    if (previous) return previous;
  }
  const context = poSendContext(parsed.data.poId, parsed.data.expectedVersion, actorId);
  const unchanged = () => {
    if (canonicalJson(poSendContext(parsed.data.poId, parsed.data.expectedVersion, actorId)) !== canonicalJson(context)) {
      throw new HttpError(409, "entity_changed", "Purchase order changed while policy was evaluated");
    }
  };
  const preview = { tool: tool.name, input: parsed.data, entityType: "PurchaseOrder" as const,
    entityId: parsed.data.poId, state: "Approved" as const, supplierId: context.supplierId, amount: context.amount };
  const policyInput = { actorId, action: "send", domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", policyInput));
  unchanged();
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    if (!dryRun) throw new HttpError(403, "action_denied", "PO send blocked by Authority");
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, preview, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { actorId, action: "p2p_po_sent", domain: "P2P", context, authorityDecision: authority }));
  unchanged();
  const availability = directWriteAvailability(governance);
  if (dryRun) return { status: "DRY_RUN" as const, availability, preview, authority, governance };
  if (availability === "BLOCKED_GOVERNANCE") throw new HttpError(403, "action_denied", "PO send blocked by Governance");
  if (availability === "NEEDS_APPROVAL") throw new HttpError(503, "mcp_approval_not_ready", "PO send requiring approval is not enabled");
  if (!key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  return db.transaction(() => {
    const previous = existing(actorId, key, hash);
    if (previous) return previous;
    unchanged();
    const sent = sendPurchaseOrder(parsed.data.poId, {
      type: "user", id: actorId, mcpDirect: { viaMcp: true, decisionSnapshot: { authority, governance } }
    });
    if (sent.version !== parsed.data.expectedVersion + 1) {
      throw new HttpError(409, "entity_changed", "Purchase order changed during send");
    }
    db.prepare(
      `INSERT INTO mcp_po_send(requester_id, idempotency_key, input_hash, po_id, result_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(actorId, key, hash, parsed.data.poId, sent.version, new Date().toISOString());
    return { status: "EXECUTED" as const, poId: parsed.data.poId, version: sent.version };
  }).immediate();
}

export async function sendPurchaseOrderForMcp(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string, dryRun: boolean, key?: string
) {
  if (dryRun || !key) return sendImpl(config, tool, input, actorId, dryRun, key);
  const lockKey = `${actorId}\u0000${key}`;
  const previous = poSendLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chain = previous.then(() => gate);
  poSendLocks.set(lockKey, chain);
  await previous;
  try {
    return await sendImpl(config, tool, input, actorId, false, key);
  } finally {
    release();
    queueMicrotask(() => {
      if (poSendLocks.get(lockKey) === chain) poSendLocks.delete(lockKey);
    });
  }
}
