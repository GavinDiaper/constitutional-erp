import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import Database from "better-sqlite3";
import express from "express";
import { createMcpApprovalsRouter as createMeshRouter } from "../../mesh-gateway/src/api/mcpApprovals.routes";
import { loadConfig } from "../../mesh-gateway/src/config/env";
import { apiKeyAuth as meshApiKeyAuth } from "../../mesh-gateway/src/middleware/apiKeyAuth";
import { jwtActorContext } from "../../mesh-gateway/src/middleware/jwtActorContext";
import { toProblem as meshProblem } from "../../mesh-gateway/src/utils/errors";
import { createMcpApprovalsRouter as createNavigatorRouter } from "../src/api/mcpApprovals.routes";
import { AuthorityClient } from "../src/clients/authorityClient";
import { loadConfig as loadNavigatorConfig } from "../src/config/env";
import { McpApprovalStore } from "../src/domain/stores/mcpApprovalStore";
import { apiKeyAuth } from "../src/middleware/apiKeyAuth";
import { toProblem as navigatorProblem } from "../src/utils/errors";

const secret = "test-mesh-assertion-secret-32-characters";
const proposalSecret = "test-foundation-proposal-secret-32-characters";
const jwtSecret = "test-jwt-signing-secret";
const navigatorKey = "test-navigator-api-key";
const meshKey = "test-mesh-api-key";
const db = new Database(":memory:");
db.pragma("foreign_keys = ON");
let eligible = ["EMP-1"];
let authorityFailure = false;
let readDecision: unknown = { allowed: true, effectiveTier: 2, requiredTier: 1, reasons: [] };
let eligibilityByPolicy: Record<string, string[]> | undefined;
let store: McpApprovalStore;
let navigatorApp: express.Express;
let meshApp: express.Express;
let server: ReturnType<express.Express["listen"]>;
let meshServer: ReturnType<express.Express["listen"]>;
let authorityServer: ReturnType<express.Express["listen"]>;
let navigatorUrl: string;
let meshUrl: string;

async function post(baseUrl: string, route: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: baseUrl === meshUrl ? { "x-api-key": meshKey, ...headers } : headers
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function get(baseUrl: string, route: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    headers: baseUrl === meshUrl ? { "x-api-key": meshKey, ...headers } : headers
  });
  return { status: response.status, body: await response.json() as Record<string, unknown>, headers: response.headers };
}

function token(employeeId: string, alg = "HS256"): string {
  const config = loadConfig();
  const header = Buffer.from(JSON.stringify({ alg, typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: config.jwtIssuer,
    aud: config.jwtAudience,
    exp: Math.floor(Date.now() / 1000) + 60,
    identity_id: "identity-1",
    h2r_employee_id: employeeId
  })).toString("base64url");
  const signature = createHmac("sha256", jwtSecret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function proposal(key: string) {
  return store.create({
    proposal: {
      toolName: "p2p_approve_requisition", input: { requisitionId: "REQ-1" }, requesterId: "EMP-REQUESTER",
      domain: "P2P", entityType: "Requisition", entityId: "REQ-1", riskLevel: "Medium" as const,
      contractVersion: "1", context: { amount: 100 }, decisionSnapshot: { mode: "REQUEST_APPROVAL" }
    },
    idempotencyKey: key,
    requiredTier: 2,
    reasons: ["Approval required"],
    approvers: ["EMP-1"]
  }).approvalRequestId;
}

function assertion(id: string, decision: string, actorId: string, timestamp: string) {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["navigator-mcp-approval-v1", timestamp, actorId, id, decision]))
    .digest("hex");
}

function creationBody(key: string) {
  return {
    proposal: {
      toolName: "p2p_approve_requisition", input: { requisitionId: "REQ-1" }, requesterId: "EMP-REQUESTER",
      domain: "P2P", entityType: "Requisition", entityId: "REQ-1", riskLevel: "Medium" as const,
      contractVersion: "1", context: { amount: 100 }, decisionSnapshot: { mode: "REQUEST_APPROVAL" }
    },
    idempotencyKey: key, requiredTier: 2, reasons: ["Approval required"]
  };
}

