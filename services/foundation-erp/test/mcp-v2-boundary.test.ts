import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import express from "express";
import request from "supertest";
import type Database from "better-sqlite3";
import type { AppConfig as MeshConfig } from "../../mesh-gateway/src/config/env";

const secret = "test-dedicated-mcp-mesh-secret-32-characters";
const jwtSecret = "test-jwt-secret-for-mcp-v2";
const meshKey = "mesh-test-key";
const foundationKey = "foundation-test-key";
const proposalSecret = "test-dedicated-foundation-proposal-secret-32-characters";
const handoffSecret = "test-dedicated-navigator-handoff-secret-32-characters";
const approvalSecret = "test-dedicated-mesh-approval-secret-32-characters";
process.env.NODE_ENV = "test";
process.env.DATABASE_PATH = ":memory:";
process.env.API_KEY = foundationKey;
process.env.INGRESS_ID_HEADER = "x-ingress-id";
process.env.INGRESS_ID_VALUE = "foundation-ingress";
process.env.INTERNAL_ALLOWLIST = "127.0.0.1,::1";
process.env.MCP_MESH_ASSERTION_SECRET = secret;
delete process.env.MESH_ASSERTION_SECRET;
process.env.FOUNDATION_MCP_PROPOSAL_SECRET = proposalSecret;
process.env.NAVIGATOR_MCP_HANDOFF_SECRET = handoffSecret;
process.env.NAVIGATOR_API_KEY = "navigator-test-key";

let foundationApp: express.Express;
let meshApp: express.Express;
let meshConfig: MeshConfig;
let db: Database.Database;
let foundationServer: ReturnType<express.Express["listen"]>;
let authorityServer: ReturnType<express.Express["listen"]>;
let navigatorServer: ReturnType<express.Express["listen"]>;
let navigatorDb: Database.Database;
let eligibleApprovers = ["EMP-APPROVER"];
let eligibilityFailure = false;
let graphMode: "normal" | "stale" | "missing" | "malformed" | "bad-link" | "error" | "changed" = "normal";
let loseProposalResponse = false;
let mode: "allow" | "tier0" | "denied" | "error" | "malformed" | "contradictory" | "redirect" = "allow";
let readMode: typeof mode = "allow";
let deniedReadResource: string | null = null;
let governanceMode: "allow" | "approval" | "escalation" | "deny" | "error" | "malformed" | "invalid" | "skipped" | "changed" | "highRisk" | "redirect" = "allow";
let policyRedirectsFollowed = 0;
let checked: Array<Record<string, unknown>> = [];
let governanceChecked: Array<Record<string, unknown>> = [];
let changeRequisitionDuringPolicy: string | null = null;
let assignmentId: string;
let employeeId: string;
let positionId: string;
let legalEntityId: string;

function token(employeeId: string, signingSecret = jwtSecret): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: meshConfig.jwtIssuer, aud: meshConfig.jwtAudience, exp: Math.floor(Date.now() / 1000) + 60,
    identity_id: "identity-1", h2r_employee_id: employeeId
  })).toString("base64url");
  return `${header}.${payload}.${createHmac("sha256", signingSecret).update(`${header}.${payload}`).digest("base64url")}`;
}

function headers(body: unknown, actorId = "EMP-1", timestamp = String(Date.now()), signingSecret = secret) {
  const bodyHash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return {
    "x-api-key": foundationKey, "x-ingress-id": "foundation-ingress", "x-mcp-actor-id": actorId,
    "x-mcp-assertion-time": timestamp,
    "x-mcp-assertion-signature": createHmac("sha256", signingSecret)
      .update(JSON.stringify(["foundation-mcp-invoke-v1", timestamp, actorId, bodyHash])).digest("hex")
  };
}

before(async () => {
  const authority = express();
  authority.use(express.json());
  authority.post("/authority/check", (req, res) => {
    assert.equal(req.header("x-api-key"), "authority-test-key");
    checked.push(req.body as Record<string, unknown>);
    if (req.body.action === "read" && req.body.context?.resourceType === deniedReadResource) {
      return res.json({ allowed: false, effectiveTier: 2, requiredTier: 1, reasons: ["Read denied"] });
    }
    const decisionMode = req.body.action === "read" ? readMode : mode;
    if (decisionMode === "redirect") return res.redirect(307, "/policy-redirect-target");
    if (decisionMode === "error") return res.status(503).json({ detail: "unavailable" });
    if (decisionMode === "malformed") return res.json({ allowed: true });
    if (decisionMode === "contradictory") return res.json({ allowed: true, effectiveTier: 1, requiredTier: 4, reasons: [] });
    const requiredTier = req.body.action === "activate" ? 2 : 0;
    return res.json({
      allowed: decisionMode !== "denied", effectiveTier: decisionMode === "tier0" ? 0 : 2,
      requiredTier, reasons: ["Authority evaluated"]
    });
  });
  authority.post("/governance/evaluate", (req, res) => {
    assert.equal(req.header("x-api-key"), "governance-test-key");
    governanceChecked.push(req.body as Record<string, unknown>);
    if (governanceMode === "redirect") return res.redirect(307, "/policy-redirect-target");
    if (changeRequisitionDuringPolicy && req.body.action === "p2p_requisition_approved") {
      db.prepare("UPDATE p2p_requisition SET total_amount = total_amount + 1 WHERE requisition_id = ?").run(changeRequisitionDuringPolicy);
    }
    if (governanceMode === "error") return res.status(503).json({ detail: "unavailable" });
    if (governanceMode === "malformed") return res.json({ allowed: true });
    if (governanceMode === "changed") {
      db.prepare("UPDATE h2r_assignment SET department = ? WHERE assignment_id = ?").run("Changed", assignmentId);
    }
    return res.json({
      allowed: governanceMode === "allow" || governanceMode === "skipped" || governanceMode === "changed" || governanceMode === "invalid" || governanceMode === "highRisk",
      requiresApproval: governanceMode === "approval" || governanceMode === "invalid",
      ...(governanceMode === "approval" || governanceMode === "invalid" ? { requiredApproverTier: 3 } : {}),
      ...(governanceMode === "escalation" ? { escalatedToTier: 4 } : {}),
      ...(governanceMode === "highRisk" ? { riskLevel: "High" } : {}),
      violations: governanceMode === "deny" ? ["Policy denies activation"] : [],
      constraints: governanceMode === "skipped" ? ["SkippedRuleMissingContext:rule-1"] : [],
      matchedRules: []
    });
  });
  authority.post("/policy-redirect-target", (_req, res) => {
    policyRedirectsFollowed++;
    res.json({ allowed: true, effectiveTier: 2, requiredTier: 0, reasons: [] });
  });
  authority.get("/authority/eligible-approvers", (req, res) => {
    assert.equal(req.header("x-api-key"), "authority-test-key");
    if (eligibilityFailure) return res.status(503).json({ detail: "unavailable" });
    res.json({ approvers: eligibleApprovers });
  });
  authority.get("/graph/h2r/assignment/:id", (req, res) => {
    assert.equal(req.header("x-api-key"), "pge-test-key");
    assert.equal(req.header("x-actor-id"), undefined);
    if (graphMode === "error") return res.status(503).json({ detail: "unavailable" });
    if (graphMode === "malformed") return res.json({ state: "Planned" });
    const row = db.prepare("SELECT state FROM h2r_assignment WHERE assignment_id = ?").get(req.params.id) as { state: string } | undefined;
    if (!row) return res.sendStatus(404);
    if (graphMode === "changed") db.prepare("UPDATE h2r_assignment SET state = 'Active' WHERE assignment_id = ?").run(req.params.id);
    const state = graphMode === "stale" ? "Active" : row.state;
    const links = state === "Planned" && graphMode !== "missing"
      ? { activate: { href: `/graph/h2r/assignment/${req.params.id}/activate`, method: graphMode === "bad-link" ? "GET" : "POST", rel: "transition" } }
      : {};
    return res.json({ id: req.params.id, type: "assignment", domain: "H2R", state, attributes: {}, links });
  });
  authorityServer = authority.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => authorityServer.once("listening", resolve));
  process.env.AUTHORITY_ENGINE_URL = `http://127.0.0.1:${(authorityServer.address() as AddressInfo).port}`;
  process.env.AUTHORITY_ENGINE_API_KEY = "authority-test-key";
  process.env.GOVERNANCE_ENGINE_URL = process.env.AUTHORITY_ENGINE_URL;
  process.env.GOVERNANCE_ENGINE_API_KEY = "governance-test-key";
  process.env.PGE_URL = process.env.AUTHORITY_ENGINE_URL;
  process.env.PGE_API_KEY = "pge-test-key";
  const DatabaseClass = (await import("better-sqlite3")).default;
  navigatorDb = new DatabaseClass(":memory:");
  navigatorDb.pragma("foreign_keys = ON");
  for (const file of ["001_init.sql", "002_navigator_approval_requests.sql", "004_mcp_approvals.sql", "005_mcp_approval_delivery.sql"]) {
    navigatorDb.exec(fs.readFileSync(path.join(__dirname, "../../navigator-ai/src/db/migrations", file), "utf8"));
  }
  const { McpApprovalStore } = await import("../../navigator-ai/src/domain/stores/mcpApprovalStore");
  const { createMcpApprovalsRouter } = await import("../../navigator-ai/src/api/mcpApprovals.routes");
  const { toProblem } = await import("../../navigator-ai/src/utils/errors");
  const navigator = express();
  navigator.use(express.json());
  navigator.use((req, res, next) => {
    if (req.header("x-api-key") !== "navigator-test-key") return res.sendStatus(401);
    if (loseProposalResponse && req.path === "/api/v1/mcp-approvals") {
      loseProposalResponse = false;
      const originalJson = res.json.bind(res);
      res.json = (_body: unknown) => {
        res.status(503);
        return originalJson({ error: "lost response" });
      };
    }
    next();
  });
  navigator.use("/api/v1/mcp-approvals", createMcpApprovalsRouter({
    secret: approvalSecret, proposalSecret, store: new McpApprovalStore(navigatorDb),
    authorityClient: {
      getEligibleApprovers: async () => {
        if (eligibilityFailure) throw new Error("Authority unavailable");
        return eligibleApprovers;
      },
      canReadMcpApproval: async () => readMode === "allow"
    }
  }));
  navigator.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = toProblem(error);
    res.status(problem.status).json(problem.body);
  });
  navigatorServer = navigator.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => navigatorServer.once("listening", resolve));
  process.env.NAVIGATOR_URL = `http://127.0.0.1:${(navigatorServer.address() as AddressInfo).port}`;
  foundationApp = (await import("../src/app")).createApp();
  db = (await import("../src/db/connection")).db;
  const { createPosition } = await import("../src/domain/h2r/position/positionService");
  const position = createPosition({ title: "MCP Analyst", department: "Finance", authorityDomain: "H2R", authorityTier: 2 }) as { position_id: string };
  positionId = position.position_id;
  const { createEmployee } = await import("../src/domain/h2r/employee/employeeService");
  employeeId = createEmployee({ name: "Test Employee", email: "mcp-test@example.test" }).employee_id;
  const { createAssignment } = await import("../src/domain/h2r/assignment/assignmentService");
  assignmentId = createAssignment({ employeeId, positionId, startDate: "2026-01-01", department: "Finance" }).assignment_id;
  foundationServer = foundationApp.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => foundationServer.once("listening", resolve));
  const { loadConfig } = await import("../../mesh-gateway/src/config/env");
  meshConfig = {
    ...loadConfig(), apiKey: meshKey, requireJwt: false, jwtSigningSecret: jwtSecret,
    mcpMeshAssertionSecret: secret, meshAssertionSecret: approvalSecret,
    navigatorUrl: process.env.NAVIGATOR_URL, navigatorApiKey: "navigator-test-key",
    foundationAdapterBaseUrl: `http://127.0.0.1:${(foundationServer.address() as AddressInfo).port}`,
    foundationAdapterApiKey: foundationKey, foundationAdapterIngressId: "foundation-ingress",
    foundationAdapterIngressIdHeader: "x-ingress-id", foundationAdapterBackendBasePath: "/api/v1"
  };
  meshApp = (await import("../../mesh-gateway/src/app")).createApp({ config: meshConfig });
});

after(async () => {
  await new Promise<void>((resolve, reject) => foundationServer.close((error) => error ? reject(error) : resolve()));
  await new Promise<void>((resolve, reject) => authorityServer.close((error) => error ? reject(error) : resolve()));
  await new Promise<void>((resolve, reject) => navigatorServer.close((error) => error ? reject(error) : resolve()));
  navigatorDb.close();
  db.close();
});

test("assignment proposal and approved execution are durable, policy checked and idempotent", async () => {
  const { createEmployee } = await import("../src/domain/h2r/employee/employeeService");
  const { createAssignment } = await import("../src/domain/h2r/assignment/assignmentService");
  const employee = createEmployee({ name: "Approval Test", email: "mcp-approval@example.test" });
  const assignmentId = createAssignment({ employeeId: employee.employee_id, positionId, startDate: "2026-01-01", department: "Finance" }).assignment_id;
  const body = { functionName: "h2r_activate_assignment", input: { assignmentId }, idempotencyKey: "activation-1" };
  const invoke = (value: unknown) => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`).send(value);
  governanceMode = "approval";
  assert.equal((await invoke({ ...body, idempotencyKey: undefined })).status, 400);
  loseProposalResponse = true;
  assert.equal((await invoke(body)).status, 503);
  assert.equal((navigatorDb.prepare("SELECT COUNT(*) AS count FROM navigator_mcp_approval").get() as { count: number }).count, 1);
  const created = await invoke(body);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.result.status, "PROPOSED");
  const id = created.body.result.approvalRequestId as string;
  const requesterStatus = () => request(meshApp).get(`/mesh/mcp-approvals/${id}/status`).set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`);
  assert.equal((await requesterStatus()).body.executionStatus, "NOT_SCHEDULED");
  assert.equal((await invoke(body)).body.result.approvalRequestId, id);
  assert.equal((await invoke({ ...body, input: { assignmentId: "different" } })).status, 409);

  const decide = (actorId: string) => {
    const timestamp = String(Date.now());
    const signature = createHmac("sha256", approvalSecret)
      .update(JSON.stringify(["navigator-mcp-approval-v1", timestamp, actorId, id, "approve"])).digest("hex");
    return request(navigatorServer).post(`/api/v1/mcp-approvals/${id}/approve`)
      .set("x-api-key", "navigator-test-key").set("x-mesh-actor-id", actorId)
      .set("x-mesh-assertion-time", timestamp).set("x-mesh-assertion-signature", signature);
  };
  assert.equal((await decide("EMP-OTHER")).status, 403);
  eligibleApprovers = [];
  assert.equal((await decide("EMP-APPROVER")).status, 403);
  eligibleApprovers = ["EMP-APPROVER"];
  assert.equal((await decide("EMP-APPROVER")).status, 200);
  const approvedStatus = await requesterStatus();
  assert.equal(approvedStatus.body.status, "APPROVED");
  assert.equal(approvedStatus.body.executionStatus, "PENDING");
  const saved = navigatorDb.prepare(
    `SELECT m.proposal_json, m.proposal_hash, a.resolved_by, a.resolved_at, a.required_tier
     FROM navigator_mcp_approval m JOIN navigator_approval_request a USING (approval_request_id)
     WHERE m.approval_request_id = ?`
  ).get(id) as { proposal_json: string; proposal_hash: string; resolved_by: string; resolved_at: string; required_tier: number };
  const handoff = {
    approvalRequestId: id, proposal: JSON.parse(saved.proposal_json), proposalHash: saved.proposal_hash,
    approval: { approverId: saved.resolved_by, approvedAt: saved.resolved_at, requiredTier: saved.required_tier }
  };
  const deliver = (payload: typeof handoff) => {
    const timestamp = String(Date.now());
    const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const signature = createHmac("sha256", handoffSecret)
      .update(JSON.stringify(["foundation-mcp-execution-v1", timestamp, hash])).digest("hex");
    return request(foundationApp).post("/api/v1/mcp/approved-executions")
      .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
      .set("x-navigator-assertion-time", timestamp).set("x-navigator-assertion-signature", signature).send(payload);
  };
  assert.equal((await deliver({ ...handoff, approval: { ...handoff.approval, requiredTier: 2 } })).status, 409);
  db.prepare("UPDATE h2r_assignment SET department = 'Changed' WHERE assignment_id = ?").run(assignmentId);
  assert.equal((await deliver(handoff)).status, 409);
  db.prepare("UPDATE h2r_assignment SET department = 'Finance' WHERE assignment_id = ?").run(assignmentId);
  mode = "denied";
  assert.equal((await deliver(handoff)).status, 403);
  mode = "allow";
  governanceMode = "escalation";
  assert.equal((await deliver(handoff)).status, 409);
  governanceMode = "approval";
  eligibleApprovers = [];
  const ineligible = await deliver(handoff);
  assert.equal(ineligible.status, 403, JSON.stringify(ineligible.body));
  eligibleApprovers = ["EMP-APPROVER"];
  db.exec("CREATE TRIGGER fail_assignment_journal BEFORE INSERT ON mcp_approved_execution BEGIN SELECT RAISE(ABORT, 'journal failure'); END");
  try {
    assert.equal((await deliver(handoff)).status, 500);
    assert.equal((db.prepare("SELECT state FROM h2r_assignment WHERE assignment_id = ?").get(assignmentId) as { state: string }).state, "Planned");
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM event WHERE entity_id = ? AND event_type = 'assignment.activated'").get(assignmentId) as { count: number }).count, 0);
  } finally {
    db.exec("DROP TRIGGER fail_assignment_journal");
  }
  const { McpApprovalOutbox } = await import("../../navigator-ai/src/domain/stores/mcpApprovalOutbox");
  const { McpApprovalDelivery, startMcpApprovalDeliveryWorker } = await import("../../navigator-ai/src/services/mcpApprovalDelivery");
  const proxy = express();
  proxy.use(express.json());
  let loseAcknowledgement = true;
  proxy.post("/api/v1/mcp/approved-executions", async (req, res, next) => {
    try {
      const upstream = await fetch(`http://127.0.0.1:${(foundationServer.address() as AddressInfo).port}/api/v1/mcp/approved-executions`, {
        method: "POST",
        headers: {
          "content-type": "application/json", "x-api-key": req.header("x-api-key") ?? "",
          "x-ingress-id": req.header("x-ingress-id") ?? "",
          "x-navigator-assertion-time": req.header("x-navigator-assertion-time") ?? "",
          "x-navigator-assertion-signature": req.header("x-navigator-assertion-signature") ?? ""
        },
        body: JSON.stringify(req.body)
      });
      const result = await upstream.json();
      if (loseAcknowledgement) {
        assert.equal(upstream.status, 200, JSON.stringify(result));
        loseAcknowledgement = false;
        res.status(503).json({ error: "lost acknowledgement" });
      } else {
        res.status(upstream.status).json(result);
      }
    } catch (error) {
      next(error);
    }
  });
  const proxyServer = proxy.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => proxyServer.once("listening", resolve));
  try {
    const worker = new McpApprovalDelivery(new McpApprovalOutbox(navigatorDb), {
      foundationUrl: `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`,
      foundationApiKey: foundationKey, ingressIdHeader: "x-ingress-id", ingressId: "foundation-ingress", secret: handoffSecret
    });
    const errors: unknown[] = [];
    const scheduler = startMcpApprovalDeliveryWorker(worker, {
      pollIntervalMs: 20,
      logger: { info: () => {}, error: (...args: unknown[]) => { errors.push(args); } }
    });
    const waitFor = async (condition: () => boolean) => {
      const deadline = Date.now() + 4_000;
      while (!condition()) {
        if (Date.now() >= deadline) throw new Error("Timed out waiting for automatic handoff");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    try {
      await waitFor(() => errors.length > 0);
      assert.equal((await requesterStatus()).body.executionStatus, "RETRYING");
      assert.equal((db.prepare("SELECT state FROM h2r_assignment WHERE assignment_id = ?").get(assignmentId) as { state: string }).state, "Active");
      mode = "denied";
      eligibleApprovers = [];
      navigatorDb.prepare("UPDATE navigator_mcp_approval_outbox SET next_attempt_at = NULL WHERE approval_request_id = ?").run(id);
      await waitFor(() => Boolean((navigatorDb.prepare(
        "SELECT delivered_at FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?"
      ).get(id) as { delivered_at: string | null }).delivered_at));
      assert.equal(errors.length, 1);
    } finally {
      await scheduler.stop();
    }
  } finally {
    await new Promise<void>((resolve, reject) => proxyServer.close((error) => error ? reject(error) : resolve()));
  }
  assert.equal((await requesterStatus()).body.executionStatus, "CONFIRMED");
  assert.equal((await deliver(handoff)).status, 200);
  assert.equal((await deliver({ ...handoff, approval: { ...handoff.approval, approverId: "EMP-OTHER" } })).status, 409);
  const event = db.prepare("SELECT actor, governance_json FROM event WHERE entity_id = ? AND event_type = 'assignment.activated'")
    .get(assignmentId) as { actor: string; governance_json: string };
  assert.deepEqual(JSON.parse(event.actor), { type: "user", id: "EMP-1" });
  assert.deepEqual(JSON.parse(event.governance_json).mcp, { viaMcp: true, approvalRequestId: id, approverId: "EMP-APPROVER" });
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM mcp_approved_execution WHERE approval_request_id = ?").get(id) as { count: number }).count, 1);
  mode = "allow";
  governanceMode = "allow";
  eligibleApprovers = ["EMP-APPROVER"];
});

test("an approved handoff recovers a lost proposal response without a caller retry", async () => {
  const { createEmployee } = await import("../src/domain/h2r/employee/employeeService");
  const { createAssignment } = await import("../src/domain/h2r/assignment/assignmentService");
  const employee = createEmployee({ name: "Recovery Test", email: "mcp-recovery@example.test" });
  const id = createAssignment({ employeeId: employee.employee_id, positionId, startDate: "2026-01-01" }).assignment_id;
  const key = "lost-proposal-response";
  const body = { functionName: "h2r_activate_assignment", input: { assignmentId: id }, idempotencyKey: key };
  const invoke = () => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`).send(body);
  governanceMode = "approval";
  loseProposalResponse = true;
  assert.equal((await invoke()).status, 503);
  const navigatorRecord = navigatorDb.prepare(
    "SELECT approval_request_id, proposal_json, proposal_hash FROM navigator_mcp_approval WHERE requester_id = ? AND idempotency_key = ?"
  ).get("EMP-1", key) as { approval_request_id: string; proposal_json: string; proposal_hash: string };
  const approvalId = navigatorRecord.approval_request_id;
  const inbox = await request(meshApp).get("/mesh/mcp-approvals").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-APPROVER")}`);
  assert.equal(inbox.status, 200, JSON.stringify(inbox.body));
  assert.equal(inbox.body.approvals.find((item: { entityId: string }) => item.entityId === id)?.approvalRequestId, approvalId);
  const detail = await request(meshApp).get(`/mesh/mcp-approvals/${approvalId}`).set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-APPROVER")}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.proposal.input.assignmentId, id);
  const binding = () => db.prepare(
    "SELECT approval_request_id FROM mcp_proposal_request WHERE requester_id = ? AND idempotency_key = ?"
  ).get("EMP-1", key) as { approval_request_id: string | null };
  assert.equal(binding().approval_request_id, null);
  assert.equal((await request(meshApp).post(`/mesh/mcp-approvals/${approvalId}/approve`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-APPROVER")}`)).status, 200);
  const approval = navigatorDb.prepare(
    "SELECT resolved_by, resolved_at, required_tier FROM navigator_approval_request WHERE approval_request_id = ?"
  ).get(approvalId) as { resolved_by: string; resolved_at: string; required_tier: number };
  const handoff = {
    approvalRequestId: approvalId, idempotencyKey: key,
    proposal: JSON.parse(navigatorRecord.proposal_json) as Record<string, unknown>, proposalHash: navigatorRecord.proposal_hash,
    approval: { approverId: approval.resolved_by, approvedAt: approval.resolved_at, requiredTier: approval.required_tier }
  };
  const deliver = (payload: unknown) => {
    const time = String(Date.now());
    const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const assertion = createHmac("sha256", handoffSecret)
      .update(JSON.stringify(["foundation-mcp-execution-v1", time, hash])).digest("hex");
    return request(foundationApp).post("/api/v1/mcp/approved-executions")
      .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
      .set("x-navigator-assertion-time", time).set("x-navigator-assertion-signature", assertion).send(payload);
  };
  const { idempotencyKey: _key, ...legacyHandoff } = handoff;
  const signedTime = String(Date.now());
  const signedHash = createHash("sha256").update(JSON.stringify(handoff)).digest("hex");
  const signed = createHmac("sha256", handoffSecret)
    .update(JSON.stringify(["foundation-mcp-execution-v1", signedTime, signedHash])).digest("hex");
  assert.equal((await request(foundationApp).post("/api/v1/mcp/approved-executions")
    .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
    .set("x-navigator-assertion-time", signedTime).set("x-navigator-assertion-signature", signed)
    .send({ ...handoff, idempotencyKey: "wrong" })).status, 401);
  assert.equal((await deliver(legacyHandoff)).status, 409);
  assert.equal((await deliver({ ...handoff, idempotencyKey: "wrong" })).status, 409);
  assert.equal((await deliver({ ...handoff, approval: { ...handoff.approval, requiredTier: 2 } })).status, 409);
  const prior = db.prepare("SELECT approval_request_id FROM mcp_proposal_request WHERE idempotency_key = 'activation-1'")
    .get() as { approval_request_id: string };
  assert.equal((await deliver({ ...handoff, approvalRequestId: prior.approval_request_id })).status, 409);
  const { canonicalJson } = await import("../src/api/mcp/canonicalJson");
  const alteredProposal = { ...handoff.proposal, context: { changed: true } };
  const alteredHash = createHash("sha256").update(canonicalJson(alteredProposal)).digest("hex");
  assert.equal((await deliver({ ...handoff, proposal: alteredProposal, proposalHash: alteredHash })).status, 409);
  assert.equal(binding().approval_request_id, null);
  const { McpApprovalOutbox } = await import("../../navigator-ai/src/domain/stores/mcpApprovalOutbox");
  const { McpApprovalDelivery } = await import("../../navigator-ai/src/services/mcpApprovalDelivery");
  const worker = new McpApprovalDelivery(new McpApprovalOutbox(navigatorDb), {
    foundationUrl: `http://127.0.0.1:${(foundationServer.address() as AddressInfo).port}`,
    foundationApiKey: foundationKey, ingressIdHeader: "x-ingress-id", ingressId: "foundation-ingress", secret: handoffSecret
  });
  assert.deepEqual(await worker.deliverOne(), { status: "delivered", approvalRequestId: approvalId });
  assert.equal(binding().approval_request_id, approvalId);
  assert.equal((await deliver(legacyHandoff)).status, 200);
  assert.equal((await deliver({ ...handoff, approvalRequestId: randomUUID() })).status, 409);
  const journal = db.prepare("SELECT handoff_hash FROM mcp_approved_execution WHERE approval_request_id = ?")
    .get(approvalId) as { handoff_hash: string };
  assert.equal(journal.handoff_hash, createHash("sha256").update(canonicalJson(legacyHandoff)).digest("hex"));
  const retry = await invoke();
  assert.equal(retry.status, 200);
  assert.equal(retry.body.result.approvalRequestId, approvalId);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM event WHERE entity_id = ? AND event_type = 'assignment.activated'")
    .get(id) as { count: number }).count, 1);
  governanceMode = "allow";
});

test("verified Mesh identity and active H2R authority permit the reviewed position lookup", async () => {
  mode = "allow";
  checked = [];
  const body = { functionName: "h2r_find_position", input: { text: "MCP Analyst" } };
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-1")}`)
    .set("x-actor-id", "EMP-SPOOF").set("x-mcp-actor-id", "EMP-SPOOF").send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.functionName, body.functionName);
  assert.equal(result.body.result.candidates[0].label, "MCP Analyst");
  assert.equal(result.body.result.ambiguous, false);
  assert.deepEqual(checked, [{
    actorId: "EMP-1", action: "read", domain: "H2R", context: { requesterId: "EMP-1", resourceType: "position" }
  }]);
});

