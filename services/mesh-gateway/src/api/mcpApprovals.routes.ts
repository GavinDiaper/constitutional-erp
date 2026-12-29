import { createHmac } from "node:crypto";
import { Router, type Response as ExpressResponse } from "express";
import { z } from "zod";
import { AppConfig } from "../config/env";
import { HttpError } from "../utils/errors";

const paramsSchema = z.object({
  approvalRequestId: z.string().uuid(),
  decision: z.enum(["approve", "reject"])
});
const listQuerySchema = z.object({
  limit: z.string().regex(/^(?:[1-9]|[1-9]\d|100)$/).optional().transform((value) => value ? Number(value) : 50),
  cursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(512).optional()
}).strict();
const approvalIdSchema = z.string().uuid();
const domainSchema = z.enum(["O2C", "P2P", "R2R", "H2R", "PROJ", "INV"]);
const riskSchema = z.enum(["Low", "Medium", "High"]);
const tierSchema = z.number().int().min(1).max(5);
export const approvalListSchema = z.object({
  approvals: z.array(z.object({
    approvalRequestId: z.string().uuid(), requesterId: z.string().min(1), domain: domainSchema,
    toolName: z.string().min(1), entityType: z.string().min(1), entityId: z.string().min(1).nullable(),
    riskLevel: riskSchema, requiredTier: tierSchema, createdAt: z.string().datetime()
  }).strict()).max(100),
  nextCursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(512).nullable()
}).strict();
export const approvalDetailSchema = z.object({
  approvalRequestId: z.string().uuid(), status: z.literal("PENDING"), proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
  proposal: z.object({
    toolName: z.string().min(1), input: z.record(z.unknown()), requesterId: z.string().min(1), domain: domainSchema,
    entityType: z.string().min(1), entityId: z.string().min(1).nullable(), riskLevel: riskSchema,
    contractVersion: z.string().min(1), context: z.record(z.unknown()), decisionSnapshot: z.record(z.unknown())
  }).strict(), requiredTier: tierSchema, reasons: z.array(z.string()), createdAt: z.string().datetime()
}).strict();
export const approvalStatusSchema = z.object({
  approvalRequestId: z.string().uuid(),
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]),
  executionStatus: z.enum(["NOT_SCHEDULED", "PENDING", "RETRYING", "CONFIRMED"]),
  deliveryAttempts: z.number().int().min(0).nullable(),
  createdAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable()
}).strict().refine((value) => {
  if (value.status === "PENDING") {
    return value.resolvedAt === null && value.executionStatus === "NOT_SCHEDULED" && value.deliveryAttempts === null;
  }
  if (value.status === "REJECTED") {
    return value.resolvedAt !== null && value.executionStatus === "NOT_SCHEDULED" && value.deliveryAttempts === null;
  }
  return value.resolvedAt !== null && value.executionStatus !== "NOT_SCHEDULED" &&
    value.deliveryAttempts !== null &&
    (value.executionStatus === "PENDING" || value.deliveryAttempts > 0);
});

function requireActor(config: AppConfig, res: ExpressResponse): { actorId: string; secret: string } {
  const actorId: unknown = res.locals.verifiedActorId;
  if (typeof actorId !== "string" || !actorId.trim()) {
    throw new HttpError(401, "authentication_required", "A valid user bearer token is required");
  }
  if (config.jwtSigningSecret === "change-me-signing-secret") {
    throw new HttpError(503, "identity_not_configured", "A non-default JWT signing secret is required");
  }
  const secret = config.meshAssertionSecret;
  if (!secret || secret.length < 32) {
    throw new HttpError(503, "assertion_not_configured", "A Mesh assertion secret of at least 32 characters is required");
  }
  return { actorId, secret };
}

