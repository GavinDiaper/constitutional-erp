import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import express from "express";
import { McpApprovalOutbox } from "../src/domain/stores/mcpApprovalOutbox";
import { McpApprovalStore } from "../src/domain/stores/mcpApprovalStore";
import { createConfiguredMcpApprovalDelivery, McpApprovalDelivery, startMcpApprovalDeliveryWorker } from "../src/services/mcpApprovalDelivery";
import { loadConfig } from "../src/config/env";
import { createApprovedExecutionsRouter } from "../../foundation-erp/src/api/mcp/approvedExecutions.routes";
import { apiKeyAuth as foundationApiKeyAuth } from "../../foundation-erp/src/middleware/apiKeyAuth";
import { internalTrafficGuard } from "../../foundation-erp/src/middleware/internalTraffic";
import { toProblem as foundationProblem } from "../../foundation-erp/src/utils/errors";

const secret = "test-navigator-handoff-secret-32-characters";

function setup() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  for (const file of ["001_init.sql", "002_navigator_approval_requests.sql", "004_mcp_approvals.sql", "005_mcp_approval_delivery.sql"]) {
    db.exec(fs.readFileSync(path.join(__dirname, "../src/db/migrations", file), "utf8"));
  }
  const store = new McpApprovalStore(db);
  const approvalRequestId = store.create({
    proposal: {
      toolName: "p2p_approve_requisition", input: { requisitionId: "REQ-1" }, requesterId: "requester",
      domain: "P2P", entityType: "Requisition", entityId: "REQ-1", riskLevel: "Medium",
      contractVersion: "1", context: { amount: 100 }, decisionSnapshot: { mode: "REQUEST_APPROVAL" }
    },
    idempotencyKey: "key", requiredTier: 2, reasons: ["Approval required"], approvers: ["approver"]
  }).approvalRequestId;
  store.resolve({ approvalRequestId, approverId: "approver", currentlyEligibleApprovers: ["approver"], decision: "APPROVED" });
  return { db, approvalRequestId, outbox: new McpApprovalOutbox(db) };
}

