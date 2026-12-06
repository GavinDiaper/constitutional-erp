import { createHash } from "node:crypto";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { activateAssignment } from "../../domain/h2r/assignment/assignmentService";
import { HttpError } from "../../utils/errors";
import type { McpExecutionHandoff } from "./approvedExecutions.routes";
import { assignmentContext, previewAssignmentActivation, validateAssignmentActivation } from "./assignmentPreview";
import { storedRequestSchema } from "./assignmentProposal";
import { canonicalJson } from "./canonicalJson";
import { McpExecutionJournal } from "./executionJournal";
import type { McpRegistry } from "./registry";
import { getEligibleApprovers } from "./authorityApprovers";

async function assertApproverEligible(config: AppConfig, approverId: string, requiredTier: number): Promise<void> {
  if (!(await getEligibleApprovers(config, "H2R", requiredTier)).includes(approverId)) {
    throw new HttpError(403, "approver_not_eligible", "Approver is no longer eligible");
  }
}

export async function executeApprovedAssignment(config: AppConfig, registry: McpRegistry, handoff: McpExecutionHandoff): Promise<void> {
  const { proposal, approval, approvalRequestId, proposalHash } = handoff;
  if (proposal.toolName !== "h2r_activate_assignment") {
    throw new HttpError(503, "mcp_executor_not_ready", "This approved MCP tool is not enabled");
  }
  const tool = registry.get(proposal.toolName);
  if (!tool) throw new HttpError(503, "mcp_executor_not_ready", "Assignment activation contract is not available");
  const validated = validateAssignmentActivation(tool, proposal.input);
  if (proposal.domain !== "H2R" || proposal.entityType !== "Assignment" || proposal.entityId !== validated.assignmentId ||
      proposal.riskLevel !== "Medium" || proposal.contractVersion !== "1") {
    throw new HttpError(409, "invalid_approval_evidence", "Approval does not match the current MCP contract");
  }
  db.transaction(() => {
    const row = (handoff.idempotencyKey
      ? db.prepare("SELECT requester_id, idempotency_key, request_json, approval_request_id FROM mcp_proposal_request WHERE requester_id = ? AND idempotency_key = ?")
        .get(proposal.requesterId, handoff.idempotencyKey)
      : db.prepare("SELECT requester_id, idempotency_key, request_json, approval_request_id FROM mcp_proposal_request WHERE approval_request_id = ?")
        .get(approvalRequestId)) as {
          requester_id: string; idempotency_key: string; request_json: string; approval_request_id: string | null
        } | undefined;
    if (!row) throw new HttpError(409, "proposal_not_found", "Approval is not bound to a Foundation proposal");
    let storedValue: unknown;
    try {
      storedValue = JSON.parse(row.request_json);
    } catch {
      throw new HttpError(500, "invalid_proposal_record", "Stored MCP proposal is invalid");
    }
    const stored = storedRequestSchema.safeParse(storedValue);
    if (!stored.success || stored.data.idempotencyKey !== row.idempotency_key ||
        stored.data.proposal.requesterId !== row.requester_id) {
      throw new HttpError(500, "invalid_proposal_record", "Stored MCP proposal is invalid");
    }
    if (canonicalJson(stored.data.proposal) !== canonicalJson(proposal) || stored.data.requiredTier !== approval.requiredTier ||
        (row.approval_request_id !== null && row.approval_request_id !== approvalRequestId)) {
      throw new HttpError(409, "invalid_approval_evidence", "Approval does not match the Foundation proposal");
    }
    if (!row.approval_request_id) {
      const existing = db.prepare("SELECT 1 FROM mcp_proposal_request WHERE approval_request_id = ?").get(approvalRequestId);
      if (existing) throw new HttpError(409, "invalid_approval_evidence", "Approval is bound to another Foundation proposal");
      db.prepare("UPDATE mcp_proposal_request SET approval_request_id = ? WHERE requester_id = ? AND idempotency_key = ?")
        .run(approvalRequestId, row.requester_id, row.idempotency_key);
    }
  }).immediate();
  // The key selects a reservation; legacy journal evidence was hashed without it.
  const { idempotencyKey: _idempotencyKey, ...executionHandoff } = handoff;
  const evidence = {
    approvalRequestId, proposalHash, handoffHash: createHash("sha256").update(canonicalJson(executionHandoff)).digest("hex"),
    toolName: proposal.toolName, requesterId: proposal.requesterId, approverId: approval.approverId
  };
  const journal = new McpExecutionJournal(db);
  if (journal.hasExecuted(evidence)) return;
  if (canonicalJson(assignmentContext(validated.assignmentId, proposal.requesterId)) !== canonicalJson(proposal.context)) {
    throw new HttpError(409, "entity_changed", "Assignment changed after approval was requested");
  }
  const current = await previewAssignmentActivation(config, tool, validated, proposal.requesterId);
  if (current.availability !== "NEEDS_APPROVAL") {
    throw new HttpError(403, "action_denied", `Assignment activation blocked: ${current.availability}`);
  }
  if (current.requiredTier > approval.requiredTier) {
    throw new HttpError(409, "approval_outdated", "Current policy requires a higher approval tier");
  }
  await assertApproverEligible(config, approval.approverId, approval.requiredTier);
  journal.executeOnce(evidence, () => {
    if (canonicalJson(assignmentContext(validated.assignmentId, proposal.requesterId)) !== canonicalJson(proposal.context)) {
      throw new HttpError(409, "entity_changed", "Assignment changed after approval was requested");
    }
    activateAssignment(validated.assignmentId, {
      type: "user", id: proposal.requesterId,
      mcpApproval: { viaMcp: true, approvalRequestId, approverId: approval.approverId }
    });
    return undefined;
  });
}
