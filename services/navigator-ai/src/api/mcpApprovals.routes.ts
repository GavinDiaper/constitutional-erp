import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { McpApprovalStore } from "../domain/stores/mcpApprovalStore";
import { HttpError } from "../utils/errors";

const paramsSchema = z.object({
  approvalRequestId: z.string().uuid(),
  decision: z.enum(["approve", "reject"])
});
const maxAssertionAgeMs = 5 * 60 * 1000;
const nonEmptyString = z.string().min(1).refine((value) => value.trim().length > 0);
const listQuerySchema = z.object({
  limit: z.string().regex(/^(?:[1-9]|[1-9]\d|100)$/).optional().transform((value) => value ? Number(value) : 50),
  cursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(512).optional()
}).strict();
const approvalIdSchema = z.string().uuid();
const proposalSchema = z.object({
  proposal: z.object({
    toolName: nonEmptyString,
    input: z.record(z.unknown()),
    requesterId: nonEmptyString,
    domain: z.enum(["O2C", "P2P", "R2R", "H2R", "PROJ", "INV"]),
    entityType: nonEmptyString,
    entityId: nonEmptyString.nullable(),
    riskLevel: z.enum(["Low", "Medium", "High"]),
    contractVersion: nonEmptyString,
    context: z.record(z.unknown()),
    decisionSnapshot: z.record(z.unknown())
  }).strict(),
  idempotencyKey: nonEmptyString,
  requiredTier: z.number().int().min(1).max(5),
  reasons: z.array(z.string())
}).strict();

function readActor(req: Request, secret: string | undefined, target: unknown[]): string {
  if (!secret || secret.length < 32) {
    throw new HttpError(503, "assertion_not_configured", "A Mesh assertion secret of at least 32 characters is required");
  }
  const actorId = req.header("x-mesh-actor-id");
  const timestamp = req.header("x-mesh-assertion-time");
  const signature = req.header("x-mesh-assertion-signature");
  if (!actorId?.trim() || !timestamp || !/^\d{13}$/.test(timestamp) || !signature ||
      !/^[a-f0-9]{64}$/.test(signature) || Math.abs(Date.now() - Number(timestamp)) > maxAssertionAgeMs) {
    throw new HttpError(401, "invalid_assertion", "A valid Mesh actor assertion is required");
  }
  const expected = createHmac("sha256", secret)
    .update(JSON.stringify(["navigator-mcp-approval-read-v1", timestamp, actorId, ...target])).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
    throw new HttpError(401, "invalid_assertion", "A valid Mesh actor assertion is required");
  }
  return actorId;
}

