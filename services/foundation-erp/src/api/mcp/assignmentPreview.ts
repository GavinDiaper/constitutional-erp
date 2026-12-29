import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";
import type { McpTool } from "./registry";
import { parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";

export function assignmentContext(assignmentId: string, requesterId: string) {
  const row = db.prepare(
    `SELECT assignment_id, employee_id, position_id, state, department, role, start_date, end_date, updated_at
     FROM h2r_assignment WHERE assignment_id = ?`
  ).get(assignmentId) as {
    assignment_id: string; employee_id: string; position_id: string; state: string;
    department: string | null; role: string | null; start_date: string; end_date: string | null; updated_at: string
  } | undefined;
  if (!row) throw new HttpError(404, "entity_not_found", "Assignment not found");
  if (row.state !== "Planned") throw new HttpError(409, "invalid_entity_state", "Assignment must be Planned");
  return {
    requesterId, resourceType: "assignment", assignmentId: row.assignment_id, employeeId: row.employee_id,
    positionId: row.position_id, state: row.state, department: row.department, role: row.role,
    startDate: row.start_date, endDate: row.end_date, updatedAt: row.updated_at
  };
}

export function validateAssignmentActivation(tool: McpTool, input: Record<string, unknown>): { assignmentId: string } {
  if (!tool.zodSchema || tool.name !== "h2r_activate_assignment" || tool.kind !== "write" ||
      tool.domain !== "h2r" || tool.entity !== "Assignment" || tool.action !== "activate" || tool.riskLevel !== "Medium" ||
      tool.stateGuard?.table !== "h2r_assignment" || tool.stateGuard.idField !== "assignmentId" ||
      tool.stateGuard.primaryKey !== "assignment_id" || tool.stateGuard.stateColumn !== "state" ||
      !tool.stateGuard.from.includes("Planned")) {
    throw new HttpError(503, "mcp_tool_not_ready", "Assignment activation contract is not available");
  }
  const parsedInput = tool.zodSchema.safeParse(input);
  if (!parsedInput.success) {
    throw new HttpError(400, "invalid_input", parsedInput.error.issues.map((issue) =>
      `${issue.path.join(".") || "input"}: ${issue.message}`).join("; "));
  }
  const validatedInput = z.object({ assignmentId: z.string().min(1) }).strict().safeParse(parsedInput.data);
  if (!validatedInput.success) throw new HttpError(400, "invalid_input", "An assignment ID is required");
  return validatedInput.data;
}

export async function previewAssignmentActivation(config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string) {
  const validatedInput = validateAssignmentActivation(tool, input);
  const { assignmentId } = validatedInput;
  const context = assignmentContext(assignmentId, actorId);
  const policyInput = { actorId, action: "activate", domain: "H2R", context };
  const authority = parseAuthority(await postPolicy(
    config.authorityEngineUrl, config.authorityEngineApiKey, "authority", policyInput
  ));
  const preview = { tool: tool.name, input: validatedInput, entityType: "Assignment", entityId: assignmentId, state: context.state };
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, preview, authority, context };
  }
  const governance = parseGovernance(await postPolicy(
    config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { ...policyInput, authorityDecision: authority }
  ));
  if (JSON.stringify(assignmentContext(assignmentId, actorId)) !== JSON.stringify(context)) {
    throw new HttpError(409, "entity_changed", "Assignment changed while policy was evaluated");
  }
  const blocked = governance.violations.length > 0 ||
    (!governance.allowed && !governance.requiresApproval && !governance.escalatedToTier);
  if (blocked) {
    return { status: "DRY_RUN" as const, availability: "BLOCKED_GOVERNANCE" as const, preview, authority, governance, context };
  }
  return {
    status: "DRY_RUN" as const, availability: "NEEDS_APPROVAL" as const, preview, authority,
    governance, context,
    requiredTier: Math.max(1, authority.requiredTier, governance.requiredApproverTier ?? 0, governance.escalatedToTier ?? 0)
  };
}