function proposalHeaders(body: unknown, timestamp = String(Date.now()), signingSecret = proposalSecret) {
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return {
    "content-type": "application/json",
    "x-api-key": navigatorKey,
    "x-foundation-assertion-time": timestamp,
    "x-foundation-assertion-signature": createHmac("sha256", signingSecret)
      .update(JSON.stringify(["navigator-mcp-proposal-v1", timestamp, hash])).digest("hex")
  };
}

async function createProposal(body: unknown, headers = proposalHeaders(body)) {
  const response = await fetch(`${navigatorUrl}/api/v1/mcp-approvals`, {
    method: "POST", headers, body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

before(async () => {
  const migrationDir = path.join(__dirname, "../src/db/migrations");
  for (const file of ["001_init.sql", "002_navigator_approval_requests.sql", "004_mcp_approvals.sql", "005_mcp_approval_delivery.sql"]) {
    db.exec(fs.readFileSync(path.join(migrationDir, file), "utf8"));
  }
  store = new McpApprovalStore(db);
  const authorityApp = express();
  authorityApp.use(express.json());
  authorityApp.post("/authority/check", (req, res) => {
    assert.equal(req.header("x-api-key"), "test-authority-key");
    assert.deepEqual(req.body, {
      actorId: "EMP-REQUESTER", action: "read", domain: "P2P",
      context: { requesterId: "EMP-REQUESTER", resourceType: "requisition" }
    });
    if (authorityFailure) return res.status(503).json({ detail: "Authority unavailable" });
    return res.json(readDecision);
  });
  authorityApp.get("/authority/eligible-approvers", (req, res) => {
    assert.equal(req.header("x-api-key"), "test-authority-key");
    if (!eligibilityByPolicy) {
      assert.equal(req.query.domain, "P2P");
      assert.equal(req.query.tier, "2");
    }
    if (authorityFailure) {
      res.status(503).json({ detail: "Authority unavailable" });
      return;
    }
    const policy = `${String(req.query.domain)}:${String(req.query.tier)}`;
    res.json({ approvers: eligibilityByPolicy ? (eligibilityByPolicy[policy] ?? []) : eligible });
  });
  await new Promise<void>((resolve) => {
    authorityServer = authorityApp.listen(0, "127.0.0.1", resolve);
  });
  process.env.LLM_PROVIDER = "deterministic";
  const authorityClient = new AuthorityClient({
    ...loadNavigatorConfig(),
    authorityEngineUrl: `http://127.0.0.1:${(authorityServer.address() as AddressInfo).port}`,
    authorityEngineApiKey: "test-authority-key"
  });
  navigatorApp = express();
  navigatorApp.use(express.json());
  navigatorApp.use("/api/v1/mcp-approvals", apiKeyAuth(navigatorKey), createNavigatorRouter({
    secret,
    proposalSecret,
    store,
    authorityClient
  }));
  navigatorApp.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = navigatorProblem(err);
    res.status(problem.status).json(problem.body);
  });
  await new Promise<void>((resolve) => {
    server = navigatorApp.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  navigatorUrl = `http://127.0.0.1:${port}`;
  const config = {
    ...loadConfig(),
    apiKey: meshKey,
    requireJwt: false,
    jwtSigningSecret: jwtSecret,
    meshAssertionSecret: secret,
    navigatorApiKey: navigatorKey,
    navigatorUrl
  };
  meshApp = express();
  meshApp.use(express.json(), jwtActorContext(config));
  meshApp.use("/mesh/mcp-approvals", meshApiKeyAuth(config.apiKey), createMeshRouter(config));
  meshApp.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = meshProblem(err);
    res.status(problem.status).json(problem.body);
  });
  await new Promise<void>((resolve) => {
    meshServer = meshApp.listen(0, "127.0.0.1", resolve);
  });
  meshUrl = `http://127.0.0.1:${(meshServer.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => meshServer.close((error) => error ? reject(error) : resolve()));
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await new Promise<void>((resolve, reject) => authorityServer.close((error) => error ? reject(error) : resolve()));
  db.close();
});

test("Foundation proposal creation binds exact content and assigns Authority approvers", async () => {
  eligible = ["EMP-1"];
  const body = creationBody("signed-proposal");
  const created = await createProposal(body);
  assert.equal(created.status, 201);
  assert.equal(created.body.created, true);
  const id = created.body.approvalRequestId;
  assert.equal(typeof id, "string");
  const saved = db.prepare("SELECT proposal_json FROM navigator_mcp_approval WHERE approval_request_id = ?").get(id) as { proposal_json: string };
  assert.deepEqual(JSON.parse(saved.proposal_json), body.proposal);
  assert.deepEqual(db.prepare("SELECT approver_id FROM navigator_mcp_approval_assignment WHERE approval_request_id = ?").all(id),
    [{ approver_id: "EMP-1" }]);
  authorityFailure = true;
  try {
    const retry = await createProposal(body);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.approvalRequestId, id);
    assert.equal(retry.body.created, false);
    const conflict = await createProposal({ ...body, proposal: { ...body.proposal, input: { requisitionId: "REQ-2" } } });
    assert.equal(conflict.status, 409);
  } finally {
    authorityFailure = false;
  }
});

test("proposal creation rejects unsigned, tampered, stale and unsupported requests", async () => {
  const body = creationBody("invalid-signed-proposal");
  assert.equal((await createProposal(body, { "content-type": "application/json", "x-api-key": navigatorKey })).status, 401);
  assert.equal((await createProposal(body, { ...proposalHeaders(body), "x-api-key": "wrong" })).status, 401);
  assert.equal((await createProposal({ ...body, requiredTier: 1 }, proposalHeaders(body))).status, 401);
  assert.equal((await createProposal(body, proposalHeaders(body, String(Date.now() - 6 * 60 * 1000)))).status, 401);
  assert.equal((await createProposal(body, proposalHeaders(body, String(Date.now()), secret))).status, 401);
  const unsupported = { ...body, proposal: { ...body.proposal, domain: "BOM" } };
  assert.equal((await createProposal(unsupported)).status, 400);
  assert.equal(db.prepare("SELECT approval_request_id FROM navigator_mcp_approval WHERE idempotency_key = ?").get(body.idempotencyKey), undefined);
});

test("proposal creation fails closed when Authority is unavailable or has no approvers", async () => {
  const body = creationBody("no-authority");
  authorityFailure = true;
  try {
    assert.equal((await createProposal(body)).status, 503);
  } finally {
    authorityFailure = false;
  }
  eligible = [];
  try {
    assert.equal((await createProposal(body)).status, 409);
    assert.equal(db.prepare("SELECT approval_request_id FROM navigator_mcp_approval WHERE idempotency_key = ?").get(body.idempotencyKey), undefined);
  } finally {
    eligible = ["EMP-1"];
  }
});

test("proposal creation requires a sufficiently long secret distinct from Mesh", async () => {
  for (const configuredSecret of [undefined, "too-short", secret]) {
    const app = express();
    app.use(express.json());
    app.use("/api/v1/mcp-approvals", createNavigatorRouter({
      secret, proposalSecret: configuredSecret, store,
      authorityClient: { getEligibleApprovers: async () => ["EMP-1"], canReadMcpApproval: async () => true }
    }));
    app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const problem = navigatorProblem(err);
      res.status(problem.status).json(problem.body);
    });
    const localServer = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => localServer.once("listening", resolve));
    try {
      const body = creationBody("unconfigured-proposal");
      const response = await fetch(`http://127.0.0.1:${(localServer.address() as AddressInfo).port}/api/v1/mcp-approvals`, {
        method: "POST", headers: proposalHeaders(body), body: JSON.stringify(body)
      });
      assert.equal(response.status, 503);
    } finally {
      await new Promise<void>((resolve, reject) => localServer.close((error) => error ? reject(error) : resolve()));
    }
  }
});