export function createMcpApprovalsRouter(input: {
  secret: string | undefined;
  proposalSecret: string | undefined;
  store: McpApprovalStore;
  authorityClient: {
    getEligibleApprovers(domain: string, tier: number): Promise<string[]>;
    canReadMcpApproval(actorId: string, domain: string, resourceType: string): Promise<boolean>;
  };
}) {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const query = listQuerySchema.safeParse(req.query);
      if (!query.success) throw new HttpError(400, "invalid_request", "Invalid approval list parameters");
      const { limit, cursor } = query.data;
      const actorId = readActor(req, input.secret, ["list", limit, cursor ?? null]);
      const groups = input.store.pendingGroups(actorId);
      const eligible = await Promise.all(groups.map(async (group) => ({
        group, approvers: await input.authorityClient.getEligibleApprovers(group.domain, group.requiredTier)
      })));
      const result = input.store.listPendingAssigned(actorId,
        eligible.filter((entry) => entry.approvers.includes(actorId)).map((entry) => entry.group), limit, cursor);
      res.set("Cache-Control", "no-store").json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:approvalRequestId", async (req, res, next) => {
    try {
      const parsed = approvalIdSchema.safeParse(req.params.approvalRequestId);
      if (!parsed.success || Object.keys(req.query).length) throw new HttpError(400, "invalid_request", "Invalid approval request");
      const actorId = readActor(req, input.secret, ["detail", parsed.data]);
      const record = input.store.getPendingAssigned(actorId, parsed.data);
      if (!record) throw new HttpError(404, "approval_not_found", "Pending MCP approval not found");
      const approvers = await input.authorityClient.getEligibleApprovers(record.proposal.domain, record.requiredTier);
      if (!approvers.includes(actorId)) throw new HttpError(404, "approval_not_found", "Pending MCP approval not found");
      const current = input.store.getPendingAssigned(actorId, parsed.data);
      if (!current || current.proposal.domain !== record.proposal.domain || current.requiredTier !== record.requiredTier) {
        throw new HttpError(404, "approval_not_found", "Pending MCP approval not found");
      }
      res.set("Cache-Control", "no-store").json(current);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:approvalRequestId/status", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const id = approvalIdSchema.safeParse(req.params.approvalRequestId);
      if (!id.success || Object.keys(req.query).length) throw new HttpError(400, "invalid_request", "Invalid approval request");
      const actorId = readActor(req, input.secret, ["status", id.data]);
      const record = input.store.getRequesterStatus(actorId, id.data);
      if (!record) throw new HttpError(404, "approval_not_found", "MCP approval not found");
      if (!await input.authorityClient.canReadMcpApproval(actorId, record.domain, record.resourceType)) {
        throw new HttpError(403, "authority_denied", "Not authorized to read this MCP approval");
      }
      const current = input.store.getRequesterStatus(actorId, id.data);
      if (!current || current.domain !== record.domain || current.resourceType !== record.resourceType) {
        throw new HttpError(404, "approval_not_found", "MCP approval not found");
      }
      const { domain: _domain, resourceType: _resourceType, ...status } = current;
      res.json(status);
    } catch (error) {
      next(error);
    }
  });

  router.post("/", async (req, res, next) => {
    try {
      if (!input.proposalSecret || input.proposalSecret.length < 32 || input.proposalSecret === input.secret) {
        throw new HttpError(503, "proposal_assertion_not_configured", "A distinct Foundation proposal secret of at least 32 characters is required");
      }
      const timestamp = req.header("x-foundation-assertion-time");
      const signature = req.header("x-foundation-assertion-signature");
      if (!timestamp || !/^\d{13}$/.test(timestamp) || !signature || !/^[a-f0-9]{64}$/.test(signature) ||
          Math.abs(Date.now() - Number(timestamp)) > maxAssertionAgeMs) {
        throw new HttpError(401, "invalid_assertion", "A valid Foundation proposal assertion is required");
      }
      const bodyHash = createHash("sha256").update(JSON.stringify(req.body ?? null)).digest("hex");
      const expected = createHmac("sha256", input.proposalSecret)
        .update(JSON.stringify(["navigator-mcp-proposal-v1", timestamp, bodyHash]))
        .digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
        throw new HttpError(401, "invalid_assertion", "A valid Foundation proposal assertion is required");
      }
      const parsed = proposalSchema.safeParse(req.body);
      if (!parsed.success) throw new HttpError(400, "invalid_proposal", "Invalid MCP approval proposal");
      const { proposal, idempotencyKey, requiredTier, reasons } = parsed.data;
      const existing = input.store.findExisting({ proposal, idempotencyKey, requiredTier, reasons });
      if (existing) {
        res.json(existing);
        return;
      }
      const approvers = await input.authorityClient.getEligibleApprovers(proposal.domain, requiredTier);
      if (!approvers.length) {
        throw new HttpError(409, "no_eligible_approvers", "No eligible approvers are available for this proposal");
      }
      const result = input.store.create({ proposal, idempotencyKey, requiredTier, reasons, approvers });
      res.status(result.created ? 201 : 200).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/:approvalRequestId/:decision", async (req, res, next) => {
    try {
      if (!input.secret || input.secret.length < 32) {
        throw new HttpError(503, "assertion_not_configured", "A Mesh assertion secret of at least 32 characters is required");
      }
      const params = paramsSchema.safeParse(req.params);
      if (!params.success) throw new HttpError(400, "invalid_request", "Invalid approval request or decision");
      const { approvalRequestId, decision } = params.data;
      const actorId = req.header("x-mesh-actor-id");
      const timestamp = req.header("x-mesh-assertion-time");
      const signature = req.header("x-mesh-assertion-signature");
      if (!actorId?.trim() || !timestamp || !/^\d{13}$/.test(timestamp) || !signature || !/^[a-f0-9]{64}$/.test(signature) ||
          Math.abs(Date.now() - Number(timestamp)) > maxAssertionAgeMs) {
        throw new HttpError(401, "invalid_assertion", "A valid Mesh actor assertion is required");
      }
      const expected = createHmac("sha256", input.secret)
        .update(JSON.stringify(["navigator-mcp-approval-v1", timestamp, actorId, approvalRequestId, decision]))
        .digest();
      const provided = Buffer.from(signature, "hex");
      if (!timingSafeEqual(expected, provided)) {
        throw new HttpError(401, "invalid_assertion", "A valid Mesh actor assertion is required");
      }
      const requirements = input.store.getApprovalRequirements(approvalRequestId);
      const eligibleApprovers = await input.authorityClient.getEligibleApprovers(requirements.domain, requirements.requiredTier);
      input.store.resolve({
        approvalRequestId,
        approverId: actorId,
        currentlyEligibleApprovers: eligibleApprovers,
        decision: decision === "approve" ? "APPROVED" : "REJECTED"
      });
      res.json({ approvalRequestId, status: decision === "approve" ? "APPROVED" : "REJECTED" });
    } catch (error) {
      next(error);
    }
  });
  return router;
}