test("my-work tool returns only assigned eligible pending approvals with bounded pagination", async () => {
  const { McpApprovalStore } = await import("../../navigator-ai/src/domain/stores/mcpApprovalStore");
  const store = new McpApprovalStore(navigatorDb);
  const create = (key: string, approver: string) => store.create({
    proposal: {
      toolName: "h2r_activate_assignment", input: { assignmentId }, requesterId: "EMP-1",
      domain: "H2R", entityType: "Assignment", entityId: assignmentId, riskLevel: "Medium",
      contractVersion: "1", context: {}, decisionSnapshot: {}
    },
    idempotencyKey: key, requiredTier: 3, reasons: ["approval needed"], approvers: [approver]
  }).approvalRequestId;
  const ids = ["my-work-1", "my-work-2", "my-work-3"].map((key) => create(key, "EMP-MY-WORK"));
  create("my-work-other", "EMP-OTHER");
  const rejected = create("my-work-rejected", "EMP-MY-WORK");
  store.resolve({ approvalRequestId: rejected, approverId: "EMP-MY-WORK",
    currentlyEligibleApprovers: ["EMP-MY-WORK"], decision: "REJECTED" });
  const invoke = (actor: string, parameters: Record<string, unknown> = {}) =>
    request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token(actor)}`).set("x-actor-id", "EMP-OTHER")
      .set("x-mcp-navigator-assertion-signature", "spoofed")
      .send({ functionName: "erp_get_my_work", input: parameters });
  eligibleApprovers = ["EMP-MY-WORK", "EMP-OTHER"];
  try {
    const first = await invoke("EMP-MY-WORK", { limit: 1 });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.headers["cache-control"], "no-store");
    assert.equal(first.body.result.approvals.length, 1);
    assert.ok(first.body.result.nextCursor);
    const second = await invoke("EMP-MY-WORK", { limit: 1, cursor: first.body.result.nextCursor });
    const third = await invoke("EMP-MY-WORK", { limit: 1, cursor: second.body.result.nextCursor });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(third.status, 200, JSON.stringify(third.body));
    assert.equal(third.body.result.nextCursor, null);
    assert.deepEqual(new Set([first, second, third].map((page) => page.body.result.approvals[0].approvalRequestId)), new Set(ids));
    assert.equal(first.body.result.approvals[0].proposal, undefined);
    assert.equal(first.body.result.approvals[0].input, undefined);
    const unassigned = await invoke("EMP-UNASSIGNED");
    assert.equal(unassigned.status, 200);
    assert.deepEqual(unassigned.body.result.approvals, []);
    eligibleApprovers = ["EMP-OTHER"];
    assert.deepEqual((await invoke("EMP-MY-WORK")).body.result.approvals, []);
    eligibleApprovers = ["EMP-MY-WORK"];
    eligibilityFailure = true;
    assert.equal((await invoke("EMP-MY-WORK")).status, 503);
    eligibilityFailure = false;
    for (const parameters of [{ limit: 0 }, { limit: 101 }, { cursor: "bad!" }, { actorId: "EMP-OTHER" }]) {
      assert.equal((await invoke("EMP-MY-WORK", parameters)).status, 400);
    }
    assert.equal((await invoke("EMP-MY-WORK", { cursor: "bad" })).status, 400);
    assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-MY-WORK")}`)
      .send({ functionName: "erp_get_my_work", input: {}, dryRun: true })).status, 400);
    assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("x-actor-id", "EMP-MY-WORK").send({ functionName: "erp_get_my_work", input: {} })).status, 401);
    assert.equal((await request(foundationApp).post("/api/v1/mcp/invoke")
      .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
      .send({ functionName: "erp_get_my_work", input: {} })).status, 503);
  } finally {
    eligibleApprovers = ["EMP-APPROVER"];
    eligibilityFailure = false;
  }
});

test("MCP approval reads preserve requester and approver boundaries through REST and RPC", async () => {
  const { McpApprovalStore } = await import("../../navigator-ai/src/domain/stores/mcpApprovalStore");
  const store = new McpApprovalStore(navigatorDb);
  const id = store.create({
    proposal: {
      toolName: "h2r_activate_assignment", input: { assignmentId }, requesterId: "EMP-REQUESTER",
      domain: "H2R", entityType: "Assignment", entityId: assignmentId, riskLevel: "Medium",
      contractVersion: "1", context: {}, decisionSnapshot: {}
    },
    idempotencyKey: "approval-read-test", requiredTier: 3, reasons: ["approval needed"], approvers: ["EMP-APPROVER"]
  }).approvalRequestId;
  const invoke = (actor: string, functionName: string, approvalRequestId = id) =>
    request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token(actor)}`).send({ functionName, input: { approvalRequestId } });
  const call = (actor: string, name: string) => request(meshApp).post("/mesh/mcp-v2/rpc")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(actor)}`)
    .set("MCP-Protocol-Version", "2025-06-18")
    .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { approvalRequestId: id } } });
  try {
    const detail = await invoke("EMP-APPROVER", "erp_get_approval");
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.result.proposal.input.assignmentId, assignmentId);
    assert.equal(detail.headers["cache-control"], "no-store");
    assert.equal((await invoke("EMP-REQUESTER", "erp_get_approval")).status, 404);
    assert.equal((await invoke("EMP-APPROVER", "erp_get_approval_status")).status, 404);
    assert.equal((await invoke("EMP-REQUESTER", "erp_get_approval_status")).body.result.executionStatus, "NOT_SCHEDULED");
    assert.equal((await invoke("EMP-REQUESTER", "erp_get_approval_status", "invalid")).status, 400);
    const rpc = await call("EMP-APPROVER", "erp_get_approval");
    assert.equal(rpc.status, 200, JSON.stringify(rpc.body));
    assert.equal(rpc.body.result.structuredContent.approvalRequestId, id);
    const rpcStatus = await call("EMP-REQUESTER", "erp_get_approval_status");
    assert.equal(rpcStatus.body.result.structuredContent.status, "PENDING");
    const denied = await call("EMP-REQUESTER", "erp_get_approval");
    assert.equal(denied.body.result.isError, true);
    assert.equal(JSON.parse(denied.body.result.content[0].text).status, 404);
    const body = { functionName: "erp_get_approval", input: { approvalRequestId: id } };
    const time = String(Date.now());
    const signed = (actor: string, target: string, approvalId: string) => ({
      "x-mcp-navigator-assertion-time": time,
      "x-mcp-navigator-assertion-signature": createHmac("sha256", approvalSecret)
        .update(JSON.stringify(["navigator-mcp-approval-read-v1", time, actor, target, approvalId])).digest("hex")
    });
    const direct = (delegation: Record<string, string>) => request(foundationApp).post("/api/v1/mcp/v2/invoke")
      .set(headers(body, "EMP-APPROVER")).set(delegation).send(body);
    assert.equal((await direct(signed("EMP-APPROVER", "detail", id))).status, 200);
    assert.equal((await direct(signed("EMP-REQUESTER", "detail", id))).status, 401);
    assert.equal((await direct(signed("EMP-APPROVER", "status", id))).status, 401);
    assert.equal((await direct(signed("EMP-APPROVER", "detail", randomUUID()))).status, 401);
    assert.equal((await request(foundationApp).post("/api/v1/mcp/invoke")
      .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress").send(body)).status, 503);
    eligibleApprovers = [];
    assert.equal((await invoke("EMP-APPROVER", "erp_get_approval")).status, 404);
    eligibleApprovers = ["EMP-APPROVER"];
    readMode = "denied";
    assert.equal((await invoke("EMP-REQUESTER", "erp_get_approval_status")).status, 403);
    readMode = "allow";
    store.resolve({ approvalRequestId: id, approverId: "EMP-APPROVER",
      currentlyEligibleApprovers: ["EMP-APPROVER"], decision: "REJECTED" });
    assert.equal((await invoke("EMP-APPROVER", "erp_get_approval")).status, 404);
    assert.equal((await invoke("EMP-REQUESTER", "erp_get_approval_status")).body.result.status, "REJECTED");
  } finally {
    eligibleApprovers = ["EMP-APPROVER"];
    readMode = "allow";
  }
});

test("approval detail and status reject malformed upstream responses and redirects", async () => {
  const { getApprovalRead } = await import("../src/api/mcp/approvalReads");
  const { loadConfig } = await import("../src/config/env");
  const id = randomUUID();
  const fake = express();
  let redirect = false;
  let followed = false;
  fake.get("/api/v1/mcp-approvals/:id/:status?", (_req, res) => {
    if (redirect) return res.redirect("/stolen");
    res.json({
      approvalRequestId: randomUUID(), status: "PENDING", executionStatus: "NOT_SCHEDULED",
      deliveryAttempts: null, createdAt: new Date().toISOString(), resolvedAt: null
    });
  });
  fake.get("/stolen", (_req, res) => { followed = true; res.sendStatus(200); });
  const server = fake.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const config = { ...loadConfig(), navigatorUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  const invoke = (kind: "detail" | "status") =>
    getApprovalRead(config, "EMP-1", { approvalRequestId: id }, kind, String(Date.now()), "0".repeat(64));
  try {
    await assert.rejects(invoke("status"), { code: "invalid_navigator_response" });
    await assert.rejects(invoke("detail"), { code: "invalid_navigator_response" });
    redirect = true;
    await assert.rejects(invoke("status"), { code: "navigator_unavailable" });
    assert.equal(followed, false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("my-work delegated Navigator assertions bind actor and page and expire", async () => {
  const body = { functionName: "erp_get_my_work", input: { limit: 1 } };
  const actor = "EMP-MY-WORK";
  const sign = (time: string, signedActor: string, limit: number, cursor: string | null = null) => ({
    "x-mcp-navigator-assertion-time": time,
    "x-mcp-navigator-assertion-signature": createHmac("sha256", approvalSecret)
      .update(JSON.stringify(["navigator-mcp-approval-read-v1", time, signedActor, "list", limit, cursor])).digest("hex")
  });
  const time = String(Date.now());
  const invoke = (navHeaders: Record<string, string>) => request(foundationApp).post("/api/v1/mcp/v2/invoke")
    .set(headers(body, actor)).set(navHeaders).send(body);
  assert.equal((await invoke({})).status, 401);
  assert.equal((await invoke(sign(time, "EMP-OTHER", 1))).status, 401);
  assert.equal((await invoke(sign(time, actor, 2))).status, 401);
  assert.equal((await invoke(sign(time, actor, 1, "other"))).status, 401);
  assert.equal((await invoke({ ...sign(time, actor, 1), "x-mcp-navigator-assertion-signature": "0".repeat(64) })).status, 401);
  assert.equal((await invoke(sign(String(Date.now() - 6 * 60 * 1000), actor, 1))).status, 401);
  assert.equal((await invoke(sign(time, actor, 1))).status, 200);
});

test("assignment next steps use current graph, authority and governance without creating a proposal", async () => {
  const invoke = (input: Record<string, unknown> = { entityType: "Assignment", entityId: assignmentId }) =>
    request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`).set("x-actor-id", "EMP-SPOOF")
      .send({ functionName: "erp_get_next_steps", input });
  const proposalCount = () => (navigatorDb.prepare("SELECT COUNT(*) AS count FROM navigator_mcp_approval").get() as { count: number }).count;
  const initialProposals = proposalCount();
  checked = [];
  governanceMode = "approval";
  try {
    let response = await invoke();
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.body.result.entity, { type: "Assignment", id: assignmentId, state: "Planned" });
    assert.deepEqual(response.body.result.actor, { id: "EMP-1", tier: 2, domain: "H2R" });
    assert.deepEqual(response.body.result.steps[0], {
      tool: "h2r_activate_assignment", kind: "write", risk: "Medium",
      inputHints: { assignmentId }, availability: "NEEDS_APPROVAL", actorTier: 2, requiredTier: 3,
      governanceMode: "REQUEST_APPROVAL", reasons: [], eligibleApprovers: ["EMP-APPROVER"], eligibleApproversTruncated: false
    });
    assert.deepEqual(checked.map((item) => item.action), ["read", "activate"]);
    assert.equal(checked[1].actorId, "EMP-1");
    governanceMode = "allow";
    response = await invoke();
    assert.equal(response.body.result.steps[0].availability, "NEEDS_APPROVAL");
    assert.equal(response.body.result.steps[0].governanceMode, "EXECUTE");
    governanceMode = "escalation";
    response = await invoke();
    assert.equal(response.body.result.steps[0].requiredTier, 4);
    governanceMode = "deny";
    response = await invoke();
    assert.equal(response.body.result.steps[0].availability, "BLOCKED_GOVERNANCE");
    assert.equal(response.body.result.steps[0].governanceMode, "REJECT");
    governanceMode = "approval";
    mode = "tier0";
    governanceChecked = [];
    response = await invoke();
    assert.equal(response.body.result.steps[0].availability, "BLOCKED_AUTHORITY");
    assert.equal(response.body.result.actor.tier, 0);
    assert.equal(governanceChecked.length, 0);
    mode = "allow";
    eligibleApprovers = [];
    response = await invoke();
    assert.equal(response.body.result.steps[0].availability, "BLOCKED_APPROVAL");
    assert.deepEqual(response.body.result.steps[0].eligibleApprovers, []);
    eligibleApprovers = Array.from({ length: 101 }, (_, index) => `EMP-${index}`);
    response = await invoke();
    assert.equal(response.body.result.steps[0].eligibleApprovers.length, 100);
    assert.equal(response.body.result.steps[0].eligibleApproversTruncated, true);
    assert.equal(proposalCount(), initialProposals);
    assert.equal((db.prepare("SELECT state FROM h2r_assignment WHERE assignment_id = ?").get(assignmentId) as { state: string }).state, "Planned");
    assert.equal((await invoke({ entityType: "Requisition", entityId: assignmentId })).status, 400);
    assert.equal((await invoke({ entityType: "Assignment", entityId: assignmentId, actorId: "EMP-OTHER" })).status, 400);
    assert.equal((await invoke({ entityType: "Assignment", entityId: "missing" })).status, 404);
    assert.equal((await request(foundationApp).post("/api/v1/mcp/invoke")
      .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
      .send({ functionName: "erp_get_next_steps", input: { entityType: "Assignment", entityId: assignmentId } })).status, 503);
  } finally {
    mode = "allow";
    governanceMode = "allow";
    eligibleApprovers = ["EMP-APPROVER"];
  }
});

test("assignment next steps fail closed on graph, policy and state changes", async () => {
  const invoke = () => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`)
    .send({ functionName: "erp_get_next_steps", input: { entityType: "Assignment", entityId: assignmentId } });
  try {
    graphMode = "missing";
    let response = await invoke();
    assert.equal(response.body.result.steps[0].availability, "BLOCKED_STATE");
    for (const [testMode, status] of [["stale", 409], ["malformed", 502], ["bad-link", 502], ["error", 503], ["changed", 409]] as const) {
      graphMode = testMode;
      assert.equal((await invoke()).status, status, testMode);
      if (testMode === "changed") db.prepare("UPDATE h2r_assignment SET state = 'Planned' WHERE assignment_id = ?").run(assignmentId);
    }
    graphMode = "normal";
    db.prepare("UPDATE h2r_assignment SET state = 'Active' WHERE assignment_id = ?").run(assignmentId);
    response = await invoke();
    assert.equal(response.body.result.steps[0].availability, "BLOCKED_STATE");
    db.prepare("UPDATE h2r_assignment SET state = 'Planned' WHERE assignment_id = ?").run(assignmentId);
    readMode = "denied";
    assert.equal((await invoke()).status, 403);
    readMode = "allow";
    mode = "malformed";
    assert.equal((await invoke()).status, 502);
    mode = "allow";
    governanceMode = "malformed";
    assert.equal((await invoke()).status, 502);
    governanceMode = "allow";
    eligibilityFailure = true;
    assert.equal((await invoke()).status, 503);
  } finally {
    graphMode = "normal";
    mode = "allow";
    readMode = "allow";
    governanceMode = "allow";
    eligibilityFailure = false;
    db.prepare("UPDATE h2r_assignment SET state = 'Planned' WHERE assignment_id = ?").run(assignmentId);
  }
});

test("my-work rejects malformed Navigator responses and does not follow redirects", async () => {
  const { createMcpV2Router } = await import("../src/api/mcp/mcpV2.routes");
  const { loadConfig } = await import("../src/config/env");
  const { mcpRegistry, invokeMcpTool } = await import("../src/api/mcp/mcp.routes");
  const { toProblem } = await import("../src/utils/errors");
  const fake = express();
  let mode: "invalid" | "too-many" | "redirect" = "invalid";
  let redirected = false;
  const approval = {
    approvalRequestId: randomUUID(), requesterId: "EMP-1", domain: "H2R", toolName: "h2r_activate_assignment",
    entityType: "Assignment", entityId: assignmentId, riskLevel: "Medium", requiredTier: 3, createdAt: new Date().toISOString()
  };
  fake.get("/api/v1/mcp-approvals", (_req, res) => {
    if (mode === "redirect") return res.redirect("/stolen");
    if (mode === "too-many") return res.json({ approvals: [approval, approval], nextCursor: null });
    return res.json({ approvals: [{ ...approval, input: { confidential: true } }], nextCursor: null });
  });
  fake.get("/stolen", (_req, res) => { redirected = true; res.json({ approvals: [], nextCursor: null }); });
  const fakeServer = fake.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => fakeServer.once("listening", resolve));
  const config = { ...loadConfig(), navigatorUrl: `http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}` };
  const app = express();
  app.use(express.json(), createMcpV2Router({ config, registry: mcpRegistry, invoke: invokeMcpTool }));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = toProblem(error);
    res.status(problem.status).json(problem.body);
  });
  const body = { functionName: "erp_get_my_work", input: { limit: 1 } };
  const invoke = () => request(app).post("/invoke").set(headers(body, "EMP-MY-WORK"))
    .set("x-mcp-navigator-assertion-time", String(Date.now()))
    .set("x-mcp-navigator-assertion-signature", "0".repeat(64)).send(body);
  try {
    assert.equal((await invoke()).status, 502);
    mode = "too-many";
    assert.equal((await invoke()).status, 502);
    mode = "redirect";
    assert.equal((await invoke()).status, 503);
    assert.equal(redirected, false);
  } finally {
    await new Promise<void>((resolve, reject) => fakeServer.close((error) => error ? reject(error) : resolve()));
  }
});

test("employee lookup returns only minimal candidates and never guesses between names", async () => {
  const { createEmployee } = await import("../src/domain/h2r/employee/employeeService");
  const first = createEmployee({ name: "MCP Lookup Alice", email: "mcp-alice-one@example.test" });
  const second = createEmployee({ name: "MCP Lookup Alice Jones", email: "mcp-alice-two@example.test" });
  const invoke = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`).set("x-actor-id", "EMP-SPOOF")
      .send({ functionName: "h2r_find_employee", input, ...extra });
  readMode = "allow";
  checked = [];
  const unique = await invoke({ text: first.employee_id });
  assert.equal(unique.status, 200, JSON.stringify(unique.body));
  assert.equal(unique.headers["cache-control"], "no-store");
  assert.equal(unique.body.result.resolved, first.employee_id);
  assert.equal(unique.body.result.ambiguous, false);
  assert.deepEqual(unique.body.result.candidates, [{ id: first.employee_id, label: "MCP Lookup Alice", score: 1 }]);
  assert.deepEqual(checked, [{
    actorId: "EMP-1", action: "read", domain: "H2R", context: { requesterId: "EMP-1", resourceType: "employee" }
  }]);

  const multiple = await invoke({ text: "MCP Lookup Alice", limit: 1 });
  assert.equal(multiple.status, 200);
  assert.equal(multiple.body.result.candidates.length, 1);
  assert.equal(multiple.body.result.ambiguous, true);
  assert.equal(multiple.body.result.resolved, undefined);
  const all = await invoke({ text: "MCP Lookup Alice" });
  assert.deepEqual(new Set(all.body.result.candidates.map((candidate: { id: string }) => candidate.id)),
    new Set([first.employee_id, second.employee_id]));
  for (const candidate of all.body.result.candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), ["id", "label", "score"]);
  }
  assert.equal(JSON.stringify(all.body.result).includes("@example.test"), false);
  const none = await invoke({ text: "MCP Lookup Alice%" });
  assert.deepEqual(none.body.result.candidates, []);
  assert.equal(none.body.result.resolved, undefined);
  assert.equal((await invoke({ text: "Alice", fields: ["email"] })).status, 400);
  assert.equal((await invoke({ text: "Alice", limit: 26 })).status, 400);
  assert.equal((await invoke({ text: "Alice" }, { dryRun: true })).status, 400);
});

test("employee lookup fails closed when read authority is absent or invalid", async () => {
  const body = { functionName: "h2r_find_employee", input: { text: "MCP Lookup Alice" } };
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("x-actor-id", "EMP-1").send(body)).status, 401);
  try {
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
      readMode = testMode;
      const response = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`).send(body);
      assert.equal(response.status, status, testMode);
      assert.equal(response.body.result, undefined);
      assert.equal(response.headers["cache-control"], "no-store");
    }
  } finally {
    readMode = "allow";
  }
});

test("supplier lookup enforces P2P authority and exposes only name and ID matches", async () => {
  const { createSupplier } = await import("../src/domain/p2p/supplier/supplierService");
  const first = createSupplier({ supplierName: "MCP Lookup Supplier", email: "private-supplier-one@example.test", taxId: "private-tax" }) as { supplier_id: string };
  const second = createSupplier({ supplierName: "MCP Lookup Supplier Two", email: "private-supplier-two@example.test" }) as { supplier_id: string };
  const invoke = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-SUPPLIER")}`).set("x-actor-id", "EMP-SPOOF")
      .send({ functionName: "p2p_find_supplier", input, ...extra });
  checked = [];
  const unique = await invoke({ text: first.supplier_id });
  assert.equal(unique.status, 200, JSON.stringify(unique.body));
  assert.deepEqual(unique.body.result.candidates, [{ id: first.supplier_id, label: "MCP Lookup Supplier", score: 1 }]);
  assert.equal(unique.body.result.resolved, first.supplier_id);
  assert.deepEqual(checked, [{
    actorId: "EMP-SUPPLIER", action: "read", domain: "P2P",
    context: { requesterId: "EMP-SUPPLIER", resourceType: "supplier" }
  }]);
  const multiple = await invoke({ text: "MCP Lookup Supplier", limit: 1 });
  assert.equal(multiple.body.result.ambiguous, true);
  assert.equal(multiple.body.result.resolved, undefined);
  assert.equal(multiple.body.result.candidates.length, 1);
  const all = await invoke({ text: "MCP Lookup Supplier" });
  assert.deepEqual(new Set(all.body.result.candidates.map((candidate: { id: string }) => candidate.id)),
    new Set([first.supplier_id, second.supplier_id]));
  assert.equal(JSON.stringify(all.body.result).includes("private"), false);
  assert.deepEqual((await invoke({ text: "private-supplier-one@example.test" })).body.result.candidates, []);
  assert.deepEqual((await invoke({ text: "MCP Lookup Supplier%" })).body.result.candidates, []);
  assert.equal((await invoke({ text: "Supplier", fields: ["email"] })).status, 400);
  assert.equal((await invoke({ text: "Supplier", limit: 26 })).status, 400);
  assert.equal((await invoke({ text: "Supplier" }, { dryRun: true })).status, 400);

  const { invokeMcpTool } = await import("../src/api/mcp/mcp.routes");
  const legacy = await invokeMcpTool("p2p_find_supplier", { text: "private-supplier-one@example.test" }, { type: "user", id: "EMP-SUPPLIER" }) as { candidates: Array<{ id: string }> };
  assert.equal(legacy.candidates[0].id, first.supplier_id);

  const insert = db.prepare("INSERT INTO p2p_supplier (supplier_id, supplier_name, status, created_at, updated_at) VALUES (?, ?, 'Draft', ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < 201; i++) insert.run(`SUP-MCP-BOUND-${i}`, "MCP Candidate Bound", "2026-01-01", "2026-01-01");
  })();
  const bounded = await invoke({ text: "MCP Candidate Bound", limit: 25 });
  assert.equal(bounded.status, 200);
  assert.equal(bounded.body.result.candidates.length, 25);
  assert.equal(bounded.body.result.ambiguous, true);
  assert.equal(bounded.body.result.resolved, undefined);
});

