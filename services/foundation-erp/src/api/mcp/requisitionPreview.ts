import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import type { McpTool } from "./registry";

const inputSchema = z.object({ requisitionId: z.string().min(1) }).strict();
const rowSchema = z.object({
  requisition_id: z.string().min(1), requester: z.string().min(1), state: z.string(),
  total_amount: z.number().finite().nonnegative(), currency_code: z.string().length(3).nullable(),
  legal_entity_id: z.string().min(1), department: z.string().nullable(),
  needed_by_date: z.string().nullable(), project_id: z.string().nullable(), wbs_id: z.string().nullable(),
  version: z.number().int().positive(), updated_at: z.string().min(1)
}).strict();

export function requisitionSubmissionContext(requisitionId: string, actorId: string) {
  const raw: unknown = db.prepare(
    `SELECT requisition_id, requester, state, total_amount, currency_code, legal_entity_id,
            department, needed_by_date, project_id, wbs_id, version, updated_at
     FROM p2p_requisition WHERE requisition_id = ?`
  ).get(requisitionId);
  if (!raw) throw new HttpError(404, "entity_not_found", "Requisition not found");
  const row = rowSchema.safeParse(raw);
  if (!row.success) throw new HttpError(409, "invalid_requisition_context", "Requisition policy context is invalid");
  if (row.data.state !== "Draft") throw new HttpError(409, "invalid_entity_state", "Requisition must be Draft");
  if (row.data.requester !== actorId || !db.prepare("SELECT 1 FROM h2r_employee WHERE employee_id = ?").get(actorId)) {
    throw new HttpError(409, "invalid_requisition_requester", "Requisition requester must match the authenticated employee");
  }
  return {
    requesterId: row.data.requester, resourceType: "requisition", requisitionId: row.data.requisition_id,
    amount: row.data.total_amount, ...(row.data.currency_code ? { currency: row.data.currency_code } : {}),
    legalEntityId: row.data.legal_entity_id, department: row.data.department, neededByDate: row.data.needed_by_date,
    projectId: row.data.project_id, wbsId: row.data.wbs_id, version: row.data.version, updatedAt: row.data.updated_at
  };
}

export async function previewRequisitionSubmission(config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string) {
  if (!tool.zodSchema || tool.name !== "p2p_submit_requisition" || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "Requisition" || tool.action !== "submit" || tool.riskLevel !== "Low" ||
      tool.stateGuard?.table !== "p2p_requisition" || tool.stateGuard.idField !== "requisitionId" ||
      tool.stateGuard.primaryKey !== "requisition_id" || tool.stateGuard.stateColumn !== "state" ||
      tool.stateGuard.from.length !== 1 || tool.stateGuard.from[0] !== "Draft") {
    throw new HttpError(503, "mcp_tool_not_ready", "Requisition submission contract is unavailable");
  }
  const validated = inputSchema.safeParse(input);
  if (!validated.success || !tool.zodSchema.safeParse(input).success) {
    throw new HttpError(400, "invalid_input", "A requisition ID is required");
  }
  const { requisitionId } = validated.data;
  const context = requisitionSubmissionContext(requisitionId, actorId);
  const unchanged = () => {
    if (canonicalJson(requisitionSubmissionContext(requisitionId, actorId)) !== canonicalJson(context)) {
      throw new HttpError(409, "entity_changed", "Requisition changed while policy was evaluated");
    }
  };
  const preview = { tool: tool.name, input: validated.data, entityType: "Requisition" as const, entityId: requisitionId,
    state: "Draft" as const, amount: context.amount, currency: context.currency ?? null };
  const authorityInput = { actorId, action: "approve", domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", authorityInput));
  unchanged();
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, executionEnabled: false as const, preview, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { actorId, action: "p2p_requisition_approved", domain: "P2P", context, authorityDecision: authority }));
  unchanged();
  const blocked = governance.violations.length > 0 ||
    (!governance.allowed && !governance.requiresApproval && !governance.escalatedToTier);
  const approval = governance.requiresApproval || Boolean(governance.escalatedToTier);
  return {
    status: "DRY_RUN" as const,
    availability: blocked ? "BLOCKED_GOVERNANCE" as const : approval ? "NEEDS_APPROVAL" as const : "AVAILABLE" as const,
    executionEnabled: false as const, preview, authority, governance,
    requiredTier: Math.max(1, authority.requiredTier, governance.requiredApproverTier ?? 0, governance.escalatedToTier ?? 0)
  };
}
