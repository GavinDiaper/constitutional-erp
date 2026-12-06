import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";
import { assignmentContext, previewAssignmentActivation, validateAssignmentActivation } from "./assignmentPreview";
import { getEligibleApprovers } from "./authorityApprovers";
import type { McpRegistry, McpToolDefinition } from "./registry";

export const nextStepsInputSchema = z.object({
  entityType: z.literal("Assignment"),
  entityId: z.string().min(1)
}).strict();

export const nextStepsTool: McpToolDefinition = {
  name: "erp_get_next_steps", domain: "sys", entity: "NextSteps", action: "get", kind: "read",
  riskLevel: "Low", governanceTag: "SYS.NextSteps.Get",
  description: "Evaluate the reviewed MCP v2 next step for an H2R assignment.",
  zodSchema: nextStepsInputSchema,
  handler: () => { throw new HttpError(503, "mcp_tool_not_ready", "This tool requires the authenticated MCP v2 route"); }
};

const stateSchema = z.enum(["Planned", "Active", "Completed", "Cancelled"]);
const graphSchema = z.object({
  id: z.string(), domain: z.literal("H2R"), type: z.literal("assignment"),
  state: stateSchema, links: z.record(z.unknown())
});

function assignmentState(id: string) {
  const row = db.prepare("SELECT state, updated_at FROM h2r_assignment WHERE assignment_id = ?").get(id) as
    { state: string; updated_at: string } | undefined;
  if (!row) throw new HttpError(404, "entity_not_found", "Assignment not found");
  const state = stateSchema.safeParse(row.state);
  if (!state.success || typeof row.updated_at !== "string") {
    throw new HttpError(500, "invalid_entity_state", "Stored assignment state is invalid");
  }
  return { state: state.data, updatedAt: row.updated_at };
}

async function graphAllowsActivation(config: AppConfig, id: string, state: z.infer<typeof stateSchema>) {
  if (!config.pgeUrl) throw new HttpError(503, "pge_not_configured", "Process Graph URL is required");
  let response: Response;
  try {
    response = await fetch(`${config.pgeUrl}/graph/h2r/assignment/${encodeURIComponent(id)}`, {
      headers: { "x-api-key": config.pgeApiKey }, redirect: "error", signal: AbortSignal.timeout(10_000)
    });
  } catch {
    throw new HttpError(503, "pge_unavailable", "Process Graph is unavailable");
  }
  if (!response.ok) throw new HttpError(503, "pge_unavailable", `Process Graph returned HTTP ${response.status}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(502, "invalid_pge_response", "Process Graph returned an invalid assignment");
  }
  const graph = graphSchema.safeParse(body);
  if (!graph.success || graph.data.id !== id) {
    throw new HttpError(502, "invalid_pge_response", "Process Graph returned an invalid assignment");
  }
  if (graph.data.state !== state) throw new HttpError(409, "graph_state_mismatch", "Process Graph assignment state is not current");
  const activation = graph.data.links.activate;
  if (activation === undefined) return false;
  const link = z.object({
    href: z.literal(`/graph/h2r/assignment/${id}/activate`), method: z.literal("POST"), rel: z.literal("transition")
  }).safeParse(activation);
  if (!link.success) throw new HttpError(502, "invalid_pge_response", "Process Graph returned an invalid activation link");
  return true;
}

export async function getAssignmentNextSteps(
  config: AppConfig, registry: McpRegistry, id: string, actorId: string, readTier: number
) {
  const tool = registry.get("h2r_activate_assignment");
  if (!tool) throw new HttpError(503, "mcp_tool_not_ready", "Assignment activation contract is not available");
  validateAssignmentActivation(tool, { assignmentId: id });
  if (tool.stateGuard?.from.length !== 1 || tool.stateGuard.from[0] !== "Planned") {
    throw new HttpError(503, "mcp_tool_not_ready", "Assignment activation state guard is not available");
  }
  const initial = assignmentState(id);
  const graphAllows = await graphAllowsActivation(config, id, initial.state);
  const unchanged = () => {
    const current = assignmentState(id);
    if (current.state !== initial.state || current.updatedAt !== initial.updatedAt) {
      throw new HttpError(409, "entity_changed", "Assignment changed while next steps were evaluated");
    }
  };
  const base = {
    tool: tool.name, kind: "write" as const, risk: "Medium" as const, inputHints: { assignmentId: id }
  };
  if (initial.state !== "Planned" || !graphAllows) {
    unchanged();
    return {
      entity: { type: "Assignment" as const, id, state: initial.state },
      actor: { id: actorId, tier: readTier, domain: "H2R" as const },
      steps: [{ ...base, availability: "BLOCKED_STATE" as const, actorTier: readTier, requiredTier: null,
        governanceMode: null, reasons: ["Assignment activation is not a valid current transition"],
        eligibleApprovers: [], eligibleApproversTruncated: false }]
    };
  }
  const preview = await previewAssignmentActivation(config, tool, { assignmentId: id }, actorId);
  const governanceMode = preview.availability === "BLOCKED_AUTHORITY" ? null
    : preview.availability === "BLOCKED_GOVERNANCE" ? "REJECT" as const
    : preview.governance.requiresApproval || preview.governance.escalatedToTier ? "REQUEST_APPROVAL" as const
    : "EXECUTE" as const;
  const approvers = preview.availability === "NEEDS_APPROVAL"
    ? await getEligibleApprovers(config, "H2R", preview.requiredTier) : [];
  if (JSON.stringify(assignmentContext(id, actorId)) !== JSON.stringify(preview.context)) {
    throw new HttpError(409, "entity_changed", "Assignment changed while next steps were evaluated");
  }
  unchanged();
  const availability = preview.availability === "NEEDS_APPROVAL" && approvers.length === 0
    ? "BLOCKED_APPROVAL" as const : preview.availability;
  const reasons = preview.availability === "BLOCKED_AUTHORITY" ? preview.authority.reasons
    : preview.availability === "BLOCKED_GOVERNANCE" ? [...preview.governance.violations, ...preview.governance.constraints]
    : approvers.length === 0 ? ["No eligible approvers are available"] : preview.governance.constraints;
  return {
    entity: { type: "Assignment" as const, id, state: initial.state },
    actor: { id: actorId, tier: preview.authority.effectiveTier, domain: "H2R" as const },
    steps: [{ ...base, availability, actorTier: preview.authority.effectiveTier,
      requiredTier: preview.availability === "NEEDS_APPROVAL" ? preview.requiredTier : preview.authority.requiredTier,
      governanceMode, reasons, eligibleApprovers: approvers.slice(0, 100), eligibleApproversTruncated: approvers.length > 100 }]
  };
}
