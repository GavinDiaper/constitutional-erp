import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { HttpError } from "../../utils/errors";
import type { McpToolDefinition } from "./registry";

export const myWorkInputSchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(512).optional()
}).strict();

const resultSchema = z.object({
  approvals: z.array(z.object({
    approvalRequestId: z.string().uuid(),
    requesterId: z.string().min(1),
    domain: z.enum(["O2C", "P2P", "R2R", "H2R", "PROJ", "INV"]),
    toolName: z.string().min(1),
    entityType: z.string().min(1),
    entityId: z.string().min(1).nullable(),
    riskLevel: z.enum(["Low", "Medium", "High"]),
    requiredTier: z.number().int().min(1).max(5),
    createdAt: z.string().datetime()
  }).strict()).max(100),
  nextCursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(512).nullable()
}).strict();

export const myWorkTool: McpToolDefinition = {
  name: "erp_get_my_work",
  domain: "sys",
  entity: "Approval",
  action: "get",
  kind: "read",
  riskLevel: "Low",
  governanceTag: "SYS.Approval.Get",
  description: "List pending MCP approvals assigned to the caller and currently eligible for their decision.",
  zodSchema: myWorkInputSchema,
  handler: () => {
    throw new HttpError(503, "mcp_tool_not_ready", "This tool requires the authenticated MCP v2 route");
  }
};

export async function getMyWork(
  config: AppConfig, actorId: string, input: z.infer<typeof myWorkInputSchema>,
  timestamp: string | undefined, signature: string | undefined
) {
  if (!timestamp || !/^\d{13}$/.test(timestamp) || !signature || !/^[a-f0-9]{64}$/.test(signature) ||
      Math.abs(Date.now() - Number(timestamp)) > 5 * 60 * 1000) {
    throw new HttpError(401, "invalid_mcp_assertion", "A valid Navigator read assertion is required");
  }
  if (!config.navigatorUrl) throw new HttpError(503, "navigator_not_configured", "Navigator URL is required");
  const limit = input.limit ?? 50;
  const params = new URLSearchParams({ limit: String(limit) });
  if (input.cursor) params.set("cursor", input.cursor);
  let response: Response;
  try {
    response = await fetch(`${config.navigatorUrl}/api/v1/mcp-approvals?${params}`, {
      headers: {
        "x-api-key": config.navigatorApiKey, "x-mesh-actor-id": actorId,
        "x-mesh-assertion-time": timestamp, "x-mesh-assertion-signature": signature
      },
      redirect: "error", signal: AbortSignal.timeout(10_000)
    });
  } catch {
    throw new HttpError(503, "navigator_unavailable", "Navigator approval service unavailable");
  }
  if (response.status === 400) throw new HttpError(400, "invalid_cursor", "Invalid approval cursor");
  if (response.status === 401) throw new HttpError(401, "invalid_mcp_assertion", "Navigator rejected the read assertion or service credentials");
  if (!response.ok) throw new HttpError(503, "navigator_unavailable", `Navigator returned HTTP ${response.status}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval list");
  }
  const result = resultSchema.safeParse(body);
  if (response.status !== 200 || !result.success || result.data.approvals.length > limit) {
    throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid approval list");
  }
  return result.data;
}