test("Mesh requires verified JWT identity even when legacy JWT enforcement is optional", async () => {
  const id = proposal("authentication");
  assert.equal((await fetch(`${meshUrl}/mesh/mcp-approvals/${id}/approve`, {
    method: "POST", headers: { Authorization: `Bearer ${token("EMP-1")}` }
  })).status, 401);
  assert.equal((await post(meshUrl, `/mesh/mcp-approvals/${id}/approve`, { "x-actor-id": "EMP-1" })).status, 401);
  assert.equal((await post(meshUrl, `/mesh/mcp-approvals/${id}/approve`, { Authorization: `Bearer ${token("EMP-1", "none")}` })).status, 401);
  assert.equal((db.prepare("SELECT status FROM navigator_approval_request WHERE approval_request_id = ?").get(id) as { status: string }).status, "PENDING");
});

test("Mesh forwards only the verified identity and Navigator checks current eligibility", async () => {
  const id = proposal("approval");
  eligible = [];
  assert.equal((await post(meshUrl, `/mesh/mcp-approvals/${id}/approve`, {
    Authorization: `Bearer ${token("EMP-1")}`, "x-actor-id": "EMP-2"
  })).status, 403);
  eligible = ["EMP-1"];
  const response = await post(meshUrl, `/mesh/mcp-approvals/${id}/approve`, {
    Authorization: `Bearer ${token("EMP-1")}`, "x-actor-id": "EMP-2"
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.status, "APPROVED");
  assert.deepEqual(db.prepare("SELECT status, resolved_by FROM navigator_approval_request WHERE approval_request_id = ?").get(id),
    { status: "APPROVED", resolved_by: "EMP-1" });
  assert.equal((await post(meshUrl, `/mesh/mcp-approvals/${id}/approve`, {
    Authorization: `Bearer ${token("EMP-1")}`
  })).status, 409);
});

test("Navigator rejects missing, stale, and action-swapped assertions", async () => {
  const id = proposal("assertion");
  const timestamp = String(Date.now());
  const signature = assertion(id, "approve", "EMP-1", timestamp);
  assert.equal((await post(navigatorUrl, `/api/v1/mcp-approvals/${id}/approve`, { "x-api-key": navigatorKey })).status, 401);
  assert.equal((await post(navigatorUrl, `/api/v1/mcp-approvals/${id}/reject`, {
    "x-api-key": navigatorKey, "x-mesh-actor-id": "EMP-1", "x-mesh-assertion-time": timestamp, "x-mesh-assertion-signature": signature
  })).status, 401);
  assert.equal((await post(navigatorUrl, `/api/v1/mcp-approvals/${id}/approve`, {
    "x-api-key": navigatorKey, "x-mesh-actor-id": "EMP-2", "x-mesh-assertion-time": timestamp, "x-mesh-assertion-signature": signature
  })).status, 401);
  const old = String(Date.now() - 6 * 60 * 1000);
  assert.equal((await post(navigatorUrl, `/api/v1/mcp-approvals/${id}/approve`, {
    "x-api-key": navigatorKey, "x-mesh-actor-id": "EMP-1", "x-mesh-assertion-time": old,
    "x-mesh-assertion-signature": assertion(id, "approve", "EMP-1", old)
  })).status, 401);
});

test("unassigned and unavailable-authority decisions do not resolve a proposal", async () => {
  const id = proposal("unavailable");
  eligible = ["EMP-2"];
  assert.equal((await post(meshUrl, `/mesh/mcp-approvals/${id}/reject`, {
    Authorization: `Bearer ${token("EMP-2")}`
  })).status, 403);
  authorityFailure = true;
  assert.equal((await post(meshUrl, `/mesh/mcp-approvals/${id}/approve`, {
    Authorization: `Bearer ${token("EMP-1")}`
  })).status, 503);
  authorityFailure = false;
  eligible = ["EMP-1"];
  assert.equal((db.prepare("SELECT status FROM navigator_approval_request WHERE approval_request_id = ?").get(id) as { status: string }).status, "PENDING");
});

test("an eligible assigned actor can reject without scheduling execution", async () => {
  const id = proposal("reject");
  eligible = ["EMP-1"];
  const response = await post(meshUrl, `/mesh/mcp-approvals/${id}/reject`, { Authorization: `Bearer ${token("EMP-1")}` });
  assert.equal(response.status, 200);
  assert.equal(response.body.status, "REJECTED");
  assert.equal(db.prepare("SELECT approval_request_id FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?").get(id), undefined);
});

test("MCP inbox exposes only assigned, currently eligible pending proposals with stable pagination", async () => {
  const ids = ["inbox-1", "inbox-2", "inbox-3"].map((key) =>
    store.create({ ...creationBody(key), approvers: ["EMP-INBOX"] }).approvalRequestId);
  const credential = { Authorization: `Bearer ${token("EMP-INBOX")}`, "x-actor-id": "EMP-OTHER" };
  eligible = ["EMP-INBOX", "EMP-OTHER"];
  try {
    const first = await get(meshUrl, "/mesh/mcp-approvals?limit=1", credential);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.headers.get("cache-control"), "no-store");
    const firstRows = first.body.approvals as Array<Record<string, unknown>>;
    assert.equal(firstRows.length, 1);
    assert.ok(ids.includes(firstRows[0].approvalRequestId as string));
    assert.equal(firstRows[0].requesterId, "EMP-REQUESTER");
    assert.equal(firstRows[0].input, undefined);
    assert.equal(firstRows[0].context, undefined);
    const cursor = first.body.nextCursor as string;
    assert.ok(cursor);
    const second = await get(meshUrl, `/mesh/mcp-approvals?limit=1&cursor=${cursor}`, credential);
    assert.equal(second.status, 200);
    const secondRows = second.body.approvals as Array<Record<string, unknown>>;
    assert.equal(secondRows.length, 1);
    assert.notEqual(secondRows[0].approvalRequestId, firstRows[0].approvalRequestId);
    const third = await get(meshUrl, `/mesh/mcp-approvals?limit=1&cursor=${second.body.nextCursor as string}`, credential);
    assert.equal(third.status, 200);
    const thirdRows = third.body.approvals as Array<Record<string, unknown>>;
    assert.deepEqual(new Set([...firstRows, ...secondRows, ...thirdRows].map((row) => row.approvalRequestId)), new Set(ids));
    assert.equal(third.body.nextCursor, null);
    const detail = await get(meshUrl, `/mesh/mcp-approvals/${ids[0]}`, credential);
    assert.equal(detail.status, 200);
    assert.equal(detail.headers.get("cache-control"), "no-store");
    assert.deepEqual(detail.body.proposal, creationBody("unused").proposal);
    assert.deepEqual(detail.body.reasons, ["Approval required"]);
    assert.equal(detail.body.status, "PENDING");
    const unassigned = { Authorization: `Bearer ${token("EMP-OTHER")}` };
    assert.deepEqual((await get(meshUrl, "/mesh/mcp-approvals", unassigned)).body.approvals, []);
    assert.equal((await get(meshUrl, `/mesh/mcp-approvals/${ids[0]}`, unassigned)).status, 404);
    assert.equal((await get(meshUrl, "/mesh/mcp-approvals", { "x-actor-id": "EMP-INBOX" })).status, 401);
    assert.equal((await get(meshUrl, "/mesh/mcp-approvals?limit=101", credential)).status, 400);
    assert.equal((await get(meshUrl, "/mesh/mcp-approvals?limit=1&cursor=bad", credential)).status, 400);
    eligible = ["EMP-OTHER"];
    assert.deepEqual((await get(meshUrl, "/mesh/mcp-approvals", credential)).body.approvals, []);
    assert.equal((await get(meshUrl, `/mesh/mcp-approvals/${ids[0]}`, credential)).status, 404);
    eligible = ["EMP-INBOX"];
    authorityFailure = true;
    assert.equal((await get(meshUrl, "/mesh/mcp-approvals", credential)).status, 503);
    assert.equal((await get(meshUrl, `/mesh/mcp-approvals/${ids[0]}`, credential)).status, 503);
    authorityFailure = false;
    assert.equal((await post(meshUrl, `/mesh/mcp-approvals/${ids[0]}/reject`, credential)).status, 200);
    assert.equal((await get(meshUrl, `/mesh/mcp-approvals/${ids[0]}`, credential)).status, 404);
    const remaining = await get(meshUrl, "/mesh/mcp-approvals", credential);
    assert.equal((remaining.body.approvals as unknown[]).length, 2);
  } finally {
    eligible = ["EMP-1"];
    authorityFailure = false;
  }
});