async function readNavigator(config: AppConfig, actorId: string, secret: string, path: string, target: unknown[]) {
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", secret)
    .update(JSON.stringify(["navigator-mcp-approval-read-v1", timestamp, actorId, ...target])).digest("hex");
  let upstream: Response;
  try {
    upstream = await fetch(`${config.navigatorUrl}/api/v1/mcp-approvals${path}`, {
      headers: {
        "x-api-key": config.navigatorApiKey, "x-mesh-actor-id": actorId,
        "x-mesh-assertion-time": timestamp, "x-mesh-assertion-signature": signature
      },
      redirect: "error", signal: AbortSignal.timeout(10000)
    });
  } catch (error) {
    throw new HttpError(502, "navigator_unavailable", `Navigator approval service unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  let body: unknown;
  try {
    body = await upstream.json();
  } catch {
    throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval response");
  }
  return { upstream, body };
}

export function createMcpApprovalsRouter(config: AppConfig) {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const { actorId, secret } = requireActor(config, res);
      const query = listQuerySchema.safeParse(req.query);
      if (!query.success) throw new HttpError(400, "invalid_request", "Invalid approval list parameters");
      const { limit, cursor } = query.data;
      const params = new URLSearchParams({ limit: String(limit) });
      if (cursor) params.set("cursor", cursor);
      const { upstream, body } = await readNavigator(config, actorId, secret, `?${params}`, ["list", limit, cursor ?? null]);
      if (upstream.ok) {
        const parsed = approvalListSchema.safeParse(body);
        if (upstream.status !== 200 || !parsed.success || parsed.data.approvals.length > limit) {
          throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval list");
        }
      }
      res.set("Cache-Control", "no-store").status(upstream.status).json(body);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:approvalRequestId", async (req, res, next) => {
    try {
      const { actorId, secret } = requireActor(config, res);
      const id = approvalIdSchema.safeParse(req.params.approvalRequestId);
      if (!id.success || Object.keys(req.query).length) throw new HttpError(400, "invalid_request", "Invalid approval request");
      const { upstream, body } = await readNavigator(config, actorId, secret, `/${id.data}`, ["detail", id.data]);
      if (upstream.ok) {
        const parsed = approvalDetailSchema.safeParse(body);
        if (upstream.status !== 200 || !parsed.success || parsed.data.approvalRequestId !== id.data) {
          throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval detail");
        }
      }
      res.set("Cache-Control", "no-store").status(upstream.status).json(body);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:approvalRequestId/status", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const { actorId, secret } = requireActor(config, res);
      const id = approvalIdSchema.safeParse(req.params.approvalRequestId);
      if (!id.success || Object.keys(req.query).length) throw new HttpError(400, "invalid_request", "Invalid approval request");
      const { upstream, body } = await readNavigator(config, actorId, secret, `/${id.data}/status`, ["status", id.data]);
      if (upstream.ok) {
        const parsed = approvalStatusSchema.safeParse(body);
        if (upstream.status !== 200 || !parsed.success || parsed.data.approvalRequestId !== id.data) {
          throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval status");
        }
      }
      res.status(upstream.status).json(body);
    } catch (error) {
      next(error);
    }
  });

  router.post("/:approvalRequestId/:decision", async (req, res, next) => {
    try {
      const { actorId, secret } = requireActor(config, res);
      const { approvalRequestId, decision } = paramsSchema.parse(req.params);
      const timestamp = String(Date.now());
      const signature = createHmac("sha256", secret)
        .update(JSON.stringify(["navigator-mcp-approval-v1", timestamp, actorId, approvalRequestId, decision]))
        .digest("hex");

      let upstream: Response;
      try {
        upstream = await fetch(`${config.navigatorUrl}/api/v1/mcp-approvals/${approvalRequestId}/${decision}`, {
          method: "POST",
          headers: {
            "x-api-key": config.navigatorApiKey,
            "x-mesh-actor-id": actorId,
            "x-mesh-assertion-time": timestamp,
            "x-mesh-assertion-signature": signature
          },
          redirect: "error",
          signal: AbortSignal.timeout(10000)
        });
      } catch (error) {
        throw new HttpError(502, "navigator_unavailable", `Navigator approval service unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
      let body: unknown;
      try {
        body = await upstream.json();
      } catch {
        throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval response");
      }
      if (upstream.ok) {
        const parsed = z.object({
          approvalRequestId: z.string().uuid(),
          status: z.enum(["APPROVED", "REJECTED"])
        }).safeParse(body);
        const expectedStatus = decision === "approve" ? "APPROVED" : "REJECTED";
        if (upstream.status !== 200 || !parsed.success || parsed.data.approvalRequestId !== approvalRequestId ||
            parsed.data.status !== expectedStatus) {
          throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval response");
        }
      }
      res.status(upstream.status).json(body);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
