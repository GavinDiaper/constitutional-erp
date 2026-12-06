import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type Database from "better-sqlite3";
import type { McpApprovalProposal, McpApprovalStore } from "../src/domain/stores/mcpApprovalStore";

let db: Database.Database;
let store: McpApprovalStore;
let NavigatorService: typeof import("../src/services/navigatorService").NavigatorService;

const proposal: McpApprovalProposal = {
  toolName: "p2p_approve_requisition",
  input: { requisitionId: "REQ-1", nested: { z: 1, a: 2 } },
  requesterId: "requester",
  domain: "P2P",
  entityType: "Requisition",
  entityId: "REQ-1",
  riskLevel: "Medium",
  contractVersion: "1",
  context: { amount: 100 },
  decisionSnapshot: { mode: "REQUEST_APPROVAL" }
};

function create(key: string) {
  return store.create({
    proposal,
    idempotencyKey: key,
    requiredTier: 2,
    reasons: ["Approval required"],
    approvers: ["approver"]
  });
}

before(async () => {
  await import("../src/config/env");
  process.env.DATABASE_PATH = ":memory:";
  process.env.LLM_PROVIDER = "deterministic";
  db = (await import("../src/db/connection")).db;
  (await import("../src/db/migrate")).runMigrations();
  store = new (await import("../src/domain/stores/mcpApprovalStore")).McpApprovalStore(db);
  NavigatorService = (await import("../src/services/navigatorService")).NavigatorService;
});

after(() => db.close());

test("proposal creation is idempotent and binds the key to the full request", () => {
  const first = create("create-1");
  assert.equal(first.created, true);
  assert.deepEqual(create("create-1"), { approvalRequestId: first.approvalRequestId, created: false });
  assert.throws(() => store.create({
    proposal: { ...proposal, input: { requisitionId: "REQ-2" } },
    idempotencyKey: "create-1", requiredTier: 2, reasons: ["Approval required"], approvers: ["approver"]
  }), /Idempotency key/);
  assert.throws(() => store.create({
    proposal, idempotencyKey: "create-1", requiredTier: 3, reasons: ["Approval required"], approvers: ["approver"]
  }), /Idempotency key/);
  assert.throws(() => store.create({
    proposal: { ...proposal, input: { quantity: NaN } },
    idempotencyKey: "invalid", requiredTier: 2, reasons: [], approvers: ["approver"]
  }), /JSON values/);
});

test("approval requires assignment and current eligibility and creates one durable handoff", () => {
  const { approvalRequestId } = create("approve-1");
  assert.throws(() => store.resolve({
    approvalRequestId, approverId: "other", currentlyEligibleApprovers: ["other"], decision: "APPROVED"
  }), /not assigned/);
  assert.throws(() => store.resolve({
    approvalRequestId, approverId: "approver", currentlyEligibleApprovers: [], decision: "APPROVED"
  }), /not currently eligible/);
  store.resolve({ approvalRequestId, approverId: "approver", currentlyEligibleApprovers: ["approver"], decision: "APPROVED" });
  assert.throws(() => store.resolve({
    approvalRequestId, approverId: "approver", currentlyEligibleApprovers: ["approver"], decision: "APPROVED"
  }), /no longer pending/);
  assert.deepEqual(db.prepare(
    "SELECT status, actor_id, resolved_by FROM navigator_approval_request WHERE approval_request_id = ?"
  ).get(approvalRequestId), { status: "APPROVED", actor_id: "requester", resolved_by: "approver" });
  assert.equal((db.prepare(
    "SELECT COUNT(*) AS count FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?"
  ).get(approvalRequestId) as { count: number }).count, 1);
  assert.equal((db.prepare(
    "SELECT COUNT(*) AS count FROM navigator_event_log WHERE event_type = ? AND actor_id = ?"
  ).get("Navigator.McpApprovalApproved", "approver") as { count: number }).count, 1);
});

test("a failed handoff insertion rolls back the approval", () => {
  const { approvalRequestId } = create("rollback-1");
  db.exec(`CREATE TRIGGER fail_mcp_handoff BEFORE INSERT ON navigator_mcp_approval_outbox
    BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END`);
  try {
    assert.throws(() => store.resolve({
      approvalRequestId, approverId: "approver", currentlyEligibleApprovers: ["approver"], decision: "APPROVED"
    }), /outbox unavailable/);
    assert.equal((db.prepare(
      "SELECT status FROM navigator_approval_request WHERE approval_request_id = ?"
    ).get(approvalRequestId) as { status: string }).status, "PENDING");
  } finally {
    db.exec("DROP TRIGGER fail_mcp_handoff");
  }
});

test("rejection does not schedule execution", () => {
  const { approvalRequestId } = create("reject-1");
  store.resolve({ approvalRequestId, approverId: "approver", currentlyEligibleApprovers: ["approver"], decision: "REJECTED" });
  assert.equal(db.prepare(
    "SELECT approval_request_id FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?"
  ).get(approvalRequestId), undefined);
});

test("legacy Navigator approval route cannot execute an MCP proposal", async () => {
  const { approvalRequestId } = create("legacy-1");
  const service = new NavigatorService({} as never, {} as never, {} as never, {} as never, {} as never);
  await assert.rejects(
    service.approveApprovalRequest(approvalRequestId, { actorId: "approver" }),
    /authenticated MCP approval workflow/
  );
  assert.equal((db.prepare(
    "SELECT status FROM navigator_approval_request WHERE approval_request_id = ?"
  ).get(approvalRequestId) as { status: string }).status, "PENDING");
});
