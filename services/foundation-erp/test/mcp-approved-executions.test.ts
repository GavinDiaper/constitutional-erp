import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import test, { after, before } from "node:test";
import request from "supertest";
import express from "express";
import type Database from "better-sqlite3";
import type { McpExecutionJournal } from "../src/api/mcp/executionJournal";

const secret = "test-navigator-handoff-secret-32-characters";
process.env.NODE_ENV = "test";
process.env.DATABASE_PATH = ":memory:";
process.env.API_KEY = "foundation-test-key";
process.env.INGRESS_ID_HEADER = "x-ingress-id";
process.env.INGRESS_ID_VALUE = "foundation-ingress";
process.env.INTERNAL_ALLOWLIST = "127.0.0.1,::1";
process.env.NAVIGATOR_MCP_HANDOFF_SECRET = secret;
delete process.env.MESH_ASSERTION_SECRET;
delete process.env.FOUNDATION_MCP_PROPOSAL_SECRET;

let app: express.Express;
let db: Database.Database;
let journal: McpExecutionJournal;
let createPosition: typeof import("../src/domain/h2r/position/positionService").createPosition;

before(async () => {
  app = (await import("../src/app")).createApp();
  db = (await import("../src/db/connection")).db;
  journal = new (await import("../src/api/mcp/executionJournal")).McpExecutionJournal(db);
  createPosition = (await import("../src/domain/h2r/position/positionService")).createPosition;
});

after(() => db.close());

function handoff() {
  const proposal = {
    toolName: "h2r_create_position", input: { title: "Analyst" }, requesterId: "requester",
    domain: "H2R", entityType: "Position", entityId: null, riskLevel: "Medium",
    contractVersion: "1", context: {}, decisionSnapshot: { mode: "REQUEST_APPROVAL" }
  };
  const canonical = '{"context":{},"contractVersion":"1","decisionSnapshot":{"mode":"REQUEST_APPROVAL"},"domain":"H2R","entityId":null,"entityType":"Position","input":{"title":"Analyst"},"requesterId":"requester","riskLevel":"Medium","toolName":"h2r_create_position"}';
  return {
    approvalRequestId: randomUUID(), proposal,
    proposalHash: createHash("sha256").update(canonical).digest("hex"),
    approval: { approverId: "approver", approvedAt: new Date().toISOString(), requiredTier: 2 }
  };
}

function signedHeaders(body: unknown, timestamp = String(Date.now()), signingSecret = secret) {
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return {
    "x-api-key": "foundation-test-key",
    "x-ingress-id": "foundation-ingress",
    "x-navigator-assertion-time": timestamp,
    "x-navigator-assertion-signature": createHmac("sha256", signingSecret)
      .update(JSON.stringify(["foundation-mcp-execution-v1", timestamp, hash])).digest("hex")
  };
}

test("execution handoff authenticates and validates content but remains fail-closed", async () => {
  const body = handoff();
  const endpoint = "/api/v1/mcp/approved-executions";
  const valid = await request(app).post(endpoint).set(signedHeaders(body)).send(body);
  assert.equal(valid.status, 503);
  assert.equal(valid.body.title, "mcp_executor_not_ready");
  assert.equal((await request(app).post(endpoint).set("x-api-key", "foundation-test-key")
    .set("x-ingress-id", "foundation-ingress").send(body)).status, 401);
  assert.equal((await request(app).post(endpoint).set(signedHeaders(body)).set("x-api-key", "wrong").send(body)).status, 401);
  assert.equal((await request(app).post(endpoint).set(signedHeaders(body)).send({ ...body, approval: { ...body.approval, approverId: "other" } })).status, 401);
  assert.equal((await request(app).post(endpoint).set(signedHeaders(body, String(Date.now() - 6 * 60 * 1000))).send(body)).status, 401);
  assert.equal((await request(app).post(endpoint).set(signedHeaders(body, String(Date.now()), "wrong-secret")).send(body)).status, 401);
  const altered = { ...body, proposal: { ...body.proposal, input: { title: "Changed" } } };
  const mismatch = await request(app).post(endpoint).set(signedHeaders(altered)).send(altered);
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.title, "proposal_hash_mismatch");
  const badDomain = { ...body, proposal: { ...body.proposal, domain: "BOM" } };
  assert.equal((await request(app).post(endpoint).set(signedHeaders(badDomain)).send(badDomain)).status, 400);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM mcp_approved_execution").get() as { count: number }).count, 0);
});

