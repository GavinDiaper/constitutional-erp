import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { HttpError } from "../../utils/errors";

export interface McpApprovalProposal {
  toolName: string;
  input: Record<string, unknown>;
  requesterId: string;
  domain: string;
  entityType: string;
  entityId: string | null;
  riskLevel: "Low" | "Medium" | "High";
  contractVersion: string;
  context: Record<string, unknown>;
  decisionSnapshot: Record<string, unknown>;
}

const storedProposalSchema = z.object({
  toolName: z.string().min(1), input: z.record(z.unknown()), requesterId: z.string().min(1),
  domain: z.enum(["O2C", "P2P", "R2R", "H2R", "PROJ", "INV"]),
  entityType: z.string().min(1), entityId: z.string().min(1).nullable(),
  riskLevel: z.enum(["Low", "Medium", "High"]), contractVersion: z.string().min(1),
  context: z.record(z.unknown()), decisionSnapshot: z.record(z.unknown())
}).strict();
const approvalGroupSchema = z.object({
  domain: z.enum(["O2C", "P2P", "R2R", "H2R", "PROJ", "INV"]),
  requiredTier: z.number().int().min(1).max(5)
});
const cursorSchema = z.object({ createdAt: z.string().datetime(), approvalRequestId: z.string().uuid() }).strict();
type ApprovalGroup = z.infer<typeof approvalGroupSchema>;
type ApprovalCursor = z.infer<typeof cursorSchema>;
type PendingRow = {
  approval_request_id: string; proposal_json: string; proposal_hash: string; requester_id: string;
  domain: string; action_id: string; aggregate_type: string; aggregate_id: string;
  required_tier: number; reasons_json: string; created_at: string;
};

function decodeCursor(cursor: string): ApprovalCursor {
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw new Error("Noncanonical cursor");
    const parsed = cursorSchema.safeParse(JSON.parse(bytes.toString("utf8")) as unknown);
    if (parsed.success) return parsed.data;
  } catch {
    throw new HttpError(400, "invalid_cursor", "Invalid approval cursor");
  }
  throw new HttpError(400, "invalid_cursor", "Invalid approval cursor");
}

function pendingRecord(row: PendingRow) {
  let proposalValue: unknown;
  let reasonsValue: unknown;
  try {
    proposalValue = JSON.parse(row.proposal_json);
    reasonsValue = JSON.parse(row.reasons_json);
  } catch {
    throw new HttpError(500, "invalid_approval", "Stored MCP approval is invalid");
  }
  const proposal = storedProposalSchema.safeParse(proposalValue);
  const reasons = z.array(z.string()).safeParse(reasonsValue);
  if (!proposal.success || !reasons.success || !approvalGroupSchema.safeParse({ domain: row.domain, requiredTier: row.required_tier }).success ||
      createHash("sha256").update(row.proposal_json).digest("hex") !== row.proposal_hash ||
      canonicalJson(proposal.data) !== row.proposal_json || proposal.data.requesterId !== row.requester_id ||
      proposal.data.domain !== row.domain || proposal.data.toolName !== row.action_id ||
      proposal.data.entityType !== row.aggregate_type || (proposal.data.entityId ?? `proposal:${row.approval_request_id}`) !== row.aggregate_id ||
      !cursorSchema.safeParse({ approvalRequestId: row.approval_request_id, createdAt: row.created_at }).success) {
    throw new HttpError(500, "invalid_approval", "Stored MCP approval is invalid");
  }
  return {
    approvalRequestId: row.approval_request_id, status: "PENDING" as const, proposal: proposal.data,
    proposalHash: row.proposal_hash, requiredTier: row.required_tier, reasons: reasons.data, createdAt: row.created_at
  };
}

const pendingSelect = `SELECT r.approval_request_id, p.proposal_json, p.proposal_hash, p.requester_id,
  r.domain, r.action_id, r.aggregate_type, r.aggregate_id, r.required_tier, r.reasons_json, r.created_at
  FROM navigator_mcp_approval_assignment a
  INNER JOIN navigator_approval_request r ON r.approval_request_id = a.approval_request_id
  INNER JOIN navigator_mcp_approval p ON p.approval_request_id = r.approval_request_id`;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  throw new HttpError(400, "invalid_proposal", "Proposal must contain only JSON values");
}

export class McpApprovalStore {
  constructor(private readonly db: Database.Database) {}

