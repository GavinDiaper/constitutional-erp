import type Database from "better-sqlite3";
import { HttpError } from "../../utils/errors";

export interface McpExecutionEvidence {
  approvalRequestId: string;
  proposalHash: string;
  handoffHash: string;
  toolName: string;
  requesterId: string;
  approverId: string;
}

export class McpExecutionJournal {
  constructor(private readonly db: Database.Database) {}

  hasExecuted(evidence: McpExecutionEvidence): boolean {
    const previous = this.db.prepare(
      `SELECT proposal_hash, handoff_hash, tool_name, requester_id, approver_id
       FROM mcp_approved_execution WHERE approval_request_id = ?`
    ).get(evidence.approvalRequestId) as {
      proposal_hash: string; handoff_hash: string; tool_name: string; requester_id: string; approver_id: string
    } | undefined;
    if (!previous) return false;
    if (previous.proposal_hash !== evidence.proposalHash || previous.handoff_hash !== evidence.handoffHash ||
        previous.tool_name !== evidence.toolName || previous.requester_id !== evidence.requesterId ||
        previous.approver_id !== evidence.approverId) {
      throw new HttpError(409, "approval_execution_conflict", "Approval is already bound to different execution evidence");
    }
    return true;
  }

  executeOnce(evidence: McpExecutionEvidence, execute: () => undefined): { executed: boolean } {
    return this.db.transaction(() => {
      if (this.hasExecuted(evidence)) return { executed: false };

      execute();
      this.db.prepare(
        `INSERT INTO mcp_approved_execution
         (approval_request_id, proposal_hash, handoff_hash, tool_name, requester_id, approver_id, executed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(evidence.approvalRequestId, evidence.proposalHash, evidence.handoffHash, evidence.toolName,
        evidence.requesterId, evidence.approverId, new Date().toISOString());
      return { executed: true };
    }).immediate();
  }
}
