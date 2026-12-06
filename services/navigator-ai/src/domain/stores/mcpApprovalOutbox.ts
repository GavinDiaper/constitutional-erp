import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

export interface ClaimedMcpHandoff {
  approvalRequestId: string;
  leaseToken: string;
  attemptCount: number;
  proposalJson: string;
  proposalHash: string;
  requesterId: string;
  idempotencyKey: string;
  domain: string;
  toolName: string;
  requiredTier: number | null;
  status: string;
  approvedBy: string | null;
  approvedAt: string | null;
}

export class McpApprovalOutbox {
  constructor(private readonly db: Database.Database) {}

  claim(now: Date, leaseMs: number): ClaimedMcpHandoff | undefined {
    const nowIso = now.toISOString();
    return this.db.transaction(() => {
      const row = this.db.prepare(
        `SELECT o.approval_request_id, o.attempt_count, p.proposal_json, p.proposal_hash,
                p.requester_id, p.idempotency_key, r.domain, r.action_id, r.required_tier, r.status, r.resolved_by, r.resolved_at
         FROM navigator_mcp_approval_outbox o
         INNER JOIN navigator_mcp_approval p ON p.approval_request_id = o.approval_request_id
         INNER JOIN navigator_approval_request r ON r.approval_request_id = o.approval_request_id
         WHERE o.delivered_at IS NULL
           AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
           AND (o.lease_until IS NULL OR o.lease_until <= ?)
         ORDER BY o.created_at, o.approval_request_id LIMIT 1`
      ).get(nowIso, nowIso) as {
        approval_request_id: string; attempt_count: number; proposal_json: string; proposal_hash: string;
        requester_id: string; idempotency_key: string; domain: string; action_id: string; required_tier: number | null;
        status: string; resolved_by: string | null; resolved_at: string | null;
      } | undefined;
      if (!row) return undefined;
      const leaseToken = randomUUID();
      this.db.prepare(
        `UPDATE navigator_mcp_approval_outbox SET lease_token = ?, lease_until = ?, attempt_count = attempt_count + 1
         WHERE approval_request_id = ?`
      ).run(leaseToken, new Date(now.getTime() + leaseMs).toISOString(), row.approval_request_id);
      return {
        approvalRequestId: row.approval_request_id, leaseToken, attemptCount: row.attempt_count + 1,
        proposalJson: row.proposal_json, proposalHash: row.proposal_hash, requesterId: row.requester_id, idempotencyKey: row.idempotency_key,
        domain: row.domain, toolName: row.action_id, requiredTier: row.required_tier, status: row.status,
        approvedBy: row.resolved_by, approvedAt: row.resolved_at
      };
    }).immediate();
  }

  delivered(item: ClaimedMcpHandoff, now: Date): void {
    const result = this.db.prepare(
      `UPDATE navigator_mcp_approval_outbox SET delivered_at = ?, last_error = NULL, next_attempt_at = NULL,
       lease_token = NULL, lease_until = NULL
       WHERE approval_request_id = ? AND lease_token = ? AND delivered_at IS NULL`
    ).run(now.toISOString(), item.approvalRequestId, item.leaseToken);
    if (result.changes !== 1) throw new Error("MCP handoff lease was lost before recording delivery");
  }

  failed(item: ClaimedMcpHandoff, now: Date, message: string): void {
    const delayMs = Math.min(60 * 60 * 1000, 1000 * 2 ** Math.min(item.attemptCount - 1, 12));
    const result = this.db.prepare(
      `UPDATE navigator_mcp_approval_outbox SET last_error = ?, next_attempt_at = ?, lease_token = NULL, lease_until = NULL
       WHERE approval_request_id = ? AND lease_token = ? AND delivered_at IS NULL`
    ).run(message.slice(0, 1000), new Date(now.getTime() + delayMs).toISOString(), item.approvalRequestId, item.leaseToken);
    if (result.changes !== 1) throw new Error("MCP handoff lease was lost before recording failure");
  }
}