test("Navigator inbox requires read-specific assertions bound to actor, target and query", async () => {
  const id = store.create({ ...creationBody("inbox-signed"), approvers: ["EMP-READ"] }).approvalRequestId;
  eligible = ["EMP-READ"];
  const timestamp = String(Date.now());
  const sign = (time: string, actor: string, target: unknown[]) => createHmac("sha256", secret)
    .update(JSON.stringify(["navigator-mcp-approval-read-v1", time, actor, ...target])).digest("hex");
  const headers = {
    "x-api-key": navigatorKey, "x-mesh-actor-id": "EMP-READ", "x-mesh-assertion-time": timestamp,
    "x-mesh-assertion-signature": sign(timestamp, "EMP-READ", ["list", 1, null])
  };
  try {
    assert.equal((await get(navigatorUrl, "/api/v1/mcp-approvals", { "x-api-key": navigatorKey })).status, 401);
    assert.equal((await get(navigatorUrl, "/api/v1/mcp-approvals?limit=1", headers)).status, 200);
    assert.equal((await get(navigatorUrl, "/api/v1/mcp-approvals?limit=2", headers)).status, 401);
    assert.equal((await get(navigatorUrl, `/api/v1/mcp-approvals/${id}`, headers)).status, 401);
    assert.equal((await get(navigatorUrl, "/api/v1/mcp-approvals?limit=1", { ...headers, "x-mesh-actor-id": "EMP-OTHER" })).status, 401);
    const old = String(Date.now() - 6 * 60 * 1000);
    assert.equal((await get(navigatorUrl, "/api/v1/mcp-approvals?limit=1", {
      ...headers, "x-mesh-assertion-time": old, "x-mesh-assertion-signature": sign(old, "EMP-READ", ["list", 1, null])
    })).status, 401);
    assert.equal((await post(navigatorUrl, `/api/v1/mcp-approvals/${id}/approve`, headers)).status, 401);
  } finally {
    eligible = ["EMP-1"];
  }
});

