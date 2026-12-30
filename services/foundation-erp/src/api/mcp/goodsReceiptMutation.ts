import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { updateGoodsReceiptState } from "../../domain/p2p/receipt/goodsReceiptService";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { directWriteAvailability, parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import type { McpTool } from "./registry";

export const goodsReceiptReceiveInputSchema = z.object({
  receiptId: z.string().min(1),
  expectedReceiptVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  expectedPoVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1)
}).strict();
export const goodsReceiptAcceptInputSchema = z.object({
  receiptId: z.string().min(1),
  expectedReceiptVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  expectedPoVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  isPartial: z.boolean()
}).strict();

type Input = z.infer<typeof goodsReceiptReceiveInputSchema> | z.infer<typeof goodsReceiptAcceptInputSchema>;
type Operation = "receive" | "accept";

type Result = {
  status: "EXECUTED"; receiptId: string; poId: string;
  receiptVersion: number; poVersion: number; state: "Received" | "Accepted"
};

function existing(actorId: string, key: string, hash: string, operation: Operation): Result | undefined {
  const row = db.prepare(
    `SELECT input_hash, operation, receipt_id, po_id, receipt_version, po_version
     FROM mcp_goods_receipt_mutation WHERE requester_id = ? AND idempotency_key = ?`
  ).get(actorId, key) as {
    input_hash: string; operation: Operation; receipt_id: string; po_id: string;
    receipt_version: number; po_version: number
  } | undefined;
  if (!row) return undefined;
  if (row.input_hash !== hash || row.operation !== operation) {
    throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to different input");
  }
  return {
    status: "EXECUTED", receiptId: row.receipt_id, poId: row.po_id,
    receiptVersion: row.receipt_version, poVersion: row.po_version,
    state: operation === "receive" ? "Received" : "Accepted"
  };
}

