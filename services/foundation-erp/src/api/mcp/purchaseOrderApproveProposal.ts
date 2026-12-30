import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import type { McpTool } from "./registry";
import { poApproveInputSchema, poApprovalContext, previewPurchaseOrderApproval } from "./purchaseOrderApprovePreview";

export const storedPOApprovalSchema = z.object({
  proposal: z.object({
    toolName: z.literal("p2p_approve_po"),
    input: poApproveInputSchema,
    requesterId: z.string().min(1),
    domain: z.literal("P2P"),
    entityType: z.literal("PurchaseOrder"),
    entityId: z.string().min(1),
    riskLevel: z.literal("High"),
    contractVersion: z.literal("1"),
    context: z.record(z.unknown()),
    decisionSnapshot: z.record(z.unknown())
  }).strict(),
  idempotencyKey: z.string().min(1),
  requiredTier: z.number().int().min(1).max(5),
  reasons: z.array(z.string())
}).strict();
type StoredRequest = z.infer<typeof storedPOApprovalSchema>;
type StoredRow = { input_hash: string; request_json: string; approval_request_id: string | null };

function findRow(actorId: string, key: string, inputHash: string): StoredRow | undefined {
  const row = db.prepare(
    "SELECT input_hash, request_json, approval_request_id FROM mcp_proposal_request WHERE requester_id = ? AND idempotency_key = ?"
  ).get(actorId, key) as StoredRow | undefined;
  if (row && row.input_hash !== inputHash) throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to different input");
  return row;
}

export async function proposePurchaseOrderApproval(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string, key: string
) {
  const parsed = poApproveInputSchema.safeParse(input);
  if (!parsed.success || !tool.zodSchema?.safeParse(input).success) throw new HttpError(400, "invalid_input", "A purchase order ID is required");
  const secret = config.foundationMcpProposalSecret;
  if (!config.navigatorUrl || !secret || secret.length < 32 || secret === config.meshAssertionSecret ||
      secret === config.mcpMeshAssertionSecret || secret === config.navigatorMcpHandoffSecret) {
    throw new HttpError(503, "proposal_not_configured", "Navigator URL and a distinct Foundation proposal secret are required");
  }
  const inputHash = createHash("sha256").update(canonicalJson({ toolName: tool.name, input: parsed.data })).digest("hex");
  let row = findRow(actorId, key, inputHash);
  if (!row) {
    const evaluation = await previewPurchaseOrderApproval(config, tool, parsed.data, actorId);
    if (evaluation.availability !== "NEEDS_APPROVAL") throw new HttpError(403, "action_denied", `PO approval blocked: ${evaluation.availability}`);
    if (!("governance" in evaluation) || !evaluation.governance) throw new HttpError(502, "invalid_governance_response", "Governance approval evidence is missing");
    const context = poApprovalContext(parsed.data.poId, actorId);
    const request: StoredRequest = {
      proposal: {
        toolName: "p2p_approve_po", input: parsed.data, requesterId: actorId,
        domain: "P2P", entityType: "PurchaseOrder", entityId: parsed.data.poId,
        riskLevel: "High", contractVersion: "1", context,
        decisionSnapshot: { authority: evaluation.authority, governance: evaluation.governance }
      },
      idempotencyKey: key,
      requiredTier: evaluation.requiredTier,
      reasons: evaluation.governance.constraints
    };
    row = db.transaction(() => {
      const previous = findRow(actorId, key, inputHash);
      if (previous) return previous;
      if (canonicalJson(poApprovalContext(parsed.data.poId, actorId)) !== canonicalJson(context)) {
        throw new HttpError(409, "entity_changed", "Purchase order changed while policy was evaluated");
      }
      const requestJson = JSON.stringify(request);
      db.prepare(
        `INSERT INTO mcp_proposal_request(requester_id, idempotency_key, input_hash, request_json, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(actorId, key, inputHash, requestJson, new Date().toISOString());
      return { input_hash: inputHash, request_json: requestJson, approval_request_id: null };
    }).immediate();
  }
  let storedValue: unknown;
  try { storedValue = JSON.parse(row.request_json); } catch { throw new HttpError(500, "invalid_proposal_record", "Stored MCP proposal is invalid"); }
  const stored = storedPOApprovalSchema.safeParse(storedValue);
  if (!stored.success || stored.data.idempotencyKey !== key || stored.data.proposal.requesterId !== actorId) {
    throw new HttpError(500, "invalid_proposal_record", "Stored MCP proposal is invalid");
  }
  let approvalRequestId = row.approval_request_id;
  if (!approvalRequestId) {
    const timestamp = String(Date.now());
    const hash = createHash("sha256").update(row.request_json).digest("hex");
    const signature = createHmac("sha256", secret).update(
      JSON.stringify(["navigator-mcp-proposal-v1", timestamp, hash])
    ).digest("hex");
    let response: Response;
    try {
      response = await fetch(`${config.navigatorUrl}/api/v1/mcp-approvals`, {
        method: "POST",
        headers: {
          "content-type": "application/json", "x-api-key": config.navigatorApiKey,
          "x-foundation-assertion-time": timestamp, "x-foundation-assertion-signature": signature
        },
        body: row.request_json, signal: AbortSignal.timeout(10_000), redirect: "error"
      });
    } catch (error) {
      throw new HttpError(503, "navigator_unavailable", `Navigator unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 409) throw new HttpError(409, "navigator_proposal_conflict", "Navigator could not create the approval");
    if (response.status !== 200 && response.status !== 201) throw new HttpError(503, "navigator_unavailable", `Navigator returned HTTP ${response.status}`);
    let body: unknown;
    try { body = await response.json(); } catch { throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid proposal response"); }
    const parsedResponse = z.object({ approvalRequestId: z.string().uuid(), created: z.boolean() }).safeParse(body);
    if (!parsedResponse.success || (response.status === 201) !== parsedResponse.data.created) throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid proposal response");
    approvalRequestId = parsedResponse.data.approvalRequestId;
    db.transaction(() => {
      const current = findRow(actorId, key, inputHash);
      if (!current || (current.approval_request_id && current.approval_request_id !== approvalRequestId)) throw new HttpError(409, "idempotency_conflict", "Proposal is bound to another approval");
      db.prepare("UPDATE mcp_proposal_request SET approval_request_id = ? WHERE requester_id = ? AND idempotency_key = ?")
        .run(approvalRequestId, actorId, key);
    }).immediate();
  }
  return {
    status: "PROPOSED" as const, approvalRequestId,
    preview: {
      tool: "p2p_approve_po" as const, input: parsed.data,
      entityType: "PurchaseOrder" as const, entityId: parsed.data.poId, state: "Draft" as const
    },
    requiredTier: stored.data.requiredTier
  };
}