function delivery(outbox: McpApprovalOutbox, foundationUrl: string) {
  return new McpApprovalDelivery(outbox, {
    foundationUrl, foundationApiKey: "foundation-key", ingressIdHeader: "x-ingress-id",
    ingressId: "foundation-ingress", secret
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for MCP delivery");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("automatic delivery is opt-in and rejects unsafe configuration", () => {
  const { db } = setup();
  const originalProvider = process.env.LLM_PROVIDER;
  process.env.LLM_PROVIDER = "deterministic";
  try {
    const config = {
      ...loadConfig(), mcpDeliveryEnabled: false, navigatorMcpHandoffSecret: undefined,
      foundationErpApiKey: "foundation-key", foundationErpUrl: "http://127.0.0.1:3000"
    };
    assert.equal(createConfiguredMcpApprovalDelivery(config, db), undefined);
    const enabled = { ...config, mcpDeliveryEnabled: true, navigatorMcpHandoffSecret: secret };
    assert.ok(createConfiguredMcpApprovalDelivery(enabled, db));
    assert.ok(createConfiguredMcpApprovalDelivery({ ...enabled, foundationErpUrl: "https://foundation.example.test" }, db));
    for (const invalid of [
      { ...enabled, navigatorMcpHandoffSecret: undefined },
      { ...enabled, navigatorMcpHandoffSecret: "short" },
      { ...enabled, meshAssertionSecret: secret },
      { ...enabled, foundationMcpProposalSecret: secret },
      { ...enabled, foundationErpApiKey: "change-me" },
      { ...enabled, foundationErpUrl: "http://foundation.example.test" },
      { ...enabled, foundationErpUrl: "https://user:pass@foundation.example.test" },
      { ...enabled, foundationErpUrl: "not-a-url" }
    ]) {
      assert.throws(() => createConfiguredMcpApprovalDelivery(invalid, db));
    }
    const previousFlag = process.env.MCP_DELIVERY_ENABLED;
    try {
      process.env.MCP_DELIVERY_ENABLED = "invalid";
      assert.throws(() => loadConfig(), /MCP_DELIVERY_ENABLED/);
    } finally {
      if (previousFlag === undefined) delete process.env.MCP_DELIVERY_ENABLED;
      else process.env.MCP_DELIVERY_ENABLED = previousFlag;
    }
  } finally {
    if (originalProvider === undefined) delete process.env.LLM_PROVIDER;
    else process.env.LLM_PROVIDER = originalProvider;
    db.close();
  }
});

test("automatic worker retries the durable outbox and does not overlap deliveries", async () => {
  const { db, outbox, approvalRequestId } = setup();
  const app = express();
  app.use(express.json());
  let calls = 0;
  let concurrent = 0;
  let maximumConcurrent = 0;
  app.post("/api/v1/mcp/approved-executions", async (req, res) => {
    calls++;
    concurrent++;
    maximumConcurrent = Math.max(maximumConcurrent, concurrent);
    await new Promise((resolve) => setTimeout(resolve, 30));
    concurrent--;
    if (calls === 1) return res.status(503).json({ error: "unavailable" });
    return res.json({ approvalRequestId: req.body.approvalRequestId, proposalHash: req.body.proposalHash, status: "EXECUTED" });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const failures: unknown[] = [];
  const worker = startMcpApprovalDeliveryWorker(
    delivery(outbox, `http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    { pollIntervalMs: 10, logger: { info: () => {}, error: (...args: unknown[]) => { failures.push(args); } } }
  );
  try {
    await waitFor(() => failures.length > 0);
    const pending = db.prepare("SELECT last_error, delivered_at FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?")
      .get(approvalRequestId) as { last_error: string; delivered_at: string | null };
    assert.match(pending.last_error, /503/);
    assert.equal(pending.delivered_at, null);
    await waitFor(() => Boolean((db.prepare("SELECT delivered_at FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?")
      .get(approvalRequestId) as { delivered_at: string | null }).delivered_at));
    assert.equal(calls, 2);
    assert.equal(maximumConcurrent, 1);
  } finally {
    await worker.stop();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    db.close();
  }
});

test("stopping the worker waits for in-flight work and prevents further polls", async () => {
  let release: (() => void) | undefined;
  let calls = 0;
  let finished = false;
  const worker = startMcpApprovalDeliveryWorker({
    async deliverOne() {
      calls++;
      await new Promise<void>((resolve) => { release = resolve; });
      return { status: "idle" };
    }
  }, { pollIntervalMs: 5 });
  await waitFor(() => release !== undefined);
  const stopped = worker.stop().then(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(finished, false);
  release?.();
  await stopped;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 1);
});

test("worker logs unexpected outbox errors and continues polling", async () => {
  let calls = 0;
  const errors: unknown[] = [];
  const worker = startMcpApprovalDeliveryWorker({
    async deliverOne() {
      calls++;
      if (calls === 1) throw new Error("database unavailable");
      return { status: "idle" };
    }
  }, {
    pollIntervalMs: 5,
    logger: { info: () => {}, error: (...args: unknown[]) => { errors.push(args); } }
  });
  try {
    await waitFor(() => calls >= 2);
    assert.equal(errors.length, 1);
    assert.match(String((errors[0] as unknown[])[1]), /database unavailable/);
  } finally {
    await worker.stop();
  }
});

test("delivery retries failed handoffs and records only a matching committed acknowledgement", async () => {
  const { db, approvalRequestId, outbox } = setup();
  const app = express();
  app.use(express.json());
  let calls = 0;
  let recordedBody: unknown;
  let firstBody: unknown;
  app.post("/api/v1/mcp/approved-executions", (req, res) => {
    calls++;
    assert.equal(req.header("x-api-key"), "foundation-key");
    assert.equal(req.header("x-ingress-id"), "foundation-ingress");
    const timestamp = req.header("x-navigator-assertion-time");
    const hash = createHash("sha256").update(JSON.stringify(req.body)).digest("hex");
    const signature = createHmac("sha256", secret)
      .update(JSON.stringify(["foundation-mcp-execution-v1", timestamp, hash])).digest("hex");
    assert.equal(req.header("x-navigator-assertion-signature"), signature);
    recordedBody = req.body;
    if (calls === 1) {
      firstBody = req.body;
      res.status(503).json({ detail: "retry" });
    } else {
      assert.deepEqual(req.body, firstBody);
      res.json({ approvalRequestId: req.body.approvalRequestId, proposalHash: req.body.proposalHash, status: "EXECUTED" });
    }
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const worker = delivery(outbox, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const first = await worker.deliverOne();
    assert.equal(first.status, "failed");
    assert.match(first.status === "failed" ? first.error : "", /HTTP 503/);
    const failed = db.prepare("SELECT attempt_count, delivered_at, last_error, next_attempt_at FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?")
      .get(approvalRequestId) as { attempt_count: number; delivered_at: string | null; last_error: string; next_attempt_at: string };
    assert.equal(failed.attempt_count, 1);
    assert.equal(failed.delivered_at, null);
    assert.match(failed.last_error, /503/);
    assert.ok(failed.next_attempt_at);
    assert.deepEqual(await worker.deliverOne(), { status: "idle" });
    db.prepare("UPDATE navigator_mcp_approval_outbox SET next_attempt_at = NULL WHERE approval_request_id = ?").run(approvalRequestId);
    assert.deepEqual(await worker.deliverOne(), { status: "delivered", approvalRequestId });
    assert.equal(calls, 2);
    assert.equal((recordedBody as { idempotencyKey: string }).idempotencyKey, "key");
    assert.deepEqual((recordedBody as { approval: unknown }).approval,
      { approverId: "approver", approvedAt: (recordedBody as { approval: { approvedAt: string } }).approval.approvedAt, requiredTier: 2 });
    const saved = db.prepare("SELECT attempt_count, delivered_at, last_error FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?")
      .get(approvalRequestId) as { attempt_count: number; delivered_at: string; last_error: string | null };
    assert.equal(saved.attempt_count, 2);
    assert.ok(saved.delivered_at);
    assert.equal(saved.last_error, null);
    assert.deepEqual(await worker.deliverOne(), { status: "idle" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    db.close();
  }
});

test("delivery refuses redirects instead of forwarding authentication headers", async () => {
  const { db, outbox, approvalRequestId } = setup();
  const target = express();
  let redirected = false;
  target.post("/handoff", (_req, res) => {
    redirected = true;
    res.sendStatus(200);
  });
  const targetServer = target.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => targetServer.once("listening", resolve));
  const app = express();
  app.post("/api/v1/mcp/approved-executions", (_req, res) => {
    res.redirect(307, `http://127.0.0.1:${(targetServer.address() as AddressInfo).port}/handoff`);
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const result = await delivery(outbox, `http://127.0.0.1:${(server.address() as AddressInfo).port}`).deliverOne();
    assert.equal(result.status, "failed");
    assert.equal(redirected, false);
    assert.equal((db.prepare("SELECT delivered_at FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?")
      .get(approvalRequestId) as { delivered_at: string | null }).delivered_at, null);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await new Promise<void>((resolve, reject) => targetServer.close((error) => error ? reject(error) : resolve()));
    db.close();
  }
});

test("leases prevent concurrent claims and stale workers cannot acknowledge delivery", () => {
  const { db, outbox } = setup();
  try {
    const now = new Date();
    const first = outbox.claim(now, 60_000);
    assert.ok(first);
    assert.equal(outbox.claim(now, 60_000), undefined);
    const second = outbox.claim(new Date(now.getTime() + 60_001), 60_000);
    assert.ok(second);
    assert.equal(second.approvalRequestId, first.approvalRequestId);
    assert.equal(second.attemptCount, 2);
    assert.throws(() => outbox.delivered(first, now), /lease was lost/);
    outbox.delivered(second, now);
  } finally {
    db.close();
  }
});

test("tampered proposals never leave Navigator", async () => {
  const { db, outbox, approvalRequestId } = setup();
  try {
    db.prepare("UPDATE navigator_mcp_approval SET proposal_json = ? WHERE approval_request_id = ?")
      .run('{"input":{}}', approvalRequestId);
    const result = await delivery(outbox, "http://127.0.0.1:1").deliverOne();
    assert.equal(result.status, "failed");
    assert.match(result.status === "failed" ? result.error : "", /hash mismatch/);
    const row = db.prepare("SELECT delivered_at, last_error FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?")
      .get(approvalRequestId) as { delivered_at: string | null; last_error: string };
    assert.equal(row.delivered_at, null);
    assert.match(row.last_error, /hash mismatch/);
  } finally {
    db.close();
  }
});

test("invalid approval evidence is never sent", async () => {
  const { db, outbox, approvalRequestId } = setup();
  try {
    db.prepare("UPDATE navigator_approval_request SET status = 'REJECTED' WHERE approval_request_id = ?").run(approvalRequestId);
    const result = await delivery(outbox, "http://127.0.0.1:1").deliverOne();
    assert.equal(result.status, "failed");
    assert.match(result.status === "failed" ? result.error : "", /Invalid approval evidence/);
  } finally {
    db.close();
  }
});

test("a success-shaped response without matching execution evidence is not delivered", async () => {
  const { db, outbox, approvalRequestId } = setup();
  const app = express();
  app.use(express.json());
  app.post("/api/v1/mcp/approved-executions", (req, res) => res.json({
    approvalRequestId: req.body.approvalRequestId, proposalHash: "0".repeat(64), status: "EXECUTED"
  }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const result = await delivery(outbox, `http://127.0.0.1:${(server.address() as AddressInfo).port}`).deliverOne();
    assert.equal(result.status, "failed");
    assert.match(result.status === "failed" ? result.error : "", /invalid execution acknowledgement/);
    assert.equal((db.prepare("SELECT delivered_at FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?")
      .get(approvalRequestId) as { delivered_at: string | null }).delivered_at, null);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    db.close();
  }
});

test("Navigator handoff authenticates at Foundation but cannot execute before policy integration", async () => {
  const { db, outbox, approvalRequestId } = setup();
  const app = express();
  app.use(express.json());
  app.use("/api/v1", internalTrafficGuard({
    allowlist: ["127.0.0.1", "::1"], ingressIdHeader: "x-ingress-id", ingressIdValue: "foundation-ingress"
  }), foundationApiKeyAuth("foundation-key"));
  app.use("/api/v1/mcp/approved-executions", createApprovedExecutionsRouter({
    navigatorMcpHandoffSecret: secret, meshAssertionSecret: undefined, foundationMcpProposalSecret: undefined, mcpMeshAssertionSecret: undefined
  }));
  let title = "";
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = foundationProblem(err);
    title = String(problem.body.title);
    res.status(problem.status).json(problem.body);
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const result = await delivery(outbox, `http://127.0.0.1:${(server.address() as AddressInfo).port}`).deliverOne();
    assert.equal(result.status, "failed");
    assert.equal(title, "mcp_executor_not_ready");
    assert.equal((db.prepare("SELECT delivered_at FROM navigator_mcp_approval_outbox WHERE approval_request_id = ?")
      .get(approvalRequestId) as { delivered_at: string | null }).delivered_at, null);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    db.close();
  }
});