test("inbox filters mixed policies before pagination and rejects corrupt proposals", async () => {
  const first = creationBody("mixed-p2p");
  const second = creationBody("mixed-h2r");
  const p2p = store.create({ ...first, approvers: ["EMP-MIXED"] }).approvalRequestId;
  const h2r = store.create({
    ...second, requiredTier: 3, proposal: { ...second.proposal, domain: "H2R" }, approvers: ["EMP-MIXED"]
  }).approvalRequestId;
  const credential = { Authorization: `Bearer ${token("EMP-MIXED")}` };
  eligibilityByPolicy = { "P2P:2": ["EMP-MIXED"], "H2R:3": [] };
  try {
    const list = await get(meshUrl, "/mesh/mcp-approvals?limit=1", credential);
    assert.equal(list.status, 200);
    assert.deepEqual((list.body.approvals as Array<{ approvalRequestId: string }>).map((row) => row.approvalRequestId), [p2p]);
    assert.equal(list.body.nextCursor, null);
    assert.equal((await get(meshUrl, `/mesh/mcp-approvals/${h2r}`, credential)).status, 404);
    eligibilityByPolicy["H2R:3"] = ["EMP-MIXED"];
    assert.equal((await get(meshUrl, `/mesh/mcp-approvals/${h2r}`, credential)).status, 200);
    const row = db.prepare("SELECT proposal_json FROM navigator_mcp_approval WHERE approval_request_id = ?")
      .get(p2p) as { proposal_json: string };
    db.prepare("UPDATE navigator_mcp_approval SET proposal_json = ? WHERE approval_request_id = ?")
      .run('{"input":{"changed":true}}', p2p);
    try {
      assert.equal((await get(meshUrl, `/mesh/mcp-approvals/${p2p}`, credential)).status, 500);
      assert.equal((await get(meshUrl, "/mesh/mcp-approvals?limit=100", credential)).status, 500);
    } finally {
      db.prepare("UPDATE navigator_mcp_approval SET proposal_json = ? WHERE approval_request_id = ?").run(row.proposal_json, p2p);
    }
  } finally {
    eligibilityByPolicy = undefined;
  }
});