test("O2C contract lookup exposes only name and ID matches", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Contract Lookup Customer",
    email: "contract-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const contractId = `CONTRACT-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_contract
    (contract_id, customer_id, external_reference, name, status, current_version,
     created_by, created_at, updated_at)
    VALUES (?, ?, 'PRIVATE-EXT-REF', 'MCP Private Contract', 'Active', 7,
     'PRIVATE-CREATOR', ?, ?)`)
    .run(contractId, customer.customer_id, timestamp, timestamp);

  const body = { functionName: "o2c_find_contract", input: { text: "MCP Private Contract" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-CONTRACT")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: contractId, label: "MCP Private Contract", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, contractId);
  assert.deepEqual(checked, [{
    actorId: "EMP-CONTRACT", action: "read", domain: "O2C",
    context: { requesterId: "EMP-CONTRACT", resourceType: "contract" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [customer.customer_id, "PRIVATE-EXT-REF", "Active",
    "PRIVATE-CREATOR", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("O2C contract-version lookup exposes only version ID and number", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Contract Version Lookup Customer",
    email: "contract-version-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const contractId = `CONTRACT-VERSION-PARENT-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_contract
    (contract_id, customer_id, name, status, created_by, created_at, updated_at)
    VALUES (?, ?, 'Private Version Parent', 'Active', 'PRIVATE-CREATOR', ?, ?)`)
    .run(contractId, customer.customer_id, timestamp, timestamp);
  const versionId = `CONTRACT-VERSION-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_contract_version
    (contract_version_id, contract_id, version_number, status, contract_value, currency_code,
     effective_from, effective_until, sow_snapshot, approved_by, approved_at, created_by, created_at)
    VALUES (?, ?, 7, 'Approved', 987654.32, 'GBP', '2099-01-01', '2099-12-31',
     '{"private":"sow"}', 'PRIVATE-APPROVER', ?, 'PRIVATE-CREATOR', ?)`)
    .run(versionId, contractId, timestamp, timestamp);

  const body = { functionName: "o2c_find_contract_version", input: { text: versionId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-CONTRACT-VERSION")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: versionId, label: "7", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, versionId);
  assert.deepEqual(checked, [{
    actorId: "EMP-CONTRACT-VERSION", action: "read", domain: "O2C",
    context: { requesterId: "EMP-CONTRACT-VERSION", resourceType: "contract_version" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [contractId, "Approved", "987654.32", "GBP", "2099-01-01",
    "2099-12-31", "private", "PRIVATE-APPROVER", "PRIVATE-CREATOR", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("O2C quote lookup exposes only quote ID and state", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Quote Lookup Customer",
    email: "quote-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const quoteId = `QUOTE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_quote
    (quote_id, customer_id, state, currency_code, total_amount, version, created_at, updated_at)
    VALUES (?, ?, 'Sent', 'GBP', 987654.32, 7, ?, ?)`)
    .run(quoteId, customer.customer_id, timestamp, timestamp);

  const body = { functionName: "o2c_find_quote", input: { text: quoteId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-QUOTE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: quoteId, label: "Sent", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, quoteId);
  assert.deepEqual(checked, [{
    actorId: "EMP-QUOTE", action: "read", domain: "O2C",
    context: { requesterId: "EMP-QUOTE", resourceType: "quote" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [customer.customer_id, "GBP", "987654.32", "\"version\":7", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("O2C quote-line lookup exposes only line ID and SKU", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Quote Line Lookup Customer",
    email: "quote-line-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const quoteId = `QUOTE-LINE-PARENT-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_quote
    (quote_id, customer_id, state, currency_code, total_amount, version, created_at, updated_at)
    VALUES (?, ?, 'Draft', 'GBP', 987654.32, 7, ?, ?)`)
    .run(quoteId, customer.customer_id, timestamp, timestamp);
  const lineId = `QUOTE-LINE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_quote_line
    (quote_line_id, quote_id, sku, quantity, unit_price, line_total, created_at)
    VALUES (?, ?, 'PRIVATE-SKU-MCP', 37.5, 987.65, 37036.875, ?)`)
    .run(lineId, quoteId, timestamp);

  const body = { functionName: "o2c_find_quote_line", input: { text: lineId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-QUOTE-LINE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: lineId, label: "PRIVATE-SKU-MCP", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, lineId);
  assert.deepEqual(checked, [{
    actorId: "EMP-QUOTE-LINE", action: "read", domain: "O2C",
    context: { requesterId: "EMP-QUOTE-LINE", resourceType: "quote_line" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [quoteId, "37.5", "987.65", "37036.875", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("O2C sales-order lookup exposes only order ID and state", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Sales Order Lookup Customer",
    email: "sales-order-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const orderId = `SALES-ORDER-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_sales_order
    (order_id, quote_id, customer_id, state, currency_code, total_amount, version, created_at, updated_at)
    VALUES (?, NULL, ?, 'Confirmed', 'GBP', 987654.32, 7, ?, ?)`)
    .run(orderId, customer.customer_id, timestamp, timestamp);

  const body = { functionName: "o2c_find_sales_order", input: { text: orderId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-SALES-ORDER")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: orderId, label: "Confirmed", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, orderId);
  assert.deepEqual(checked, [{
    actorId: "EMP-SALES-ORDER", action: "read", domain: "O2C",
    context: { requesterId: "EMP-SALES-ORDER", resourceType: "sales_order" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [customer.customer_id, "GBP", "987654.32", "\"version\":7", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("O2C sales-order-line lookup exposes only line ID and SKU", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Sales Order Line Lookup Customer",
    email: "sales-order-line-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const orderId = `SALES-ORDER-LINE-PARENT-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_sales_order
    (order_id, quote_id, customer_id, state, currency_code, total_amount, version, created_at, updated_at)
    VALUES (?, NULL, ?, 'Confirmed', 'GBP', 987654.32, 7, ?, ?)`)
    .run(orderId, customer.customer_id, timestamp, timestamp);
  const lineId = `SALES-ORDER-LINE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_sales_order_line
    (order_line_id, order_id, sku, quantity, unit_price, line_total, created_at)
    VALUES (?, ?, 'PRIVATE-SALES-SKU', 37.5, 987.65, 37036.875, ?)`)
    .run(lineId, orderId, timestamp);

  const body = { functionName: "o2c_find_sales_order_line", input: { text: lineId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-SALES-ORDER-LINE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: lineId, label: "PRIVATE-SALES-SKU", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, lineId);
  assert.deepEqual(checked, [{
    actorId: "EMP-SALES-ORDER-LINE", action: "read", domain: "O2C",
    context: { requesterId: "EMP-SALES-ORDER-LINE", resourceType: "sales_order_line" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [orderId, "37.5", "987.65", "37036.875", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("O2C invoice lookup exposes only invoice ID and state", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Invoice Lookup Customer",
    email: "invoice-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const orderId = `INVOICE-PARENT-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_sales_order
    (order_id, quote_id, customer_id, state, currency_code, total_amount, version, created_at, updated_at)
    VALUES (?, NULL, ?, 'Confirmed', 'GBP', 987654.32, 7, ?, ?)`)
    .run(orderId, customer.customer_id, timestamp, timestamp);
  const invoiceId = `INVOICE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_invoice
    (invoice_id, order_id, state, amount_due, amount_paid, version, created_at, updated_at)
    VALUES (?, ?, 'Issued', 987654.32, 12345.67, 7, ?, ?)`)
    .run(invoiceId, orderId, timestamp, timestamp);

  const body = { functionName: "o2c_find_invoice", input: { text: invoiceId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVOICE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: invoiceId, label: "Issued", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, invoiceId);
  assert.deepEqual(checked, [{
    actorId: "EMP-INVOICE", action: "read", domain: "O2C",
    context: { requesterId: "EMP-INVOICE", resourceType: "invoice" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [orderId, "987654.32", "12345.67", "\"version\":7", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("O2C invoice-line lookup exposes only line ID and SKU", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Invoice Line Lookup Customer",
    email: "invoice-line-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const orderId = `INVOICE-LINE-PARENT-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_sales_order
    (order_id, quote_id, customer_id, state, currency_code, total_amount, version, created_at, updated_at)
    VALUES (?, NULL, ?, 'Confirmed', 'GBP', 987654.32, 7, ?, ?)`)
    .run(orderId, customer.customer_id, timestamp, timestamp);
  const invoiceId = `INVOICE-LINE-INVOICE-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_invoice
    (invoice_id, order_id, state, amount_due, amount_paid, version, created_at, updated_at)
    VALUES (?, ?, 'Issued', 987654.32, 0, 7, ?, ?)`)
    .run(invoiceId, orderId, timestamp, timestamp);
  const lineId = `INVOICE-LINE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_invoice_line
    (invoice_line_id, invoice_id, order_line_id, sku, quantity, unit_price, line_total,
     tax_code_id, tax_applicability, tax_rate_percent, tax_amount, line_payable, created_at)
    VALUES (?, ?, NULL, 'PRIVATE-INVOICE-SKU', 37.5, 987.65, 37036.875,
     'PRIVATE-TAX-CODE', 'Taxable', 20, 7407.375, 44444.25, ?)`)
    .run(lineId, invoiceId, timestamp);

  const body = { functionName: "o2c_find_invoice_line", input: { text: lineId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVOICE-LINE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: lineId, label: "PRIVATE-INVOICE-SKU", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, lineId);
  assert.deepEqual(checked, [{
    actorId: "EMP-INVOICE-LINE", action: "read", domain: "O2C",
    context: { requesterId: "EMP-INVOICE-LINE", resourceType: "invoice_line" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [invoiceId, "37.5", "987.65", "37036.875", "PRIVATE-TAX-CODE",
    "Taxable", "7407.375", "44444.25", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("O2C payment lookup exposes only payment ID and state", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Payment Lookup Customer",
    email: "payment-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const orderId = `PAYMENT-PARENT-ORDER-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_sales_order
    (order_id, quote_id, customer_id, state, currency_code, total_amount, version, created_at, updated_at)
    VALUES (?, NULL, ?, 'Confirmed', 'GBP', 987654.32, 7, ?, ?)`)
    .run(orderId, customer.customer_id, timestamp, timestamp);
  const invoiceId = `PAYMENT-PARENT-INVOICE-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_invoice
    (invoice_id, order_id, state, amount_due, amount_paid, version, created_at, updated_at)
    VALUES (?, ?, 'Issued', 987654.32, 0, 7, ?, ?)`)
    .run(invoiceId, orderId, timestamp, timestamp);
  const paymentId = `PAYMENT-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_payment
    (payment_id, invoice_id, state, amount, received_at, version, created_at, updated_at)
    VALUES (?, ?, 'Received', 987654.32, '2099-12-31T23:59:59Z', 7, ?, ?)`)
    .run(paymentId, invoiceId, timestamp, timestamp);

  const body = { functionName: "o2c_find_payment", input: { text: paymentId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-PAYMENT")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: paymentId, label: "Received", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, paymentId);
  assert.deepEqual(checked, [{
    actorId: "EMP-PAYMENT", action: "read", domain: "O2C",
    context: { requesterId: "EMP-PAYMENT", resourceType: "payment" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [invoiceId, "987654.32", "2099-12-31T23:59:59Z", "\"version\":7", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("O2C shipment lookup exposes only shipment ID and tracking candidates", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const customer = createCustomer({
    customerName: "Shipment Lookup Customer",
    email: "shipment-private@example.test"
  }) as { customer_id: string };
  const timestamp = new Date().toISOString();
  const orderId = `SHIPMENT-PARENT-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_sales_order
    (order_id, quote_id, customer_id, state, currency_code, total_amount, version, created_at, updated_at)
    VALUES (?, NULL, ?, 'Confirmed', 'GBP', 987654.32, 7, ?, ?)`)
    .run(orderId, customer.customer_id, timestamp, timestamp);
  const shipmentId = `SHIPMENT-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO o2c_shipment
    (shipment_id, order_id, state, ship_date, carrier, tracking_number, version, created_at, updated_at)
    VALUES (?, ?, 'Shipped', '2099-12-31', 'PRIVATE-CARRIER', 'PRIVATE-TRACK-123', 7, ?, ?)`)
    .run(shipmentId, orderId, timestamp, timestamp);

  const body = { functionName: "o2c_find_shipment", input: { text: "PRIVATE-TRACK-123" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-SHIPMENT")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: shipmentId, label: "PRIVATE-TRACK-123", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, shipmentId);
  assert.deepEqual(checked, [{
    actorId: "EMP-SHIPMENT", action: "read", domain: "O2C",
    context: { requesterId: "EMP-SHIPMENT", resourceType: "shipment" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [orderId, "2099-12-31", "PRIVATE-CARRIER", "Shipped", "\"version\":7", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("R2R account-segment-value lookup exposes only segment value candidates", async () => {
  const timestamp = new Date().toISOString();
  const accountId = `ACC-SEGMENT-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO r2r_account
    (account_id, account_code, account_name, account_type, created_at, updated_at)
    VALUES (?, 'PRIVATE-SEGMENT-ACCOUNT', 'PRIVATE-SEGMENT-ACCOUNT-NAME', 'Asset', ?, ?)`)
    .run(accountId, timestamp, timestamp);
  const definitionId = `SEGMENT-DEF-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO r2r_coa_segment_definition
    (segment_definition_id, code, name, sort_order, is_required, created_at, updated_at)
    VALUES (?, 'PRIVATE-CODE', 'PRIVATE-SEGMENT-NAME', 1, 1, ?, ?)`)
    .run(definitionId, timestamp, timestamp);
  db.prepare(`INSERT INTO r2r_account_segment_value
    (account_id, segment_definition_id, segment_value, created_at, updated_at)
    VALUES (?, ?, 'PRIVATE-SEGMENT-VALUE', ?, ?)`)
    .run(accountId, definitionId, timestamp, timestamp);

  const body = { functionName: "r2r_find_account_segment_value", input: { text: "PRIVATE-SEGMENT-VALUE" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-SEGMENT-VALUE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: "PRIVATE-SEGMENT-VALUE", label: "PRIVATE-SEGMENT-VALUE", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, "PRIVATE-SEGMENT-VALUE");
  assert.deepEqual(checked, [{
    actorId: "EMP-SEGMENT-VALUE", action: "read", domain: "R2R",
    context: { requesterId: "EMP-SEGMENT-VALUE", resourceType: "account_segment_value" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [accountId, definitionId, "PRIVATE-SEGMENT-ACCOUNT",
    "PRIVATE-SEGMENT-ACCOUNT-NAME", "PRIVATE-CODE", "PRIVATE-SEGMENT-NAME", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("R2R COA combination-rule lookup exposes only rule ID and name", async () => {
  const timestamp = new Date().toISOString();
  const ruleId = `COA-RULE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO r2r_coa_combination_rule
    (rule_id, name, description, is_active, created_at, updated_at)
    VALUES (?, 'PRIVATE-COA-Combination', 'PRIVATE-COA-RULE-DESCRIPTION', 1, ?, ?)`)
    .run(ruleId, timestamp, timestamp);

  const body = { functionName: "r2r_find_coa_combination_rule", input: { text: "PRIVATE-COA-Combination" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-COA-RULE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: ruleId, label: "PRIVATE-COA-Combination", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, ruleId);
  assert.deepEqual(checked, [{
    actorId: "EMP-COA-RULE", action: "read", domain: "R2R",
    context: { requesterId: "EMP-COA-RULE", resourceType: "coa_combination_rule" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of ["PRIVATE-COA-RULE-DESCRIPTION", "\"is_active\":1", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("R2R COA combination-rule-condition lookup exposes only condition ID and expected value", async () => {
  const timestamp = new Date().toISOString();
  const ruleId = `COA-CONDITION-RULE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO r2r_coa_combination_rule
    (rule_id, name, description, is_active, created_at, updated_at)
    VALUES (?, 'PRIVATE-CONDITION-RULE', 'PRIVATE-CONDITION-RULE-DESC', 1, ?, ?)`)
    .run(ruleId, timestamp, timestamp);
  const definitionId = `COA-CONDITION-SEGMENT-${randomUUID()}`;
  db.prepare(`INSERT INTO r2r_coa_segment_definition
    (segment_definition_id, code, name, sort_order, is_required, created_at, updated_at)
    VALUES (?, 'PRIVATE-CONDITION-CODE', 'PRIVATE-CONDITION-SEGMENT', 1, 1, ?, ?)`)
    .run(definitionId, timestamp, timestamp);
  const conditionId = `COA-CONDITION-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO r2r_coa_combination_rule_condition
    (condition_id, rule_id, segment_definition_id, expected_value, created_at)
    VALUES (?, ?, ?, 'PRIVATE-EXPECTED-VALUE', ?)`)
    .run(conditionId, ruleId, definitionId, timestamp);

  const body = { functionName: "r2r_find_coa_combination_rule_condition", input: { text: "PRIVATE-EXPECTED-VALUE" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-COA-CONDITION")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: conditionId, label: "PRIVATE-EXPECTED-VALUE", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, conditionId);
  assert.deepEqual(checked, [{
    actorId: "EMP-COA-CONDITION", action: "read", domain: "R2R",
    context: { requesterId: "EMP-COA-CONDITION", resourceType: "coa_combination_rule_condition" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [ruleId, definitionId, "PRIVATE-CONDITION-RULE",
    "PRIVATE-CONDITION-RULE-DESC", "PRIVATE-CONDITION-CODE", "PRIVATE-CONDITION-SEGMENT", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("R2R COA segment-definition lookup exposes only segment ID, code and name", async () => {
  const timestamp = new Date().toISOString();
  const segmentId = `COA-SEGMENT-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO r2r_coa_segment_definition
    (segment_definition_id, code, name, sort_order, is_required, created_at, updated_at)
    VALUES (?, 'PRIVATE-SEGMENT-CODE', 'PRIVATE-SEGMENT-NAME', 7, 1, ?, ?)`)
    .run(segmentId, timestamp, timestamp);

  const body = { functionName: "r2r_find_coa_segment_definition", input: { text: "PRIVATE-SEGMENT-CODE" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-COA-SEGMENT")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: segmentId, label: "PRIVATE-SEGMENT-NAME", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, segmentId);
  assert.deepEqual(checked, [{
    actorId: "EMP-COA-SEGMENT", action: "read", domain: "R2R",
    context: { requesterId: "EMP-COA-SEGMENT", resourceType: "coa_segment_definition" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of ["\"is_required\":1", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("requisition lookup enforces P2P authority and exposes only requisition IDs", async () => {
  const requisitionId = `REQ-MCP-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  db.prepare(`INSERT INTO p2p_requisition
    (requisition_id, requester, state, total_amount, created_at, updated_at)
    VALUES (?, 'EMP-PRIVATE-REQUESTER', 'Submitted', 987654.32, ?, ?)`)
    .run(requisitionId, timestamp, timestamp);
  const body = { functionName: "p2p_find_requisition", input: { text: requisitionId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-REQUISITION")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: requisitionId, label: requisitionId, score: 1 }]);
  assert.equal(result.body.result.resolved, requisitionId);
  assert.deepEqual(checked, [{
    actorId: "EMP-REQUISITION", action: "read", domain: "P2P",
    context: { requesterId: "EMP-REQUISITION", resourceType: "requisition" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  assert.equal(serialized.includes("EMP-PRIVATE-REQUESTER"), false);
  assert.equal(serialized.includes("Submitted"), false);
  assert.equal(serialized.includes("987654.32"), false);

  try {
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
      readMode = testMode;
      const denied = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-REQUISITION")}`).send(body);
      assert.equal(denied.status, status, testMode);
      assert.equal(denied.body.result, undefined);
    }
  } finally {
    readMode = "allow";
  }
});

test("requisition detail exposes reviewed operational fields only to authorized P2P actors", async () => {
  const { createRequisition } = await import("../src/domain/p2p/requisition/requisitionService");
  const { addRequisitionLine } = await import("../src/domain/p2p/requisition/requisitionLineService");
  const requisition = createRequisition({
    requester: "PRIVATE-REQUESTER", department: "PRIVATE-DEPARTMENT", currencyCode: "USD", neededByDate: "2027-01-01"
  });
  addRequisitionLine({ requisitionId: requisition.requisition_id, description: "PRIVATE-DESCRIPTION", quantity: 2, unitPrice: 25 });
  const body = { functionName: "p2p_get_requisition", input: { id: requisition.requisition_id } };
  const invoke = (input: unknown = body) => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`).send(input);
  try {
    checked = [];
    const result = await invoke();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.result, {
      requisition_id: requisition.requisition_id, state: "Draft", total_amount: 50,
      currency_code: "USD", needed_by_date: "2027-01-01", version: 2
    });
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(JSON.stringify(result.body).includes("PRIVATE-"), false);
    assert.equal(checked[0].domain, "P2P");
    assert.deepEqual(checked[0].context, { requesterId: "EMP-1", resourceType: "requisition" });
    assert.equal((await invoke({ ...body, input: { ...body.input, fields: ["requester"] } })).status, 400);
    assert.equal((await invoke({ ...body, input: { id: "missing" } })).status, 404);
    const rpc = await request(meshApp).post("/mesh/mcp-v2/rpc").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`).set("MCP-Protocol-Version", "2025-06-18")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "p2p_get_requisition", arguments: body.input } });
    assert.equal(rpc.status, 200, JSON.stringify(rpc.body));
    assert.equal(rpc.body.result.structuredContent.total_amount, 50);
    readMode = "denied";
    assert.equal((await invoke()).status, 403);
    readMode = "error";
    assert.equal((await invoke()).status, 503);
  } finally {
    readMode = "allow";
  }
});

test("requisition creation is governed, attributed and idempotent through REST and MCP", async () => {
  const input = { department: "Finance", currencyCode: "USD", neededByDate: "2027-01-01", legalEntityId: "LE-SEED-DEFAULT" };
  const body = { functionName: "p2p_create_requisition", input, idempotencyKey: "creation-test" };
  const invoke = (value: unknown = body, actor = employeeId) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(actor)}`).send(value);
  const count = () => (db.prepare("SELECT COUNT(*) AS count FROM mcp_requisition_creation").get() as { count: number }).count;
  const initial = count();
  try {
    checked = [];
    governanceChecked = [];
    const preview = await invoke({ ...body, dryRun: true, idempotencyKey: undefined });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.result.availability, "AVAILABLE");
    assert.equal(count(), initial);
    assert.equal(checked[1].action, "create");
    assert.equal(checked[1].actorId, employeeId);
    assert.deepEqual(checked[1].context, {
      requesterId: employeeId, resourceType: "requisition", amount: 0, ...input, currency: "USD"
    });
    assert.deepEqual(governanceChecked[0].context, checked[1].context);
    assert.equal((await invoke({ ...body, idempotencyKey: undefined })).status, 400);
    assert.equal((await invoke({ ...body, input: { ...input, requester: "someone-else" } })).status, 400);
    assert.equal((await invoke({ ...body, input: { ...input, currencyCode: "usd" } })).status, 400);
    assert.equal((await invoke({ ...body, input: { ...input, neededByDate: "not-a-date" } })).status, 400);
    assert.equal((await invoke({ ...body, input: { ...input, legalEntityId: "missing" } })).status, 404);
    assert.equal((await invoke(body, "EMP-1")).status, 409);
    readMode = "denied";
    assert.equal((await invoke()).status, 403);
    readMode = "redirect";
    assert.equal((await invoke()).status, 503);
    readMode = "allow";
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502], ["redirect", 503]] as const) {
      mode = testMode;
      assert.equal((await invoke()).status, status, testMode);
    }
    mode = "allow";
    for (const [testMode, status] of [
      ["approval", 503], ["escalation", 503], ["highRisk", 503], ["deny", 403],
      ["error", 503], ["malformed", 502], ["invalid", 502], ["skipped", 503], ["redirect", 503]
    ] as const) {
      governanceMode = testMode;
      assert.equal((await invoke()).status, status, testMode);
      if (testMode === "highRisk") {
        assert.equal((await invoke({ ...body, dryRun: true })).body.result.availability, "NEEDS_APPROVAL");
      }
    }
    governanceMode = "allow";
    assert.equal(policyRedirectsFollowed, 0);
    assert.equal(count(), initial);
    const [first, concurrent] = await Promise.all([invoke(), invoke()]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(concurrent.status, 200, JSON.stringify(concurrent.body));
    assert.deepEqual(first.body.result, concurrent.body.result);
    assert.equal(first.body.result.status, "EXECUTED");
    const id = first.body.result.requisitionId as string;
    assert.equal(count(), initial + 1);
    assert.deepEqual(db.prepare("SELECT requester, state, total_amount FROM p2p_requisition WHERE requisition_id = ?").get(id),
      { requester: employeeId, state: "Draft", total_amount: 0 });
    assert.deepEqual(db.prepare("SELECT requester_id, requisition_id FROM mcp_requisition_creation WHERE requisition_id = ?").get(id),
      { requester_id: employeeId, requisition_id: id });
    const event = db.prepare("SELECT actor, governance_json FROM event WHERE entity_id = ? AND event_type = 'requisition.created'").get(id) as
      { actor: string; governance_json: string };
    assert.equal(JSON.parse(event.actor).id, employeeId);
    assert.equal(JSON.parse(event.governance_json).mcp.viaMcp, true);
    assert.equal(JSON.parse(event.governance_json).mcp.decisionSnapshot.authority.allowed, true);
    mode = "denied";
    assert.deepEqual((await invoke()).body.result, first.body.result);
    mode = "allow";
    assert.equal((await invoke({ ...body, input: { ...input, department: "Other" } })).status, 409);
    const rpc = (args: unknown) => request(meshApp).post("/mesh/mcp-v2/rpc").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token(employeeId)}`).set("MCP-Protocol-Version", "2025-06-18")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: body.functionName, arguments: args } });
    const rpcResult = await rpc({ ...input, idempotencyKey: "creation-rpc" });
    assert.equal(rpcResult.status, 200, JSON.stringify(rpcResult.body));
    assert.equal(rpcResult.body.result.structuredContent.status, "EXECUTED");
    assert.equal((await rpc(input)).body.error.code, -32602);
    assert.equal((await rpc({ ...input, dryRun: true })).body.result.structuredContent.availability, "AVAILABLE");
  } finally {
    mode = "allow";
    readMode = "allow";
    governanceMode = "allow";
  }
});

test("requisition line addition is governed, versioned, idempotent and requester-bound", async () => {
  const creation = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_create_requisition",
      input: { department: "Finance", currencyCode: "USD", neededByDate: "2027-01-01", legalEntityId: "LE-SEED-DEFAULT" },
      idempotencyKey: "line-parent-create"
    });
  assert.equal(creation.status, 200, JSON.stringify(creation.body));
  const requisitionId = creation.body.result.requisitionId as string;
  const current = db.prepare("SELECT version, total_amount FROM p2p_requisition WHERE requisition_id = ?")
    .get(requisitionId) as { version: number; total_amount: number };
  const body = {
    functionName: "p2p_add_requisition_line",
    input: { requisitionId, expectedVersion: current.version, description: "Laptop", quantity: 2, unitPrice: 25 },
    idempotencyKey: "line-add-one"
  };
  const invoke = (value: unknown = body, actor = employeeId) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(actor)}`).send(value);
  try {
    checked = [];
    governanceChecked = [];
    const preview = await invoke({ ...body, dryRun: true, idempotencyKey: undefined });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.result.availability, "AVAILABLE");
    assert.equal(preview.body.result.preview.projectedTotal, 50);
    assert.equal(checked[2].action, "addLine");
    assert.equal((checked[2].context as { requesterId: string }).requesterId, employeeId);
    assert.equal((checked[2].context as { amount: number }).amount, 50);
    assert.deepEqual(governanceChecked[0].context, checked[2].context);
    assert.equal((await invoke({ ...body, idempotencyKey: undefined })).status, 400);
    assert.equal((await invoke({ ...body, input: { ...body.input, quantity: 0 } })).status, 400);
    assert.equal((await invoke({ ...body, input: { ...body.input, expectedVersion: current.version + 1 } })).status, 409);
    assert.equal((await invoke(body, "EMP-1")).status, 409);
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502], ["redirect", 503]] as const) {
      mode = testMode;
      assert.equal((await invoke()).status, status, testMode);
    }
    mode = "allow";
    for (const [testMode, status] of [
      ["approval", 200], ["escalation", 200], ["highRisk", 200], ["deny", 200],
      ["error", 503], ["malformed", 502], ["invalid", 502], ["skipped", 503], ["redirect", 503]
    ] as const) {
      governanceMode = testMode;
      const response = await invoke({ ...body, dryRun: true, idempotencyKey: undefined });
      assert.equal(response.status, status, testMode);
      if (testMode === "approval" || testMode === "escalation" || testMode === "highRisk") {
        assert.equal(response.body.result.availability, "NEEDS_APPROVAL");
      }
      if (testMode === "deny") assert.equal(response.body.result.availability, "BLOCKED_GOVERNANCE");
    }
    governanceMode = "allow";
    const [first, retry] = await Promise.all([invoke(), invoke()]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.deepEqual(first.body.result, retry.body.result);
    assert.equal(first.body.result.version, current.version + 1);
    assert.equal(first.body.result.totalAmount, 50);
    const lineId = first.body.result.requisitionLineId as string;
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM p2p_requisition_line WHERE requisition_line_id = ?").get(lineId)
      .count, 1);
    assert.deepEqual(db.prepare("SELECT requester_id, requisition_id, requisition_line_id FROM mcp_requisition_line_addition WHERE requester_id = ?")
      .get(employeeId), { requester_id: employeeId, requisition_id: requisitionId, requisition_line_id: lineId });
    assert.equal((await invoke({ ...body, input: { ...body.input, description: "Changed" } })).status, 409);
    assert.equal((await invoke({ ...body, input: { ...body.input, expectedVersion: current.version + 1 } })).status, 409);
    const rpc = await request(meshApp).post("/mesh/mcp-v2/rpc").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token(employeeId)}`).set("MCP-Protocol-Version", "2025-06-18")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "p2p_add_requisition_line",
        arguments: { requisitionId, expectedVersion: current.version + 1, description: "Monitor", quantity: 1, unitPrice: 100, idempotencyKey: "line-add-rpc" }
      } });
    assert.equal(rpc.status, 200, JSON.stringify(rpc.body));
    assert.equal(rpc.body.result.structuredContent.status, "EXECUTED");
  } finally {
    mode = "allow";
    readMode = "allow";
    governanceMode = "allow";
  }
});

test("requisition line update and removal are versioned, idempotent and requester-bound", async () => {
  const creation = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_create_requisition",
      input: { department: "Finance", currencyCode: "USD", neededByDate: "2027-01-01", legalEntityId: "LE-SEED-DEFAULT" },
      idempotencyKey: "mutation-parent"
    });
  assert.equal(creation.status, 200, JSON.stringify(creation.body));
  const requisitionId = creation.body.result.requisitionId as string;
  const added = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_add_requisition_line",
      input: { requisitionId, expectedVersion: 1, description: "Original", quantity: 2, unitPrice: 25 },
      idempotencyKey: "mutation-add"
    });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const lineId = added.body.result.requisitionLineId as string;
  const version = added.body.result.version as number;
  const updateBody = {
    functionName: "p2p_update_requisition_line",
    input: { requisitionId, requisitionLineId: lineId, expectedVersion: version, description: "Updated", quantity: 1, unitPrice: 40 },
    idempotencyKey: "mutation-update"
  };
  const invokeUpdate = (value: unknown = updateBody) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(employeeId)}`).send(value);
  const preview = await invokeUpdate({ ...updateBody, dryRun: true, idempotencyKey: undefined });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.result.availability, "AVAILABLE");
  assert.equal(preview.body.result.preview.projectedTotal, 40);
  assert.equal((await invokeUpdate({ ...updateBody, input: { ...updateBody.input, quantity: 0 } })).status, 400);
  assert.equal((await invokeUpdate({ ...updateBody, input: { ...updateBody.input, expectedVersion: version + 1 } })).status, 409);
  assert.equal((await invokeUpdate({ ...updateBody, idempotencyKey: undefined })).status, 400);
  const updated = await invokeUpdate();
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const updatedRetry = await invokeUpdate();
  assert.equal(updatedRetry.status, 200, JSON.stringify(updatedRetry.body));
  assert.deepEqual(updated.body.result, updatedRetry.body.result);
  assert.equal(updated.body.result.version, version + 1);
  assert.equal(updated.body.result.totalAmount, 40);
  const updatedVersion = updated.body.result.version as number;
  const removeBody = {
    functionName: "p2p_remove_requisition_line",
    input: { requisitionId, requisitionLineId: lineId, expectedVersion: updatedVersion },
    idempotencyKey: "mutation-remove"
  };
  const invokeRemove = (value: unknown = removeBody) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(employeeId)}`).send(value);
  const removePreview = await invokeRemove({ ...removeBody, dryRun: true, idempotencyKey: undefined });
  assert.equal(removePreview.status, 200, JSON.stringify(removePreview.body));
  assert.equal(removePreview.body.result.availability, "AVAILABLE");
  assert.equal(removePreview.body.result.preview.projectedTotal, 0);
  const removed = await invokeRemove();
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.result.version, updatedVersion + 1);
  assert.equal(removed.body.result.totalAmount, 0);
  assert.equal((await invokeRemove()).body.result.requisitionLineId, lineId);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM p2p_requisition_line WHERE requisition_line_id = ?").get(lineId).count, 0);
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`).send(removeBody)).status, 409);
});

test("requisition creation rolls back its record and event if provenance persistence fails", async () => {
  const count = () => (db.prepare("SELECT COUNT(*) AS count FROM p2p_requisition").get() as { count: number }).count;
  const events = () => (db.prepare("SELECT COUNT(*) AS count FROM event WHERE event_type = 'requisition.created'").get() as { count: number }).count;
  const before = { requisitions: count(), events: events() };
  db.exec(`CREATE TEMP TRIGGER fail_mcp_requisition_creation BEFORE INSERT ON mcp_requisition_creation
    BEGIN SELECT RAISE(ABORT, 'provenance test failure'); END`);
  try {
    const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token(employeeId)}`).send({
        functionName: "p2p_create_requisition",
        input: { department: "Finance", currencyCode: "USD", neededByDate: "2027-01-01", legalEntityId: "LE-SEED-DEFAULT" },
        idempotencyKey: "creation-rollback"
      });
    assert.equal(result.status, 500);
    assert.deepEqual({ requisitions: count(), events: events() }, before);
  } finally {
    db.exec("DROP TRIGGER fail_mcp_requisition_creation");
  }
});

test("requisition submission creates an immutable proposal and remains Draft until approved", async () => {
  const create = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_create_requisition",
      input: { department: "Finance", currencyCode: "USD", neededByDate: "2027-01-01", legalEntityId: "LE-SEED-DEFAULT" },
      idempotencyKey: "submission-parent"
    });
  assert.equal(create.status, 200, JSON.stringify(create.body));
  const requisitionId = create.body.result.requisitionId as string;
  const add = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_add_requisition_line",
      input: { requisitionId, expectedVersion: 1, description: "Item", quantity: 2, unitPrice: 25 },
      idempotencyKey: "submission-line"
    });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  governanceMode = "approval";
  eligibleApprovers = ["EMP-APPROVER"];
  const body = { functionName: "p2p_submit_requisition", input: { requisitionId }, idempotencyKey: "submission-proposal" };
  const invoke = () => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send(body);
  try {
    checked = [];
    governanceChecked = [];
    const first = await invoke();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.result.status, "PROPOSED");
    assert.equal(first.body.result.preview.state, "Draft");
    const approvalRequestId = first.body.result.approvalRequestId as string;
    const retry = await invoke();
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.result.approvalRequestId, approvalRequestId);
    assert.deepEqual(db.prepare("SELECT state, version FROM p2p_requisition WHERE requisition_id = ?").get(requisitionId),
      { state: "Draft", version: 2 });
    const stored = db.prepare("SELECT request_json, approval_request_id FROM mcp_proposal_request WHERE requester_id = ? AND idempotency_key = ?")
      .get(employeeId, "submission-proposal") as { request_json: string; approval_request_id: string };
    assert.equal(stored.approval_request_id, approvalRequestId);
    const proposal = JSON.parse(stored.request_json);
    assert.equal(proposal.proposal.toolName, "p2p_submit_requisition");
    assert.equal(proposal.proposal.requesterId, employeeId);
    assert.equal(proposal.proposal.entityId, requisitionId);
    assert.equal(proposal.requiredTier >= 1, true);
    assert.equal(governanceChecked[0].action, "p2p_requisition_approved");
  } finally {
    governanceMode = "allow";
  }
});

