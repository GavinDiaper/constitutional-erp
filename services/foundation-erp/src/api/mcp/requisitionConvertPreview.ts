import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import type { McpTool } from "./registry";

export const requisitionConvertInputSchema = z.object({
  requisitionId: z.string().min(1),
  supplierId: z.string().min(1),
  legalEntityId: z.string().min(1).optional()
}).strict();

export function requisitionConvertContext(requisitionId: string, supplierId: string, actorId: string, legalEntityId?: string) {
  const requisition = db.prepare(
    `SELECT requisition_id, requester, state, total_amount, currency_code, legal_entity_id,
            department, project_id, wbs_id, version, updated_at
     FROM p2p_requisition WHERE requisition_id = ?`
  ).get(requisitionId) as {
    requisition_id: string; requester: string; state: string; total_amount: number; currency_code: string | null;
    legal_entity_id: string; department: string | null; project_id: string | null; wbs_id: string | null;
    version: number; updated_at: string
  } | undefined;
  if (!requisition) throw new HttpError(404, "entity_not_found", "Requisition not found");
  const parsed = z.object({
    requisition_id: z.string().min(1), requester: z.string().min(1), state: z.literal("Approved"),
    total_amount: z.number().finite().nonnegative(), currency_code: z.string().length(3).nullable(),
    legal_entity_id: z.string().min(1), department: z.string().nullable(),
    project_id: z.string().nullable(), wbs_id: z.string().nullable(),
    version: z.number().int().positive(), updated_at: z.string().min(1)
  }).safeParse(requisition);
  if (!parsed.success) throw new HttpError(409, "invalid_entity_state", "Requisition must be Approved");
  if (!db.prepare("SELECT 1 FROM p2p_supplier WHERE supplier_id = ?").get(supplierId)) {
    throw new HttpError(404, "entity_not_found", "Supplier not found");
  }
  const effectiveLegalEntityId = legalEntityId ?? requisition.legal_entity_id;
  if (!db.prepare("SELECT 1 FROM r2r_legal_entity WHERE legal_entity_id = ?").get(effectiveLegalEntityId)) {
    throw new HttpError(404, "entity_not_found", "Legal entity not found");
  }
  if (!db.prepare("SELECT 1 FROM mcp_requisition_creation WHERE requisition_id = ? AND requester_id = ?")
    .get(requisitionId, requisition.requester)) {
    throw new HttpError(409, "unverified_requisition_requester", "Requisition has no authenticated MCP creation provenance");
  }
  const lines = db.prepare(
    `SELECT COUNT(*) AS count, COALESCE(SUM(line_total), 0) AS total,
            COUNT(CASE WHEN tax_code_id IS NOT NULL OR tax_applicability IS NOT NULL OR tax_rate_percent IS NOT NULL
                       OR tax_amount != 0 OR line_total < 0 THEN 1 END) AS unsupported
     FROM p2p_requisition_line WHERE requisition_id = ?`
  ).get(requisitionId) as { count: number; total: number; unsupported: number };
  if (!Number.isFinite(lines.total) || lines.unsupported) {
    throw new HttpError(409, "invalid_requisition_context", "Requisition line totals or tax details are not supported");
  }
  const copiedTotal = lines.count > 0 ? lines.total : requisition.total_amount;
  if (copiedTotal !== requisition.total_amount) {
    throw new HttpError(409, "invalid_requisition_context", "Requisition total does not match its lines");
  }
  return {
    requesterId: requisition.requester, resourceType: "requisition", requisitionId,
    amount: requisition.total_amount, ...(requisition.currency_code ? { currency: requisition.currency_code } : {}),
    supplierId, legalEntityId: effectiveLegalEntityId, department: requisition.department,
    projectId: requisition.project_id, wbsId: requisition.wbs_id,
    version: requisition.version, updatedAt: requisition.updated_at, lineCount: lines.count
  };
}

export async function previewRequisitionConversion(config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string) {
  if (!tool.zodSchema || tool.name !== "p2p_convert_requisition_to_po" || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "Requisition" || tool.action !== "convertToPO" ||
      tool.riskLevel !== "Medium" || tool.stateGuard?.table !== "p2p_requisition" ||
      tool.stateGuard.idField !== "requisitionId" || tool.stateGuard.primaryKey !== "requisition_id" ||
      tool.stateGuard.stateColumn !== "state" || tool.stateGuard.from.length !== 1 ||
      tool.stateGuard.from[0] !== "Approved") {
    throw new HttpError(503, "mcp_tool_not_ready", "Requisition conversion contract is unavailable");
  }
  const parsed = requisitionConvertInputSchema.safeParse(input);
  if (!parsed.success || !tool.zodSchema.safeParse(input).success) {
    throw new HttpError(400, "invalid_input", "Requisition ID and supplier ID are required");
  }
  const context = requisitionConvertContext(parsed.data.requisitionId, parsed.data.supplierId, actorId, parsed.data.legalEntityId);
  const unchanged = () => {
    if (canonicalJson(requisitionConvertContext(parsed.data.requisitionId, parsed.data.supplierId, actorId, parsed.data.legalEntityId)) !== canonicalJson(context)) {
      throw new HttpError(409, "entity_changed", "Requisition changed while policy was evaluated");
    }
  };
  const preview = {
    tool: tool.name, input: parsed.data, entityType: "Requisition" as const,
    entityId: parsed.data.requisitionId, state: "Approved" as const,
    supplierId: parsed.data.supplierId, legalEntityId: context.legalEntityId, amount: context.amount
  };
  const policyInput = { actorId, action: "convertToPO", domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", policyInput));
  unchanged();
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, preview, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { actorId, action: "p2p_requisition_converted", domain: "P2P", context, authorityDecision: authority }));
  unchanged();
  const blocked = governance.violations.length > 0 ||
    (!governance.allowed && !governance.requiresApproval && !governance.escalatedToTier);
  const needsApproval = governance.requiresApproval || Boolean(governance.escalatedToTier) ||
    governance.riskLevel === "Medium" || governance.riskLevel === "High";
  return {
    status: "DRY_RUN" as const,
    availability: blocked ? "BLOCKED_GOVERNANCE" as const : needsApproval ? "NEEDS_APPROVAL" as const : "AVAILABLE" as const,
    preview, authority, governance,
    requiredTier: Math.max(1, authority.requiredTier, governance.requiredApproverTier ?? 0, governance.escalatedToTier ?? 0)
  };
}