function mutationContext(input: Input, actorId: string, operation: Operation) {
  if (!db.prepare("SELECT 1 FROM h2r_employee WHERE employee_id = ?").get(actorId)) {
    throw new HttpError(409, "invalid_requester", "Authenticated requester must identify an employee");
  }
  const receipt = db.prepare(
    "SELECT receipt_id, po_id, state, version FROM p2p_goods_receipt WHERE receipt_id = ?"
  ).get(input.receiptId) as { receipt_id: string; po_id: string; state: string; version: number } | undefined;
  if (!receipt) throw new HttpError(404, "entity_not_found", "Goods receipt not found");
  if (receipt.version !== input.expectedReceiptVersion) {
    throw new HttpError(409, "entity_changed", "Goods receipt version has changed");
  }
  const fromState = operation === "receive" ? "Draft" : "Received";
  if (receipt.state !== fromState) {
    throw new HttpError(409, "invalid_entity_state", `Goods receipt must be ${fromState}`);
  }
  const po = db.prepare(
    `SELECT po_id, requisition_id, supplier_id, state, total_amount, currency_code,
            legal_entity_id, version
     FROM p2p_purchase_order WHERE po_id = ?`
  ).get(receipt.po_id) as {
    po_id: string; requisition_id: string | null; supplier_id: string; state: string;
    total_amount: number; currency_code: string | null; legal_entity_id: string | null; version: number
  } | undefined;
  if (!po) throw new HttpError(404, "entity_not_found", "Purchase order not found");
  if (po.version !== input.expectedPoVersion) throw new HttpError(409, "entity_changed", "Purchase order version has changed");
  if (operation === "receive" && !["Sent", "PartiallyReceived"].includes(po.state)) {
    throw new HttpError(409, "invalid_entity_state", "Purchase order must be Sent or PartiallyReceived");
  }
  if (operation === "accept" && !["Sent", "PartiallyReceived"].includes(po.state)) {
    throw new HttpError(409, "invalid_entity_state", "Purchase order must be Sent or PartiallyReceived");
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
  const isPartial = operation === "accept"
    ? (input as z.infer<typeof goodsReceiptAcceptInputSchema>).isPartial
    : false;
  return {
    requesterId, resourceType: "goods_receipt", receiptId: receipt.receipt_id, poId: po.po_id,
    supplierId: po.supplier_id, amount: po.total_amount,
    ...(po.currency_code ? { currency: po.currency_code } : {}),
    legalEntityId: po.legal_entity_id, poState: po.state, poVersion: po.version,
    receiptState: receipt.state, receiptVersion: receipt.version, isPartial
  };
}

const mutationLocks = new Map<string, Promise<void>>();

async function mutateImpl(
  config: AppConfig, tool: McpTool, input: Input, actorId: string,
  dryRun: boolean, key: string | undefined, operation: Operation
) {
  const toolName = operation === "receive" ? "p2p_goods_receipt_receive" : "p2p_goods_receipt_accept";
  const action = operation;
  const riskLevel = operation === "receive" ? "Low" : "Medium";
  if (!tool.zodSchema || tool.name !== toolName || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "GoodsReceipt" || tool.action !== action ||
      tool.riskLevel !== riskLevel || tool.stateGuard?.table !== "p2p_goods_receipt" ||
      tool.stateGuard.idField !== "receiptId" || tool.stateGuard.primaryKey !== "receipt_id" ||
      tool.stateGuard.stateColumn !== "state" ||
      tool.stateGuard.from.length !== 1 ||
      tool.stateGuard.from[0] !== (operation === "receive" ? "Draft" : "Received")) {
    throw new HttpError(503, "mcp_tool_not_ready", "Goods receipt mutation contract is unavailable");
  }
  const hash = createHash("sha256").update(canonicalJson({ toolName: tool.name, input })).digest("hex");
  if (!dryRun && key) {
    const previous = existing(actorId, key, hash, operation);
    if (previous) return previous;
  }
  const context = mutationContext(input, actorId, operation);
  const unchanged = () => {
    if (canonicalJson(mutationContext(input, actorId, operation)) !== canonicalJson(context)) {
      throw new HttpError(409, "entity_changed", "Goods receipt or purchase order changed while policy was evaluated");
    }
  };
  const preview = {
    tool: tool.name, input, entityType: "GoodsReceipt" as const,
    entityId: input.receiptId, poId: context.poId,
    receiptState: operation === "receive" ? "Draft" : "Received",
    targetState: operation === "receive" ? "Received" : "Accepted",
    poVersion: context.poVersion, receiptVersion: context.receiptVersion,
    isPartial: context.isPartial
  };
  const policyInput = { actorId, action: operation, domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", policyInput));
  unchanged();
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    if (!dryRun) throw new HttpError(403, "action_denied", "Goods receipt mutation blocked by Authority");
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, preview, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { actorId, action: operation === "receive" ? "p2p_goods_receipt_received" : "p2p_goods_receipt_accepted",
      domain: "P2P", context, authorityDecision: authority }));
  unchanged();
  const availability = directWriteAvailability(governance);
  if (dryRun) return { status: "DRY_RUN" as const, availability, preview, authority, governance };
  if (availability === "BLOCKED_GOVERNANCE") throw new HttpError(403, "action_denied", "Goods receipt mutation blocked by Governance");
  if (availability === "NEEDS_APPROVAL") throw new HttpError(503, "mcp_approval_not_ready", "Goods receipt mutation requiring approval is not enabled");
  if (!key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  return db.transaction(() => {
    const previous = existing(actorId, key, hash, operation);
    if (previous) return previous;
    unchanged();
    const target = operation === "receive" ? "Received" : "Accepted";
    const updated = updateGoodsReceiptState(
      input.receiptId,
      target,
      operation === "accept" ? { isPartial: (input as z.infer<typeof goodsReceiptAcceptInputSchema>).isPartial } : {},
      { type: "user", id: actorId, mcpDirect: { viaMcp: true, decisionSnapshot: { authority, governance } } }
    );
    if (updated.version !== input.expectedReceiptVersion + 1) {
      throw new HttpError(409, "entity_changed", "Goods receipt changed during mutation");
    }
    const resultingPoVersion = operation === "accept" ? context.poVersion + 1 : context.poVersion;
    db.prepare(
      `INSERT INTO mcp_goods_receipt_mutation
       (requester_id, idempotency_key, input_hash, operation, receipt_id, po_id, receipt_version, po_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(actorId, key, hash, operation, input.receiptId, context.poId,
      updated.version, resultingPoVersion, new Date().toISOString());
    return {
      status: "EXECUTED" as const, receiptId: input.receiptId, poId: context.poId,
      receiptVersion: updated.version, poVersion: resultingPoVersion,
      state: target
    };
  }).immediate();
}

export async function mutateGoodsReceiptForMcp(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string,
  dryRun: boolean, key: string | undefined, operation: Operation
) {
  const parsed = operation === "receive"
    ? goodsReceiptReceiveInputSchema.safeParse(input)
    : goodsReceiptAcceptInputSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, "invalid_input", "Invalid goods receipt mutation input");
  if (dryRun || !key) return mutateImpl(config, tool, parsed.data as Input, actorId, dryRun, key, operation);
  const lockKey = `${actorId}\u0000${key}`;
  const previous = mutationLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chain = previous.then(() => gate);
  mutationLocks.set(lockKey, chain);
  await previous;
  try {
    return await mutateImpl(config, tool, parsed.data as Input, actorId, false, key, operation);
  } finally {
    release();
    queueMicrotask(() => {
      if (mutationLocks.get(lockKey) === chain) mutationLocks.delete(lockKey);
    });
  }
}