test("Goods receipt creation is exact-versioned and idempotent", async () => {
  const { createSupplier } = await import("../src/domain/p2p/supplier/supplierService");
  const { createPurchaseOrder, approvePurchaseOrder, sendPurchaseOrder } =
    await import("../src/domain/p2p/purchaseOrder/purchaseOrderService");
  const supplier = createSupplier({ supplierName: "MCP Goods Receipt Supplier" });
  const poDraft = createPurchaseOrder({
    supplierId: supplier.supplier_id, totalAmount: 75, currencyCode: "USD", legalEntityId: "LE-SEED-DEFAULT"
  });
  const poApproved = approvePurchaseOrder(poDraft.po_id);
  const poSent = sendPurchaseOrder(poApproved.po_id);
  const body = {
    functionName: "p2p_create_goods_receipt",
    input: { poId: poSent.po_id, expectedPoVersion: poSent.version },
    idempotencyKey: "goods-receipt-create"
  };
  const invoke = (value: unknown = body, actor = employeeId) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(actor)}`).send(value);
  try {
    const preview = await invoke({ ...body, dryRun: true, idempotencyKey: undefined });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.result.availability, "AVAILABLE");
    assert.equal(preview.body.result.preview.poState, "Sent");
    assert.equal(preview.body.result.preview.amount, 75);
    assert.equal((await invoke({ ...body, idempotencyKey: undefined })).status, 400);
    assert.equal((await invoke({ ...body, input: { poId: poSent.po_id, expectedPoVersion: poSent.version + 1 } })).status, 409);
    assert.equal((await invoke(body, "EMP-1")).status, 409);
    const [first, retry] = await Promise.all([invoke(), invoke()]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.deepEqual(first.body.result, retry.body.result);
    assert.equal(first.body.result.status, "EXECUTED");
    assert.equal(first.body.result.poId, poSent.po_id);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM p2p_goods_receipt WHERE receipt_id = ?")
      .get(first.body.result.receiptId).count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mcp_goods_receipt_create WHERE po_id = ?")
      .get(poSent.po_id).count, 1);
  } finally {
    mode = "allow";
    readMode = "allow";
    governanceMode = "allow";
  }
});

test("Supplier invoice validation is exact-versioned and idempotent", async () => {
  const { createSupplier } = await import("../src/domain/p2p/supplier/supplierService");
  const { createPurchaseOrder, approvePurchaseOrder, sendPurchaseOrder } =
    await import("../src/domain/p2p/purchaseOrder/purchaseOrderService");
  const { createGoodsReceipt, updateGoodsReceiptState } =
    await import("../src/domain/p2p/receipt/goodsReceiptService");
  const { createSupplierInvoiceFromReceipt } =
    await import("../src/domain/p2p/invoice/supplierInvoiceService");
  const supplier = createSupplier({ supplierName: "MCP Invoice Validation Supplier" });
  const poDraft = createPurchaseOrder({
    supplierId: supplier.supplier_id, totalAmount: 95, currencyCode: "USD", legalEntityId: "LE-SEED-DEFAULT"
  });
  const poApproved = approvePurchaseOrder(poDraft.po_id);
  const poSent = sendPurchaseOrder(poApproved.po_id);
  const receipt = createGoodsReceipt(poSent.po_id);
  updateGoodsReceiptState(receipt.receipt_id, "Received");
  updateGoodsReceiptState(receipt.receipt_id, "Accepted", { isPartial: false });
  const invoice = createSupplierInvoiceFromReceipt(receipt.receipt_id, {
    invoiceDate: "2027-01-01", dueDate: "2027-01-31", currencyCode: "USD"
  });
  const body = {
    functionName: "p2p_validate_invoice",
    input: { supplierInvoiceId: invoice.supplier_invoice_id, expectedVersion: invoice.version },
    idempotencyKey: "supplier-invoice-validation"
  };
  const invoke = (value: unknown = body, actor = employeeId) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(actor)}`).send(value);
  try {
    const preview = await invoke({ ...body, dryRun: true, idempotencyKey: undefined });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.result.availability, "AVAILABLE");
    assert.equal(preview.body.result.preview.amount, 95);
    assert.equal(preview.body.result.preview.supplierId, supplier.supplier_id);
    assert.equal((await invoke({ ...body, idempotencyKey: undefined })).status, 400);
    assert.equal((await invoke({ ...body, input: { supplierInvoiceId: invoice.supplier_invoice_id, expectedVersion: invoice.version + 1 } })).status, 409);
    const [first, retry] = await Promise.all([invoke(), invoke()]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.deepEqual(first.body.result, retry.body.result);
    assert.equal(first.body.result.version, invoice.version + 1);
    assert.equal(db.prepare("SELECT state, version FROM p2p_supplier_invoice WHERE supplier_invoice_id = ?")
      .get(invoice.supplier_invoice_id).state, "Validated");
  } finally {
    mode = "allow";
    readMode = "allow";
    governanceMode = "allow";
  }
});

test("Supplier invoice creation uses accepted receipt and server-derived PO amount", async () => {
  const { createSupplier } = await import("../src/domain/p2p/supplier/supplierService");
  const { createPurchaseOrder, approvePurchaseOrder, sendPurchaseOrder } =
    await import("../src/domain/p2p/purchaseOrder/purchaseOrderService");
  const { createGoodsReceipt, updateGoodsReceiptState } =
    await import("../src/domain/p2p/receipt/goodsReceiptService");
  const supplier = createSupplier({ supplierName: "MCP Supplier Invoice Supplier" });
  const poDraft = createPurchaseOrder({
    supplierId: supplier.supplier_id, totalAmount: 125, currencyCode: "USD", legalEntityId: "LE-SEED-DEFAULT"
  });
  const poApproved = approvePurchaseOrder(poDraft.po_id);
  const poSent = sendPurchaseOrder(poApproved.po_id);
  const receipt = createGoodsReceipt(poSent.po_id);
  updateGoodsReceiptState(receipt.receipt_id, "Received");
  const poBeforeAccept = db.prepare("SELECT version FROM p2p_purchase_order WHERE po_id = ?").get(poSent.po_id) as { version: number };
  const accepted = updateGoodsReceiptState(receipt.receipt_id, "Accepted", { isPartial: true });
  void accepted;
  const poAfterAccept = db.prepare("SELECT version FROM p2p_purchase_order WHERE po_id = ?").get(poSent.po_id) as { version: number };
  const body = {
    functionName: "p2p_create_supplier_invoice",
    input: {
      receiptId: receipt.receipt_id,
      expectedReceiptVersion: 3,
      expectedPoVersion: poAfterAccept.version,
      invoiceDate: "2027-01-01",
      dueDate: "2027-01-31",
      currencyCode: "USD"
    },
    idempotencyKey: "supplier-invoice-create"
  };
  const invoke = (value: unknown = body, actor = employeeId) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(actor)}`).send(value);
  try {
    const preview = await invoke({ ...body, dryRun: true, idempotencyKey: undefined });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.result.availability, "AVAILABLE");
    assert.equal(preview.body.result.preview.amountDue, 125);
    assert.equal(preview.body.result.preview.supplierId, supplier.supplier_id);
    assert.equal((await invoke({ ...body, idempotencyKey: undefined })).status, 400);
    assert.equal((await invoke({ ...body, input: { ...body.input, amountDue: 1 } })).status, 400);
    assert.equal((await invoke({ ...body, input: { ...body.input, expectedReceiptVersion: 2 } })).status, 409);
    assert.equal((await invoke({ ...body, input: { ...body.input, expectedPoVersion: poBeforeAccept.version } })).status, 409);
    const [first, retry] = await Promise.all([invoke(), invoke()]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.deepEqual(first.body.result, retry.body.result);
    assert.equal(first.body.result.amountDue, 125);
    assert.equal(first.body.result.supplierId, supplier.supplier_id);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM p2p_supplier_invoice WHERE supplier_invoice_id = ?")
      .get(first.body.result.supplierInvoiceId).count, 1);
  } finally {
    mode = "allow";
    readMode = "allow";
    governanceMode = "allow";
  }
});

test("Goods receipt receive and accept are exact-versioned and idempotent", async () => {
  const { createSupplier } = await import("../src/domain/p2p/supplier/supplierService");
  const { createPurchaseOrder, approvePurchaseOrder, sendPurchaseOrder } =
    await import("../src/domain/p2p/purchaseOrder/purchaseOrderService");
  const { createGoodsReceipt } = await import("../src/domain/p2p/receipt/goodsReceiptService");
  const supplier = createSupplier({ supplierName: "MCP Goods Receipt Mutation Supplier" });
  const poDraft = createPurchaseOrder({
    supplierId: supplier.supplier_id, totalAmount: 75, currencyCode: "USD", legalEntityId: "LE-SEED-DEFAULT"
  });
  const poApproved = approvePurchaseOrder(poDraft.po_id);
  const poSent = sendPurchaseOrder(poApproved.po_id);
  const receipt = createGoodsReceipt(poSent.po_id);
  const receiveBody = {
    functionName: "p2p_goods_receipt_receive",
    input: { receiptId: receipt.receipt_id, expectedReceiptVersion: 1, expectedPoVersion: poSent.version },
    idempotencyKey: "goods-receipt-receive"
  };
  const invokeReceive = (value: unknown = receiveBody) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(employeeId)}`).send(value);
  try {
    const receivePreview = await invokeReceive({ ...receiveBody, dryRun: true, idempotencyKey: undefined });
    assert.equal(receivePreview.status, 200, JSON.stringify(receivePreview.body));
    assert.equal(receivePreview.body.result.availability, "AVAILABLE");
    assert.equal(receivePreview.body.result.preview.targetState, "Received");
    const [received, retry] = await Promise.all([invokeReceive(), invokeReceive()]);
    assert.equal(received.status, 200, JSON.stringify(received.body));
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.deepEqual(received.body.result, retry.body.result);
    assert.equal(received.body.result.state, "Received");
    assert.equal(db.prepare("SELECT state, version FROM p2p_goods_receipt WHERE receipt_id = ?").get(receipt.receipt_id).state, "Received");
    const acceptBody = {
      functionName: "p2p_goods_receipt_accept",
      input: { receiptId: receipt.receipt_id, expectedReceiptVersion: 2, expectedPoVersion: poSent.version, isPartial: true },
      idempotencyKey: "goods-receipt-accept"
    };
    const invokeAccept = (value: unknown = acceptBody) => request(meshApp).post("/mesh/mcp-v2/invoke")
      .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(employeeId)}`).send(value);
    const acceptPreview = await invokeAccept({ ...acceptBody, dryRun: true, idempotencyKey: undefined });
    assert.equal(acceptPreview.status, 200, JSON.stringify(acceptPreview.body));
    assert.equal(acceptPreview.body.result.preview.targetState, "Accepted");
    assert.equal(acceptPreview.body.result.preview.isPartial, true);
    const accepted = await invokeAccept();
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.result.state, "Accepted");
    assert.equal(db.prepare("SELECT state FROM p2p_goods_receipt WHERE receipt_id = ?").get(receipt.receipt_id).state, "Accepted");
    assert.equal(db.prepare("SELECT state FROM p2p_purchase_order WHERE po_id = ?").get(poSent.po_id).state, "PartiallyReceived");
  } finally {
    mode = "allow";
    readMode = "allow";
    governanceMode = "allow";
  }
});

test("Approved purchase order send is exact-versioned and idempotent", async () => {
  const { createSupplier } = await import("../src/domain/p2p/supplier/supplierService");
  const { createPurchaseOrder, approvePurchaseOrder } = await import("../src/domain/p2p/purchaseOrder/purchaseOrderService");
  const supplier = createSupplier({ supplierName: "MCP PO Send Supplier" });
  const po = approvePurchaseOrder(createPurchaseOrder({
    supplierId: supplier.supplier_id, totalAmount: 75, currencyCode: "USD", legalEntityId: "LE-SEED-DEFAULT"
  }).po_id);
  const body = { functionName: "p2p_send_po", input: { poId: po.po_id, expectedVersion: po.version }, idempotencyKey: "po-send-one" };
  const invoke = (value: unknown = body, actor = employeeId) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(actor)}`).send(value);
  try {
    checked = [];
    governanceChecked = [];
    const preview = await invoke({ ...body, dryRun: true, idempotencyKey: undefined });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.result.availability, "AVAILABLE");
    assert.equal(preview.body.result.preview.amount, 75);
    assert.equal((await invoke({ ...body, idempotencyKey: undefined })).status, 400);
    assert.equal((await invoke({ ...body, input: { poId: po.po_id, expectedVersion: po.version + 1 } })).status, 409);
    assert.equal((await invoke(body, "EMP-1")).status, 409);
    const [first, retry] = await Promise.all([invoke(), invoke()]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.deepEqual(first.body.result, retry.body.result);
    assert.equal(first.body.result.version, po.version + 1);
    assert.deepEqual(db.prepare("SELECT state, version FROM p2p_purchase_order WHERE po_id = ?").get(po.po_id),
      { state: "Sent", version: po.version + 1 });
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mcp_po_send WHERE po_id = ?").get(po.po_id).count, 1);
    assert.equal((await invoke({ ...body, input: { poId: po.po_id, expectedVersion: po.version } })).body.status, undefined);
  } finally {
    mode = "allow";
    readMode = "allow";
    governanceMode = "allow";
  }
});

test("Draft purchase order approval creates an immutable proposal and executes exactly once", async () => {
  const { createSupplier } = await import("../src/domain/p2p/supplier/supplierService");
  const { createPurchaseOrder } = await import("../src/domain/p2p/purchaseOrder/purchaseOrderService");
  const supplier = createSupplier({ supplierName: "MCP PO Approval Supplier" });
  const po = createPurchaseOrder({ supplierId: supplier.supplier_id, totalAmount: 75, currencyCode: "USD", legalEntityId: "LE-SEED-DEFAULT" });
  governanceMode = "approval";
  eligibleApprovers = ["EMP-APPROVER"];
  const body = { functionName: "p2p_approve_po", input: { poId: po.po_id }, idempotencyKey: "po-approval-proposal" };
  const invoke = () => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send(body);
  try {
    const preview = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token(employeeId)}`).send({ ...body, dryRun: true, idempotencyKey: undefined });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.result.availability, "NEEDS_APPROVAL");
    const proposed = await invoke();
    assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
    assert.equal(proposed.body.result.status, "PROPOSED");
    const approvalRequestId = proposed.body.result.approvalRequestId as string;
    const retry = await invoke();
    assert.equal(retry.body.result.approvalRequestId, approvalRequestId);
    assert.equal((db.prepare("SELECT state FROM p2p_purchase_order WHERE po_id = ?").get(po.po_id) as { state: string }).state, "Draft");
    const approved = await request(meshApp).post(`/mesh/mcp-approvals/${approvalRequestId}/approve`)
      .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-APPROVER")}`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const record = navigatorDb.prepare(
      "SELECT proposal_json, proposal_hash FROM navigator_mcp_approval WHERE approval_request_id = ?"
    ).get(approvalRequestId) as { proposal_json: string; proposal_hash: string };
    const resolution = navigatorDb.prepare(
      "SELECT resolved_by, resolved_at, required_tier FROM navigator_approval_request WHERE approval_request_id = ?"
    ).get(approvalRequestId) as { resolved_by: string; resolved_at: string; required_tier: number };
    const handoff = {
      approvalRequestId, idempotencyKey: "po-approval-proposal",
      proposal: JSON.parse(record.proposal_json), proposalHash: record.proposal_hash,
      approval: { approverId: resolution.resolved_by, approvedAt: resolution.resolved_at, requiredTier: resolution.required_tier }
    };
    const deliver = (payload: unknown) => {
      const time = String(Date.now());
      const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const assertion = createHmac("sha256", handoffSecret)
        .update(JSON.stringify(["foundation-mcp-execution-v1", time, hash])).digest("hex");
      return request(foundationApp).post("/api/v1/mcp/approved-executions")
        .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
        .set("x-navigator-assertion-time", time).set("x-navigator-assertion-signature", assertion).send(payload);
    };
    const first = await deliver(handoff);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal((db.prepare("SELECT state, version FROM p2p_purchase_order WHERE po_id = ?").get(po.po_id) as { state: string; version: number }).state, "Approved");
    const second = await deliver(handoff);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM mcp_approved_execution WHERE approval_request_id = ?").get(approvalRequestId) as { count: number }).count, 1);
  } finally {
    governanceMode = "allow";
    eligibleApprovers = ["EMP-APPROVER"];
  }
});

test("approved requisition conversion creates PO exactly once", async () => {
  const creation = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_create_requisition",
      input: { department: "Finance", currencyCode: "USD", neededByDate: "2027-01-01", legalEntityId: "LE-SEED-DEFAULT" },
      idempotencyKey: "conversion-parent"
    });
  assert.equal(creation.status, 200, JSON.stringify(creation.body));
  const requisitionId = creation.body.result.requisitionId as string;
  const addition = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_add_requisition_line",
      input: { requisitionId, expectedVersion: 1, description: "Item", quantity: 2, unitPrice: 25 },
      idempotencyKey: "conversion-line"
    });
  assert.equal(addition.status, 200, JSON.stringify(addition.body));
  const { createSupplier } = await import("../src/domain/p2p/supplier/supplierService");
  const supplier = createSupplier({ supplierName: "MCP Conversion Supplier" });
  db.prepare("UPDATE p2p_requisition SET state = 'Approved', version = 3 WHERE requisition_id = ?").run(requisitionId);
  governanceMode = "approval";
  eligibleApprovers = ["EMP-APPROVER"];
  const body = {
    functionName: "p2p_convert_requisition_to_po",
    input: { requisitionId, supplierId: supplier.supplier_id, legalEntityId: "LE-SEED-DEFAULT" },
    idempotencyKey: "conversion-proposal"
  };
  const invoke = () => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send(body);
  try {
    const preview = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token(employeeId)}`).send({ ...body, dryRun: true, idempotencyKey: undefined });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.result.availability, "NEEDS_APPROVAL");
    const proposed = await invoke();
    assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
    assert.equal(proposed.body.result.status, "PROPOSED");
    const approvalRequestId = proposed.body.result.approvalRequestId as string;
    const retry = await invoke();
    assert.equal(retry.body.result.approvalRequestId, approvalRequestId);
    const approved = await request(meshApp).post(`/mesh/mcp-approvals/${approvalRequestId}/approve`)
      .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-APPROVER")}`);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const record = navigatorDb.prepare(
      "SELECT proposal_json, proposal_hash FROM navigator_mcp_approval WHERE approval_request_id = ?"
    ).get(approvalRequestId) as { proposal_json: string; proposal_hash: string };
    const resolution = navigatorDb.prepare(
      "SELECT resolved_by, resolved_at, required_tier FROM navigator_approval_request WHERE approval_request_id = ?"
    ).get(approvalRequestId) as { resolved_by: string; resolved_at: string; required_tier: number };
    const handoff = {
      approvalRequestId, idempotencyKey: "conversion-proposal",
      proposal: JSON.parse(record.proposal_json), proposalHash: record.proposal_hash,
      approval: { approverId: resolution.resolved_by, approvedAt: resolution.resolved_at, requiredTier: resolution.required_tier }
    };
    const deliver = (payload: unknown) => {
      const time = String(Date.now());
      const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const assertion = createHmac("sha256", handoffSecret)
        .update(JSON.stringify(["foundation-mcp-execution-v1", time, hash])).digest("hex");
      return request(foundationApp).post("/api/v1/mcp/approved-executions")
        .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
        .set("x-navigator-assertion-time", time).set("x-navigator-assertion-signature", assertion).send(payload);
    };
    const first = await deliver(handoff);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal((db.prepare("SELECT state FROM p2p_requisition WHERE requisition_id = ?").get(requisitionId) as { state: string }).state,
      "ConvertedToPO");
    const po = db.prepare("SELECT po_id, requisition_id, supplier_id, state, total_amount FROM p2p_purchase_order WHERE requisition_id = ?")
      .get(requisitionId) as { po_id: string; requisition_id: string; supplier_id: string; state: string; total_amount: number };
    assert.equal(po.requisition_id, requisitionId);
    assert.equal(po.supplier_id, supplier.supplier_id);
    assert.equal(po.state, "Draft");
    assert.equal(po.total_amount, 50);
    const second = await deliver(handoff);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM p2p_purchase_order WHERE requisition_id = ?").get(requisitionId) as { count: number }).count, 1);
  } finally {
    governanceMode = "allow";
    eligibleApprovers = ["EMP-APPROVER"];
  }
});

test("approved requisition submission handoff submits exactly once and records approver", async () => {
  const creation = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_create_requisition",
      input: { department: "Finance", currencyCode: "USD", neededByDate: "2027-01-01", legalEntityId: "LE-SEED-DEFAULT" },
      idempotencyKey: "submission-execution-parent"
    });
  assert.equal(creation.status, 200, JSON.stringify(creation.body));
  const requisitionId = creation.body.result.requisitionId as string;
  const addition = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_add_requisition_line",
      input: { requisitionId, expectedVersion: 1, description: "Item", quantity: 1, unitPrice: 50 },
      idempotencyKey: "submission-execution-line"
    });
  assert.equal(addition.status, 200, JSON.stringify(addition.body));
  governanceMode = "approval";
  eligibleApprovers = ["EMP-APPROVER"];
  const proposal = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token(employeeId)}`).send({
      functionName: "p2p_submit_requisition",
      input: { requisitionId },
      idempotencyKey: "submission-execution-proposal"
    });
  assert.equal(proposal.status, 200, JSON.stringify(proposal.body));
  const approvalRequestId = proposal.body.result.approvalRequestId as string;
  const approvalRoute = await request(meshApp).post(`/mesh/mcp-approvals/${approvalRequestId}/approve`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-APPROVER")}`);
  assert.equal(approvalRoute.status, 200, JSON.stringify(approvalRoute.body));
  const navigatorRecord = navigatorDb.prepare(
    "SELECT proposal_json, proposal_hash, requester_id FROM navigator_mcp_approval WHERE approval_request_id = ?"
  ).get(approvalRequestId) as { proposal_json: string; proposal_hash: string; requester_id: string };
  const approval = navigatorDb.prepare(
    "SELECT resolved_by, resolved_at, required_tier FROM navigator_approval_request WHERE approval_request_id = ?"
  ).get(approvalRequestId) as { resolved_by: string; resolved_at: string; required_tier: number };
  const handoff = {
    approvalRequestId, idempotencyKey: "submission-execution-proposal",
    proposal: JSON.parse(navigatorRecord.proposal_json),
    proposalHash: navigatorRecord.proposal_hash,
    approval: { approverId: approval.resolved_by, approvedAt: approval.resolved_at, requiredTier: approval.required_tier }
  };
  const deliver = (payload: unknown) => {
    const time = String(Date.now());
    const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const assertion = createHmac("sha256", handoffSecret)
      .update(JSON.stringify(["foundation-mcp-execution-v1", time, hash])).digest("hex");
    return request(foundationApp).post("/api/v1/mcp/approved-executions")
      .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
      .set("x-navigator-assertion-time", time).set("x-navigator-assertion-signature", assertion).send(payload);
  };
  try {
    const first = await deliver(handoff);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(db.prepare("SELECT state, version FROM p2p_requisition WHERE requisition_id = ?").get(requisitionId),
      { state: "Submitted", version: 3 });
    const event = db.prepare(
      "SELECT actor, governance_json FROM event WHERE entity_id = ? AND event_type = 'requisition.submitted'"
    ).get(requisitionId) as { actor: string; governance_json: string };
    assert.deepEqual(JSON.parse(event.actor), { type: "user", id: employeeId });
    assert.deepEqual(JSON.parse(event.governance_json).mcp,
      { viaMcp: true, approvalRequestId, approverId: "EMP-APPROVER" });
    const retry = await deliver(handoff);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM mcp_approved_execution WHERE approval_request_id = ?").get(approvalRequestId) as { count: number }).count, 1);
    assert.deepEqual(db.prepare("SELECT state, version FROM p2p_requisition WHERE requisition_id = ?").get(requisitionId),
      { state: "Submitted", version: 3 });
  } finally {
    governanceMode = "allow";
    eligibleApprovers = ["EMP-APPROVER"];
  }
});

test("requisition submission preview checks policy and never executes or creates a proposal", async () => {
  const { createRequisition } = await import("../src/domain/p2p/requisition/requisitionService");
  const { addRequisitionLine } = await import("../src/domain/p2p/requisition/requisitionLineService");
  const requisition = createRequisition({ requester: employeeId, currencyCode: "USD" });
  addRequisitionLine({ requisitionId: requisition.requisition_id, description: "Item", quantity: 2, unitPrice: 25 });
  const body = { functionName: "p2p_submit_requisition", input: { requisitionId: requisition.requisition_id }, dryRun: true };
  const invoke = (value: unknown = body, actor = employeeId) => request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(actor)}`).send(value);
  const proposalCount = () => (navigatorDb.prepare("SELECT COUNT(*) AS count FROM navigator_mcp_approval").get() as { count: number }).count;
  const originalCount = proposalCount();
  try {
    checked = [];
    governanceChecked = [];
    const result = await invoke();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.result.availability, "AVAILABLE");
    assert.equal(result.body.result.executionEnabled, false);
    assert.equal(result.body.result.preview.amount, 50);
    assert.equal(checked[1].actorId, employeeId);
    assert.equal(checked[1].action, "approve");
    assert.equal(checked[1].domain, "P2P");
    assert.equal((checked[1].context as { requesterId: string; amount: number }).requesterId, employeeId);
    assert.equal((checked[1].context as { amount: number }).amount, 50);
    assert.equal(governanceChecked[0].action, "p2p_requisition_approved");
    assert.deepEqual(governanceChecked[0].context, checked[1].context);
    const rpc = (args: unknown) => request(meshApp).post("/mesh/mcp-v2/rpc").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token(employeeId)}`).set("MCP-Protocol-Version", "2025-06-18")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: body.functionName, arguments: args } });
    const rpcResult = await rpc({ ...body.input, dryRun: true });
    assert.equal(rpcResult.status, 200, JSON.stringify(rpcResult.body));
    assert.equal(rpcResult.body.result.structuredContent.executionEnabled, false);
    assert.equal((await rpc(body.input)).body.error.code, -32602);
    assert.equal((await invoke({ ...body, dryRun: false, idempotencyKey: "not-enabled" })).status, 409);
    assert.equal((await invoke({ ...body, input: { ...body.input, amount: 0 } })).status, 400);
    assert.equal((await invoke(body, "EMP-1")).status, 409);
    const unverified = createRequisition({ requester: "EMP-1" });
    assert.equal((await invoke({ ...body, input: { requisitionId: unverified.requisition_id } }, "EMP-1")).status, 409);
    readMode = "denied";
    assert.equal((await invoke()).status, 403);
    readMode = "allow";
    db.prepare("UPDATE p2p_requisition SET total_amount = -1 WHERE requisition_id = ?").run(requisition.requisition_id);
    assert.equal((await invoke()).status, 409);
    db.prepare("UPDATE p2p_requisition SET total_amount = 50 WHERE requisition_id = ?").run(requisition.requisition_id);
    for (const [testMode, status, availability] of [
      ["denied", 200, "BLOCKED_AUTHORITY"], ["tier0", 200, "BLOCKED_AUTHORITY"],
      ["contradictory", 200, "BLOCKED_AUTHORITY"], ["error", 503, null], ["malformed", 502, null]
    ] as const) {
      mode = testMode;
      const response = await invoke();
      assert.equal(response.status, status, testMode);
      if (availability) assert.equal(response.body.result.availability, availability);
    }
    mode = "allow";
    for (const [testMode, status, availability] of [
      ["approval", 200, "NEEDS_APPROVAL"], ["escalation", 200, "NEEDS_APPROVAL"],
      ["deny", 200, "BLOCKED_GOVERNANCE"], ["error", 503, null], ["malformed", 502, null],
      ["invalid", 502, null], ["skipped", 503, null]
    ] as const) {
      governanceMode = testMode;
      const response = await invoke();
      assert.equal(response.status, status, testMode);
      if (availability) assert.equal(response.body.result.availability, availability);
    }
    governanceMode = "allow";
    changeRequisitionDuringPolicy = requisition.requisition_id;
    assert.equal((await invoke()).status, 409);
    changeRequisitionDuringPolicy = null;
    assert.deepEqual(db.prepare("SELECT state, version FROM p2p_requisition WHERE requisition_id = ?").get(requisition.requisition_id),
      { state: "Draft", version: 2 });
    db.prepare("UPDATE p2p_requisition SET state = 'Submitted' WHERE requisition_id = ?").run(requisition.requisition_id);
    assert.equal((await invoke()).status, 409);
    assert.equal(proposalCount(), originalCount);
  } finally {
    mode = "allow";
    readMode = "allow";
    governanceMode = "allow";
    changeRequisitionDuringPolicy = null;
  }
});

test("requisition lines are scoped, paginated and require parent and line authority", async () => {
  const { createRequisition } = await import("../src/domain/p2p/requisition/requisitionService");
  const { addRequisitionLine } = await import("../src/domain/p2p/requisition/requisitionLineService");
  const requisition = createRequisition({ requester: "PRIVATE-REQUESTER", currencyCode: "USD" });
  const other = createRequisition({ requester: "OTHER-REQUESTER", currencyCode: "USD" });
  const add = (requisitionId: string, description: string) =>
    addRequisitionLine({ requisitionId, description, quantity: 2, unitPrice: 25 }).line.requisition_line_id;
  const ids = ["First", "Second", "Third"].map((description) => add(requisition.requisition_id, description)).sort();
  add(other.requisition_id, "OTHER-REQUISITION-LINE");
  const invoke = (input: Record<string, unknown>) => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`).send({ functionName: "p2p_list_requisition_lines", input });
  const base = { requisitionId: requisition.requisition_id, limit: 2 };
  try {
    checked = [];
    const first = await invoke(base);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.headers["cache-control"], "no-store");
    assert.deepEqual(checked.map((check) => (check.context as { resourceType: string }).resourceType),
      ["requisition", "requisition_line"]);
    assert.deepEqual(first.body.result.lines.map((line: { requisition_line_id: string }) => line.requisition_line_id), ids.slice(0, 2));
    assert.equal(first.body.result.nextCursor, ids[1]);
    assert.equal(first.body.result.lines[0].line_total, 50);
    assert.equal(JSON.stringify(first.body).includes("PRIVATE-REQUESTER"), false);
    assert.equal(JSON.stringify(first.body).includes("OTHER-REQUISITION-LINE"), false);
    const last = await invoke({ ...base, cursor: first.body.result.nextCursor });
    assert.equal(last.status, 200, JSON.stringify(last.body));
    assert.deepEqual(last.body.result.lines.map((line: { requisition_line_id: string }) => line.requisition_line_id), ids.slice(2));
    assert.equal(last.body.result.nextCursor, null);
    const empty = await invoke({ requisitionId: requisition.requisition_id, cursor: ids[2] });
    assert.deepEqual(empty.body.result.lines, []);
    assert.equal(empty.body.result.nextCursor, null);
    const rpc = await request(meshApp).post("/mesh/mcp-v2/rpc").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`).set("MCP-Protocol-Version", "2025-06-18")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "p2p_list_requisition_lines", arguments: base } });
    assert.equal(rpc.status, 200, JSON.stringify(rpc.body));
    assert.equal(rpc.body.result.structuredContent.nextCursor, ids[1]);
    for (const input of [{ ...base, limit: 0 }, { ...base, limit: 101 }, { ...base, cursor: "" }, { ...base, fields: ["requester"] }]) {
      assert.equal((await invoke(input)).status, 400);
    }
    assert.equal((await invoke({ requisitionId: "missing" })).status, 404);
    deniedReadResource = "requisition";
    assert.equal((await invoke(base)).status, 403);
    deniedReadResource = "requisition_line";
    assert.equal((await invoke(base)).status, 403);
    deniedReadResource = null;
    readMode = "error";
    assert.equal((await invoke(base)).status, 503);
  } finally {
    deniedReadResource = null;
    readMode = "allow";
  }
});

