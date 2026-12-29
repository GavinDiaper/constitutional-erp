import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { HttpError } from "../../utils/errors";
import type { McpToolDefinition } from "./registry";

export const approvalReadInputSchema = z.object({
  approvalRequestId: z.string().uuid()
}).strict();

const domainSchema = z.enum(["O2C", "P2P", "R2R", "H2R", "PROJ", "INV"]);
const detailSchema = z.object({
  approvalRequestId: z.string().uuid(), status: z.literal("PENDING"),
  proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
  proposal: z.object({
    toolName: z.string().min(1), input: z.record(z.unknown()), requesterId: z.string().min(1),
    domain: domainSchema, entityType: z.string().min(1), entityId: z.string().min(1).nullable(),
    riskLevel: z.enum(["Low", "Medium", "High"]), contractVersion: z.string().min(1),
    context: z.record(z.unknown()), decisionSnapshot: z.record(z.unknown())
  }).strict(),
  requiredTier: z.number().int().min(1).max(5), reasons: z.array(z.string()), createdAt: z.string().datetime()
}).strict();
const statusSchema = z.object({
  approvalRequestId: z.string().uuid(), status: z.enum(["PENDING", "APPROVED", "REJECTED"]),
  executionStatus: z.enum(["NOT_SCHEDULED", "PENDING", "RETRYING", "CONFIRMED"]),
  deliveryAttempts: z.number().int().min(0).nullable(), createdAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable()
}).strict().refine((value) => {
  if (value.status === "PENDING") {
    return value.resolvedAt === null && value.executionStatus === "NOT_SCHEDULED" && value.deliveryAttempts === null;
  }
  if (value.status === "REJECTED") {
    return value.resolvedAt !== null && value.executionStatus === "NOT_SCHEDULED" && value.deliveryAttempts === null;
  }
  return value.resolvedAt !== null && value.executionStatus !== "NOT_SCHEDULED" &&
    value.deliveryAttempts !== null && (value.executionStatus === "PENDING" || value.deliveryAttempts > 0);
});

export const approvalReadTools: McpToolDefinition[] = [
  {
    name: "erp_get_approval", domain: "sys", entity: "Approval", action: "get", kind: "read",
    riskLevel: "Low", governanceTag: "SYS.Approval.Get",
    description: "Inspect an assigned pending MCP approval and its immutable proposal.",
    zodSchema: approvalReadInputSchema,
    handler: () => { throw new HttpError(503, "mcp_tool_not_ready", "This tool requires the authenticated MCP v2 route"); }
  },
  {
    name: "erp_get_approval_status", domain: "sys", entity: "Approval", action: "get", kind: "read",
    riskLevel: "Low", governanceTag: "SYS.Approval.Get",
    description: "Check the decision and execution status of an MCP proposal requested by the caller.",
    zodSchema: approvalReadInputSchema,
    handler: () => { throw new HttpError(503, "mcp_tool_not_ready", "This tool requires the authenticated MCP v2 route"); }
  }
];

export async function getApprovalRead(
  config: AppConfig, actorId: string, input: z.infer<typeof approvalReadInputSchema>,
  kind: "detail" | "status", timestamp: string | undefined, signature: string | undefined
) {
  if (!timestamp || !/^\d{13}$/.test(timestamp) || !signature || !/^[a-f0-9]{64}$/.test(signature) ||
      Math.abs(Date.now() - Number(timestamp)) > 5 * 60 * 1000) {
    throw new HttpError(401, "invalid_mcp_assertion", "A valid Navigator read assertion is required");
  }
  if (!config.navigatorUrl) throw new HttpError(503, "navigator_not_configured", "Navigator URL is required");
  const suffix = kind === "status" ? "/status" : "";
  let response: Response;
  try {
    response = await fetch(`${config.navigatorUrl}/api/v1/mcp-approvals/${encodeURIComponent(input.approvalRequestId)}${suffix}`, {
      headers: {
        "x-api-key": config.navigatorApiKey, "x-mesh-actor-id": actorId,
        "x-mesh-assertion-time": timestamp, "x-mesh-assertion-signature": signature
      },
      redirect: "error", signal: AbortSignal.timeout(10_000)
    });
  } catch {
    throw new HttpError(503, "navigator_unavailable", "Navigator approval service unavailable");
  }
  if (response.status === 401) throw new HttpError(401, "invalid_mcp_assertion", "Navigator rejected the read assertion or service credentials");
  if (response.status === 403) throw new HttpError(403, "authority_denied", "Not authorized to read this MCP approval");
  if (response.status === 404) throw new HttpError(404, "approval_not_found", "MCP approval not found");
  if (!response.ok) throw new HttpError(503, "navigator_unavailable", `Navigator returned HTTP ${response.status}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval response");
  }
  const result = (kind === "detail" ? detailSchema : statusSchema).safeParse(body);
  if (response.status !== 200 || !result.success || result.data.approvalRequestId !== input.approvalRequestId) {
    throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval response");
  }
  return result.data;
}
