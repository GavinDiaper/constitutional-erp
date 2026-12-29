import { createHash } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { createRequisition } from "../../domain/p2p/requisition/requisitionService";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import type { McpTool } from "./registry";

export const requisitionCreateInputSchema = z.object({
  department: z.string().min(1), currencyCode: z.string().regex(/^[A-Z]{3}$/),
  neededByDate: z.string().date(), legalEntityId: z.string().min(1)
}).strict();
type CreateInput = z.infer<typeof requisitionCreateInputSchema>;

function validateContract(tool: McpTool, input: Record<string, unknown>, actorId: string): CreateInput {
  if (!tool.zodSchema || tool.name !== "p2p_create_requisition" || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "Requisition" || tool.action !== "create" || tool.riskLevel !== "Low") {
    throw new HttpError(503, "mcp_tool_not_ready", "Requisition creation contract is unavailable");
  }
  const parsed = requisitionCreateInputSchema.safeParse(input);
  if (!parsed.success || !tool.zodSchema.safeParse({ ...parsed.data, requester: actorId }).success) {
    throw new HttpError(400, "invalid_input", "Valid department, currency, needed-by date and legal entity are required");
  }
  return parsed.data;
}

function existing(actorId: string, key: string, hash: string): string | undefined {
  const row = db.prepare(
    "SELECT input_hash, requisition_id FROM mcp_requisition_creation WHERE requester_id = ? AND idempotency_key = ?"
  ).get(actorId, key) as { input_hash: string; requisition_id: string } | undefined;
  if (row && row.input_hash !== hash) throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to different input");
  return row?.requisition_id;
}

export async function createRequisitionForMcp(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string, dryRun: boolean, key?: string
) {
  const validated = validateContract(tool, input, actorId);
  if (!dryRun && !key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  const hash = createHash("sha256").update(canonicalJson({ toolName: tool.name, input: validated })).digest("hex");
  if (!dryRun && key) {
    const id = existing(actorId, key, hash);
    if (id) return { status: "EXECUTED" as const, requisitionId: id };
  }
  if (!db.prepare("SELECT 1 FROM h2r_employee WHERE employee_id = ?").get(actorId)) {
    throw new HttpError(409, "invalid_requisition_requester", "Authenticated requester must identify an employee");
  }
  if (!db.prepare("SELECT 1 FROM r2r_legal_entity WHERE legal_entity_id = ?").get(validated.legalEntityId)) {
    throw new HttpError(404, "entity_not_found", "Legal entity not found");
  }
  const context = {
    requesterId: actorId, resourceType: "requisition", amount: 0, ...validated, currency: validated.currencyCode
  };
  const policyInput = { actorId, action: "create", domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", policyInput));
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    if (!dryRun) throw new HttpError(403, "action_denied", "Requisition creation blocked by Authority");
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { ...policyInput, authorityDecision: authority }));
  const blocked = governance.violations.length > 0 ||
    (!governance.allowed && !governance.requiresApproval && !governance.escalatedToTier);
  const needsApproval = governance.requiresApproval || Boolean(governance.escalatedToTier) ||
    governance.riskLevel === "Medium" || governance.riskLevel === "High";
  if (dryRun) return {
    status: "DRY_RUN" as const,
    availability: blocked ? "BLOCKED_GOVERNANCE" as const : needsApproval ? "NEEDS_APPROVAL" as const : "AVAILABLE" as const,
    authority, governance
  };
  if (blocked) throw new HttpError(403, "action_denied", "Requisition creation blocked by Governance");
  if (needsApproval) throw new HttpError(503, "mcp_approval_not_ready", "Requisition creation requiring approval is not enabled");
  if (!key) throw new HttpError(400, "invalid_request", "An idempotency key is required");
  const requisitionId = db.transaction(() => {
    const previous = existing(actorId, key, hash);
    if (previous) return previous;
    if (!db.prepare("SELECT 1 FROM h2r_employee WHERE employee_id = ?").get(actorId)) {
      throw new HttpError(409, "invalid_requisition_requester", "Authenticated requester must identify an employee");
    }
    const requisition = createRequisition({ ...validated, requester: actorId }, {
      type: "user", id: actorId, mcpDirect: { viaMcp: true, decisionSnapshot: { authority, governance } }
    });
    db.prepare(
      `INSERT INTO mcp_requisition_creation(requester_id, idempotency_key, input_hash, requisition_id, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(actorId, key, hash, requisition.requisition_id, new Date().toISOString());
    return requisition.requisition_id;
  }).immediate();
  return { status: "EXECUTED" as const, requisitionId };
}