test("requisition line pages honor the default and maximum limits", async () => {
  const { createRequisition } = await import("../src/domain/p2p/requisition/requisitionService");
  const requisition = createRequisition({ requester: "PAGE-TEST", currencyCode: "USD" });
  const prefix = `REQ-L-PAGE-${randomUUID()}-`;
  const insert = db.prepare(`INSERT INTO p2p_requisition_line
    (requisition_line_id, requisition_id, description, quantity, unit_price, line_total, created_at)
    VALUES (?, ?, 'Item', 1, 1, 1, ?)`);
  db.transaction(() => {
    for (let index = 0; index < 101; index++) {
      insert.run(`${prefix}${String(index).padStart(3, "0")}`, requisition.requisition_id, new Date().toISOString());
    }
  })();
  const invoke = (input: Record<string, unknown>) => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`).send({ functionName: "p2p_list_requisition_lines", input });
  const firstDefault = await invoke({ requisitionId: requisition.requisition_id });
  assert.equal(firstDefault.status, 200, JSON.stringify(firstDefault.body));
  assert.equal(firstDefault.body.result.lines.length, 25);
  assert.equal(firstDefault.body.result.nextCursor, `${prefix}024`);
  const maximum = await invoke({ requisitionId: requisition.requisition_id, limit: 100 });
  assert.equal(maximum.status, 200, JSON.stringify(maximum.body));
  assert.equal(maximum.body.result.lines.length, 100);
  assert.equal(maximum.body.result.nextCursor, `${prefix}099`);
  const last = await invoke({ requisitionId: requisition.requisition_id, limit: 100, cursor: maximum.body.result.nextCursor });
  assert.equal(last.status, 200, JSON.stringify(last.body));
  assert.equal(last.body.result.lines.length, 1);
  assert.equal(last.body.result.lines[0].requisition_line_id, `${prefix}100`);
  assert.equal(last.body.result.nextCursor, null);
});

test("purchase-order lookup enforces P2P authority and excludes supplier, requisition and amount", async () => {
  const timestamp = new Date().toISOString();
  const supplierId = `SUP-PO-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_supplier (supplier_id, supplier_name, status, created_at, updated_at)
    VALUES (?, 'Private PO Supplier', 'Active', ?, ?)`).run(supplierId, timestamp, timestamp);
  const requisitionId = `REQ-PO-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_requisition
    (requisition_id, requester, state, total_amount, created_at, updated_at)
    VALUES (?, 'PRIVATE-PO-REQUESTER', 'Approved', 100, ?, ?)`)
    .run(requisitionId, timestamp, timestamp);
  const poId = `PO-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_purchase_order
    (po_id, requisition_id, supplier_id, state, total_amount, created_at, updated_at)
    VALUES (?, ?, ?, 'Approved', 777777.77, ?, ?)`)
    .run(poId, requisitionId, supplierId, timestamp, timestamp);
  const body = { functionName: "p2p_find_purchase_order", input: { text: poId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-PURCHASE-ORDER")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: poId, label: poId, score: 1 }]);
  assert.equal(result.body.result.resolved, poId);
  assert.deepEqual(checked, [{
    actorId: "EMP-PURCHASE-ORDER", action: "read", domain: "P2P",
    context: { requesterId: "EMP-PURCHASE-ORDER", resourceType: "purchase_order" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [supplierId, requisitionId, "Approved", "777777.77", "Private PO Supplier"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("goods-receipt lookup enforces P2P authority and excludes PO and receive details", async () => {
  const timestamp = new Date().toISOString();
  const supplierId = `SUP-GR-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_supplier (supplier_id, supplier_name, status, created_at, updated_at)
    VALUES (?, 'Private Receipt Supplier', 'Active', ?, ?)`).run(supplierId, timestamp, timestamp);
  const poId = `PO-GR-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_purchase_order
    (po_id, requisition_id, supplier_id, state, total_amount, created_at, updated_at)
    VALUES (?, NULL, ?, 'Approved', 555555.55, ?, ?)`)
    .run(poId, supplierId, timestamp, timestamp);
  const receiptId = `GR-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_goods_receipt
    (receipt_id, po_id, state, received_at, created_at, updated_at)
    VALUES (?, ?, 'Received', '2099-12-31T23:59:59Z', ?, ?)`)
    .run(receiptId, poId, timestamp, timestamp);
  const body = { functionName: "p2p_find_goods_receipt", input: { text: receiptId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-GOODS-RECEIPT")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: receiptId, label: "Received", score: 1 }]);
  assert.equal(result.body.result.resolved, receiptId);
  assert.deepEqual(checked, [{
    actorId: "EMP-GOODS-RECEIPT", action: "read", domain: "P2P",
    context: { requesterId: "EMP-GOODS-RECEIPT", resourceType: "goods_receipt" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [poId, "2099-12-31", "555555.55", "Private Receipt Supplier"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("supplier-invoice lookup enforces P2P authority and excludes PO and amounts", async () => {
  const timestamp = new Date().toISOString();
  const supplierId = `SUP-INVOICE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_supplier (supplier_id, supplier_name, status, created_at, updated_at)
    VALUES (?, 'Private Invoice Supplier', 'Active', ?, ?)`).run(supplierId, timestamp, timestamp);
  const poId = `PO-INVOICE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_purchase_order
    (po_id, requisition_id, supplier_id, state, total_amount, created_at, updated_at)
    VALUES (?, NULL, ?, 'Approved', 666666.66, ?, ?)`)
    .run(poId, supplierId, timestamp, timestamp);
  const invoiceId = `INV-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_supplier_invoice
    (supplier_invoice_id, po_id, state, amount_due, amount_paid, created_at, updated_at)
    VALUES (?, ?, 'Submitted', 777777.77, 123.45, ?, ?)`)
    .run(invoiceId, poId, timestamp, timestamp);
  const body = { functionName: "p2p_find_supplier_invoice", input: { text: invoiceId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-SUPPLIER-INVOICE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: invoiceId, label: "Submitted", score: 1 }]);
  assert.equal(result.body.result.resolved, invoiceId);
  assert.deepEqual(checked, [{
    actorId: "EMP-SUPPLIER-INVOICE", action: "read", domain: "P2P",
    context: { requesterId: "EMP-SUPPLIER-INVOICE", resourceType: "supplier_invoice" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [poId, "666666.66", "777777.77", "123.45", "Private Invoice Supplier"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("AP-payment lookup enforces P2P authority and excludes invoice, amount and execution", async () => {
  const timestamp = new Date().toISOString();
  const supplierId = `SUP-PAY-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_supplier (supplier_id, supplier_name, status, created_at, updated_at)
    VALUES (?, 'Private Payment Supplier', 'Active', ?, ?)`).run(supplierId, timestamp, timestamp);
  const poId = `PO-PAY-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_purchase_order
    (po_id, requisition_id, supplier_id, state, total_amount, created_at, updated_at)
    VALUES (?, NULL, ?, 'Approved', 100, ?, ?)`)
    .run(poId, supplierId, timestamp, timestamp);
  const invoiceId = `INV-PAY-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_supplier_invoice
    (supplier_invoice_id, po_id, state, amount_due, amount_paid, created_at, updated_at)
    VALUES (?, ?, 'Approved', 555555.55, 0, ?, ?)`)
    .run(invoiceId, poId, timestamp, timestamp);
  const paymentId = `PAY-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_ap_payment
    (ap_payment_id, supplier_invoice_id, state, amount, executed_at, created_at, updated_at)
    VALUES (?, ?, 'Executed', 777777.77, '2099-12-31T23:59:59Z', ?, ?)`)
    .run(paymentId, invoiceId, timestamp, timestamp);
  const body = { functionName: "p2p_find_ap_payment", input: { text: paymentId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-AP-PAYMENT")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: paymentId, label: "Executed", score: 1 }]);
  assert.equal(result.body.result.resolved, paymentId);
  assert.deepEqual(checked, [{
    actorId: "EMP-AP-PAYMENT", action: "read", domain: "P2P",
    context: { requesterId: "EMP-AP-PAYMENT", resourceType: "ap_payment" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [invoiceId, "777777.77", "2099-12-31", "555555.55", "Private Payment Supplier"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("requisition-line lookup enforces P2P authority and excludes requisition and commercial fields", async () => {
  const timestamp = new Date().toISOString();
  const requisitionId = `REQ-LINE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_requisition
    (requisition_id, requester, state, total_amount, created_at, updated_at)
    VALUES (?, 'PRIVATE-LINE-REQUESTER', 'Draft', 999999.99, ?, ?)`)
    .run(requisitionId, timestamp, timestamp);
  const lineId = `REQ-LINE-ID-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_requisition_line
    (requisition_line_id, requisition_id, description, quantity, unit_price, line_total, created_at)
    VALUES (?, ?, 'Private MCP Laptop Line', 123.45, 888.88, 109740.00, ?)`)
    .run(lineId, requisitionId, timestamp);
  const body = { functionName: "p2p_find_requisition_line", input: { text: lineId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-REQUISITION-LINE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: lineId, label: "Private MCP Laptop Line", score: 1 }]);
  assert.equal(result.body.result.resolved, lineId);
  assert.deepEqual(checked, [{
    actorId: "EMP-REQUISITION-LINE", action: "read", domain: "P2P",
    context: { requesterId: "EMP-REQUISITION-LINE", resourceType: "requisition_line" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [requisitionId, "123.45", "888.88", "109740", "999999.99"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("purchase-order-line lookup enforces P2P authority and excludes PO and commercial fields", async () => {
  const timestamp = new Date().toISOString();
  const supplierId = `SUP-POL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_supplier (supplier_id, supplier_name, status, created_at, updated_at)
    VALUES (?, 'Private PO Line Supplier', 'Active', ?, ?)`).run(supplierId, timestamp, timestamp);
  const poId = `PO-POL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_purchase_order
    (po_id, requisition_id, supplier_id, state, total_amount, created_at, updated_at)
    VALUES (?, NULL, ?, 'Approved', 999999.99, ?, ?)`)
    .run(poId, supplierId, timestamp, timestamp);
  const poLineId = `PO-LINE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_purchase_order_line
    (po_line_id, po_id, description, quantity, unit_price, line_total, created_at)
    VALUES (?, ?, 'Private MCP Server Line', 123.45, 888.88, 109740.00, ?)`)
    .run(poLineId, poId, timestamp);
  const body = { functionName: "p2p_find_purchase_order_line", input: { text: poLineId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-PURCHASE-ORDER-LINE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: poLineId, label: "Private MCP Server Line", score: 1 }]);
  assert.equal(result.body.result.resolved, poLineId);
  assert.deepEqual(checked, [{
    actorId: "EMP-PURCHASE-ORDER-LINE", action: "read", domain: "P2P",
    context: { requesterId: "EMP-PURCHASE-ORDER-LINE", resourceType: "purchase_order_line" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [poId, "123.45", "888.88", "109740", "999999.99", "Private PO Line Supplier"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("supplier-invoice timesheet-accrual lookup exposes only accrual IDs", async () => {
  const timestamp = new Date().toISOString();
  const supplierId = `SUP-ACCRUAL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_supplier (supplier_id, supplier_name, status, created_at, updated_at)
    VALUES (?, 'Private Accrual Supplier', 'Active', ?, ?)`).run(supplierId, timestamp, timestamp);
  const poId = `PO-ACCRUAL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_purchase_order
    (po_id, requisition_id, supplier_id, state, total_amount, created_at, updated_at)
    VALUES (?, NULL, ?, 'Approved', 100, ?, ?)`)
    .run(poId, supplierId, timestamp, timestamp);
  const invoiceId = `INV-ACCRUAL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO p2p_supplier_invoice
    (supplier_invoice_id, po_id, state, amount_due, amount_paid, created_at, updated_at)
    VALUES (?, ?, 'Submitted', 888.88, 0, ?, ?)`)
    .run(invoiceId, poId, timestamp, timestamp);

  db.prepare(`DROP TABLE IF EXISTS h2r_contractor_accrual`).run();
  db.prepare(`CREATE TABLE h2r_contractor_accrual (
    accrual_id TEXT PRIMARY KEY,
    supplier_id TEXT,
    project_id TEXT,
    gl_journal_id TEXT,
    status TEXT,
    supplier_invoice_id TEXT,
    created_at TEXT,
    updated_at TEXT
  )`).run();
  const accrualId = `ACCRUAL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_contractor_accrual
    (accrual_id, supplier_id, project_id, gl_journal_id, status, supplier_invoice_id, created_at, updated_at)
    VALUES (?, ?, 'PRIVATE-PROJECT', 'PRIVATE-JOURNAL', 'Accrued', ?, ?, ?)`)
    .run(accrualId, supplierId, invoiceId, timestamp, timestamp);
  db.prepare(`INSERT INTO p2p_supplier_invoice_timesheet_accrual
    (supplier_invoice_id, accrual_id, matched_amount, created_at)
    VALUES (?, ?, 777777.77, ?)`)
    .run(invoiceId, accrualId, timestamp);

  const body = { functionName: "p2p_find_supplier_invoice_timesheet_accrual", input: { text: accrualId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVOICE-ACCRUAL")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: accrualId, label: accrualId, score: 1 }]);
  assert.equal(result.body.result.resolved, accrualId);
  assert.deepEqual(checked, [{
    actorId: "EMP-INVOICE-ACCRUAL", action: "read", domain: "P2P",
    context: { requesterId: "EMP-INVOICE-ACCRUAL", resourceType: "supplier_invoice_timesheet_accrual" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [invoiceId, "777777.77", "PRIVATE-PROJECT", "PRIVATE-JOURNAL", "Private Accrual Supplier"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("H2R contractor-accrual lookup exposes only accrual ID and status", async () => {
  const timestamp = new Date().toISOString();
  const contractorColumns = db.prepare(`PRAGMA table_info("h2r_contractor_accrual")`).all() as Array<{ name: string }>;
  if (contractorColumns.some((column) => column.name === "timesheet_line_id")) {
    db.prepare(`DROP TABLE IF EXISTS h2r_contractor_accrual`).run();
    db.prepare(`CREATE TABLE h2r_contractor_accrual (
      accrual_id TEXT PRIMARY KEY,
      supplier_id TEXT,
      project_id TEXT,
      gl_journal_id TEXT,
      status TEXT,
      supplier_invoice_id TEXT,
      created_at TEXT,
      updated_at TEXT
    )`).run();
  }
  const accrualId = `CONTRACTOR-ACCRUAL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_contractor_accrual
    (accrual_id, supplier_id, project_id, gl_journal_id, status, supplier_invoice_id, created_at, updated_at)
    VALUES (?, 'PRIVATE-SUPPLIER', 'PRIVATE-PROJECT', 'PRIVATE-JOURNAL', 'Accrued',
     'PRIVATE-INVOICE', ?, ?)`)
    .run(accrualId, timestamp, timestamp);

  const body = { functionName: "h2r_find_contractor_accrual", input: { text: accrualId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-CONTRACTOR-ACCRUAL")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: accrualId, label: "Accrued", score: 1 }]);
  assert.equal(result.body.result.resolved, accrualId);
  assert.deepEqual(checked, [{
    actorId: "EMP-CONTRACTOR-ACCRUAL", action: "read", domain: "H2R",
    context: { requesterId: "EMP-CONTRACTOR-ACCRUAL", resourceType: "contractor_accrual" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of ["PRIVATE-TIMESHEET-LINE", "PRIVATE-LABOR-ENTRY", "PRIVATE-CONTRACTOR",
    "PRIVATE-RATE", "PRIVATE-SUPPLIER", "PRIVATE-PROJECT", "GBP", "987654.32",
    "PRIVATE-JOURNAL", "PRIVATE-INVOICE"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("supplier lookup fails closed on identity and P2P authority failures", async () => {
  const body = { functionName: "p2p_find_supplier", input: { text: "MCP Lookup Supplier" } };
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("x-actor-id", "EMP-SUPPLIER").send(body)).status, 401);
  assert.equal((await request(foundationApp).post("/api/v1/mcp/v2/invoke")
    .set(headers(body, "EMP-SUPPLIER", String(Date.now()), "incorrect-secret"))
    .send(body)).status, 401);
  try {
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
      readMode = testMode;
      const response = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-SUPPLIER")}`).send(body);
      assert.equal(response.status, status, testMode);
      assert.equal(response.body.result, undefined);
      assert.equal(response.headers["cache-control"], "no-store");
    }
  } finally {
    readMode = "allow";
  }
});

test("customer lookup enforces O2C authority and exposes only name and ID matches", async () => {
  const { createCustomer } = await import("../src/domain/o2c/customer/customerService");
  const first = createCustomer({
    customerName: "MCP Lookup Customer", email: "private-customer-one@example.test",
    billingAddress: "private-billing-address", shippingAddress: "private-shipping-address"
  }) as { customer_id: string };
  const second = createCustomer({ customerName: "MCP Lookup Customer Two", email: "private-customer-two@example.test" }) as { customer_id: string };
  const invoke = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-CUSTOMER")}`).set("x-actor-id", "EMP-SPOOF")
      .send({ functionName: "o2c_find_customer", input, ...extra });
  checked = [];
  const unique = await invoke({ text: first.customer_id });
  assert.equal(unique.status, 200, JSON.stringify(unique.body));
  assert.equal(unique.headers["cache-control"], "no-store");
  assert.deepEqual(unique.body.result.candidates, [{ id: first.customer_id, label: "MCP Lookup Customer", score: 1 }]);
  assert.equal(unique.body.result.resolved, first.customer_id);
  assert.deepEqual(checked, [{
    actorId: "EMP-CUSTOMER", action: "read", domain: "O2C",
    context: { requesterId: "EMP-CUSTOMER", resourceType: "customer" }
  }]);
  const multiple = await invoke({ text: "MCP Lookup Customer", limit: 1 });
  assert.equal(multiple.status, 200);
  assert.equal(multiple.body.result.ambiguous, true);
  assert.equal(multiple.body.result.resolved, undefined);
  assert.equal(multiple.body.result.candidates.length, 1);
  const all = await invoke({ text: "MCP Lookup Customer" });
  assert.deepEqual(new Set(all.body.result.candidates.map((candidate: { id: string }) => candidate.id)),
    new Set([first.customer_id, second.customer_id]));
  for (const candidate of all.body.result.candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), ["id", "label", "score"]);
  }
  assert.equal(JSON.stringify(all.body.result).includes("private"), false);
  assert.deepEqual((await invoke({ text: "private-customer-one@example.test" })).body.result.candidates, []);
  assert.deepEqual((await invoke({ text: "private-billing-address" })).body.result.candidates, []);
  assert.deepEqual((await invoke({ text: "MCP Lookup Customer%" })).body.result.candidates, []);
  assert.equal((await invoke({ text: "Customer", fields: ["email"] })).status, 400);
  assert.equal((await invoke({ text: "Customer", limit: 26 })).status, 400);
  assert.equal((await invoke({ text: "   " })).status, 400);
  assert.equal((await invoke({ text: "Customer" }, { dryRun: true })).status, 400);

  const { invokeMcpTool } = await import("../src/api/mcp/mcp.routes");
  const legacy = await invokeMcpTool("o2c_find_customer", { text: "private-customer-one@example.test" }, { type: "user", id: "EMP-CUSTOMER" }) as { candidates: Array<{ id: string }> };
  assert.equal(legacy.candidates[0].id, first.customer_id);

  const insert = db.prepare("INSERT INTO o2c_customer (customer_id, customer_name, status, created_at, updated_at) VALUES (?, ?, 'Draft', ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < 201; i++) insert.run(`CUST-MCP-BOUND-${i}`, "MCP Customer Bound", "2026-01-01", "2026-01-01");
  })();
  const bounded = await invoke({ text: "MCP Customer Bound", limit: 25 });
  assert.equal(bounded.status, 200);
  assert.equal(bounded.body.result.candidates.length, 25);
  assert.equal(bounded.body.result.ambiguous, true);
  assert.equal(bounded.body.result.resolved, undefined);
});

test("customer lookup fails closed on identity and O2C authority failures", async () => {
  const body = { functionName: "o2c_find_customer", input: { text: "MCP Lookup Customer" } };
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("x-actor-id", "EMP-CUSTOMER").send(body)).status, 401);
  assert.equal((await request(foundationApp).post("/api/v1/mcp/v2/invoke")
    .set(headers(body, "EMP-CUSTOMER", String(Date.now()), "incorrect-secret"))
    .send(body)).status, 401);
  try {
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
      readMode = testMode;
      const response = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-CUSTOMER")}`).send(body);
      assert.equal(response.status, status, testMode);
      assert.equal(response.body.result, undefined);
      assert.equal(response.headers["cache-control"], "no-store");
    }
  } finally {
    readMode = "allow";
  }
});

test("legal entity lookup enforces R2R authority and returns only minimal candidates", async () => {
  const { createLegalEntity } = await import("../src/domain/r2r/legalEntity/legalEntityService");
  const first = createLegalEntity({ name: "MCP Lookup Legal Entity", currencyCode: "USD", locale: "private-locale" }) as { legal_entity_id: string };
  const second = createLegalEntity({ name: "MCP Lookup Legal Entity Two", currencyCode: "EUR" }) as { legal_entity_id: string };
  legalEntityId = first.legal_entity_id;
  const invoke = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-LEGAL-ENTITY")}`).set("x-actor-id", "EMP-SPOOF")
      .send({ functionName: "r2r_find_legal_entity", input, ...extra });
  checked = [];
  const unique = await invoke({ text: first.legal_entity_id });
  assert.equal(unique.status, 200, JSON.stringify(unique.body));
  assert.equal(unique.headers["cache-control"], "no-store");
  assert.deepEqual(unique.body.result.candidates, [{ id: first.legal_entity_id, label: "MCP Lookup Legal Entity", score: 1 }]);
  assert.equal(unique.body.result.resolved, first.legal_entity_id);
  assert.deepEqual(checked, [{
    actorId: "EMP-LEGAL-ENTITY", action: "read", domain: "R2R",
    context: { requesterId: "EMP-LEGAL-ENTITY", resourceType: "legal_entity" }
  }]);
  const multiple = await invoke({ text: "MCP Lookup Legal Entity", limit: 1 });
  assert.equal(multiple.status, 200);
  assert.equal(multiple.body.result.ambiguous, true);
  assert.equal(multiple.body.result.resolved, undefined);
  assert.equal(multiple.body.result.candidates.length, 1);
  const all = await invoke({ text: "MCP Lookup Legal Entity" });
  assert.deepEqual(new Set(all.body.result.candidates.map((candidate: { id: string }) => candidate.id)),
    new Set([first.legal_entity_id, second.legal_entity_id]));
  for (const candidate of all.body.result.candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), ["id", "label", "score"]);
  }
  assert.equal(JSON.stringify(all.body.result).includes("USD"), false);
  assert.equal(JSON.stringify(all.body.result).includes("private-locale"), false);
  assert.deepEqual((await invoke({ text: "USD" })).body.result.candidates, []);
  assert.deepEqual((await invoke({ text: "private-locale" })).body.result.candidates, []);
  assert.deepEqual((await invoke({ text: "MCP Lookup Legal%" })).body.result.candidates, []);
  assert.equal((await invoke({ text: "Legal Entity", fields: ["currency_code"] })).status, 400);
  assert.equal((await invoke({ text: "Legal Entity", limit: 26 })).status, 400);
  assert.equal((await invoke({ text: "   " })).status, 400);
  assert.equal((await invoke({ text: "Legal Entity" }, { dryRun: true })).status, 400);

  const { invokeMcpTool } = await import("../src/api/mcp/mcp.routes");
  const legacy = await invokeMcpTool("r2r_find_legal_entity", { text: "MCP Lookup Legal Entity" }, { type: "user", id: "EMP-LEGAL-ENTITY" }) as { candidates: Array<{ id: string }> };
  assert.ok(legacy.candidates.some((candidate) => candidate.id === first.legal_entity_id));

  const insert = db.prepare("INSERT INTO r2r_legal_entity (legal_entity_id, name, currency_code, created_at, updated_at) VALUES (?, ?, 'USD', ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < 201; i++) insert.run(`LE-MCP-BOUND-${i}`, "MCP Legal Entity Bound", "2026-01-01", "2026-01-01");
  })();
  const bounded = await invoke({ text: "MCP Legal Entity Bound", limit: 25 });
  assert.equal(bounded.status, 200);
  assert.equal(bounded.body.result.candidates.length, 25);
  assert.equal(bounded.body.result.ambiguous, true);
  assert.equal(bounded.body.result.resolved, undefined);
});

test("legal entity lookup fails closed on identity and R2R authority failures", async () => {
  const body = { functionName: "r2r_find_legal_entity", input: { text: "MCP Lookup Legal Entity" } };
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("x-actor-id", "EMP-LEGAL-ENTITY").send(body)).status, 401);
  assert.equal((await request(foundationApp).post("/api/v1/mcp/v2/invoke")
    .set(headers(body, "EMP-LEGAL-ENTITY", String(Date.now()), "incorrect-secret"))
    .send(body)).status, 401);
  try {
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
      readMode = testMode;
      const response = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-LEGAL-ENTITY")}`).send(body);
      assert.equal(response.status, status, testMode);
      assert.equal(response.body.result, undefined);
      assert.equal(response.headers["cache-control"], "no-store");
    }
  } finally {
    readMode = "allow";
  }
});

test("inventory SKU lookup enforces INV authority and returns only SKU code candidates", async () => {
  const skuId = `SKU-MCP-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  db.prepare(`INSERT INTO inv_sku
    (sku_id, sku_code, description, uom, valuation_method, standard_cost, created_at, updated_at)
    VALUES (?, ?, ?, 'EA', 'standard', 987.65, ?, ?)`)
    .run(skuId, "MCP-LOOKUP-SKU", "private description", timestamp, timestamp);
  const body = { functionName: "inv_find_sku", input: { text: "MCP-LOOKUP-SKU" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: skuId, label: "MCP-LOOKUP-SKU", score: 1 }]);
  assert.equal(result.body.result.resolved, skuId);
  assert.deepEqual(checked, [{
    actorId: "EMP-INVENTORY", action: "read", domain: "INV",
    context: { requesterId: "EMP-INVENTORY", resourceType: "sku" }
  }]);
  assert.equal(JSON.stringify(result.body.result).includes("private description"), false);
  assert.equal(JSON.stringify(result.body.result).includes("987.65"), false);
  assert.deepEqual((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`)
    .send({ functionName: "inv_find_sku", input: { text: "private description" } })).body.result.candidates, []);
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`)
    .send({ functionName: "inv_find_sku", input: { text: "MCP-LOOKUP-SKU", fields: ["standard_cost"] } })).status, 400);
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`)
    .send({ functionName: "inv_find_sku", input: { text: "MCP-LOOKUP-SKU", limit: 26 } })).status, 400);
});

test("inventory SKU lookup fails closed on identity and INV authority failures", async () => {
  const body = { functionName: "inv_find_sku", input: { text: "MCP-LOOKUP-SKU" } };
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("x-actor-id", "EMP-INVENTORY").send(body)).status, 401);
  try {
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
      readMode = testMode;
      const response = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`).send(body);
      assert.equal(response.status, status, testMode);
      assert.equal(response.body.result, undefined);
      assert.equal(response.headers["cache-control"], "no-store");
    }
  } finally {
    readMode = "allow";
  }
});

test("inventory organization lookup enforces INV authority and returns only name and ID candidates", async () => {
  const organizationId = `ORG-MCP-${randomUUID()}`;
  const timestamp = new Date().toISOString();
  db.prepare(`INSERT INTO inv_organization
    (organization_id, name, inventory_asset_account_code, cogs_account_code, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(organizationId, "MCP Inventory Warehouse", "PRIVATE-INVENTORY-ASSET", "PRIVATE-COST-OF-GOODS", timestamp, timestamp);
  const body = { functionName: "inv_find_organization", input: { text: "MCP Inventory Warehouse" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: organizationId, label: "MCP Inventory Warehouse", score: 1 }]);
  assert.equal(result.body.result.resolved, organizationId);
  assert.deepEqual(checked, [{
    actorId: "EMP-INVENTORY", action: "read", domain: "INV",
    context: { requesterId: "EMP-INVENTORY", resourceType: "organization" }
  }]);
  assert.equal(JSON.stringify(result.body.result).includes("PRIVATE-INVENTORY-ASSET"), false);
  assert.equal(JSON.stringify(result.body.result).includes("PRIVATE-COST-OF-GOODS"), false);
  assert.deepEqual((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`)
    .send({ functionName: "inv_find_organization", input: { text: "PRIVATE-INVENTORY-ASSET" } })).body.result.candidates, []);
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`)
    .send({ functionName: "inv_find_organization", input: { text: "MCP Inventory Warehouse", fields: ["cogs_account_code"] } })).status, 400);
});

