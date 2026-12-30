import { createHash } from "node:crypto";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { approvePurchaseOrder } from "../../domain/p2p/purchaseOrder/purchaseOrderService";
import { HttpError } from "../../utils/errors";
import type { McpExecutionHandoff } from "./approvedExecutions.routes";
import { canonicalJson } from "./canonicalJson";
import { McpExecutionJournal } from "./executionJournal";
import type { McpRegistry } from "./registry";
import { getEligibleApprovers } from "./authorityApprovers";
import { poApproveInputSchema, poApprovalContext, previewPurchaseOrderApproval } from "./purchaseOrderApprovePreview";
import { storedPOApprovalSchema } from "./purchaseOrderApproveProposal";

export async function executeApprovedPurchaseOrderApproval(
  config: AppConfig, registry: McpRegistry, handoff: McpExecutionHandoff
): Promise<void> {
  const { proposal, approval, approvalRequestId, proposalHash } = handoff;
  if (proposal.toolName !== "p2p_approve_po") throw new HttpError(503, "mcp_executor_not_ready", "PO approval is not enabled");
  const tool = registry.get(proposal.toolName);
  if (!tool) throw new HttpError(503, "mcp_executor_not_ready", "PO approval contract is not available");
  const parsedInput = poApproveInputSchema.safeParse(proposal.input);
  if (!parsedInput.success || proposal.domain !== "P2P" || proposal.entityType !== "PurchaseOrder" ||
      proposal.entityId !== parsedInput.data.poId || proposal.riskLevel !== "High" || proposal.contractVersion !== "1") {
    throw new HttpError(409, "invalid_approval_evidence", "Approval does not match the PO contract");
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
    let value: unknown;
    try { value = JSON.parse(row.request_json); } catch { throw new HttpError(500, "invalid_proposal_record", "Stored MCP proposal is invalid"); }
    const stored = storedPOApprovalSchema.safeParse(value);
    if (!stored.success || stored.data.idempotencyKey !== row.idempotency_key ||
        stored.data.proposal.requesterId !== row.requester_id) throw new HttpError(500, "invalid_proposal_record", "Stored MCP proposal is invalid");
    if (canonicalJson(stored.data.proposal) !== canonicalJson(proposal) ||
        stored.data.requiredTier !== approval.requiredTier ||
        (row.approval_request_id !== null && row.approval_request_id !== approvalRequestId)) {
      throw new HttpError(409, "invalid_approval_evidence", "Approval does not match the Foundation proposal");
    }
    if (!row.approval_request_id) {
      db.prepare("UPDATE mcp_proposal_request SET approval_request_id = ? WHERE requester_id = ? AND idempotency_key = ?")
        .run(approvalRequestId, row.requester_id, row.idempotency_key);
    }
  }).immediate();
  const { idempotencyKey: _idempotencyKey, ...handoffEvidence } = handoff;
  const evidence = {
    approvalRequestId, proposalHash,
    handoffHash: createHash("sha256").update(canonicalJson(handoffEvidence)).digest("hex"),
    toolName: proposal.toolName, requesterId: proposal.requesterId, approverId: approval.approverId
  };
  const journal = new McpExecutionJournal(db);
  if (journal.hasExecuted(evidence)) return;
  const context = poApprovalContext(parsedInput.data.poId, proposal.requesterId);
  if (approval.approverId === proposal.requesterId || approval.approverId === context.requesterId) {
    throw new HttpError(403, "self_approval", "Requester cannot approve their own purchase order");
  }
  if (canonicalJson(context) !== canonicalJson(proposal.context)) throw new HttpError(409, "entity_changed", "PO changed after approval was requested");
  const current = await previewPurchaseOrderApproval(config, tool, parsedInput.data, proposal.requesterId);
  if (current.availability !== "NEEDS_APPROVAL") throw new HttpError(403, "action_denied", `PO approval blocked: ${current.availability}`);
  if (!("requiredTier" in current) || current.requiredTier > approval.requiredTier) throw new HttpError(409, "approval_outdated", "Current policy requires a higher approval tier");
  if (!(await getEligibleApprovers(config, "P2P", approval.requiredTier)).includes(approval.approverId)) throw new HttpError(403, "approver_not_eligible", "Approver is no longer eligible");
  journal.executeOnce(evidence, () => {
    if (canonicalJson(poApprovalContext(parsedInput.data.poId, proposal.requesterId)) !== canonicalJson(proposal.context)) {
      throw new HttpError(409, "entity_changed", "PO changed after approval was requested");
    }
    approvePurchaseOrder(parsedInput.data.poId, {
      type: "user", id: proposal.requesterId,
      mcpApproval: { viaMcp: true, approvalRequestId, approverId: approval.approverId }
    });
    return undefined;
  });
}
