import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { removeRequisitionLine, updateRequisitionLine } from "../../domain/p2p/requisition/requisitionLineService";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { directWriteAvailability, parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import { requisitionSubmissionContext } from "./requisitionPreview";
import type { McpTool } from "./registry";

export const requisitionUpdateLineInputSchema = z.object({
  requisitionId: z.string().min(1), requisitionLineId: z.string().min(1), expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  description: z.string().min(1), quantity: z.number().finite().positive(), unitPrice: z.number().finite().nonnegative()
}).strict();
export const requisitionRemoveLineInputSchema = z.object({
  requisitionId: z.string().min(1), requisitionLineId: z.string().min(1), expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1)
}).strict();

type MutationInput = z.infer<typeof requisitionUpdateLineInputSchema> | z.infer<typeof requisitionRemoveLineInputSchema>;
type Result = { status: "EXECUTED"; requisitionId: string; requisitionLineId: string; version: number; totalAmount: number };

function existing(actorId: string, key: string, hash: string, operation: "update" | "remove"): Result | undefined {
  const row = db.prepare(
    `SELECT input_hash, operation, requisition_id, requisition_line_id, result_version, result_total
     FROM mcp_requisition_line_mutation WHERE requester_id = ? AND idempotency_key = ?`
  ).get(actorId, key) as {
    input_hash: string; operation: "update" | "remove"; requisition_id: string; requisition_line_id: string; result_version: number; result_total: number
  } | undefined;
  if (!row) return undefined;
  if (row.input_hash !== hash || row.operation !== operation) {
    throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to different input");
  }
  return { status: "EXECUTED", requisitionId: row.requisition_id, requisitionLineId: row.requisition_line_id,
    version: row.result_version, totalAmount: row.result_total };
}

function mutationContext(input: MutationInput, actorId: string, operation: "update" | "remove") {
  const parent = requisitionSubmissionContext(input.requisitionId, actorId);
  if (parent.version !== input.expectedVersion) throw new HttpError(409, "entity_changed", "Requisition version has changed");
  if (!db.prepare("SELECT 1 FROM mcp_requisition_creation WHERE requisition_id = ? AND requester_id = ?")
    .get(input.requisitionId, actorId)) {
    throw new HttpError(409, "unverified_requisition_requester", "Requisition has no authenticated creation provenance for this requester");
  }
  const line: unknown = db.prepare(
    `SELECT requisition_line_id, line_total, tax_code_id, tax_applicability, tax_rate_percent, tax_amount
     FROM p2p_requisition_line WHERE requisition_id = ? AND requisition_line_id = ?`
  ).get(input.requisitionId, input.requisitionLineId);
  const parsed = z.object({
    requisition_line_id: z.string(), line_total: z.number().finite().nonnegative(),
    tax_code_id: z.string().nullable(), tax_applicability: z.string().nullable(),
    tax_rate_percent: z.number().finite().nullable(), tax_amount: z.number().finite()
  }).strict().safeParse(line);
  if (!parsed.success) throw new HttpError(404, "entity_not_found", "Requisition line not found");
  if (parsed.data.tax_code_id || parsed.data.tax_applicability || parsed.data.tax_rate_percent !== null || parsed.data.tax_amount !== 0) {
    throw new HttpError(409, "invalid_requisition_context", "Tax-bearing requisition lines are not supported");
  }
  const newLineTotal = operation === "update"
    ? (input as z.infer<typeof requisitionUpdateLineInputSchema>).quantity * (input as z.infer<typeof requisitionUpdateLineInputSchema>).unitPrice
    : 0;
  if (!Number.isFinite(newLineTotal) || parent.amount - parsed.data.line_total + newLineTotal < 0) {
    throw new HttpError(400, "invalid_input", "Projected requisition total must be finite and nonnegative");
  }
  const projectedTotal = parent.amount - parsed.data.line_total + newLineTotal;
  return {
    ...parent, amount: projectedTotal, currentAmount: parent.amount,
    requisitionLineId: parsed.data.requisition_line_id, oldLineTotal: parsed.data.line_total,
    ...(operation === "update" ? {
      description: (input as z.infer<typeof requisitionUpdateLineInputSchema>).description,
      quantity: (input as z.infer<typeof requisitionUpdateLineInputSchema>).quantity,
      unitPrice: (input as z.infer<typeof requisitionUpdateLineInputSchema>).unitPrice,
      lineTotal: newLineTotal
    } : {})
  };
}

const mutationLocks = new Map<string, Promise<void>>();

