import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import type { McpTool } from "./registry";
import { previewRequisitionSubmission, requisitionSubmissionContext } from "./requisitionPreview";

export const storedRequisitionSubmissionSchema = z.object({
  proposal: z.object({
    toolName: z.literal("p2p_submit_requisition"),
    input: z.object({ requisitionId: z.string().min(1) }).strict(),
    requesterId: z.string().min(1),
    domain: z.literal("P2P"),
    entityType: z.literal("Requisition"),
    entityId: z.string().min(1),
    riskLevel: z.literal("Low"),
    contractVersion: z.literal("1"),
    context: z.record(z.unknown()),
    decisionSnapshot: z.record(z.unknown())
  }).strict(),
  idempotencyKey: z.string().min(1),
  requiredTier: z.number().int().min(1).max(5),
  reasons: z.array(z.string())
}).strict();
type StoredRequest = z.infer<typeof storedRequisitionSubmissionSchema>;
type StoredRow = { input_hash: string; request_json: string; approval_request_id: string | null };

function findRow(actorId: string, key: string, inputHash: string): StoredRow | undefined {
  const row = db.prepare(
    "SELECT input_hash, request_json, approval_request_id FROM mcp_proposal_request WHERE requester_id = ? AND idempotency_key = ?"
  ).get(actorId, key) as StoredRow | undefined;
  if (row && row.input_hash !== inputHash) throw new HttpError(409, "idempotency_conflict", "Idempotency key is already bound to different input");
  return row;
}

function parseStored(row: StoredRow, actorId: string, key: string): StoredRequest {
  let value: unknown;
  try { value = JSON.parse(row.request_json); } catch {
    throw new HttpError(500, "invalid_proposal_record", "Stored MCP proposal is invalid");
  }
  const parsed = storedRequisitionSubmissionSchema.safeParse(value);
  if (!parsed.success || parsed.data.idempotencyKey !== key ||
      parsed.data.proposal.requesterId !== actorId ||
      parsed.data.proposal.input.requisitionId !== parsed.data.proposal.entityId) {
    throw new HttpError(500, "invalid_proposal_record", "Stored MCP proposal is invalid");
  }
  return parsed.data;
}

export async function proposeRequisitionSubmission(
  config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string, key: string
) {
  const parsed = z.object({ requisitionId: z.string().min(1) }).strict().safeParse(input);
  if (!parsed.success || !tool.zodSchema?.safeParse(input).success) {
    throw new HttpError(400, "invalid_input", "A requisition ID is required");
  }
  if (!db.prepare("SELECT 1 FROM mcp_requisition_creation WHERE requisition_id = ? AND requester_id = ?")
    .get(parsed.data.requisitionId, actorId)) {
    throw new HttpError(409, "unverified_requisition_requester", "Requisition has no authenticated MCP creation provenance");
  }
  const secret = config.foundationMcpProposalSecret;
  if (!config.navigatorUrl || !secret || secret.length < 32 || secret === config.meshAssertionSecret ||
      secret === config.mcpMeshAssertionSecret || secret === config.navigatorMcpHandoffSecret) {
    throw new HttpError(503, "proposal_not_configured", "Navigator URL and a distinct Foundation proposal secret are required");
  }
  const inputHash = createHash("sha256").update(canonicalJson({ toolName: tool.name, input: parsed.data })).digest("hex");
  let row = findRow(actorId, key, inputHash);
  if (!row) {
    const evaluation = await previewRequisitionSubmission(config, tool, parsed.data, actorId);
    if (evaluation.availability !== "NEEDS_APPROVAL") {
      throw new HttpError(403, "action_denied", `Requisition submission blocked: ${evaluation.availability}`);
    }
    if (!("governance" in evaluation) || !evaluation.governance) {
      throw new HttpError(502, "invalid_governance_response", "Governance approval evidence is missing");
    }
    const request: StoredRequest = {
      proposal: {
        toolName: "p2p_submit_requisition", input: parsed.data, requesterId: actorId,
        domain: "P2P", entityType: "Requisition", entityId: parsed.data.requisitionId,
        riskLevel: "Low", contractVersion: "1", context: evaluation.preview ? {
          ...requisitionSubmissionContext(parsed.data.requisitionId, actorId)
        } : {},
        decisionSnapshot: { authority: evaluation.authority, governance: evaluation.governance }
      },
      idempotencyKey: key,
      requiredTier: evaluation.requiredTier,
      reasons: evaluation.governance.constraints
    };
    row = db.transaction(() => {
      const previous = findRow(actorId, key, inputHash);
      if (previous) return previous;
      if (canonicalJson(requisitionSubmissionContext(parsed.data.requisitionId, actorId)) !== canonicalJson(request.proposal.context)) {
        throw new HttpError(409, "entity_changed", "Requisition changed while policy was evaluated");
      }
      const requestJson = JSON.stringify(request);
      db.prepare(
        `INSERT INTO mcp_proposal_request(requester_id, idempotency_key, input_hash, request_json, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(actorId, key, inputHash, requestJson, new Date().toISOString());
      return { input_hash: inputHash, request_json: requestJson, approval_request_id: null };
    }).immediate();
  }
  const stored = parseStored(row, actorId, key);
  let approvalRequestId = row.approval_request_id;
  if (!approvalRequestId) {
    const timestamp = String(Date.now());
    const hash = createHash("sha256").update(row.request_json).digest("hex");
    const signature = createHmac("sha256", secret)
      .update(JSON.stringify(["navigator-mcp-proposal-v1", timestamp, hash])).digest("hex");
    let response: Response;
    try {
      response = await fetch(`${config.navigatorUrl}/api/v1/mcp-approvals`, {
        method: "POST",
        headers: {
          "content-type": "application/json", "x-api-key": config.navigatorApiKey,
          "x-foundation-assertion-time": timestamp, "x-foundation-assertion-signature": signature
        },
        body: row.request_json,
        signal: AbortSignal.timeout(10_000),
        redirect: "error"
      });
    } catch (error) {
      throw new HttpError(503, "navigator_unavailable", `Navigator unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 409) throw new HttpError(409, "navigator_proposal_conflict", "Navigator could not create the approval");
    if (response.status !== 200 && response.status !== 201) {
      throw new HttpError(503, "navigator_unavailable", `Navigator returned HTTP ${response.status}`);
    }
    let body: unknown;
    try { body = await response.json(); } catch {
      throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid proposal response");
    }
    const parsedResponse = z.object({ approvalRequestId: z.string().uuid(), created: z.boolean() }).safeParse(body);
    if (!parsedResponse.success || (response.status === 201) !== parsedResponse.data.created) {
      throw new HttpError(502, "invalid_navigator_response", "Navigator returned an invalid proposal response");
    }
    approvalRequestId = parsedResponse.data.approvalRequestId;
    db.transaction(() => {
      const current = findRow(actorId, key, inputHash);
      if (!current || (current.approval_request_id && current.approval_request_id !== approvalRequestId)) {
        throw new HttpError(409, "idempotency_conflict", "Proposal is bound to another approval");
      }
      db.prepare("UPDATE mcp_proposal_request SET approval_request_id = ? WHERE requester_id = ? AND idempotency_key = ?")
        .run(approvalRequestId, actorId, key);
    }).immediate();
  }
  return {
    status: "PROPOSED" as const, approvalRequestId,
    preview: { tool: "p2p_submit_requisition" as const, input: parsed.data,
      entityType: "Requisition" as const, entityId: parsed.data.requisitionId, state: "Draft" as const },
    requiredTier: stored.requiredTier
  };
}
