import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { addRequisitionLine } from "../../domain/p2p/requisition/requisitionLineService";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { directWriteAvailability, parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import { requisitionSubmissionContext } from "./requisitionPreview";
import type { McpTool } from "./registry";

export const requisitionAddLineInputSchema = z.object({
  requisitionId: z.string().min(1), expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  description: z.string().min(1), quantity: z.number().finite().positive(), unitPrice: z.number().finite().nonnegative()
}).strict();
type AddLineInput = z.infer<typeof requisitionAddLineInputSchema>;
type Result = { status: "EXECUTED"; requisitionId: string; requisitionLineId: string; version: number; totalAmount: number };

function existing(actorId: string, key: string, hash: string): Result | undefined {
  const row = db.prepare(
    `SELECT input_hash, requisition_id, requisition_line_id, result_version, result_total
     FROM mcp_requisition_line_addition WHERE requester_id = ? AND idempotency_key = ?`
  ).get(actorId, key) as {
    input_hash: string; requisition_id: string; requisition_line_id: string; result_version: number; result_total: number
  } | undefined;
  if (!row) return undefined;
  if (row.input_hash !== hash) throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to different input");
  return { status: "EXECUTED", requisitionId: row.requisition_id, requisitionLineId: row.requisition_line_id,
    version: row.result_version, totalAmount: row.result_total };
}

function contextForLine(input: AddLineInput, actorId: string) {
  const parent = requisitionSubmissionContext(input.requisitionId, actorId);
  if (parent.version !== input.expectedVersion) throw new HttpError(409, "entity_changed", "Requisition version has changed");
  if (!db.prepare("SELECT 1 FROM mcp_requisition_creation WHERE requisition_id = ? AND requester_id = ?")
    .get(input.requisitionId, actorId)) {
    throw new HttpError(409, "unverified_requisition_requester", "Requisition has no authenticated creation provenance for this requester");
  }
  const summary = z.object({
    lineCount: z.number().int().nonnegative(), total: z.number().finite().nonnegative(),
    unsupportedCount: z.number().int().nonnegative()
  }).strict().safeParse(db.prepare(
    `SELECT COUNT(*) AS lineCount, COALESCE(SUM(line_total), 0) AS total,
            COUNT(CASE WHEN tax_code_id IS NOT NULL OR tax_applicability IS NOT NULL OR tax_rate_percent IS NOT NULL
                       OR tax_amount != 0 OR line_total < 0 THEN 1 END) AS unsupportedCount
     FROM p2p_requisition_line WHERE requisition_id = ?`
  ).get(input.requisitionId));
  if (!summary.success || summary.data.unsupportedCount || summary.data.total !== parent.amount) {
    throw new HttpError(409, "invalid_requisition_context", "Requisition totals or tax details are not supported");
  }
  const lineTotal = input.quantity * input.unitPrice;
  const projectedTotal = parent.amount + lineTotal;
  if (!Number.isFinite(lineTotal) || !Number.isFinite(projectedTotal)) {
    throw new HttpError(400, "invalid_input", "Requisition total must be finite");
  }
  return {
    ...parent, currentAmount: parent.amount, amount: projectedTotal, lineCount: summary.data.lineCount,
    description: input.description, quantity: input.quantity, unitPrice: input.unitPrice, lineTotal
  };
}

async function addRequisitionLineForMcpImpl(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string, dryRun: boolean, key?: string
) {
  if (!tool.zodSchema || tool.name !== "p2p_add_requisition_line" || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "Requisition" || tool.action !== "addLine" || tool.riskLevel !== "Low" ||
      tool.stateGuard?.table !== "p2p_requisition" || tool.stateGuard.idField !== "requisitionId" ||
      tool.stateGuard.primaryKey !== "requisition_id" || tool.stateGuard.stateColumn !== "state" ||
      tool.stateGuard.from.length !== 1 || tool.stateGuard.from[0] !== "Draft") {
    throw new HttpError(503, "mcp_tool_not_ready", "Requisition line contract is unavailable");
  }
  const parsed = requisitionAddLineInputSchema.safeParse(input);
  if (!parsed.success || !tool.zodSchema.safeParse(input).success) throw new HttpError(400, "invalid_input", "Invalid requisition line input");
  const validated = parsed.data;
  if (!dryRun && !key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  const hash = createHash("sha256").update(canonicalJson({ toolName: tool.name, input: validated })).digest("hex");
  if (!dryRun && key) {
    const previous = existing(actorId, key, hash);
    if (previous) return previous;
  }
  const context = contextForLine(validated, actorId);
  const unchanged = () => {
    if (canonicalJson(contextForLine(validated, actorId)) !== canonicalJson(context)) {
      throw new HttpError(409, "entity_changed", "Requisition changed while policy was evaluated");
    }
  };
  const preview = { requisitionId: validated.requisitionId, expectedVersion: validated.expectedVersion, projectedTotal: context.amount };
  const policyInput = { actorId, action: "addLine", domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", policyInput));
  unchanged();
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    if (!dryRun) throw new HttpError(403, "action_denied", "Requisition line blocked by Authority");
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, preview, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { ...policyInput, authorityDecision: authority }));
  unchanged();
  const availability = directWriteAvailability(governance);
  if (dryRun) return {
    status: "DRY_RUN" as const, availability, preview, authority, governance
  };
  if (availability === "BLOCKED_GOVERNANCE") throw new HttpError(403, "action_denied", "Requisition line blocked by Governance");
  if (availability === "NEEDS_APPROVAL") throw new HttpError(503, "mcp_approval_not_ready", "Requisition line addition requiring approval is not enabled");
  if (!key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  return db.transaction(() => {
    const previous = existing(actorId, key, hash);
    if (previous) return previous;
    unchanged();
    const added = addRequisitionLine(validated, {
      type: "user", id: actorId, mcpDirect: { viaMcp: true, decisionSnapshot: { authority, governance } }
    });
    if (added.requisition.version !== validated.expectedVersion + 1 || added.requisition.total_amount !== context.amount) {
      throw new HttpError(409, "entity_changed", "Requisition total changed during line addition");
    }
    db.prepare(
      `INSERT INTO mcp_requisition_line_addition
       (requester_id, idempotency_key, input_hash, requisition_id, requisition_line_id, result_version, result_total, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(actorId, key, hash, validated.requisitionId, added.line.requisition_line_id,
      added.requisition.version, added.requisition.total_amount, new Date().toISOString());
    return { status: "EXECUTED" as const, requisitionId: validated.requisitionId, requisitionLineId: added.line.requisition_line_id,
      version: added.requisition.version, totalAmount: added.requisition.total_amount };
  }).immediate();
}

const requisitionLineLocks = new Map<string, Promise<void>>();

export async function addRequisitionLineForMcp(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string, dryRun: boolean, key?: string
) {
  if (dryRun || !key) return addRequisitionLineForMcpImpl(config, tool, input, actorId, dryRun, key);
  const lockKey = `${actorId}\u0000${key}`;
  const previous = requisitionLineLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chain = previous.then(() => gate);
  requisitionLineLocks.set(lockKey, chain);
  await previous;
  try {
    return await addRequisitionLineForMcpImpl(config, tool, input, actorId, false, key);
  } finally {
    release();
    queueMicrotask(() => {
      if (requisitionLineLocks.get(lockKey) === chain) requisitionLineLocks.delete(lockKey);
    });
  }
}