  pendingGroups(approverId: string): ApprovalGroup[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT r.domain, r.required_tier AS requiredTier
       FROM navigator_mcp_approval_assignment a
       INNER JOIN navigator_approval_request r ON r.approval_request_id = a.approval_request_id
       INNER JOIN navigator_mcp_approval p ON p.approval_request_id = r.approval_request_id
       WHERE a.approver_id = ? AND r.status = 'PENDING' LIMIT 31`
    ).all(approverId);
    const parsed = z.array(approvalGroupSchema).max(30).safeParse(rows);
    if (!parsed.success) throw new HttpError(500, "invalid_approval", "Stored MCP approval requirements are invalid");
    return parsed.data;
  }

  listPendingAssigned(approverId: string, groups: ApprovalGroup[], limit: number, cursor?: string) {
    const after = cursor ? decodeCursor(cursor) : undefined;
    if (!groups.length) return { approvals: [], nextCursor: null };
    const groupFilter = groups.map(() => "(r.domain = ? AND r.required_tier = ?)").join(" OR ");
    const cursorFilter = after ? "AND (r.created_at > ? OR (r.created_at = ? AND r.approval_request_id > ?))" : "";
    const params: unknown[] = [approverId, ...groups.flatMap((group) => [group.domain, group.requiredTier])];
    if (after) params.push(after.createdAt, after.createdAt, after.approvalRequestId);
    params.push(limit + 1);
    const rows = this.db.prepare(
      `${pendingSelect} WHERE a.approver_id = ? AND r.status = 'PENDING' AND (${groupFilter})
       ${cursorFilter} ORDER BY r.created_at, r.approval_request_id LIMIT ?`
    ).all(...params) as PendingRow[];
    const records = rows.slice(0, limit).map(pendingRecord);
    const approvals = records.map(({ approvalRequestId, proposal, requiredTier, createdAt }) => ({
      approvalRequestId, requesterId: proposal.requesterId, domain: proposal.domain, toolName: proposal.toolName,
      entityType: proposal.entityType, entityId: proposal.entityId, riskLevel: proposal.riskLevel, requiredTier, createdAt
    }));
    const last = records[records.length - 1];
    const nextCursor = rows.length > limit && last
      ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, approvalRequestId: last.approvalRequestId })).toString("base64url")
      : null;
    return { approvals, nextCursor };
  }

  getPendingAssigned(approverId: string, approvalRequestId: string) {
    const row = this.db.prepare(
      `${pendingSelect} WHERE a.approver_id = ? AND r.approval_request_id = ? AND r.status = 'PENDING'`
    ).get(approverId, approvalRequestId) as PendingRow | undefined;
    return row ? pendingRecord(row) : undefined;
  }

  getRequesterStatus(requesterId: string, approvalRequestId: string) {
    const row = this.db.prepare(
      `SELECT r.approval_request_id, p.proposal_json, p.proposal_hash, p.requester_id,
              r.domain, r.action_id, r.aggregate_type, r.aggregate_id, r.required_tier, r.reasons_json, r.created_at,
              r.status, r.resolved_at, r.resolved_by, o.approval_request_id AS outbox_id,
              o.attempt_count, o.last_error, o.delivered_at
       FROM navigator_mcp_approval p
       INNER JOIN navigator_approval_request r ON r.approval_request_id = p.approval_request_id
       LEFT JOIN navigator_mcp_approval_outbox o ON o.approval_request_id = p.approval_request_id
       WHERE p.requester_id = ? AND p.approval_request_id = ?`
    ).get(requesterId, approvalRequestId) as (PendingRow & {
      status: string; resolved_at: string | null; resolved_by: string | null; outbox_id: string | null;
      attempt_count: number | null; last_error: string | null; delivered_at: string | null
    }) | undefined;
    if (!row) return undefined;
    const record = pendingRecord(row);
    const status = z.enum(["PENDING", "APPROVED", "REJECTED"]).safeParse(row.status);
    const resolved = row.resolved_at !== null && z.string().datetime().safeParse(row.resolved_at).success &&
      typeof row.resolved_by === "string" && row.resolved_by.trim().length > 0;
    const delivered = row.delivered_at !== null && z.string().datetime().safeParse(row.delivered_at).success;
    if (!status.success ||
        (status.data === "PENDING" && (row.resolved_at !== null || row.resolved_by !== null)) ||
        (status.data !== "PENDING" && !resolved) ||
        (status.data !== "APPROVED" && row.outbox_id !== null) ||
        (status.data === "APPROVED" && (row.outbox_id !== approvalRequestId ||
          !Number.isInteger(row.attempt_count) || row.attempt_count === null || row.attempt_count < 0 ||
          (row.last_error !== null && (typeof row.last_error !== "string" || row.attempt_count < 1)) ||
          (row.delivered_at !== null && (!delivered || row.attempt_count < 1 || row.last_error !== null))))) {
      throw new HttpError(500, "invalid_approval", "Stored MCP approval status is invalid");
    }
    const executionStatus = status.data !== "APPROVED" ? "NOT_SCHEDULED" as const
      : delivered ? "CONFIRMED" as const
      : row.last_error !== null ? "RETRYING" as const
      : "PENDING" as const;
    return {
      approvalRequestId, status: status.data, executionStatus, deliveryAttempts: row.attempt_count,
      createdAt: record.createdAt, resolvedAt: row.resolved_at,
      domain: record.proposal.domain, resourceType: record.proposal.entityType.toLowerCase()
    };
  }

  findExisting(input: {
    proposal: McpApprovalProposal;
    idempotencyKey: string;
    requiredTier: number;
    reasons: string[];
  }): { approvalRequestId: string; created: false } | undefined {
    const row = this.db.prepare(
      "SELECT approval_request_id, request_hash FROM navigator_mcp_approval WHERE requester_id = ? AND idempotency_key = ?"
    ).get(input.proposal.requesterId, input.idempotencyKey) as {
      approval_request_id: string; request_hash: string
    } | undefined;
    if (!row) return undefined;
    const assignments = this.db.prepare(
      "SELECT approver_id FROM navigator_mcp_approval_assignment WHERE approval_request_id = ? ORDER BY approver_id"
    ).all(row.approval_request_id) as Array<{ approver_id: string }>;
    const approvers = assignments.map((assignment) => assignment.approver_id).sort();
    const requestHash = createHash("sha256").update(canonicalJson({
      proposal: input.proposal, requiredTier: input.requiredTier, reasons: input.reasons, approvers
    })).digest("hex");
    if (row.request_hash !== requestHash) {
      throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to another proposal");
    }
    return { approvalRequestId: row.approval_request_id, created: false };
  }

  getApprovalRequirements(approvalRequestId: string): { domain: string; requiredTier: number } {
    const row = this.db.prepare(
      `SELECT r.status, r.domain, r.required_tier FROM navigator_approval_request r
       INNER JOIN navigator_mcp_approval p ON p.approval_request_id = r.approval_request_id
       WHERE r.approval_request_id = ?`
    ).get(approvalRequestId) as { status: string; domain: string; required_tier: number | null } | undefined;
    if (!row) throw new HttpError(404, "approval_not_found", "MCP approval request not found");
    if (row.status !== "PENDING") throw new HttpError(409, "approval_not_pending", "Approval is no longer pending");
    if (!Number.isInteger(row.required_tier) || row.required_tier === null || row.required_tier < 1 || row.required_tier > 5) {
      throw new HttpError(500, "invalid_approval", "MCP approval has no valid required tier");
    }
    return { domain: row.domain, requiredTier: row.required_tier };
  }

  create(input: {
    proposal: McpApprovalProposal;
    idempotencyKey: string;
    requiredTier: number;
    reasons: string[];
    approvers: string[];
  }): { approvalRequestId: string; created: boolean } {
    const { proposal, idempotencyKey, requiredTier, reasons } = input;
    if (!idempotencyKey.trim() || !proposal.requesterId.trim() || !proposal.toolName.trim() ||
        !proposal.domain.trim() || !proposal.entityType.trim() || !proposal.contractVersion.trim() ||
        (proposal.entityId !== null && !proposal.entityId.trim()) ||
        !["Low", "Medium", "High"].includes(proposal.riskLevel) ||
        !Number.isInteger(requiredTier) || requiredTier < 1 || requiredTier > 5) {
      throw new HttpError(400, "invalid_proposal", "Proposal identity, contract and approval tier are required");
    }
    const approvers = [...new Set(input.approvers)].sort();
    if (!approvers.length || approvers.some((id) => !id.trim())) {
      throw new HttpError(400, "invalid_approvers", "At least one eligible approver is required");
    }
    const proposalJson = canonicalJson(proposal);
    const proposalHash = createHash("sha256").update(proposalJson).digest("hex");
    const requestHash = createHash("sha256").update(canonicalJson({ proposal, requiredTier, reasons, approvers })).digest("hex");

    return this.db.transaction(() => {
      const existing = this.db.prepare(
        "SELECT approval_request_id, request_hash FROM navigator_mcp_approval WHERE requester_id = ? AND idempotency_key = ?"
      ).get(proposal.requesterId, idempotencyKey) as { approval_request_id: string; request_hash: string } | undefined;
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to another proposal");
        }
        return { approvalRequestId: existing.approval_request_id, created: false };
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(
        `INSERT INTO navigator_approval_request(
          approval_request_id, domain, aggregate_type, aggregate_id, actor_id, action_id, status,
          required_tier, reasons_json, context_json, response_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?)`
      ).run(
        id, proposal.domain, proposal.entityType, proposal.entityId ?? `proposal:${id}`,
        proposal.requesterId, proposal.toolName, requiredTier, JSON.stringify(reasons),
        JSON.stringify({ source: "mcp", proposalHash }), JSON.stringify({ mode: "REQUEST_APPROVAL" }), now, now
      );
      this.db.prepare(
        `INSERT INTO navigator_mcp_approval(approval_request_id, requester_id, idempotency_key, proposal_json, proposal_hash, request_hash)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(id, proposal.requesterId, idempotencyKey, proposalJson, proposalHash, requestHash);
      const assign = this.db.prepare(
        "INSERT INTO navigator_mcp_approval_assignment(approval_request_id, approver_id) VALUES (?, ?)"
      );
      for (const approver of approvers) assign.run(id, approver);
      this.db.prepare(
        `INSERT INTO navigator_event_log(id, event_type, domain, aggregate_type, aggregate_id, actor_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(randomUUID(), "Navigator.McpApprovalRequested", proposal.domain, proposal.entityType,
        proposal.entityId ?? `proposal:${id}`, proposal.requesterId,
        JSON.stringify({ approvalRequestId: id, toolName: proposal.toolName, proposalHash, requiredTier }), now);
      return { approvalRequestId: id, created: true };
    })();
  }

  resolve(input: {
    approvalRequestId: string;
    approverId: string;
    currentlyEligibleApprovers: string[];
    decision: "APPROVED" | "REJECTED";
  }): void {
    if (input.decision !== "APPROVED" && input.decision !== "REJECTED") {
      throw new HttpError(400, "invalid_decision", "Decision must be APPROVED or REJECTED");
    }
    if (!input.approverId.trim() || !input.currentlyEligibleApprovers.includes(input.approverId)) {
      throw new HttpError(403, "approver_not_eligible", "Approver is not currently eligible");
    }
    this.db.transaction(() => {
      const row = this.db.prepare(
        `SELECT r.status, r.domain, r.aggregate_type, r.aggregate_id, r.action_id FROM navigator_approval_request r
         INNER JOIN navigator_mcp_approval p ON p.approval_request_id = r.approval_request_id
         WHERE r.approval_request_id = ?`
      ).get(input.approvalRequestId) as {
        status: string; domain: string; aggregate_type: string; aggregate_id: string; action_id: string
      } | undefined;
      if (!row) throw new HttpError(404, "approval_not_found", "MCP approval request not found");
      const assigned = this.db.prepare(
        "SELECT 1 FROM navigator_mcp_approval_assignment WHERE approval_request_id = ? AND approver_id = ?"
      ).get(input.approvalRequestId, input.approverId);
      if (!assigned) throw new HttpError(403, "approver_not_assigned", "Approver is not assigned to this request");
      if (row.status !== "PENDING") throw new HttpError(409, "approval_not_pending", "Approval is no longer pending");

      const now = new Date().toISOString();
      const result = this.db.prepare(
        `UPDATE navigator_approval_request SET status = ?, resolved_at = ?, resolved_by = ?, updated_at = ?
         WHERE approval_request_id = ? AND status = 'PENDING'`
      ).run(input.decision, now, input.approverId, now, input.approvalRequestId);
      if (result.changes !== 1) throw new HttpError(409, "approval_not_pending", "Approval is no longer pending");
      if (input.decision === "APPROVED") {
        this.db.prepare(
          "INSERT INTO navigator_mcp_approval_outbox(approval_request_id, created_at) VALUES (?, ?)"
        ).run(input.approvalRequestId, now);
      }
      this.db.prepare(
        `INSERT INTO navigator_event_log(id, event_type, domain, aggregate_type, aggregate_id, actor_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(randomUUID(), input.decision === "APPROVED" ? "Navigator.McpApprovalApproved" : "Navigator.McpApprovalRejected",
        row.domain, row.aggregate_type, row.aggregate_id, input.approverId,
        JSON.stringify({ approvalRequestId: input.approvalRequestId, toolName: row.action_id }), now);
    })();
  }
}