test("inbox rechecks assignment after the Authority lookup", async () => {
  const detailId = store.create({ ...creationBody("race-detail"), approvers: ["EMP-RACE"] }).approvalRequestId;
  const listId = store.create({ ...creationBody("race-list"), approvers: ["EMP-RACE"] }).approvalRequestId;
  let removeId = detailId;
  const local = express();
  local.use("/api/v1/mcp-approvals", createNavigatorRouter({
    secret, proposalSecret, store,
    authorityClient: {
      canReadMcpApproval: async () => true,
      async getEligibleApprovers() {
        db.prepare("DELETE FROM navigator_mcp_approval_assignment WHERE approval_request_id = ? AND approver_id = ?")
          .run(removeId, "EMP-RACE");
        return ["EMP-RACE"];
      }
    }
  }));
  local.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = navigatorProblem(err);
    res.status(problem.status).json(problem.body);
  });
  const localServer = local.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => localServer.once("listening", resolve));
  const url = `http://127.0.0.1:${(localServer.address() as AddressInfo).port}`;
  const signed = (target: unknown[]) => {
    const timestamp = String(Date.now());
    return {
      "x-mesh-actor-id": "EMP-RACE", "x-mesh-assertion-time": timestamp,
      "x-mesh-assertion-signature": createHmac("sha256", secret)
        .update(JSON.stringify(["navigator-mcp-approval-read-v1", timestamp, "EMP-RACE", ...target])).digest("hex")
    };
  };
  try {
    assert.equal((await get(url, `/api/v1/mcp-approvals/${detailId}`, signed(["detail", detailId]))).status, 404);
    removeId = listId;
    const list = await get(url, "/api/v1/mcp-approvals?limit=10", signed(["list", 10, null]));
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.approvals, []);
  } finally {
    await new Promise<void>((resolve, reject) => localServer.close((error) => error ? reject(error) : resolve()));
  }
});