test("inventory organization lookup fails closed on INV authority failures", async () => {
  const body = { functionName: "inv_find_organization", input: { text: "MCP Inventory Warehouse" } };
  try {
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
      readMode = testMode;
      const response = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`).send(body);
      assert.equal(response.status, status, testMode);
      assert.equal(response.body.result, undefined);
      assert.equal(response.headers["cache-control"], "no-store");
    }
  } finally {
    readMode = "allow";
  }
});

test("inventory bin lookup enforces INV authority and returns only bin code candidates", async () => {
  const timestamp = new Date().toISOString();
  const organizationId = `ORG-BIN-MCP-${randomUUID()}`;
  const binId = `BIN-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO inv_organization
    (organization_id, name, inventory_asset_account_code, cogs_account_code, created_at, updated_at)
    VALUES (?, ?, 'PRIVATE-ASSET', 'PRIVATE-COGS', ?, ?)`)
    .run(organizationId, "MCP Bin Test Organization", timestamp, timestamp);
  db.prepare(`INSERT INTO inv_bin
    (bin_id, organization_id, bin_code, zone, aisle, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
    .run(binId, organizationId, "MCP-BIN-A01", "PRIVATE-ZONE", "PRIVATE-AISLE", timestamp, timestamp);
  const body = { functionName: "inv_find_bin", input: { text: "MCP-BIN-A01" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: binId, label: "MCP-BIN-A01", score: 1 }]);
  assert.equal(result.body.result.resolved, binId);
  assert.deepEqual(checked, [{
    actorId: "EMP-INVENTORY", action: "read", domain: "INV",
    context: { requesterId: "EMP-INVENTORY", resourceType: "bin" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  assert.equal(serialized.includes(organizationId), false);
  assert.equal(serialized.includes("PRIVATE-ZONE"), false);
  assert.equal(serialized.includes("PRIVATE-AISLE"), false);
  assert.deepEqual((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`)
    .send({ functionName: "inv_find_bin", input: { text: "PRIVATE-ZONE" } })).body.result.candidates, []);
});

test("inventory bin lookup fails closed on INV authority failures", async () => {
  const body = { functionName: "inv_find_bin", input: { text: "MCP-BIN-A01" } };
  try {
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
      readMode = testMode;
      const response = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-INVENTORY")}`).send(body);
      assert.equal(response.status, status, testMode);
      assert.equal(response.body.result, undefined);
      assert.equal(response.headers["cache-control"], "no-store");
    }
  } finally {
    readMode = "allow";
  }
});

test("project lookup enforces PROJ authority and returns only project names and IDs", async () => {
  const timestamp = new Date().toISOString();
  const organizationId = `ORG-PROJ-MCP-${randomUUID()}`;
  const projectId = `PRJ-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO inv_organization
    (organization_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(organizationId, "MCP Project Test Organization", timestamp, timestamp);
  db.prepare(`INSERT INTO proj_project
    (project_id, name, description, project_type, status, budget_amount, actual_cost_amount,
     default_wip_account_id, default_close_account_id, start_date, project_manager_id, organization_id,
     created_at, created_by, last_event_at)
    VALUES (?, ?, ?, 'Internal', 'Draft', 987654.32, 123.45, 'PRIVATE-WIP-ACCOUNT',
     'PRIVATE-CLOSE-ACCOUNT', '2026-01-01', 'PRIVATE-PROJECT-MANAGER', ?, ?, 'EMP-PROJ-MCP', ?)`)
    .run(projectId, "MCP Infrastructure Project", "PRIVATE-PROJECT-BRIEF", organizationId, timestamp, timestamp);
  const body = { functionName: "proj_find_project", input: { text: "MCP Infrastructure Project" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-PROJECT")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: projectId, label: "MCP Infrastructure Project", score: 1 }]);
  assert.equal(result.body.result.resolved, projectId);
  assert.deepEqual(checked, [{
    actorId: "EMP-PROJECT", action: "read", domain: "PROJ",
    context: { requesterId: "EMP-PROJECT", resourceType: "project" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of ["PRIVATE-PROJECT-BRIEF", "PRIVATE-WIP-ACCOUNT", "PRIVATE-CLOSE-ACCOUNT", "PRIVATE-PROJECT-MANAGER", "987654.32", "123.45"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
  assert.deepEqual((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-PROJECT")}`)
    .send({ functionName: "proj_find_project", input: { text: "PRIVATE-PROJECT-BRIEF" } })).body.result.candidates, []);
});

test("project lookup fails closed on PROJ authority failures", async () => {
  const body = { functionName: "proj_find_project", input: { text: "MCP Infrastructure Project" } };
  try {
    for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
      readMode = testMode;
      const response = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-PROJECT")}`).send(body);
      assert.equal(response.status, status, testMode);
      assert.equal(response.body.result, undefined);
      assert.equal(response.headers["cache-control"], "no-store");
    }
  } finally {
    readMode = "allow";
  }
});