test("execution handoff requires a dedicated strong secret", async () => {
  const { createApprovedExecutionsRouter } = await import("../src/api/mcp/approvedExecutions.routes");
  const { toProblem } = await import("../src/utils/errors");
  for (const config of [
    { navigatorMcpHandoffSecret: undefined, meshAssertionSecret: undefined, foundationMcpProposalSecret: undefined, mcpMeshAssertionSecret: undefined },
    { navigatorMcpHandoffSecret: "short", meshAssertionSecret: undefined, foundationMcpProposalSecret: undefined, mcpMeshAssertionSecret: undefined },
    { navigatorMcpHandoffSecret: secret, meshAssertionSecret: secret, foundationMcpProposalSecret: undefined, mcpMeshAssertionSecret: undefined },
    { navigatorMcpHandoffSecret: secret, meshAssertionSecret: undefined, foundationMcpProposalSecret: secret, mcpMeshAssertionSecret: undefined },
    { navigatorMcpHandoffSecret: secret, meshAssertionSecret: undefined, foundationMcpProposalSecret: undefined, mcpMeshAssertionSecret: secret }
  ]) {
    const local = express();
    local.use(express.json(), createApprovedExecutionsRouter(config));
    local.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const problem = toProblem(error);
      res.status(problem.status).json(problem.body);
    });
    const body = handoff();
    const response = await request(local).post("/").set(signedHeaders(body)).send(body);
    assert.equal(response.status, 503);
    assert.equal(response.body.title, "handoff_not_configured");
  }
});

test("execution journal commits domain event and idempotency record together", () => {
  const evidence = {
    approvalRequestId: randomUUID(), proposalHash: "a".repeat(64), handoffHash: "b".repeat(64),
    toolName: "h2r_create_position", requesterId: "requester", approverId: "approver"
  };
  let calls = 0;
  const execute = (): undefined => {
    calls++;
    createPosition({ title: "Journal test position", department: "Finance", authorityDomain: "H2R", authorityTier: 2 },
      { type: "user", id: evidence.requesterId });
    return undefined;
  };
  assert.deepEqual(journal.executeOnce(evidence, execute), { executed: true });
  assert.deepEqual(journal.executeOnce(evidence, execute), { executed: false });
  assert.equal(calls, 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM h2r_position WHERE title = ?").get("Journal test position") as { count: number }).count, 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM event WHERE event_type = 'position.created' AND actor LIKE ?")
    .get('%"id":"requester"%') as { count: number }).count, 1);
  assert.throws(() => journal.executeOnce({ ...evidence, handoffHash: "c".repeat(64) }, execute), /different execution evidence/);
  assert.throws(() => journal.executeOnce({ ...evidence, approverId: "other" }, execute), /different execution evidence/);
  assert.equal(calls, 1);
});

test("journal insertion failure rolls back the domain mutation and event", () => {
  const evidence = {
    approvalRequestId: randomUUID(), proposalHash: "a".repeat(64), handoffHash: "b".repeat(64),
    toolName: "h2r_create_position", requesterId: "requester", approverId: "approver"
  };
  db.exec(`CREATE TRIGGER fail_mcp_journal BEFORE INSERT ON mcp_approved_execution
    BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END`);
  try {
    assert.throws(() => journal.executeOnce(evidence, () => {
      createPosition({ title: "Rollback test position", department: "Finance", authorityDomain: "H2R", authorityTier: 2 },
        { type: "user", id: "rollback-requester" });
      return undefined;
    }), /journal unavailable/);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM h2r_position WHERE title = ?").get("Rollback test position") as { count: number }).count, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM event WHERE actor LIKE ?").get('%"id":"rollback-requester"%') as { count: number }).count, 0);
    assert.equal(db.prepare("SELECT approval_request_id FROM mcp_approved_execution WHERE approval_request_id = ?").get(evidence.approvalRequestId), undefined);
  } finally {
    db.exec("DROP TRIGGER fail_mcp_journal");
  }
});
