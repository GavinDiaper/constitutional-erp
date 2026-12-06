import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";

const nonEmptyString = z.string().min(1).refine((value) => value.trim().length > 0);
const handoffSchema = z.object({
  approvalRequestId: z.string().uuid(),
  idempotencyKey: nonEmptyString.optional(),
  proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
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
  approval: z.object({
    approverId: nonEmptyString,
    approvedAt: z.string().datetime(),
    requiredTier: z.number().int().min(1).max(5)
  }).strict()
}).strict();
export type McpExecutionHandoff = z.infer<typeof handoffSchema>;

export function createApprovedExecutionsRouter(config: Pick<AppConfig,
  "navigatorMcpHandoffSecret" | "meshAssertionSecret" | "foundationMcpProposalSecret" | "mcpMeshAssertionSecret"
>, execute?: (handoff: McpExecutionHandoff) => Promise<void>) {
  const router = Router();
  router.post("/", async (req, res, next) => {
    try {
      const secret = config.navigatorMcpHandoffSecret;
      if (!secret || secret.length < 32 || secret === config.meshAssertionSecret || secret === config.foundationMcpProposalSecret ||
          secret === config.mcpMeshAssertionSecret) {
        throw new HttpError(503, "handoff_not_configured", "A distinct Navigator handoff secret of at least 32 characters is required");
      }
      const timestamp = req.header("x-navigator-assertion-time");
      const signature = req.header("x-navigator-assertion-signature");
      if (!timestamp || !/^\d{13}$/.test(timestamp) || !signature || !/^[a-f0-9]{64}$/.test(signature) ||
          Math.abs(Date.now() - Number(timestamp)) > 5 * 60 * 1000) {
        throw new HttpError(401, "invalid_handoff_assertion", "A valid Navigator handoff assertion is required");
      }
      const bodyHash = createHash("sha256").update(JSON.stringify(req.body ?? null)).digest("hex");
      const expected = createHmac("sha256", secret)
        .update(JSON.stringify(["foundation-mcp-execution-v1", timestamp, bodyHash]))
        .digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
        throw new HttpError(401, "invalid_handoff_assertion", "A valid Navigator handoff assertion is required");
      }
      const parsed = handoffSchema.safeParse(req.body);
      if (!parsed.success) throw new HttpError(400, "invalid_handoff", "Invalid MCP execution handoff");
      const proposalHash = createHash("sha256").update(canonicalJson(parsed.data.proposal)).digest("hex");
      if (proposalHash !== parsed.data.proposalHash) {
        throw new HttpError(409, "proposal_hash_mismatch", "The proposal does not match the approval evidence");
      }
      if (!execute) throw new HttpError(503, "mcp_executor_not_ready", "Approved MCP execution is not enabled");
      await execute(parsed.data);
      res.json({ approvalRequestId: parsed.data.approvalRequestId, proposalHash, status: "EXECUTED" });
    } catch (error) {
      next(error);
    }
  });
  return router;
}