test("Mesh rejects a success-shaped but invalid Navigator response", async () => {
  const fakeNavigator = express();
  fakeNavigator.post("/api/v1/mcp-approvals/:id/:decision", (_req, res) => res.json({}));
  fakeNavigator.get("/api/v1/mcp-approvals", (_req, res) => res.json({ approvals: [{}], nextCursor: null }));
  fakeNavigator.get("/api/v1/mcp-approvals/:id", (_req, res) => res.json({ status: "PENDING" }));
  fakeNavigator.get("/api/v1/mcp-approvals/:id/status", (req, res) => res.json({
    approvalRequestId: req.params.id, status: "APPROVED", executionStatus: "CONFIRMED",
    deliveryAttempts: 0, createdAt: new Date().toISOString(), resolvedAt: new Date().toISOString()
  }));
  const fakeServer = fakeNavigator.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => fakeServer.once("listening", resolve));
  const config = {
    ...loadConfig(),
    jwtSigningSecret: jwtSecret,
    meshAssertionSecret: secret,
    navigatorUrl: `http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}`
  };
  const gateway = express();
  gateway.use(jwtActorContext(config));
  gateway.use("/mesh/mcp-approvals", createMeshRouter(config));
  gateway.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = meshProblem(err);
    res.status(problem.status).json(problem.body);
  });
  const gatewayServer = gateway.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => gatewayServer.once("listening", resolve));
  try {
    const id = proposal("invalid-response");
    const response = await post(`http://127.0.0.1:${(gatewayServer.address() as AddressInfo).port}`,
      `/mesh/mcp-approvals/${id}/approve`, { Authorization: `Bearer ${token("EMP-1")}` });
    assert.equal(response.status, 502);
    const url = `http://127.0.0.1:${(gatewayServer.address() as AddressInfo).port}`;
    assert.equal((await get(url, "/mesh/mcp-approvals", { Authorization: `Bearer ${token("EMP-1")}` })).status, 502);
    assert.equal((await get(url, `/mesh/mcp-approvals/${id}`, { Authorization: `Bearer ${token("EMP-1")}` })).status, 502);
    assert.equal((await get(url, `/mesh/mcp-approvals/${id}/status`, { Authorization: `Bearer ${token("EMP-REQUESTER")}` })).status, 502);
  } finally {
    await new Promise<void>((resolve, reject) => gatewayServer.close((error) => error ? reject(error) : resolve()));
    await new Promise<void>((resolve, reject) => fakeServer.close((error) => error ? reject(error) : resolve()));
  }
});