export async function mutateRequisitionLineForMcp(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string,
  dryRun: boolean, key: string | undefined, operation: "update" | "remove"
) {
  const toolName = operation === "update" ? "p2p_update_requisition_line" : "p2p_remove_requisition_line";
  const action = operation === "update" ? "updateLine" : "removeLine";
  if (!tool.zodSchema || tool.name !== toolName || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "Requisition" || tool.action !== action || tool.riskLevel !== "Low" ||
      tool.stateGuard?.table !== "p2p_requisition" || tool.stateGuard.idField !== "requisitionId" ||
      tool.stateGuard.primaryKey !== "requisition_id" || tool.stateGuard.stateColumn !== "state" ||
      tool.stateGuard.from.length !== 1 || tool.stateGuard.from[0] !== "Draft") {
    throw new HttpError(503, "mcp_tool_not_ready", "Requisition line mutation contract is unavailable");
  }
  const parsed = operation === "update"
    ? requisitionUpdateLineInputSchema.safeParse(input)
    : requisitionRemoveLineInputSchema.safeParse(input);
  if (!parsed.success || !tool.zodSchema.safeParse(input).success) {
    throw new HttpError(400, "invalid_input", "Invalid requisition line mutation input");
  }
  const validated = parsed.data as MutationInput;
  if (!dryRun && !key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  const hash = createHash("sha256").update(canonicalJson({ toolName: tool.name, input: validated })).digest("hex");

  if (dryRun || !key) return mutateImpl(config, validated, actorId, true, undefined, tool, hash, operation);
  const lockKey = `${actorId}\u0000${key}`;
  const previous = mutationLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chain = previous.then(() => gate);
  mutationLocks.set(lockKey, chain);
  await previous;
  try {
    return await mutateImpl(config, validated, actorId, false, key, tool, hash, operation);
  } finally {
    release();
    queueMicrotask(() => {
      if (mutationLocks.get(lockKey) === chain) mutationLocks.delete(lockKey);
    });
  }
}

async function mutateImpl(
  config: AppConfig, validated: MutationInput, actorId: string, dryRun: boolean, key: string | undefined,
  tool: McpTool, hash: string, operation: "update" | "remove"
) {
  if (!dryRun && key) {
    const previous = existing(actorId, key, hash, operation);
    if (previous) return previous;
  }
  const context = mutationContext(validated, actorId, operation);
  const unchanged = () => {
    if (canonicalJson(mutationContext(validated, actorId, operation)) !== canonicalJson(context)) {
      throw new HttpError(409, "entity_changed", "Requisition changed while policy was evaluated");
    }
  };
  const preview = { requisitionId: validated.requisitionId, requisitionLineId: validated.requisitionLineId,
    expectedVersion: validated.expectedVersion, projectedTotal: context.amount };
  const policyInput = { actorId, action: operation === "update" ? "updateLine" : "removeLine", domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", policyInput));
  unchanged();
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    if (!dryRun) throw new HttpError(403, "action_denied", "Requisition line mutation blocked by Authority");
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, preview, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { ...policyInput, authorityDecision: authority }));
  unchanged();
  const availability = directWriteAvailability(governance);
  if (dryRun) return { status: "DRY_RUN" as const, availability, preview, authority, governance };
  if (availability !== "AVAILABLE") {
    throw new HttpError(availability === "BLOCKED_GOVERNANCE" ? 403 : 503,
      availability === "BLOCKED_GOVERNANCE" ? "action_denied" : "mcp_approval_not_ready",
      `Requisition line mutation ${availability === "BLOCKED_GOVERNANCE" ? "blocked by Governance" : "requiring approval is not enabled"}`);
  }
  if (!key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  return db.transaction(() => {
    const previous = existing(actorId, key, hash, operation);
    if (previous) return previous;
    unchanged();
    const result = operation === "update"
      ? updateRequisitionLine(validated as z.infer<typeof requisitionUpdateLineInputSchema>, {
          type: "user", id: actorId, mcpDirect: { viaMcp: true, decisionSnapshot: { authority, governance } }
        })
      : (() => {
          const requisition = removeRequisitionLine(validated as z.infer<typeof requisitionRemoveLineInputSchema>, {
            type: "user", id: actorId, mcpDirect: { viaMcp: true, decisionSnapshot: { authority, governance } }
          });
          return { requisition, line: undefined };
        })();
    const requisition = result.requisition;
    if (requisition.version !== validated.expectedVersion + 1 || requisition.total_amount !== context.amount) {
      throw new HttpError(409, "entity_changed", "Requisition total changed during line mutation");
    }
    db.prepare(
      `INSERT INTO mcp_requisition_line_mutation
       (requester_id, idempotency_key, input_hash, operation, requisition_id, requisition_line_id, result_version, result_total, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(actorId, key, hash, operation, validated.requisitionId, validated.requisitionLineId,
      requisition.version, requisition.total_amount, new Date().toISOString());
    return { status: "EXECUTED" as const, requisitionId: validated.requisitionId,
      requisitionLineId: validated.requisitionLineId, version: requisition.version, totalAmount: requisition.total_amount };
  }).immediate();
}