test("project WBS lookup enforces PROJ authority and returns only name and code candidates", async () => {
  const timestamp = new Date().toISOString();
  const organizationId = `ORG-WBS-MCP-${randomUUID()}`;
  const projectId = `PRJ-WBS-MCP-${randomUUID()}`;
  const wbsId = `WBS-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO inv_organization (organization_id, name, created_at, updated_at)
    VALUES (?, ?, ?, ?)`).run(organizationId, "MCP WBS Organization", timestamp, timestamp);
  db.prepare(`INSERT INTO proj_project
    (project_id, name, project_type, status, budget_amount, actual_cost_amount,
     default_wip_account_id, default_close_account_id, start_date, project_manager_id, organization_id,
     created_at, created_by, last_event_at)
    VALUES (?, 'MCP WBS Project', 'Internal', 'Draft', 0, 0, 'WIP', 'CLOSE',
     '2026-01-01', 'PRIVATE-MANAGER', ?, ?, 'EMP-WBS-MCP', ?)`)
    .run(projectId, organizationId, timestamp, timestamp);
  db.prepare(`INSERT INTO proj_wbs_element
    (wbs_element_id, project_id, wbs_code, name, phase_name, status, created_by, created_at, updated_at)
    VALUES (?, ?, 'MCP-WBS-1', 'MCP Foundation WBS', 'PRIVATE-PHASE', 'Active', 'EMP-WBS-MCP', ?, ?)`)
    .run(wbsId, projectId, timestamp, timestamp);
  const body = { functionName: "proj_find_wbs_element", input: { text: "MCP-WBS-1" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-PROJECT")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: wbsId, label: "MCP Foundation WBS", score: 0.4 }]);
  assert.equal(result.body.result.resolved, wbsId);
  assert.deepEqual(checked, [{
    actorId: "EMP-PROJECT", action: "read", domain: "PROJ",
    context: { requesterId: "EMP-PROJECT", resourceType: "wbs_element" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  assert.equal(serialized.includes(projectId), false);
  assert.equal(serialized.includes("PRIVATE-PHASE"), false);
  assert.deepEqual((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-PROJECT")}`)
    .send({ functionName: "proj_find_wbs_element", input: { text: "PRIVATE-PHASE" } })).body.result.candidates, []);
});

test("assignment lookup enforces H2R authority and excludes state and dates", async () => {
  const body = { functionName: "h2r_find_assignment", input: { text: assignmentId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-ASSIGNMENT")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: assignmentId, label: assignmentId, score: 1 }]);
  assert.equal(result.body.result.resolved, assignmentId);
  assert.deepEqual(checked, [{
    actorId: "EMP-ASSIGNMENT", action: "read", domain: "H2R",
    context: { requesterId: "EMP-ASSIGNMENT", resourceType: "assignment" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  assert.equal(serialized.includes("Active"), false);
  assert.equal(serialized.includes("Planned"), false);
  assert.equal(serialized.includes("2026-"), false);
});

test("employee skill lookup enforces H2R authority and excludes employee and proficiency", async () => {
  const timestamp = new Date().toISOString();
  const skillId = `SKILL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_employee_skill
    (skill_id, employee_id, skill_name, proficiency, created_at, updated_at)
    VALUES (?, ?, 'MCP TypeScript', 'PRIVATE-EXPERT', ?, ?)`)
    .run(skillId, employeeId, timestamp, timestamp);
  const body = { functionName: "h2r_find_employee_skill", input: { text: "MCP TypeScript" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-SKILL")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: skillId, label: "MCP TypeScript", score: 1 }]);
  assert.equal(result.body.result.resolved, skillId);
  assert.deepEqual(checked, [{
    actorId: "EMP-SKILL", action: "read", domain: "H2R",
    context: { requesterId: "EMP-SKILL", resourceType: "employee_skill" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  assert.equal(serialized.includes(employeeId), false);
  assert.equal(serialized.includes("PRIVATE-EXPERT"), false);
});

test("employee availability lookup enforces H2R authority and excludes employee and hours", async () => {
  const timestamp = new Date().toISOString();
  const availabilityId = `AVAIL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_employee_availability
    (availability_id, employee_id, work_date, available_hours, created_at, updated_at)
    VALUES (?, ?, '2099-12-31', 37.5, ?, ?)`)
    .run(availabilityId, employeeId, timestamp, timestamp);
  const body = { functionName: "h2r_find_employee_availability", input: { text: "2099-12-31" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-AVAILABILITY")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: availabilityId, label: "2099-12-31", score: 1 }]);
  assert.equal(result.body.result.resolved, availabilityId);
  assert.deepEqual(checked, [{
    actorId: "EMP-AVAILABILITY", action: "read", domain: "H2R",
    context: { requesterId: "EMP-AVAILABILITY", resourceType: "employee_availability" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  assert.equal(serialized.includes(employeeId), false);
  assert.equal(serialized.includes("37.5"), false);
});

test("employee cost-rate lookup enforces H2R authority and excludes compensation details", async () => {
  const timestamp = new Date().toISOString();
  const costRateId = `COST-MCP-${randomUUID()}`;
  const organization = db.prepare("SELECT organization_id FROM inv_organization LIMIT 1").get() as
    { organization_id: string } | undefined;
  const costElement = db.prepare("SELECT cost_element_id FROM r2r_cost_element LIMIT 1").get() as
    { cost_element_id: string } | undefined;
  assert.ok(organization);
  let costElementId = costElement?.cost_element_id;
  if (!costElementId) {
    const accountId = `ACC-COST-MCP-${randomUUID()}`;
    db.prepare(`INSERT INTO r2r_account
      (account_id, account_code, account_name, account_type, created_at, updated_at)
      VALUES (?, 'ACC-COST-MCP', 'MCP Cost Account', 'Expense', ?, ?)`)
      .run(accountId, timestamp, timestamp);
    costElementId = `CE-COST-MCP-${randomUUID()}`;
    db.prepare(`INSERT INTO r2r_cost_element
      (cost_element_id, organization_id, cost_element_name, cost_element_type, gl_account_id, created_by, created_at, updated_at)
      VALUES (?, ?, 'MCP Cost Element', 'Labor', ?, 'EMP-COST-SETUP', ?, ?)`)
      .run(costElementId, organization.organization_id, accountId, timestamp, timestamp);
  }
  db.prepare(`INSERT INTO h2r_employee_cost_rate
    (employee_cost_rate_id, organization_id, employee_id, cost_element_id, currency, hourly_rate,
     effective_from, effective_until, status, approved_by, approved_at, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'EUR', 999.99,
     '2099-01-01', '2099-12-31', 'Active', 'EMP-APPROVER-PRIVATE', ?, 'EMP-CREATOR-PRIVATE', ?, ?)`)
    .run(costRateId, organization.organization_id, employeeId, costElementId, timestamp, timestamp, timestamp);
  const body = { functionName: "h2r_find_employee_cost_rate", input: { text: "2099-01-01" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-COST-RATE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: costRateId, label: "2099-01-01", score: 1 }]);
  assert.equal(result.body.result.resolved, costRateId);
  assert.deepEqual(checked, [{
    actorId: "EMP-COST-RATE", action: "read", domain: "H2R",
    context: { requesterId: "EMP-COST-RATE", resourceType: "employee_cost_rate" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  assert.equal(serialized.includes(employeeId), false);
  assert.equal(serialized.includes("999.99"), false);
  assert.equal(serialized.includes("EUR"), false);
  assert.equal(serialized.includes("EMP-APPROVER-PRIVATE"), false);
});

test("labor rate-card lookup enforces H2R authority and excludes compensation and approvals", async () => {
  const timestamp = new Date().toISOString();
  db.prepare(`CREATE TABLE IF NOT EXISTS h2r_employee_master (
    employee_id TEXT PRIMARY KEY
  )`).run();
  db.prepare("INSERT OR IGNORE INTO h2r_employee_master (employee_id) VALUES (?)").run(employeeId);
  const organization = db.prepare("SELECT organization_id FROM inv_organization LIMIT 1").get() as
    { organization_id: string } | undefined;
  const costElement = db.prepare("SELECT cost_element_id FROM r2r_cost_element LIMIT 1").get() as
    { cost_element_id: string } | undefined;
  assert.ok(organization);
  assert.ok(costElement);
  const rateCardId = `RATE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_labor_rate_card
    (rate_card_id, organization_id, employee_id, rate_card_type, cost_element_id, currency, base_rate,
     effective_from, effective_until, approval_status, approved_by, approved_at, created_by, created_at, updated_at)
    VALUES (?, ?, ?, 'Contract', ?, 'GBP', 777.77, '2099-01-01', '2099-12-31',
     'Approved', 'EMP-RATE-APPROVER', ?, 'EMP-RATE-CREATOR', ?, ?)`)
    .run(rateCardId, organization.organization_id, employeeId, costElement.cost_element_id, timestamp, timestamp, timestamp);
  const body = { functionName: "h2r_find_labor_rate_card", input: { text: "Contract" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-RATE-CARD")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: rateCardId, label: "Contract", score: 1 }]);
  assert.equal(result.body.result.resolved, rateCardId);
  assert.deepEqual(checked, [{
    actorId: "EMP-RATE-CARD", action: "read", domain: "H2R",
    context: { requesterId: "EMP-RATE-CARD", resourceType: "labor_rate_card" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  assert.equal(serialized.includes(employeeId), false);
  assert.equal(serialized.includes("777.77"), false);
  assert.equal(serialized.includes("GBP"), false);
  assert.equal(serialized.includes("EMP-RATE-APPROVER"), false);
});

test("timesheet lookup enforces H2R authority and excludes employee, period, cost and approvals", async () => {
  const timestamp = new Date().toISOString();
  const organization = db.prepare("SELECT organization_id FROM inv_organization LIMIT 1").get() as
    { organization_id: string } | undefined;
  assert.ok(organization);
  const timesheetId = `TS-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_timesheet
     (timesheet_id, organization_id, employee_id, resource_type, resource_id,
      timesheet_period_start, timesheet_period_end, timesheet_period_year, timesheet_period_month,
      status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, 'employee', ?, '2099-01-01', '2099-01-31', 2099, 1, 'Approved',
      'EMP-CREATOR-PRIVATE', ?, ?)`)
     .run(timesheetId, organization.organization_id, employeeId, employeeId, timestamp, timestamp);
  const body = { functionName: "h2r_find_timesheet", input: { text: "Approved" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-TIMESHEET")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: timesheetId, label: "Approved", score: 1 }]);
  assert.equal(result.body.result.resolved, timesheetId);
  assert.deepEqual(checked, [{
    actorId: "EMP-TIMESHEET", action: "read", domain: "H2R",
    context: { requesterId: "EMP-TIMESHEET", resourceType: "timesheet" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [employeeId, "2099-01-01", "2099-01-31", "160.5", "9999.99",
    "EMP-SUBMITTER-PRIVATE", "EMP-APPROVER-PRIVATE", "PRIVATE-REJECTION"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("H2R timesheet-line lookup exposes only line ID and work date", async () => {
  const timestamp = new Date().toISOString();
  db.prepare(`DROP TABLE IF EXISTS h2r_timesheet_line`).run();
  db.prepare(`DROP TABLE IF EXISTS h2r_timesheet`).run();
  db.prepare(`CREATE TABLE h2r_timesheet (
    timesheet_id TEXT PRIMARY KEY,
    organization_id TEXT,
    employee_id TEXT,
    timesheet_period_start TEXT,
    timesheet_period_end TEXT,
    timesheet_period_year INTEGER,
    timesheet_period_month INTEGER,
    total_hours REAL,
    total_cost REAL,
    status TEXT,
    approval_status TEXT,
    created_by TEXT,
    created_at TEXT,
    updated_at TEXT
  )`).run();
  db.prepare(`CREATE TABLE h2r_timesheet_line (
    timesheet_line_id TEXT PRIMARY KEY,
    timesheet_id TEXT,
    line_number INTEGER,
    project_id TEXT,
    task_id TEXT,
    cost_element_id TEXT,
    work_date TEXT,
    hours REAL,
    quantity_uom TEXT,
    labor_rate_from TEXT,
    hourly_rate REAL,
    line_cost REAL,
    description TEXT,
    created_by TEXT,
    created_at TEXT,
    updated_at TEXT
  )`).run();
  let organization = db.prepare("SELECT organization_id FROM inv_organization LIMIT 1").get() as { organization_id: string } | undefined;
  if (!organization) {
    const organizationId = `IORG-MCP-${randomUUID()}`;
    db.prepare(`INSERT INTO inv_organization
      (organization_id, name, inventory_asset_account_code, cogs_account_code, created_at, updated_at)
      VALUES (?, 'MCP Test Organization', 'SYS-ASSET', 'SYS-COGS', ?, ?)`)
      .run(organizationId, timestamp, timestamp);
    organization = { organization_id: organizationId };
  }
  let costElement = db.prepare("SELECT cost_element_id FROM r2r_cost_element LIMIT 1").get() as { cost_element_id: string } | undefined;
  if (!costElement) {
    const accountId = `ACC-MCP-${randomUUID()}`;
    db.prepare(`INSERT INTO r2r_account
      (account_id, account_code, account_name, account_type, created_at, updated_at)
      VALUES (?, 'MCP-LABOR', 'MCP Labor', 'Expense', ?, ?)`)
      .run(accountId, timestamp, timestamp);
    const costElementId = `CE-MCP-${randomUUID()}`;
    db.prepare(`INSERT INTO r2r_cost_element
      (cost_element_id, organization_id, cost_element_name, cost_element_type, cost_category,
       gl_account_id, allocation_method, is_active, created_by, created_at, updated_at)
      VALUES (?, ?, 'MCP Labor', 'Labor', 'Standard', ?, 'Direct', 1,
       'EMP-TIMESHEET-LINE', ?, ?)`)
      .run(costElementId, organization.organization_id, accountId, timestamp, timestamp);
    costElement = { cost_element_id: costElementId };
  }
  const timesheetId = `TIMESHEET-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_timesheet
    (timesheet_id, organization_id, employee_id, timesheet_period_start, timesheet_period_end,
     timesheet_period_year, timesheet_period_month, total_hours, total_cost, status,
     approval_status, created_by, created_at, updated_at)
    VALUES (?, ?, ?, '2026-01-01', '2026-01-07', 2026, 1, 0, 0, 'Draft',
     'Pending', 'EMP-TIMESHEET-LINE', ?, ?)`)
    .run(timesheetId, organization.organization_id, employeeId, timestamp, timestamp);
  const lineId = `TIMESHEET-LINE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_timesheet_line
    (timesheet_line_id, timesheet_id, line_number, project_id, task_id, cost_element_id,
     work_date, hours, labor_rate_from, hourly_rate, line_cost, description,
     created_by, created_at, updated_at)
    VALUES (?, ?, 7, 'PRIVATE-PROJECT', 'PRIVATE-TASK', ?, '2026-01-07', 8.25,
     'LookupCard', 987.65, 8152.16, 'PRIVATE-DESCRIPTION', 'PRIVATE-CREATOR', ?, ?)`)
    .run(lineId, timesheetId, costElement.cost_element_id, timestamp, timestamp);

  const body = { functionName: "h2r_find_timesheet_line", input: { text: lineId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-TIMESHEET-LINE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: lineId, label: "2026-01-07", score: 1 }]);
  assert.equal(result.body.result.resolved, lineId);
  assert.deepEqual(checked, [{
    actorId: "EMP-TIMESHEET-LINE", action: "read", domain: "H2R",
    context: { requesterId: "EMP-TIMESHEET-LINE", resourceType: "timesheet_line" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [timesheetId, "PRIVATE-PROJECT", "PRIVATE-TASK", "8.25", "987.65",
    "8152.16", "PRIVATE-DESCRIPTION", "PRIVATE-CREATOR", "LookupCard"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("H2R credential lookup exposes only credential ID and type", async () => {
  const timestamp = new Date().toISOString();
  const credentialId = `CREDENTIAL-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_credential
    (credential_id, employee_id, type, status, issued_date, expiry_date, created_at, updated_at)
    VALUES (?, ?, 'PRIVATE-FinancialApproval', 'Valid', '2099-01-01', '2099-12-31', ?, ?)`)
    .run(credentialId, employeeId, timestamp, timestamp);

  const body = { functionName: "h2r_find_credential", input: { text: credentialId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-CREDENTIAL")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: credentialId, label: "PRIVATE-FinancialApproval", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, credentialId);
  assert.deepEqual(checked, [{
    actorId: "EMP-CREDENTIAL", action: "read", domain: "H2R",
    context: { requesterId: "EMP-CREDENTIAL", resourceType: "credential" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of [employeeId, "Valid", "2099-01-01", "2099-12-31", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("H2R authority-rule lookup exposes only rule ID and domain", async () => {
  const timestamp = new Date().toISOString();
  const ruleId = `AUTH-RULE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_authority_rule
    (rule_id, domain, threshold, required_tier, created_at, updated_at)
    VALUES (?, 'H2R', 987654.32, 5, ?, ?)`)
    .run(ruleId, timestamp, timestamp);

  const body = { functionName: "h2r_find_authority_rule", input: { text: ruleId } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-AUTH-RULE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [
    { id: ruleId, label: "H2R", score: 1 }
  ]);
  assert.equal(result.body.result.resolved, ruleId);
  assert.deepEqual(checked, [{
    actorId: "EMP-AUTH-RULE", action: "read", domain: "H2R",
    context: { requesterId: "EMP-AUTH-RULE", resourceType: "authority_rule" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of ["987654.32", "\"required_tier\":5", "\"requiredTier\":5", timestamp]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("timesheet import-batch lookup enforces H2R authority and excludes import details", async () => {
  const timestamp = new Date().toISOString();
  const organization = db.prepare("SELECT organization_id FROM inv_organization LIMIT 1").get() as
    { organization_id: string } | undefined;
  assert.ok(organization);
  const batchId = `BATCH-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_timesheet_import_batch
    (import_batch_id, organization_id, source_filename, content_hash, status, row_count,
     valid_row_count, error_row_count, normalized_rows_json, validation_errors_json,
     timesheet_ids_json, imported_by, created_at)
    VALUES (?, ?, 'PRIVATE-TIMESHEET.CSV', 'PRIVATE-HASH', 'Validated', 100, 99, 1,
     '[{\"PRIVATE\":\"row\"}]', '[{\"PRIVATE\":\"error\"}]', '[\"PRIVATE-TIMESHEET\"]',
     'EMP-PRIVATE-IMPORTER', ?)`)
    .run(batchId, organization.organization_id, timestamp);
  const body = { functionName: "h2r_find_timesheet_import_batch", input: { text: "Validated" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-BATCH")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: batchId, label: "Validated", score: 1 }]);
  assert.equal(result.body.result.resolved, batchId);
  assert.deepEqual(checked, [{
    actorId: "EMP-BATCH", action: "read", domain: "H2R",
    context: { requesterId: "EMP-BATCH", resourceType: "timesheet_import_batch" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of ["PRIVATE-TIMESHEET.CSV", "PRIVATE-HASH", "PRIVATE-TIMESHEET",
    "EMP-PRIVATE-IMPORTER", "PRIVATE-row", "PRIVATE-error"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("vendor-rate lookup enforces H2R authority and excludes compensation and contractor details", async () => {
  const timestamp = new Date().toISOString();
  const rateId = `VENDOR-RATE-MCP-${randomUUID()}`;
  db.prepare(`INSERT INTO h2r_vendor_rate
    (vendor_rate_id, contractor_id, vendor_name, role, hourly_rate, currency,
     effective_from, effective_until, status, created_at, updated_at)
    VALUES (?, 'CONTRACTOR-PRIVATE-MCP', 'MCP Private Vendor', 'PRIVATE-Senior Engineer',
     888.88, 'GBP', '2099-01-01', '2099-12-31', 'Active', ?, ?)`)
    .run(rateId, timestamp, timestamp);
  const body = { functionName: "h2r_find_vendor_rate", input: { text: "MCP Private Vendor" } };
  checked = [];
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-VENDOR-RATE")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.result.candidates, [{ id: rateId, label: "MCP Private Vendor", score: 1 }]);
  assert.equal(result.body.result.resolved, rateId);
  assert.deepEqual(checked, [{
    actorId: "EMP-VENDOR-RATE", action: "read", domain: "H2R",
    context: { requesterId: "EMP-VENDOR-RATE", resourceType: "vendor_rate" }
  }]);
  const serialized = JSON.stringify(result.body.result);
  for (const privateValue of ["CONTRACTOR-PRIVATE-MCP", "PRIVATE-Senior Engineer", "888.88", "GBP",
    "2099-01-01", "2099-12-31"]) {
    assert.equal(serialized.includes(privateValue), false, privateValue);
  }
});

test("MCP v2 rejects unauthenticated or tampered identities and inputs", async () => {
  const body = { functionName: "h2r_find_position", input: { text: "MCP Analyst" } };
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("x-actor-id", "EMP-1").send(body)).status, 401);
  assert.equal((await request(meshApp).post("/mesh/mcp-v2/invoke")
    .set("Authorization", `Bearer ${token("EMP-1")}`).send(body)).status, 401);
  const endpoint = "/api/v1/mcp/v2/invoke";
  assert.equal((await request(foundationApp).post(endpoint).set("x-api-key", foundationKey)
    .set("x-ingress-id", "foundation-ingress").set("x-actor-id", "EMP-1").send(body)).status, 401);
  assert.equal((await request(foundationApp).post(endpoint).set(headers(body))
    .send({ ...body, input: { text: "changed" } })).status, 401);
  assert.equal((await request(foundationApp).post(endpoint).set(headers(body)).set("x-mcp-actor-id", "EMP-2").send(body)).status, 401);
  assert.equal((await request(foundationApp).post(endpoint)
    .set(headers(body, "EMP-1", String(Date.now() - 6 * 60 * 1000))).send(body)).status, 401);
  assert.equal((await request(foundationApp).post(endpoint).set(headers(body, "EMP-1", String(Date.now()), "wrong")).send(body)).status, 401);
  const dryRun = { functionName: "h2r_activate_assignment", input: { assignmentId }, dryRun: true };
  assert.equal((await request(foundationApp).post(endpoint).set(headers(dryRun))
    .send({ ...dryRun, dryRun: false })).status, 401);
});

test("Authority denials, zero-tier decisions and failures do not expose results", async () => {
  const body = { functionName: "h2r_find_position", input: { text: "MCP Analyst" } };
  for (const [testMode, status] of [["tier0", 403], ["denied", 403], ["contradictory", 403], ["error", 503], ["malformed", 502]] as const) {
    readMode = testMode;
    const response = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`).send(body);
    assert.equal(response.status, status, testMode);
    assert.equal(response.body.result, undefined);
  }
  readMode = "allow";
});

test("unreviewed reads and other writes remain disabled on MCP v2", async () => {
  checked = [];
  for (const functionName of ["h2r_get_employee", "o2c_get_customer", "p2p_approve_requisition", "r2r_get_legal_entity", "h2r_create_position"]) {
    const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`).send({ functionName, input: {} });
    assert.equal(result.status, 503, functionName);
    assert.equal(result.body.title, "mcp_tool_not_ready");
  }
  assert.equal(checked.length, 0);
});

test("assignment activation dry-run uses current server facts and does not execute", async () => {
  mode = "allow";
  governanceMode = "approval";
  checked = [];
  governanceChecked = [];
  const body = {
    functionName: "h2r_activate_assignment",
    input: { assignmentId },
    dryRun: true
  };
  const result = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`).send(body);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.result.status, "DRY_RUN");
  assert.equal(result.body.result.availability, "NEEDS_APPROVAL");
  assert.equal(result.body.result.requiredTier, 3);
  assert.deepEqual(result.body.result.preview.input, { assignmentId });
  assert.equal(checked.length, 2);
  assert.equal(checked[0].action, "read");
  assert.equal(checked[1].actorId, "EMP-1");
  assert.equal(checked[1].action, "activate");
  const context = checked[1].context as Record<string, unknown>;
  assert.equal(context.requesterId, "EMP-1");
  assert.equal(context.employeeId, employeeId);
  assert.equal(context.positionId, positionId);
  assert.equal(context.state, "Planned");
  assert.deepEqual(governanceChecked[0].context, context);
  assert.equal((db.prepare("SELECT state FROM h2r_assignment WHERE assignment_id = ?").get(assignmentId) as { state: string }).state, "Planned");
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM event WHERE entity_id = ? AND event_type = 'assignment.activated'")
    .get(assignmentId) as { count: number }).count, 0);
  const spoofed = await request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`)
    .send({ ...body, input: { assignmentId, employeeId: "spoofed", requesterId: "spoofed" } });
  assert.equal(spoofed.status, 400);
  assert.equal(checked.length, 3);
  governanceMode = "allow";
});

test("assignment dry-run enforces authority and governance decisions", async () => {
  const body = { functionName: "h2r_activate_assignment", input: { assignmentId }, dryRun: true };
  const invoke = () => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`).send(body);
  for (const authorityMode of ["denied", "tier0", "contradictory"] as const) {
    mode = authorityMode;
    governanceChecked = [];
    const response = await invoke();
    assert.equal(response.status, 200);
    assert.equal(response.body.result.availability, "BLOCKED_AUTHORITY");
    assert.equal(governanceChecked.length, 0);
  }
  for (const [authorityMode, status] of [["error", 503], ["malformed", 502]] as const) {
    mode = authorityMode;
    assert.equal((await invoke()).status, status, authorityMode);
  }
  mode = "allow";
  governanceMode = "deny";
  assert.equal((await invoke()).body.result.availability, "BLOCKED_GOVERNANCE");
  governanceMode = "escalation";
  const escalation = await invoke();
  assert.equal(escalation.body.result.availability, "NEEDS_APPROVAL");
  assert.equal(escalation.body.result.requiredTier, 4);
  governanceMode = "allow";
  const allowed = await invoke();
  assert.equal(allowed.body.result.availability, "NEEDS_APPROVAL");
  assert.equal(allowed.body.result.requiredTier, 2);
  for (const [testMode, status] of [["error", 503], ["malformed", 502], ["invalid", 502], ["skipped", 503]] as const) {
    governanceMode = testMode;
    assert.equal((await invoke()).status, status, testMode);
  }
  governanceMode = "allow";
});

test("assignment dry-run detects missing or changed entity state", async () => {
  const invoke = (id: string) => request(meshApp).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-1")}`)
    .send({ functionName: "h2r_activate_assignment", input: { assignmentId: id }, dryRun: true });
  readMode = "denied";
  assert.equal((await invoke("missing")).status, 403);
  assert.equal((await invoke(assignmentId)).status, 403);
  readMode = "allow";
  assert.equal((await invoke("missing")).status, 404);
  governanceMode = "changed";
  try {
    const response = await invoke(assignmentId);
    assert.equal(response.status, 409);
    assert.equal(response.body.title, "entity_changed");
  } finally {
    db.prepare("UPDATE h2r_assignment SET department = ? WHERE assignment_id = ?").run("Finance", assignmentId);
    governanceMode = "allow";
  }
  db.prepare("UPDATE h2r_assignment SET state = ? WHERE assignment_id = ?").run("Active", assignmentId);
  try {
    assert.equal((await invoke(assignmentId)).status, 409);
  } finally {
    db.prepare("UPDATE h2r_assignment SET state = ? WHERE assignment_id = ?").run("Planned", assignmentId);
  }
});

test("Mesh refuses default JWT keys and missing, short or reused assertion secrets", async () => {
  const { createApp } = await import("../../mesh-gateway/src/app");
  const body = { functionName: "h2r_find_position", input: { text: "MCP Analyst" } };
  for (const config of [
    { ...meshConfig, mcpMeshAssertionSecret: undefined },
    { ...meshConfig, mcpMeshAssertionSecret: "short" },
    { ...meshConfig, meshAssertionSecret: secret },
    { ...meshConfig, jwtSigningSecret: "change-me-signing-secret" }
  ]) {
    const app = createApp({ config });
    const result = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1", config.jwtSigningSecret)}`).send(body);
    assert.equal(result.status, 503);
  }
  for (const approvalAssertionSecret of [undefined, "short"]) {
    const app = createApp({ config: { ...meshConfig, meshAssertionSecret: approvalAssertionSecret } });
    const result = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`).send({ functionName: "erp_get_my_work", input: {} });
    assert.equal(result.status, 503);
  }
});

test("Foundation rejects reused secrets and missing Authority configuration", async () => {
  const { createMcpV2Router } = await import("../src/api/mcp/mcpV2.routes");
  const { loadConfig } = await import("../src/config/env");
  const { mcpRegistry, invokeMcpTool } = await import("../src/api/mcp/mcp.routes");
  const { toProblem } = await import("../src/utils/errors");
  const baseConfig = loadConfig();
  const body = { functionName: "h2r_find_position", input: { text: "MCP Analyst" } };
  for (const config of [
    { ...baseConfig, mcpMeshAssertionSecret: undefined },
    { ...baseConfig, mcpMeshAssertionSecret: "short" },
    { ...baseConfig, meshAssertionSecret: secret },
    { ...baseConfig, foundationMcpProposalSecret: secret },
    { ...baseConfig, navigatorMcpHandoffSecret: secret },
    { ...baseConfig, authorityEngineUrl: undefined }
  ]) {
    const app = express();
    app.use(express.json(), createMcpV2Router({ config, registry: mcpRegistry, invoke: invokeMcpTool }));
    app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const problem = toProblem(error);
      res.status(problem.status).json(problem.body);
    });
    const result = await request(app).post("/invoke").set(headers(body)).send(body);
    assert.equal(result.status, 503);
    assert.equal(result.body.title, config.authorityEngineUrl ? "mcp_assertion_not_configured" : "authority_not_configured");
  }
  const app = express();
  app.use(express.json(), createMcpV2Router({
    config: { ...baseConfig, pgeUrl: undefined }, registry: mcpRegistry, invoke: invokeMcpTool
  }));
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = toProblem(error);
    res.status(problem.status).json(problem.body);
  });
  const nextSteps = { functionName: "erp_get_next_steps", input: { entityType: "Assignment", entityId: assignmentId } };
  const unavailable = await request(app).post("/invoke").set(headers(nextSteps)).send(nextSteps);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.title, "pge_not_configured");
});

test("Mesh rejects a malformed success from Foundation", async () => {
  const fake = express();
  fake.use(express.json());
  fake.post("/api/v1/mcp/v2/invoke", (req, res) => {
    if (req.body.functionName === "p2p_add_requisition_line") {
      const description = req.body.input.description as string;
      return res.json({ functionName: req.body.functionName, result: req.body.dryRun ? {
        status: "DRY_RUN", availability: description === "wrong-decision" ? "AVAILABLE" : "NEEDS_APPROVAL",
        preview: { requisitionId: req.body.input.requisitionId, expectedVersion: req.body.input.expectedVersion,
          projectedTotal: req.body.input.quantity * req.body.input.unitPrice },
        authority: { allowed: true, effectiveTier: 2, requiredTier: 1, reasons: [] },
        governance: { allowed: false, requiresApproval: true, requiredApproverTier: 3,
          violations: [], constraints: [], matchedRules: [] }
      } : {
        status: "EXECUTED", requisitionId: req.body.input.requisitionId,
        requisitionLineId: "REQ-L-TEST",
        version: description === "wrong-version" ? req.body.input.expectedVersion : req.body.input.expectedVersion + 1,
        totalAmount: req.body.input.quantity * req.body.input.unitPrice,
        ...(description === "leak" ? { requester: "PRIVATE" } : {})
      } });
    }
    if (req.body.functionName === "p2p_create_requisition") {
      const department = req.body.input.department as string;
      return res.json({ functionName: req.body.functionName, result: req.body.dryRun ? {
        status: "DRY_RUN", availability: department === "wrong-decision" ? "AVAILABLE" : "NEEDS_APPROVAL",
        authority: { allowed: true, effectiveTier: 2, requiredTier: 1, reasons: [] },
        governance: { allowed: true, requiresApproval: false, riskLevel: "High", violations: [], constraints: [], matchedRules: [] }
      } : {
        status: "EXECUTED", requisitionId: "REQ-TEST", ...(department === "leak" ? { requester: "PRIVATE" } : {})
      } });
    }
    if (req.body.functionName === "p2p_submit_requisition") {
      const id = req.body.input.requisitionId as string;
      return res.json({ functionName: req.body.functionName, result: {
        status: "DRY_RUN", availability: id === "wrong-decision" ? "AVAILABLE" : "NEEDS_APPROVAL",
        executionEnabled: id === "enabled" ? true : false,
        preview: { tool: req.body.functionName, input: { requisitionId: id }, entityType: "Requisition",
          entityId: id === "wrong-id" ? "other" : id, state: "Draft", amount: 10, currency: "USD" },
        authority: { allowed: true, effectiveTier: 2, requiredTier: 1, reasons: [] },
        governance: { allowed: false, requiresApproval: true, requiredApproverTier: 3,
          violations: [], constraints: [], matchedRules: [] },
        requiredTier: 3
      } });
    }
    if (req.body.functionName === "p2p_list_requisition_lines") {
      const id = req.body.input.requisitionId as string;
      const line = {
        requisition_line_id: "LINE-1", description: "Item", quantity: 1, unit_price: 10, line_total: 10,
        tax_code_id: null, tax_applicability: null, tax_rate_percent: null, tax_amount: 0
      };
      return res.json({
        functionName: req.body.functionName,
        result: {
          requisitionId: id === "wrong-parent" ? "other" : id,
          lines: id === "extra-field" ? [{ ...line, requester: "PRIVATE" }]
            : id === "bad-order" ? [{ ...line, requisition_line_id: "LINE-2" }, line]
            : id === "too-many" ? [line, { ...line, requisition_line_id: "LINE-2" }] : [line],
          nextCursor: id === "wrong-cursor" ? "LINE-2" : null
        }
      });
    }
    if (req.body.functionName === "h2r_activate_assignment") {
      return res.json({ functionName: req.body.functionName, result: { status: "PROPOSED" } });
    }
    if (["h2r_find_employee", "h2r_find_assignment", "h2r_find_employee_skill", "h2r_find_employee_availability", "h2r_find_employee_cost_rate", "h2r_find_labor_rate_card", "h2r_find_timesheet", "h2r_find_timesheet_import_batch", "h2r_find_timesheet_line", "h2r_find_credential", "h2r_find_authority_rule", "h2r_find_vendor_rate", "h2r_find_contractor_accrual", "p2p_find_supplier", "p2p_find_requisition", "p2p_find_requisition_line", "p2p_find_purchase_order", "p2p_find_purchase_order_line", "p2p_find_goods_receipt", "p2p_find_supplier_invoice", "p2p_find_supplier_invoice_timesheet_accrual", "p2p_find_ap_payment", "o2c_find_customer", "o2c_find_contract", "o2c_find_contract_version", "o2c_find_quote", "o2c_find_quote_line", "o2c_find_sales_order", "o2c_find_sales_order_line", "o2c_find_invoice", "o2c_find_invoice_line", "o2c_find_payment", "o2c_find_shipment", "r2r_find_account_segment_value", "r2r_find_coa_combination_rule", "r2r_find_coa_combination_rule_condition", "r2r_find_coa_segment_definition", "r2r_find_legal_entity", "inv_find_sku", "inv_find_organization", "inv_find_bin", "proj_find_project", "proj_find_wbs_element"].includes(req.body.functionName)) {
      const text = req.body.input.text as string;
      const table = req.body.functionName === "h2r_find_employee" ? "h2r_employee"
        : req.body.functionName === "h2r_find_assignment" ? "h2r_assignment"
        : req.body.functionName === "h2r_find_employee_skill" ? "h2r_employee_skill"
        : req.body.functionName === "h2r_find_employee_availability" ? "h2r_employee_availability"
        : req.body.functionName === "h2r_find_employee_cost_rate" ? "h2r_employee_cost_rate"
        : req.body.functionName === "h2r_find_labor_rate_card" ? "h2r_labor_rate_card"
        : req.body.functionName === "h2r_find_timesheet" ? "h2r_timesheet"
        : req.body.functionName === "h2r_find_timesheet_import_batch" ? "h2r_timesheet_import_batch"
        : req.body.functionName === "h2r_find_timesheet_line" ? "h2r_timesheet_line"
        : req.body.functionName === "h2r_find_credential" ? "h2r_credential"
        : req.body.functionName === "h2r_find_authority_rule" ? "h2r_authority_rule"
        : req.body.functionName === "h2r_find_vendor_rate" ? "h2r_vendor_rate"
        : req.body.functionName === "h2r_find_contractor_accrual" ? "h2r_contractor_accrual"
        : req.body.functionName === "p2p_find_supplier" ? "p2p_supplier"
        : req.body.functionName === "p2p_find_requisition" ? "p2p_requisition"
        : req.body.functionName === "p2p_find_purchase_order" ? "p2p_purchase_order"
        : req.body.functionName === "p2p_find_purchase_order_line" ? "p2p_purchase_order_line"
        : req.body.functionName === "p2p_find_goods_receipt" ? "p2p_goods_receipt"
        : req.body.functionName === "p2p_find_supplier_invoice" ? "p2p_supplier_invoice"
        : req.body.functionName === "p2p_find_supplier_invoice_timesheet_accrual" ? "p2p_supplier_invoice_timesheet_accrual"
        : req.body.functionName === "p2p_find_ap_payment" ? "p2p_ap_payment"
        : req.body.functionName === "p2p_find_requisition_line" ? "p2p_requisition_line"
          : req.body.functionName === "o2c_find_customer" ? "o2c_customer"
          : req.body.functionName === "o2c_find_contract" ? "o2c_contract"
          : req.body.functionName === "o2c_find_contract_version" ? "o2c_contract_version"
          : req.body.functionName === "o2c_find_quote" ? "o2c_quote"
          : req.body.functionName === "o2c_find_quote_line" ? "o2c_quote_line"
          : req.body.functionName === "o2c_find_sales_order" ? "o2c_sales_order"
          : req.body.functionName === "o2c_find_sales_order_line" ? "o2c_sales_order_line"
          : req.body.functionName === "o2c_find_invoice" ? "o2c_invoice"
          : req.body.functionName === "o2c_find_invoice_line" ? "o2c_invoice_line"
          : req.body.functionName === "o2c_find_payment" ? "o2c_payment"
          : req.body.functionName === "o2c_find_shipment" ? "o2c_shipment"
            : req.body.functionName === "r2r_find_account_segment_value" ? "r2r_account_segment_value"
            : req.body.functionName === "r2r_find_coa_combination_rule" ? "r2r_coa_combination_rule"
            : req.body.functionName === "r2r_find_coa_combination_rule_condition" ? "r2r_coa_combination_rule_condition"
            : req.body.functionName === "r2r_find_coa_segment_definition" ? "r2r_coa_segment_definition"
            : req.body.functionName === "r2r_find_legal_entity" ? "r2r_legal_entity"
              : req.body.functionName === "inv_find_sku" ? "inv_sku"
                : req.body.functionName === "inv_find_organization" ? "inv_organization"
                  : req.body.functionName === "inv_find_bin" ? "inv_bin"
                    : req.body.functionName === "proj_find_project" ? "proj_project" : "proj_wbs_element";
      return res.json({
        functionName: req.body.functionName,
        internal: "do not forward",
        result: {
          table: text === "wrong-table" ? "h2r_position" : table, query: text === "wrong-query" ? "other" : text,
          candidates: [{ id: "EMP-1", label: "Alice", score: 1, ...(text === "private" ? { email: "private@example.test" } : {}) }],
          ambiguous: text === "contradictory", resolved: "EMP-1"
        }
      });

    }
    if (req.body.functionName === "erp_get_my_work") {
      return res.json({ functionName: req.body.functionName, result: { approvals: [{}], nextCursor: null } });
    }
    if (req.body.functionName === "erp_get_next_steps") {
      return res.json({ functionName: req.body.functionName, result: {
        entity: { type: "Assignment", id: req.body.input.entityId, state: "Planned" },
        actor: { id: "EMP-1", tier: 0, domain: "H2R" },
        steps: [{
          tool: "h2r_activate_assignment", kind: "write", risk: "Medium",
          inputHints: { assignmentId: req.body.input.entityId }, availability: "NEEDS_APPROVAL",
          actorTier: 0, requiredTier: 3, governanceMode: "REQUEST_APPROVAL", reasons: [],
          eligibleApprovers: ["EMP-APPROVER"], eligibleApproversTruncated: false
        }]
      } });
    }
    return res.json({ functionName: "h2r_find_position" });
  });
  const server = fake.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const { createApp } = await import("../../mesh-gateway/src/app");
    const app = createApp({ config: {
      ...meshConfig, foundationAdapterBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    } });
    const result = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`)
      .send({ functionName: "h2r_find_position", input: { text: "MCP Analyst" } });
    assert.equal(result.status, 502);
    assert.equal(result.body.title, "invalid_foundation_response");
    for (const [department, dryRun, status] of [
      ["wrong-decision", true, 502], ["valid", true, 200], ["leak", false, 502], ["valid", false, 200]
    ] as const) {
      const creation = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`).send({
          functionName: "p2p_create_requisition",
          input: { department, currencyCode: "USD", neededByDate: "2027-01-01", legalEntityId: "LE-SEED-DEFAULT" },
          dryRun, idempotencyKey: "create-key"
        });
      assert.equal(creation.status, status, department);
      assert.equal(JSON.stringify(creation.body).includes("PRIVATE"), false);
    }
    for (const [description, dryRun, status] of [
      ["wrong-decision", true, 502], ["valid", true, 200], ["leak", false, 502],
      ["wrong-version", false, 502], ["valid", false, 200]
    ] as const) {
      const line = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`).send({
          functionName: "p2p_add_requisition_line",
          input: { requisitionId: "REQ-TEST", expectedVersion: 1, description, quantity: 2, unitPrice: 25 },
          dryRun, idempotencyKey: "add-key"
        });
      assert.equal(line.status, status, description);
      assert.equal(JSON.stringify(line.body).includes("PRIVATE"), false);
    }
    for (const id of ["wrong-id", "enabled", "wrong-decision", "valid"]) {
      const preview = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "p2p_submit_requisition", input: { requisitionId: id }, dryRun: true });
      assert.equal(preview.status, id === "valid" ? 200 : 502, id);
    }
    for (const id of ["wrong-parent", "extra-field", "bad-order", "too-many", "wrong-cursor"]) {
      const lines = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "p2p_list_requisition_lines", input: { requisitionId: id, limit: id === "bad-order" ? 2 : 1 } });
      assert.equal(lines.status, 502, id);
      assert.equal(JSON.stringify(lines.body).includes("PRIVATE"), false);
    }
    const validLines = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`)
      .send({ functionName: "p2p_list_requisition_lines", input: { requisitionId: "valid", limit: 1 } });
    assert.equal(validLines.status, 200);
    const malformedProposal = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`)
      .send({ functionName: "h2r_activate_assignment", input: { assignmentId }, idempotencyKey: "key" });
    assert.equal(malformedProposal.status, 502);
    assert.equal(malformedProposal.body.title, "invalid_foundation_response");
    for (const text of ["private", "wrong-query", "contradictory"]) {
      const employee = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "h2r_find_employee", input: { text } });
      assert.equal(employee.status, 502, text);
      assert.equal(JSON.stringify(employee.body).includes("private@example.test"), false);
    }
    const employee = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`)
      .send({ functionName: "h2r_find_employee", input: { text: "valid" } });
    assert.equal(employee.status, 200);
    assert.equal(employee.body.internal, undefined);
    for (const text of ["private", "wrong-query", "wrong-table", "contradictory"]) {
      const supplier = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "p2p_find_supplier", input: { text } });
      assert.equal(supplier.status, 502, text);
      assert.equal(JSON.stringify(supplier.body).includes("private@example.test"), false);
    }
    for (const text of ["private", "wrong-query", "wrong-table", "contradictory"]) {
      const customer = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "o2c_find_customer", input: { text } });
      assert.equal(customer.status, 502, text);
      assert.equal(JSON.stringify(customer.body).includes("private@example.test"), false);
    }
    for (const text of ["private", "wrong-query", "wrong-table", "contradictory"]) {
      const legalEntity = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "r2r_find_legal_entity", input: { text } });
      assert.equal(legalEntity.status, 502, text);
      assert.equal(JSON.stringify(legalEntity.body).includes("private@example.test"), false);
    }
    for (const text of ["private", "wrong-query", "wrong-table", "contradictory"]) {
      const sku = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "inv_find_sku", input: { text } });
      assert.equal(sku.status, 502, text);
      assert.equal(JSON.stringify(sku.body).includes("private@example.test"), false);
    }
    for (const text of ["private", "wrong-query", "wrong-table", "contradictory"]) {
      const organization = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "inv_find_organization", input: { text } });
      assert.equal(organization.status, 502, text);
      assert.equal(JSON.stringify(organization.body).includes("private@example.test"), false);
    }
    for (const text of ["private", "wrong-query", "wrong-table", "contradictory"]) {
      const bin = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "inv_find_bin", input: { text } });
      assert.equal(bin.status, 502, text);
      assert.equal(JSON.stringify(bin.body).includes("private@example.test"), false);
    }
    for (const text of ["private", "wrong-query", "wrong-table", "contradictory"]) {
      const project = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "proj_find_project", input: { text } });
      assert.equal(project.status, 502, text);
      assert.equal(JSON.stringify(project.body).includes("private@example.test"), false);
    }
    for (const text of ["private", "wrong-query", "wrong-table", "contradictory"]) {
      const wbs = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
        .set("Authorization", `Bearer ${token("EMP-1")}`)
        .send({ functionName: "proj_find_wbs_element", input: { text } });
      assert.equal(wbs.status, 502, text);
      assert.equal(JSON.stringify(wbs.body).includes("private@example.test"), false);
    }
    const work = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`).send({ functionName: "erp_get_my_work", input: {} });
    assert.equal(work.status, 502);
    const steps = await request(app).post("/mesh/mcp-v2/invoke").set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`)
      .send({ functionName: "erp_get_next_steps", input: { entityType: "Assignment", entityId: assignmentId } });
    assert.equal(steps.status, 502);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("stateless MCP protocol negotiates and exposes only reviewed tools through Mesh", async () => {
  const endpoint = "/mesh/mcp-v2/rpc";
  const post = (body: unknown, version = "2025-06-18") => request(meshApp).post(endpoint)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("Accept", "application/json, text/event-stream").set("MCP-Protocol-Version", version).send(body);
  const initialize = {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }
  };
  const initialized = await post(initialize);
  assert.equal(initialized.status, 200, JSON.stringify(initialized.body));
  assert.equal(initialized.body.result.protocolVersion, "2025-06-18");
  assert.equal(initialized.headers["mcp-session-id"], undefined);
  assert.equal(initialized.headers["cache-control"], "no-store");
  const notification = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notification.status, 202);
  assert.equal(notification.text, "");
  const get = await request(meshApp).get(endpoint).set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-RPC")}`).set("Accept", "text/event-stream");
  assert.equal(get.status, 405);

  const listing = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(listing.status, 200, JSON.stringify(listing.body));
  assert.deepEqual(listing.body.result.tools.map((tool: { name: string }) => tool.name).sort(), [
    "erp_get_approval", "erp_get_approval_status",
    "erp_get_my_work", "erp_get_next_steps", "h2r_activate_assignment", "h2r_find_assignment", "h2r_find_authority_rule", "h2r_find_contractor_accrual", "h2r_find_credential", "h2r_find_employee", "h2r_find_employee_availability", "h2r_find_employee_cost_rate", "h2r_find_employee_skill", "h2r_find_labor_rate_card", "h2r_find_position", "h2r_find_timesheet", "h2r_find_timesheet_import_batch", "h2r_find_timesheet_line", "h2r_find_vendor_rate", "inv_find_bin", "inv_find_organization", "inv_find_sku", "o2c_find_contract", "o2c_find_contract_version", "o2c_find_customer", "o2c_find_invoice", "o2c_find_invoice_line", "o2c_find_payment", "o2c_find_quote", "o2c_find_quote_line", "o2c_find_sales_order", "o2c_find_sales_order_line", "o2c_find_shipment", "p2p_find_ap_payment", "p2p_find_goods_receipt", "p2p_find_purchase_order", "p2p_find_purchase_order_line", "p2p_find_requisition", "p2p_find_requisition_line", "p2p_find_supplier", "p2p_find_supplier_invoice", "p2p_find_supplier_invoice_timesheet_accrual", "proj_find_project", "proj_find_wbs_element", "r2r_find_account_segment_value", "r2r_find_coa_combination_rule", "r2r_find_coa_combination_rule_condition", "r2r_find_coa_segment_definition", "r2r_find_legal_entity"
  ].concat("p2p_get_requisition", "p2p_list_requisition_lines", "p2p_submit_requisition", "p2p_create_requisition", "p2p_add_requisition_line", "p2p_update_requisition_line", "p2p_remove_requisition_line", "p2p_convert_requisition_to_po", "p2p_approve_po", "p2p_send_po", "p2p_create_goods_receipt", "p2p_goods_receipt_receive", "p2p_goods_receipt_accept", "p2p_create_supplier_invoice", "p2p_validate_invoice").sort());
  const supplierCatalog = await request(meshApp).post(`${endpoint}?domain=p2p&entity=supplier`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 15, method: "tools/list" });
  assert.equal(supplierCatalog.status, 200);
  assert.deepEqual(supplierCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["p2p_find_supplier"]);
  assert.equal(supplierCatalog.body.result.tools[0].description.includes("email"), false);
  const requisitionCatalog = await request(meshApp).post(`${endpoint}?domain=p2p&entity=requisition`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 16, method: "tools/list" });
  assert.equal(requisitionCatalog.status, 200);
  assert.deepEqual(requisitionCatalog.body.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ["p2p_add_requisition_line", "p2p_convert_requisition_to_po", "p2p_create_requisition", "p2p_find_requisition", "p2p_get_requisition", "p2p_remove_requisition_line", "p2p_submit_requisition", "p2p_update_requisition_line"]);
  const requisitionGet = requisitionCatalog.body.result.tools.find((tool: { name: string }) => tool.name === "p2p_get_requisition");
  assert.deepEqual(Object.keys(requisitionGet.inputSchema.properties), ["id"]);
  assert.equal(requisitionGet.inputSchema.additionalProperties, false);
  const requisitionCreate = requisitionCatalog.body.result.tools.find((tool: { name: string }) => tool.name === "p2p_create_requisition");
  assert.equal(requisitionCreate.inputSchema.properties.requester, undefined);
  assert.equal(requisitionCreate.inputSchema.additionalProperties, false);
  const requisitionAdd = requisitionCatalog.body.result.tools.find((tool: { name: string }) => tool.name === "p2p_add_requisition_line");
  assert.equal(requisitionAdd.inputSchema.properties.expectedVersion.minimum, 1);
  assert.equal(requisitionAdd.inputSchema.properties.quantity.exclusiveMinimum, 0);
  assert.equal(requisitionAdd.inputSchema.properties.unitPrice.minimum, 0);
  assert.equal(requisitionAdd.inputSchema.additionalProperties, false);
  const requisitionSubmit = requisitionCatalog.body.result.tools.find((tool: { name: string }) => tool.name === "p2p_submit_requisition");
  assert.deepEqual(requisitionSubmit.inputSchema.required, ["requisitionId"]);
  assert.equal(requisitionSubmit.inputSchema.properties.dryRun.type, "boolean");
  const purchaseOrderCatalog = await request(meshApp).post(`${endpoint}?domain=p2p&entity=purchase_order`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 19, method: "tools/list" });
  assert.equal(purchaseOrderCatalog.status, 200);
  assert.deepEqual(purchaseOrderCatalog.body.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ["p2p_approve_po", "p2p_find_purchase_order", "p2p_send_po"]);
  const poApprove = purchaseOrderCatalog.body.result.tools.find((tool: { name: string }) => tool.name === "p2p_approve_po");
  assert.deepEqual(poApprove.inputSchema.required, ["poId"]);
  const poSend = purchaseOrderCatalog.body.result.tools.find((tool: { name: string }) => tool.name === "p2p_send_po");
  assert.deepEqual(poSend.inputSchema.required, ["poId", "expectedVersion"]);
  const goodsReceiptCatalog = await request(meshApp).post(`${endpoint}?domain=p2p&entity=goods_receipt`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 38, method: "tools/list" });
  assert.equal(goodsReceiptCatalog.status, 200);
  assert.deepEqual(goodsReceiptCatalog.body.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ["p2p_create_goods_receipt", "p2p_find_goods_receipt", "p2p_goods_receipt_accept", "p2p_goods_receipt_receive"]);
  const goodsReceiptCreate = goodsReceiptCatalog.body.result.tools.find((tool: { name: string }) => tool.name === "p2p_create_goods_receipt");
  assert.deepEqual(goodsReceiptCreate.inputSchema.required, ["poId", "expectedPoVersion"]);
  const supplierInvoiceCatalog = await request(meshApp).post(`${endpoint}?domain=p2p&entity=supplier_invoice`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 40, method: "tools/list" });
  assert.equal(supplierInvoiceCatalog.status, 200);
  assert.deepEqual(supplierInvoiceCatalog.body.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ["p2p_create_supplier_invoice", "p2p_find_supplier_invoice", "p2p_validate_invoice"]);
  const apPaymentCatalog = await request(meshApp).post(`${endpoint}?domain=p2p&entity=ap_payment`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 42, method: "tools/list" });
  assert.equal(apPaymentCatalog.status, 200);
  assert.deepEqual(apPaymentCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["p2p_find_ap_payment"]);
  const requisitionLineCatalog = await request(meshApp).post(`${endpoint}?domain=p2p&entity=requisition_line`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 44, method: "tools/list" });
  assert.equal(requisitionLineCatalog.status, 200);
  assert.deepEqual(requisitionLineCatalog.body.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ["p2p_find_requisition_line", "p2p_list_requisition_lines"]);
  const requisitionLines = requisitionLineCatalog.body.result.tools.find((tool: { name: string }) => tool.name === "p2p_list_requisition_lines");
  assert.deepEqual(Object.keys(requisitionLines.inputSchema.properties), ["requisitionId", "limit", "cursor"]);
  assert.equal(requisitionLines.inputSchema.additionalProperties, false);
  const purchaseOrderLineCatalog = await request(meshApp).post(`${endpoint}?domain=p2p&entity=purchase_order_line`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 46, method: "tools/list" });
  assert.equal(purchaseOrderLineCatalog.status, 200);
  assert.deepEqual(purchaseOrderLineCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["p2p_find_purchase_order_line"]);
  const invoiceAccrualCatalog = await request(meshApp).post(`${endpoint}?domain=p2p&entity=supplier_invoice_timesheet_accrual`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 48, method: "tools/list" });
  assert.equal(invoiceAccrualCatalog.status, 200);
  assert.deepEqual(invoiceAccrualCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["p2p_find_supplier_invoice_timesheet_accrual"]);
  const customerCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=customer`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 18, method: "tools/list" });
  assert.equal(customerCatalog.status, 200);
  assert.deepEqual(customerCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_customer"]);
  assert.equal(customerCatalog.body.result.tools[0].description.includes("email"), false);
  const contractCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=contract`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 49, method: "tools/list" });
  assert.equal(contractCatalog.status, 200);
  assert.deepEqual(contractCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_contract"]);
  const contractVersionCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=contract_version`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 50, method: "tools/list" });
  assert.equal(contractVersionCatalog.status, 200);
  assert.deepEqual(contractVersionCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_contract_version"]);
  const quoteCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=quote`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 51, method: "tools/list" });
  assert.equal(quoteCatalog.status, 200);
  assert.deepEqual(quoteCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_quote"]);
  const quoteLineCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=quote_line`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 52, method: "tools/list" });
  assert.equal(quoteLineCatalog.status, 200);
  assert.deepEqual(quoteLineCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_quote_line"]);
  const salesOrderCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=sales_order`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 53, method: "tools/list" });
  assert.equal(salesOrderCatalog.status, 200);
  assert.deepEqual(salesOrderCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_sales_order"]);
  const salesOrderLineCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=sales_order_line`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 54, method: "tools/list" });
  assert.equal(salesOrderLineCatalog.status, 200);
  assert.deepEqual(salesOrderLineCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_sales_order_line"]);
  const invoiceCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=invoice`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 55, method: "tools/list" });
  assert.equal(invoiceCatalog.status, 200);
  assert.deepEqual(invoiceCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_invoice"]);
  const invoiceLineCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=invoice_line`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 56, method: "tools/list" });
  assert.equal(invoiceLineCatalog.status, 200);
  assert.deepEqual(invoiceLineCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_invoice_line"]);
  const paymentCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=payment`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 57, method: "tools/list" });
  assert.equal(paymentCatalog.status, 200);
  assert.deepEqual(paymentCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_payment"]);
  const shipmentCatalog = await request(meshApp).post(`${endpoint}?domain=o2c&entity=shipment`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 58, method: "tools/list" });
  assert.equal(shipmentCatalog.status, 200);
  assert.deepEqual(shipmentCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["o2c_find_shipment"]);
  const segmentCatalog = await request(meshApp).post(`${endpoint}?domain=r2r&entity=account_segment_value`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 59, method: "tools/list" });
  assert.equal(segmentCatalog.status, 200);
  assert.deepEqual(segmentCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["r2r_find_account_segment_value"]);
  const coaRuleCatalog = await request(meshApp).post(`${endpoint}?domain=r2r&entity=coa_combination_rule`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 60, method: "tools/list" });
  assert.equal(coaRuleCatalog.status, 200);
  assert.deepEqual(coaRuleCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["r2r_find_coa_combination_rule"]);
  const coaConditionCatalog = await request(meshApp).post(`${endpoint}?domain=r2r&entity=coa_combination_rule_condition`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 61, method: "tools/list" });
  assert.equal(coaConditionCatalog.status, 200);
  assert.deepEqual(coaConditionCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["r2r_find_coa_combination_rule_condition"]);
  const coaSegmentCatalog = await request(meshApp).post(`${endpoint}?domain=r2r&entity=coa_segment_definition`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 62, method: "tools/list" });
  assert.equal(coaSegmentCatalog.status, 200);
  assert.deepEqual(coaSegmentCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["r2r_find_coa_segment_definition"]);
  const legalEntityCatalog = await request(meshApp).post(`${endpoint}?domain=r2r&entity=legalentity`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 21, method: "tools/list" });
  assert.equal(legalEntityCatalog.status, 200);
  assert.deepEqual(legalEntityCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["r2r_find_legal_entity"]);
  const skuCatalog = await request(meshApp).post(`${endpoint}?domain=inv&entity=sku`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 24, method: "tools/list" });
  assert.equal(skuCatalog.status, 200);
  assert.deepEqual(skuCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["inv_find_sku"]);
  const organizationCatalog = await request(meshApp).post(`${endpoint}?domain=inv&entity=organization`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 27, method: "tools/list" });
  assert.equal(organizationCatalog.status, 200);
  assert.deepEqual(organizationCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["inv_find_organization"]);
  const binCatalog = await request(meshApp).post(`${endpoint}?domain=inv&entity=bin`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 30, method: "tools/list" });
  assert.equal(binCatalog.status, 200);
  assert.deepEqual(binCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["inv_find_bin"]);
  const projectCatalog = await request(meshApp).post(`${endpoint}?domain=proj&entity=project`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 33, method: "tools/list" });
  assert.equal(projectCatalog.status, 200);
  assert.deepEqual(projectCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["proj_find_project"]);
  const wbsCatalog = await request(meshApp).post(`${endpoint}?domain=proj&entity=wbs_element`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 36, method: "tools/list" });
  assert.equal(wbsCatalog.status, 200);
  assert.deepEqual(wbsCatalog.body.result.tools.map((tool: { name: string }) => tool.name), ["proj_find_wbs_element"]);
  const filtered = await request(meshApp).post(`${endpoint}?domain=h2r&entity=assignment`)
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token("EMP-RPC")}`)
    .set("MCP-Protocol-Version", "2025-06-18").send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  assert.deepEqual(filtered.body.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ["h2r_activate_assignment", "h2r_find_assignment"]);
  const schema = filtered.body.result.tools[0].inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.ok(schema.properties.dryRun);
  assert.ok(schema.properties.idempotencyKey);

  const lookup = await post({ jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "h2r_find_position", arguments: { text: "MCP Analyst" } } });
  assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
  assert.equal(lookup.body.result.structuredContent.table, "h2r_position");
  assert.deepEqual(JSON.parse(lookup.body.result.content[0].text), lookup.body.result.structuredContent);
  const supplierLookup = await post({ jsonrpc: "2.0", id: 16, method: "tools/call",
    params: { name: "p2p_find_supplier", arguments: { text: "MCP Lookup Supplier", limit: 1 } } });
  assert.equal(supplierLookup.status, 200, JSON.stringify(supplierLookup.body));
  assert.equal(supplierLookup.body.result.structuredContent.table, "p2p_supplier");
  assert.equal(supplierLookup.body.result.structuredContent.ambiguous, true);
  assert.deepEqual(JSON.parse(supplierLookup.body.result.content[0].text), supplierLookup.body.result.structuredContent);
  const requisitionLookup = await post({ jsonrpc: "2.0", id: 17, method: "tools/call",
    params: { name: "p2p_find_requisition", arguments: { text: "REQ" } } });
  assert.equal(requisitionLookup.status, 200, JSON.stringify(requisitionLookup.body));
  assert.equal(requisitionLookup.body.result.structuredContent.table, "p2p_requisition");
  const purchaseOrderLookup = await post({ jsonrpc: "2.0", id: 20, method: "tools/call",
    params: { name: "p2p_find_purchase_order", arguments: { text: "PO" } } });
  assert.equal(purchaseOrderLookup.status, 200, JSON.stringify(purchaseOrderLookup.body));
  assert.equal(purchaseOrderLookup.body.result.structuredContent.table, "p2p_purchase_order");
  const goodsReceiptLookup = await post({ jsonrpc: "2.0", id: 39, method: "tools/call",
    params: { name: "p2p_find_goods_receipt", arguments: { text: "GR" } } });
  assert.equal(goodsReceiptLookup.status, 200, JSON.stringify(goodsReceiptLookup.body));
  assert.equal(goodsReceiptLookup.body.result.structuredContent.table, "p2p_goods_receipt");
  const supplierInvoiceLookup = await post({ jsonrpc: "2.0", id: 41, method: "tools/call",
    params: { name: "p2p_find_supplier_invoice", arguments: { text: "Submitted" } } });
  assert.equal(supplierInvoiceLookup.status, 200, JSON.stringify(supplierInvoiceLookup.body));
  assert.equal(supplierInvoiceLookup.body.result.structuredContent.table, "p2p_supplier_invoice");
  const apPaymentLookup = await post({ jsonrpc: "2.0", id: 43, method: "tools/call",
    params: { name: "p2p_find_ap_payment", arguments: { text: "Executed" } } });
  assert.equal(apPaymentLookup.status, 200, JSON.stringify(apPaymentLookup.body));
  assert.equal(apPaymentLookup.body.result.structuredContent.table, "p2p_ap_payment");
  const requisitionLineLookup = await post({ jsonrpc: "2.0", id: 45, method: "tools/call",
    params: { name: "p2p_find_requisition_line", arguments: { text: "Private MCP Laptop Line" } } });
  assert.equal(requisitionLineLookup.status, 200, JSON.stringify(requisitionLineLookup.body));
  assert.equal(requisitionLineLookup.body.result.structuredContent.table, "p2p_requisition_line");
  const purchaseOrderLineLookup = await post({ jsonrpc: "2.0", id: 47, method: "tools/call",
    params: { name: "p2p_find_purchase_order_line", arguments: { text: "Private MCP Server Line" } } });
  assert.equal(purchaseOrderLineLookup.status, 200, JSON.stringify(purchaseOrderLineLookup.body));
  assert.equal(purchaseOrderLineLookup.body.result.structuredContent.table, "p2p_purchase_order_line");
  const invoiceAccrualLookup = await post({ jsonrpc: "2.0", id: 49, method: "tools/call",
    params: { name: "p2p_find_supplier_invoice_timesheet_accrual", arguments: { text: "ACCRUAL" } } });
  assert.equal(invoiceAccrualLookup.status, 200, JSON.stringify(invoiceAccrualLookup.body));
  assert.equal(invoiceAccrualLookup.body.result.structuredContent.table, "p2p_supplier_invoice_timesheet_accrual");
  const customerLookup = await post({ jsonrpc: "2.0", id: 19, method: "tools/call",
    params: { name: "o2c_find_customer", arguments: { text: "MCP Lookup Customer", limit: 1 } } });
  assert.equal(customerLookup.status, 200, JSON.stringify(customerLookup.body));
  assert.equal(customerLookup.body.result.structuredContent.table, "o2c_customer");
  assert.equal(customerLookup.body.result.structuredContent.ambiguous, true);
  assert.deepEqual(JSON.parse(customerLookup.body.result.content[0].text), customerLookup.body.result.structuredContent);
  const legalEntityLookup = await post({ jsonrpc: "2.0", id: 22, method: "tools/call",
    params: { name: "r2r_find_legal_entity", arguments: { text: "MCP Lookup Legal Entity", limit: 1 } } });
  assert.equal(legalEntityLookup.status, 200, JSON.stringify(legalEntityLookup.body));
  assert.equal(legalEntityLookup.body.result.structuredContent.table, "r2r_legal_entity");
  assert.equal(legalEntityLookup.body.result.structuredContent.ambiguous, true);
  assert.deepEqual(JSON.parse(legalEntityLookup.body.result.content[0].text), legalEntityLookup.body.result.structuredContent);
  const skuLookup = await post({ jsonrpc: "2.0", id: 25, method: "tools/call",
    params: { name: "inv_find_sku", arguments: { text: "MCP-LOOKUP-SKU" } } });
  assert.equal(skuLookup.status, 200, JSON.stringify(skuLookup.body));
  assert.equal(skuLookup.body.result.structuredContent.table, "inv_sku");
  assert.deepEqual(JSON.parse(skuLookup.body.result.content[0].text), skuLookup.body.result.structuredContent);
  const organizationLookup = await post({ jsonrpc: "2.0", id: 28, method: "tools/call",
    params: { name: "inv_find_organization", arguments: { text: "MCP Inventory Warehouse" } } });
  assert.equal(organizationLookup.status, 200, JSON.stringify(organizationLookup.body));
  assert.equal(organizationLookup.body.result.structuredContent.table, "inv_organization");
  assert.deepEqual(JSON.parse(organizationLookup.body.result.content[0].text), organizationLookup.body.result.structuredContent);
  const binLookup = await post({ jsonrpc: "2.0", id: 31, method: "tools/call",
    params: { name: "inv_find_bin", arguments: { text: "MCP-BIN-A01" } } });
  assert.equal(binLookup.status, 200, JSON.stringify(binLookup.body));
  assert.equal(binLookup.body.result.structuredContent.table, "inv_bin");
  assert.deepEqual(JSON.parse(binLookup.body.result.content[0].text), binLookup.body.result.structuredContent);
  const projectLookup = await post({ jsonrpc: "2.0", id: 34, method: "tools/call",
    params: { name: "proj_find_project", arguments: { text: "MCP Infrastructure Project" } } });
  assert.equal(projectLookup.status, 200, JSON.stringify(projectLookup.body));
  assert.equal(projectLookup.body.result.structuredContent.table, "proj_project");
  assert.deepEqual(JSON.parse(projectLookup.body.result.content[0].text), projectLookup.body.result.structuredContent);
  const wbsLookup = await post({ jsonrpc: "2.0", id: 37, method: "tools/call",
    params: { name: "proj_find_wbs_element", arguments: { text: "MCP-WBS-1" } } });
  assert.equal(wbsLookup.status, 200, JSON.stringify(wbsLookup.body));
  assert.equal(wbsLookup.body.result.structuredContent.table, "proj_wbs_element");
  assert.deepEqual(JSON.parse(wbsLookup.body.result.content[0].text), wbsLookup.body.result.structuredContent);
  const myWork = await post({ jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "erp_get_my_work", arguments: { limit: 1 } } });
  assert.equal(myWork.status, 200, JSON.stringify(myWork.body));
  assert.ok(Array.isArray(myWork.body.result.structuredContent.approvals));
  const preview = await post({ jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "h2r_activate_assignment", arguments: { assignmentId, dryRun: true } } });
  assert.equal(preview.body.result.structuredContent.status, "DRY_RUN", JSON.stringify(preview.body));
  const steps = await post({ jsonrpc: "2.0", id: 14, method: "tools/call",
    params: { name: "erp_get_next_steps", arguments: { entityType: "Assignment", entityId: assignmentId } } });
  assert.equal(steps.body.result.structuredContent.actor.id, "EMP-RPC", JSON.stringify(steps.body));
  const proposalMessage = { jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "h2r_activate_assignment", arguments: { assignmentId, idempotencyKey: "rpc-proposal" } } };
  const proposal = await post(proposalMessage);
  assert.equal(proposal.body.result.structuredContent.status, "PROPOSED", JSON.stringify(proposal.body));
  const retry = await post(proposalMessage);
  assert.equal(retry.body.result.structuredContent.approvalRequestId, proposal.body.result.structuredContent.approvalRequestId);
  assert.equal((db.prepare("SELECT state FROM h2r_assignment WHERE assignment_id = ?").get(assignmentId) as { state: string }).state, "Planned");

  readMode = "denied";
  try {
    const denied = await post({ jsonrpc: "2.0", id: 8, method: "tools/call",
      params: { name: "h2r_find_employee", arguments: { text: "Test" } } });
    assert.equal(denied.body.result.isError, true);
    assert.equal(JSON.parse(denied.body.result.content[0].text).code, "read_forbidden");
    const deniedSupplier = await post({ jsonrpc: "2.0", id: 17, method: "tools/call",
      params: { name: "p2p_find_supplier", arguments: { text: "MCP Lookup Supplier" } } });
    assert.equal(deniedSupplier.body.result.isError, true);
    assert.equal(JSON.parse(deniedSupplier.body.result.content[0].text).code, "read_forbidden");
    const deniedCustomer = await post({ jsonrpc: "2.0", id: 20, method: "tools/call",
      params: { name: "o2c_find_customer", arguments: { text: "MCP Lookup Customer" } } });
    assert.equal(deniedCustomer.body.result.isError, true);
    assert.equal(JSON.parse(deniedCustomer.body.result.content[0].text).code, "read_forbidden");
    const deniedLegalEntity = await post({ jsonrpc: "2.0", id: 23, method: "tools/call",
      params: { name: "r2r_find_legal_entity", arguments: { text: "MCP Lookup Legal Entity" } } });
    assert.equal(deniedLegalEntity.body.result.isError, true);
    assert.equal(JSON.parse(deniedLegalEntity.body.result.content[0].text).code, "read_forbidden");
    const deniedSku = await post({ jsonrpc: "2.0", id: 26, method: "tools/call",
      params: { name: "inv_find_sku", arguments: { text: "MCP-LOOKUP-SKU" } } });
    assert.equal(deniedSku.body.result.isError, true);
    assert.equal(JSON.parse(deniedSku.body.result.content[0].text).code, "read_forbidden");
    const deniedOrganization = await post({ jsonrpc: "2.0", id: 29, method: "tools/call",
      params: { name: "inv_find_organization", arguments: { text: "MCP Inventory Warehouse" } } });
    assert.equal(deniedOrganization.body.result.isError, true);
    assert.equal(JSON.parse(deniedOrganization.body.result.content[0].text).code, "read_forbidden");
    const deniedBin = await post({ jsonrpc: "2.0", id: 32, method: "tools/call",
      params: { name: "inv_find_bin", arguments: { text: "MCP-BIN-A01" } } });
    assert.equal(deniedBin.body.result.isError, true);
    assert.equal(JSON.parse(deniedBin.body.result.content[0].text).code, "read_forbidden");
    const deniedProject = await post({ jsonrpc: "2.0", id: 35, method: "tools/call",
      params: { name: "proj_find_project", arguments: { text: "MCP Infrastructure Project" } } });
    assert.equal(deniedProject.body.result.isError, true);
    assert.equal(JSON.parse(deniedProject.body.result.content[0].text).code, "read_forbidden");
    const deniedWbs = await post({ jsonrpc: "2.0", id: 38, method: "tools/call",
      params: { name: "proj_find_wbs_element", arguments: { text: "MCP-WBS-1" } } });
    assert.equal(deniedWbs.body.result.isError, true);
    assert.equal(JSON.parse(deniedWbs.body.result.content[0].text).code, "read_forbidden");
  } finally {
    readMode = "allow";
  }
  const unknown = await post({ jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name: "h2r_create_position", arguments: {} } });
  assert.equal(unknown.body.error.code, -32602);
  const missingKey = await post({ jsonrpc: "2.0", id: 10, method: "tools/call",
    params: { name: "h2r_activate_assignment", arguments: { assignmentId } } });
  assert.equal(missingKey.body.error.code, -32602);
  assert.equal((await post({ jsonrpc: "2.0", id: 11, method: "tools/list" }, "invalid")).status, 400);
  assert.equal((await post([{ jsonrpc: "2.0", id: 12, method: "ping" }])).status, 400);
  assert.equal((await post({ jsonrpc: "2.0", id: 13, method: "missing" })).body.error.code, -32601);
});

test("MCP protocol rejects forged assertions, origins, malformed JSON and unauthenticated calls", async () => {
  const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const endpoint = "/mesh/mcp-v2/rpc";
  assert.equal((await request(meshApp).post(endpoint).set("x-api-key", meshKey).send(body)).status, 401);
  assert.equal((await request(meshApp).post(endpoint).set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-RPC")}`).set("Origin", "https://evil.example").send(body)).status, 403);
  assert.equal((await request(meshApp).get(endpoint).set("Origin", "null")).status, 403);
  const malformed = await request(meshApp).post(endpoint).set("x-api-key", meshKey)
    .set("Authorization", `Bearer ${token("EMP-RPC")}`).set("Content-Type", "application/json").send('{"jsonrpc":');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, -32700);
  const payload = { message: body, domain: "h2r", entity: null, protocolVersion: "2025-06-18" };
  const timestamp = String(Date.now());
  const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const signature = createHmac("sha256", secret)
    .update(JSON.stringify(["foundation-mcp-rpc-v1", timestamp, "EMP-RPC", hash])).digest("hex");
  const foundation = () => request(foundationApp).post("/api/v1/mcp/rpc?domain=h2r")
    .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
    .set("x-mcp-actor-id", "EMP-RPC").set("x-mcp-assertion-time", timestamp)
    .set("x-mcp-assertion-signature", signature).set("MCP-Protocol-Version", "2025-06-18");
  assert.equal((await foundation().send(body)).status, 200);
  assert.equal((await foundation().send({ ...body, method: "ping" })).status, 401);
  assert.equal((await foundation().set("x-mcp-actor-id", "EMP-OTHER").send(body)).status, 401);
  assert.equal((await foundation().set("MCP-Protocol-Version", "2025-03-26").send(body)).status, 401);
  assert.equal((await foundation().set("Origin", "https://evil.example").send(body)).status, 403);
  assert.equal((await request(foundationApp).post("/api/v1/mcp/rpc?domain=p2p")
    .set("x-api-key", foundationKey).set("x-ingress-id", "foundation-ingress")
    .set("x-mcp-actor-id", "EMP-RPC").set("x-mcp-assertion-time", timestamp)
    .set("x-mcp-assertion-signature", signature).set("MCP-Protocol-Version", "2025-06-18").send(body)).status, 401);
  assert.equal((await foundation().set("x-mcp-assertion-time", String(Date.now() - 6 * 60_000)).send(body)).status, 401);
});

test("official MCP client can initialize, list and call tools over stateless HTTP", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const server = meshApp.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const client = new Client({ name: "integration-test", version: "1" });
  try {
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mesh/mcp-v2/rpc`),
      { requestInit: { headers: { "x-api-key": meshKey, Authorization: `Bearer ${token("EMP-SDK")}` } } }
    );
    await client.connect(transport);
    const list = await client.listTools();
    assert.ok(list.tools.some((tool) => tool.name === "h2r_find_position"));
    const result = await client.callTool({ name: "h2r_find_position", arguments: { text: "MCP Analyst" } });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent?.table, "h2r_position");
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("MCP protocol enforces a per-actor invocation limit", async () => {
  const invoke = (actor: string) => request(meshApp).post("/mesh/mcp-v2/rpc")
    .set("x-api-key", meshKey).set("Authorization", `Bearer ${token(actor)}`)
    .set("MCP-Protocol-Version", "2025-06-18")
    .send({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "h2r_find_position", arguments: { text: "MCP Analyst", limit: 1 } } });
  for (let i = 0; i < 60; i++) {
    const result = await invoke("EMP-RATE");
    assert.equal(result.status, 200, `call ${i + 1}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.result.isError, undefined);
  }
  const limited = await invoke("EMP-RATE");
  assert.equal(limited.status, 429);
  assert.equal(limited.body.title, "mcp_rate_limited");
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  assert.equal((await invoke("EMP-RATE-OTHER")).status, 200);
});

test("Mesh rejects invalid protocol responses and mismatched tool data", async () => {
  const fake = express();
  fake.use(express.json());
  fake.post("/api/v1/mcp/rpc", (req, res) => {
    if (req.body.method === "tools/list") {
      return res.json({ jsonrpc: "2.0", id: req.body.id, result: { tools: [
        { name: "erp_get_my_work", description: "incorrect domain", inputSchema: { type: "object" } }
      ] } });
    }
    const table = req.body.params?.name === "p2p_find_supplier" ? "p2p_supplier"
      : req.body.params?.name === "p2p_find_requisition" ? "p2p_requisition"
      : req.body.params?.name === "p2p_find_purchase_order" ? "p2p_purchase_order"
      : req.body.params?.name === "p2p_find_goods_receipt" ? "p2p_goods_receipt"
      : req.body.params?.name === "p2p_find_supplier_invoice" ? "p2p_supplier_invoice"
      : req.body.params?.name === "p2p_find_ap_payment" ? "p2p_ap_payment"
      : req.body.params?.name === "p2p_find_requisition_line" ? "p2p_requisition_line"
      : req.body.params?.name === "p2p_find_purchase_order_line" ? "p2p_purchase_order_line"
      : req.body.params?.name === "p2p_find_supplier_invoice_timesheet_accrual" ? "p2p_supplier_invoice_timesheet_accrual"
      : req.body.params?.name === "o2c_find_customer" ? "o2c_customer"
      : req.body.params?.name === "o2c_find_contract" ? "o2c_contract"
      : req.body.params?.name === "o2c_find_contract_version" ? "o2c_contract_version"
      : req.body.params?.name === "o2c_find_quote" ? "o2c_quote"
      : req.body.params?.name === "o2c_find_quote_line" ? "o2c_quote_line"
      : req.body.params?.name === "o2c_find_sales_order" ? "o2c_sales_order"
      : req.body.params?.name === "o2c_find_sales_order_line" ? "o2c_sales_order_line"
      : req.body.params?.name === "o2c_find_invoice" ? "o2c_invoice"
      : req.body.params?.name === "o2c_find_invoice_line" ? "o2c_invoice_line"
      : req.body.params?.name === "o2c_find_payment" ? "o2c_payment"
      : req.body.params?.name === "o2c_find_shipment" ? "o2c_shipment"
      : req.body.params?.name === "r2r_find_account_segment_value" ? "r2r_account_segment_value"
      : req.body.params?.name === "r2r_find_coa_combination_rule" ? "r2r_coa_combination_rule"
      : req.body.params?.name === "r2r_find_coa_combination_rule_condition" ? "r2r_coa_combination_rule_condition"
      : req.body.params?.name === "r2r_find_coa_segment_definition" ? "r2r_coa_segment_definition"
        : req.body.params?.name === "r2r_find_legal_entity" ? "r2r_legal_entity"
          : req.body.params?.name === "inv_find_sku" ? "inv_sku"
            : req.body.params?.name === "inv_find_organization" ? "inv_organization"
              : req.body.params?.name === "inv_find_bin" ? "inv_bin"
                : req.body.params?.name === "proj_find_project" ? "proj_project"
                  : req.body.params?.name === "proj_find_wbs_element" ? "proj_wbs_element" : "h2r_employee";
    return res.json({ jsonrpc: "2.0", id: req.body.id, result: {
      content: [{ type: "text", text: JSON.stringify({
        table, query: "Alice", candidates: [{ id: "EMP-1", label: "Alice", score: 1, email: "private@example.test" }],
        ambiguous: false, resolved: "EMP-1"
      }) }],
      structuredContent: {
        table, query: "Alice", candidates: [{ id: "EMP-1", label: "Alice", score: 1, email: "private@example.test" }],
        ambiguous: false, resolved: "EMP-1"
      }
    } });
  });
  const server = fake.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const { createApp } = await import("../../mesh-gateway/src/app");
    const app = createApp({ config: {
      ...meshConfig, foundationAdapterBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    } });
    const post = (url: string, body: unknown) => request(app).post(url).set("x-api-key", meshKey)
      .set("Authorization", `Bearer ${token("EMP-1")}`).set("MCP-Protocol-Version", "2025-06-18").send(body);
    const list = await post("/mesh/mcp-v2/rpc?domain=h2r", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(list.status, 502);
    const call = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "h2r_find_employee", arguments: { text: "Alice" } } });
    assert.equal(call.status, 502);
    assert.equal(JSON.stringify(call.body).includes("private@example.test"), false);
    const supplierCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "p2p_find_supplier", arguments: { text: "Alice" } } });
    assert.equal(supplierCall.status, 502);
    assert.equal(JSON.stringify(supplierCall.body).includes("private@example.test"), false);
    const requisitionCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 11, method: "tools/call",
      params: { name: "p2p_find_requisition", arguments: { text: "REQ" } } });
    assert.equal(requisitionCall.status, 502);
    assert.equal(JSON.stringify(requisitionCall.body).includes("private@example.test"), false);
    const purchaseOrderCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 12, method: "tools/call",
      params: { name: "p2p_find_purchase_order", arguments: { text: "PO" } } });
    assert.equal(purchaseOrderCall.status, 502);
    assert.equal(JSON.stringify(purchaseOrderCall.body).includes("private@example.test"), false);
    const goodsReceiptCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "p2p_find_goods_receipt", arguments: { text: "GR" } } });
    assert.equal(goodsReceiptCall.status, 502);
    assert.equal(JSON.stringify(goodsReceiptCall.body).includes("private@example.test"), false);
    const supplierInvoiceCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 14, method: "tools/call",
      params: { name: "p2p_find_supplier_invoice", arguments: { text: "Alice" } } });
    assert.equal(supplierInvoiceCall.status, 502);
    assert.equal(JSON.stringify(supplierInvoiceCall.body).includes("private@example.test"), false);
    const apPaymentCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 15, method: "tools/call",
      params: { name: "p2p_find_ap_payment", arguments: { text: "Alice" } } });
    assert.equal(apPaymentCall.status, 502);
    assert.equal(JSON.stringify(apPaymentCall.body).includes("private@example.test"), false);
    const requisitionLineCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 16, method: "tools/call",
      params: { name: "p2p_find_requisition_line", arguments: { text: "Private" } } });
    assert.equal(requisitionLineCall.status, 502);
    assert.equal(JSON.stringify(requisitionLineCall.body).includes("private@example.test"), false);
    const purchaseOrderLineCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 17, method: "tools/call",
      params: { name: "p2p_find_purchase_order_line", arguments: { text: "Private" } } });
    assert.equal(purchaseOrderLineCall.status, 502);
    assert.equal(JSON.stringify(purchaseOrderLineCall.body).includes("private@example.test"), false);
    const invoiceAccrualCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 18, method: "tools/call",
      params: { name: "p2p_find_supplier_invoice_timesheet_accrual", arguments: { text: "Alice" } } });
    assert.equal(invoiceAccrualCall.status, 502);
    assert.equal(JSON.stringify(invoiceAccrualCall.body).includes("private@example.test"), false);
    const customerCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "o2c_find_customer", arguments: { text: "Alice" } } });
    assert.equal(customerCall.status, 502);
    assert.equal(JSON.stringify(customerCall.body).includes("private@example.test"), false);
    const legalEntityCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "r2r_find_legal_entity", arguments: { text: "Alice" } } });
    assert.equal(legalEntityCall.status, 502);
    assert.equal(JSON.stringify(legalEntityCall.body).includes("private@example.test"), false);
    const skuCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "inv_find_sku", arguments: { text: "Alice" } } });
    assert.equal(skuCall.status, 502);
    assert.equal(JSON.stringify(skuCall.body).includes("private@example.test"), false);
    const organizationCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "inv_find_organization", arguments: { text: "Alice" } } });
    assert.equal(organizationCall.status, 502);
    assert.equal(JSON.stringify(organizationCall.body).includes("private@example.test"), false);
    const binCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 8, method: "tools/call",
      params: { name: "inv_find_bin", arguments: { text: "Alice" } } });
    assert.equal(binCall.status, 502);
    assert.equal(JSON.stringify(binCall.body).includes("private@example.test"), false);
    const projectCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 9, method: "tools/call",
      params: { name: "proj_find_project", arguments: { text: "Alice" } } });
    assert.equal(projectCall.status, 502);
    assert.equal(JSON.stringify(projectCall.body).includes("private@example.test"), false);
    const wbsCall = await post("/mesh/mcp-v2/rpc", { jsonrpc: "2.0", id: 10, method: "tools/call",
      params: { name: "proj_find_wbs_element", arguments: { text: "Alice" } } });
    assert.equal(wbsCall.status, 502);
    assert.equal(JSON.stringify(wbsCall.body).includes("private@example.test"), false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