test("requester status separates approval, retry and confirmed delivery without exposing errors", async () => {
  const id = proposal("requester-status");
  const credential = { Authorization: `Bearer ${token("EMP-REQUESTER")}`, "x-actor-id": "EMP-1" };
  const route = `/mesh/mcp-approvals/${id}/status`;
  const status = async () => get(meshUrl, route, credential);
  let response = await status();
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.body.status, "PENDING");
  assert.equal(response.body.executionStatus, "NOT_SCHEDULED");
  assert.equal(response.body.deliveryAttempts, null);
  assert.equal((await get(meshUrl, route, { Authorization: `Bearer ${token("EMP-1")}` })).status, 404);
  assert.equal((await get(meshUrl, route, { "x-actor-id": "EMP-REQUESTER" })).status, 401);
  assert.equal((await get(meshUrl, `${route}?extra=1`, credential)).status, 400);
  assert.equal((await get(meshUrl, "/mesh/mcp-approvals/00000000-0000-4000-8000-000000000000/status", credential)).status, 404);

  store.resolve({ approvalRequestId: id, approverId: "EMP-1", currentlyEligibleApprovers: ["EMP-1"], decision: "APPROVED" });
  response = await status();
  assert.equal(response.body.status, "APPROVED");
  assert.equal(response.body.executionStatus, "PENDING");
  assert.equal(response.body.deliveryAttempts, 0);
  db.prepare("UPDATE navigator_mcp_approval_outbox SET attempt_count = 1, last_error = ? WHERE approval_request_id = ?")
    .run("sensitive internal error", id);
  response = await status();
  assert.equal(response.body.executionStatus, "RETRYING");
  assert.equal(response.body.deliveryAttempts, 1);
  assert.equal(JSON.stringify(response.body).includes("sensitive"), false);
  db.prepare("UPDATE navigator_mcp_approval_outbox SET attempt_count = 2, last_error = NULL, delivered_at = ? WHERE approval_request_id = ?")
    .run(new Date().toISOString(), id);
  response = await status();
  assert.equal(response.body.executionStatus, "CONFIRMED");
  assert.equal(response.body.deliveryAttempts, 2);

  const rejected = proposal("requester-rejected");
  store.resolve({ approvalRequestId: rejected, approverId: "EMP-1", currentlyEligibleApprovers: ["EMP-1"], decision: "REJECTED" });
  const rejection = await get(meshUrl, `/mesh/mcp-approvals/${rejected}/status`, credential);
  assert.equal(rejection.body.status, "REJECTED");
  assert.equal(rejection.body.executionStatus, "NOT_SCHEDULED");
  db.prepare("DELETE FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?").run(id);
  assert.equal((await status()).status, 500);
});

test("requester status fails closed on Authority decisions and request-bound assertions", async () => {
  const id = proposal("requester-authority");
  const route = `/mesh/mcp-approvals/${id}/status`;
  const credential = { Authorization: `Bearer ${token("EMP-REQUESTER")}` };
  try {
    for (const decision of [
      { allowed: false, effectiveTier: 2, requiredTier: 1, reasons: [] },
      { allowed: true, effectiveTier: 0, requiredTier: 0, reasons: [] },
      { allowed: true, effectiveTier: 1, requiredTier: 2, reasons: [] }
    ]) {
      readDecision = decision;
      assert.equal((await get(meshUrl, route, credential)).status, 403);
    }
    readDecision = { allowed: true };
    assert.equal((await get(meshUrl, route, credential)).status, 502);
    readDecision = { allowed: true, effectiveTier: 2, requiredTier: 1 };
    assert.equal((await get(meshUrl, route, credential)).status, 502);
    authorityFailure = true;
    assert.equal((await get(meshUrl, route, credential)).status, 503);
  } finally {
    authorityFailure = false;
    readDecision = { allowed: true, effectiveTier: 2, requiredTier: 1, reasons: [] };
  }
  const timestamp = String(Date.now());
  const signed = (time: string, target: unknown[]) => ({
    "x-api-key": navigatorKey, "x-mesh-actor-id": "EMP-REQUESTER", "x-mesh-assertion-time": time,
    "x-mesh-assertion-signature": createHmac("sha256", secret)
      .update(JSON.stringify(["navigator-mcp-approval-read-v1", time, "EMP-REQUESTER", ...target])).digest("hex")
  });
  const navRoute = `/api/v1/mcp-approvals/${id}/status`;
  assert.equal((await get(navigatorUrl, navRoute, { "x-api-key": navigatorKey })).status, 401);
  assert.equal((await get(navigatorUrl, navRoute, signed(timestamp, ["detail", id]))).status, 401);
  assert.equal((await get(navigatorUrl, navRoute, signed(timestamp, ["status", "00000000-0000-4000-8000-000000000000"]))).status, 401);
  assert.equal((await get(navigatorUrl, navRoute, {
    ...signed(timestamp, ["status", id]), "x-mesh-actor-id": "EMP-1"
  })).status, 401);
  const old = String(Date.now() - 6 * 60 * 1000);
  assert.equal((await get(navigatorUrl, navRoute, signed(old, ["status", id]))).status, 401);
  assert.equal((await get(navigatorUrl, navRoute, signed(timestamp, ["status", id]))).status, 200);
});
