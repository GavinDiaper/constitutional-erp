import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";
import { canonicalJson } from "./canonicalJson";
import { parseAuthority, parseGovernance, postPolicy } from "./policyEvaluation";
import type { McpTool } from "./registry";

export const poApproveInputSchema = z.object({ poId: z.string().min(1) }).strict();

export function poApprovalContext(poId: string, actorId: string) {
  const row = db.prepare(
    `SELECT po_id, requisition_id, supplier_id, state, total_amount, currency_code,
            delivery_address, legal_entity_id, version, updated_at
     FROM p2p_purchase_order WHERE po_id = ?`
  ).get(poId) as {
    po_id: string; requisition_id: string | null; supplier_id: string; state: string;
    total_amount: number; currency_code: string | null; delivery_address: string | null;
    legal_entity_id: string | null; version: number; updated_at: string
  } | undefined;
  if (!row) throw new HttpError(404, "entity_not_found", "Purchase order not found");
  const parsed = z.object({
    po_id: z.string().min(1), requisition_id: z.string().min(1).nullable(), supplier_id: z.string().min(1),
    state: z.literal("Draft"), total_amount: z.number().finite().nonnegative(),
    currency_code: z.string().length(3).nullable(), delivery_address: z.string().nullable(),
    legal_entity_id: z.string().nullable(), version: z.number().int().positive(), updated_at: z.string().min(1)
  }).safeParse(row);
  if (!parsed.success) throw new HttpError(409, "invalid_entity_state", "Purchase order must be Draft");
  if (!db.prepare("SELECT 1 FROM p2p_supplier WHERE supplier_id = ?").get(row.supplier_id)) {
    throw new HttpError(409, "invalid_purchase_order_context", "Purchase order supplier is invalid");
  }
  let requesterId = actorId;
  if (row.requisition_id) {
    const requisition = db.prepare("SELECT requester, state FROM p2p_requisition WHERE requisition_id = ?")
      .get(row.requisition_id) as { requester: string; state: string } | undefined;
    if (!requisition || requisition.state !== "ConvertedToPO") {
      throw new HttpError(409, "invalid_requisition_state", "Requisition must be ConvertedToPO");
    }
    requesterId = requisition.requester;
  }
  const lineSummary = db.prepare(
    `SELECT COUNT(*) AS count, COALESCE(SUM(line_total), 0) AS total,
            COUNT(CASE WHEN tax_code_id IS NOT NULL OR tax_applicability IS NOT NULL OR tax_rate_percent IS NOT NULL
                       OR tax_amount != 0 OR line_total < 0 THEN 1 END) AS unsupported
     FROM p2p_purchase_order_line WHERE po_id = ?`
  ).get(poId) as { count: number; total: number; unsupported: number };
  if (!Number.isFinite(lineSummary.total) || lineSummary.unsupported) {
    throw new HttpError(409, "invalid_purchase_order_context", "PO line totals or tax details are not supported");
  }
  if (lineSummary.count > 0 && lineSummary.total !== row.total_amount) {
    throw new HttpError(409, "invalid_purchase_order_context", "PO total does not match its lines");
  }
  return {
    requesterId, resourceType: "purchase_order", poId: row.po_id, requisitionId: row.requisition_id,
    supplierId: row.supplier_id, amount: row.total_amount, ...(row.currency_code ? { currency: row.currency_code } : {}),
    legalEntityId: row.legal_entity_id, deliveryAddress: row.delivery_address,
    version: row.version, updatedAt: row.updated_at, lineCount: lineSummary.count
  };
}

export async function previewPurchaseOrderApproval(config: AppConfig, tool: McpTool, input: Record<string, unknown>, actorId: string) {
  if (!tool.zodSchema || tool.name !== "p2p_approve_po" || tool.kind !== "write" ||
      tool.domain !== "p2p" || tool.entity !== "PurchaseOrder" || tool.action !== "approve" ||
      tool.riskLevel !== "High" || tool.stateGuard?.table !== "p2p_purchase_order" ||
      tool.stateGuard.idField !== "poId" || tool.stateGuard.primaryKey !== "po_id" ||
      tool.stateGuard.stateColumn !== "state" || tool.stateGuard.from.length !== 1 ||
      tool.stateGuard.from[0] !== "Draft") {
    throw new HttpError(503, "mcp_tool_not_ready", "Purchase order approval contract is unavailable");
  }
  const parsed = poApproveInputSchema.safeParse(input);
  if (!parsed.success || !tool.zodSchema.safeParse(input).success) {
    throw new HttpError(400, "invalid_input", "A purchase order ID is required");
  }
  const context = poApprovalContext(parsed.data.poId, actorId);
  const unchanged = () => {
    if (canonicalJson(poApprovalContext(parsed.data.poId, actorId)) !== canonicalJson(context)) {
      throw new HttpError(409, "entity_changed", "Purchase order changed while policy was evaluated");
    }
  };
  const preview = {
    tool: tool.name, input: parsed.data, entityType: "PurchaseOrder" as const,
    entityId: parsed.data.poId, state: "Draft" as const,
    supplierId: context.supplierId, amount: context.amount
  };
  const authorityInput = { actorId, action: "approve", domain: "P2P", context };
  const authority = parseAuthority(await postPolicy(config.authorityEngineUrl, config.authorityEngineApiKey, "authority", authorityInput));
  unchanged();
  if (!authority.allowed || authority.effectiveTier < 1 || authority.effectiveTier < authority.requiredTier) {
    return { status: "DRY_RUN" as const, availability: "BLOCKED_AUTHORITY" as const, preview, authority };
  }
  const governance = parseGovernance(await postPolicy(config.governanceEngineUrl, config.governanceEngineApiKey, "governance",
    { actorId, action: "p2p_po_approved", domain: "P2P", context, authorityDecision: authority }));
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
