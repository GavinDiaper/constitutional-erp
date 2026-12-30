import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { approvalReadInputSchema, getApprovalRead } from "./approvalReads";
import { getRequisitionForMcp, listRequisitionLinesForMcp, requisitionLinesInputSchema, requisitionReadInputSchema } from "./requisitionRead";
import { previewRequisitionSubmission } from "./requisitionPreview";
import { createRequisitionForMcp } from "./requisitionCreate";
import { addRequisitionLineForMcp } from "./requisitionAddLine";
import { mutateRequisitionLineForMcp } from "./requisitionLineMutation";
import { proposeRequisitionSubmission } from "./requisitionSubmissionProposal";
import { previewRequisitionConversion } from "./requisitionConvertPreview";
import { proposeRequisitionConversion } from "./requisitionConvertProposal";
import { previewPurchaseOrderApproval } from "./purchaseOrderApprovePreview";
import { proposePurchaseOrderApproval } from "./purchaseOrderApproveProposal";
import { sendPurchaseOrderForMcp } from "./purchaseOrderSend";
import { createGoodsReceiptForMcp } from "./goodsReceiptCreate";
import { mutateGoodsReceiptForMcp } from "./goodsReceiptMutation";
import { createSupplierInvoiceForMcp } from "./supplierInvoiceCreate";
import { validateSupplierInvoiceForMcp } from "./supplierInvoiceValidate";
import type { AppConfig } from "../../config/env";
import type { EventActor } from "../../events/eventStore";
import { HttpError } from "../../utils/errors";
import type { McpRegistry, McpTool } from "./registry";
import { previewAssignmentActivation } from "./assignmentPreview";
import { proposeAssignmentActivation } from "./assignmentProposal";
import { getMyWork, myWorkInputSchema } from "./myWork";
import { getAssignmentNextSteps, nextStepsInputSchema } from "./nextSteps";
import {
  findBusinessPartnerForMcpV2, findInventoryBinForMcpV2, findInventoryOrganizationForMcpV2,
  findAssignmentForMcpV2, findEmployeeAvailabilityForMcpV2, findEmployeeSkillForMcpV2,
  findEmployeeCostRateForMcpV2, findLaborRateCardForMcpV2, findLegalEntityForMcpV2,
  findProjectForMcpV2, findTimesheetForMcpV2, findTimesheetImportBatchForMcpV2,
  findProjectWbsForMcpV2, findPurchaseOrderForMcpV2, findGoodsReceiptForMcpV2, findApPaymentForMcpV2,
  findRequisitionForMcpV2, findRequisitionLineForMcpV2, findPurchaseOrderLineForMcpV2,
  findSupplierInvoiceTimesheetAccrualForMcpV2,
  findSupplierInvoiceForMcpV2,
  findSkuForMcpV2, findVendorRateForMcpV2, findContractorAccrualForMcpV2,
  findTimesheetLineForMcpV2, findCredentialForMcpV2, findAuthorityRuleForMcpV2,
  findContractForMcpV2, findContractVersionForMcpV2, findQuoteForMcpV2, findQuoteLineForMcpV2,
  findSalesOrderForMcpV2, findSalesOrderLineForMcpV2, findInvoiceForMcpV2,
  findInvoiceLineForMcpV2, findPaymentForMcpV2, findShipmentForMcpV2,
  findAccountSegmentValueForMcpV2, findCoaCombinationRuleForMcpV2,
  findCoaCombinationRuleConditionForMcpV2, findCoaSegmentDefinitionForMcpV2
} from "./readTools";

const requestSchema = z.object({
  functionName: z.string().min(1),
  input: z.record(z.unknown()),
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict();

const authoritySchema = z.object({
  allowed: z.boolean(),
  effectiveTier: z.number().int().min(0).max(5),
  requiredTier: z.number().int().min(0).max(5)
});

const lookupInputSchema = z.object({
  text: z.string().min(1),
  limit: z.number().int().min(1).max(25).optional()
}).strict();
const lookupResultSchema = z.object({
  table: z.enum(["h2r_employee", "h2r_assignment", "h2r_employee_skill", "h2r_employee_availability", "h2r_employee_cost_rate", "h2r_labor_rate_card", "h2r_timesheet", "h2r_timesheet_import_batch", "h2r_timesheet_line", "h2r_credential", "h2r_authority_rule", "h2r_vendor_rate", "h2r_contractor_accrual", "p2p_supplier", "p2p_requisition", "p2p_requisition_line", "p2p_purchase_order", "p2p_purchase_order_line", "p2p_goods_receipt", "p2p_supplier_invoice", "p2p_supplier_invoice_timesheet_accrual", "p2p_ap_payment", "o2c_customer", "o2c_contract", "o2c_contract_version", "o2c_quote", "o2c_quote_line", "o2c_sales_order", "o2c_sales_order_line", "o2c_invoice", "o2c_invoice_line", "o2c_payment", "o2c_shipment", "r2r_account_segment_value", "r2r_coa_combination_rule", "r2r_coa_combination_rule_condition", "r2r_coa_segment_definition", "r2r_legal_entity", "inv_sku", "inv_organization", "inv_bin", "proj_project", "proj_wbs_element"]),
  query: z.string(),
  candidates: z.array(z.object({
    id: z.string().min(1), label: z.string().min(1), score: z.number().min(0).max(1)
  })).max(25),
  ambiguous: z.boolean(),
  resolved: z.string().min(1).optional()
}).refine((value) => value.ambiguous
  ? value.resolved === undefined
  : value.candidates.length <= 1 && value.resolved === value.candidates[0]?.id);

async function requireReadAccess(config: AppConfig, actorId: string, domain: "H2R" | "P2P" | "O2C" | "R2R" | "INV" | "PROJ", resourceType: string): Promise<number> {
  if (!config.authorityEngineUrl) {
    throw new HttpError(503, "authority_not_configured", "Authority engine URL is required for MCP reads");
  }
  let response: Response;
  try {
    response = await fetch(`${config.authorityEngineUrl}/authority/check`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": config.authorityEngineApiKey },
      body: JSON.stringify({ actorId, action: "read", domain, context: { requesterId: actorId, resourceType } }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    throw new HttpError(503, "authority_unavailable", `Authority engine unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new HttpError(503, "authority_unavailable", `Authority engine returned HTTP ${response.status}`);
  let decision: unknown;
  try {
    decision = await response.json();
  } catch {
    throw new HttpError(502, "invalid_authority_response", "Authority returned an invalid read decision");
  }
  const authority = authoritySchema.safeParse(decision);
  if (!authority.success) throw new HttpError(502, "invalid_authority_response", "Authority returned an invalid read decision");
  if (!authority.data.allowed || authority.data.effectiveTier < 1 || authority.data.effectiveTier < authority.data.requiredTier) {
    throw new HttpError(403, "read_forbidden", `Actor does not have active authority in ${domain}`);
  }
  return authority.data.effectiveTier;
}

export type McpV2Dependencies = {
  config: AppConfig;
  registry: McpRegistry;
  invoke: (functionName: string, input: Record<string, unknown>, actor: EventActor) => Promise<unknown>;
};

export function authenticateMcpActor(config: AppConfig, req: Request, purpose: string, payload: unknown): string {
  const secret = config.mcpMeshAssertionSecret;
  if (!secret || secret.length < 32 || secret === config.meshAssertionSecret ||
      secret === config.foundationMcpProposalSecret || secret === config.navigatorMcpHandoffSecret) {
    throw new HttpError(503, "mcp_assertion_not_configured", "A distinct MCP Mesh assertion secret of at least 32 characters is required");
  }
  const actorId = req.header("x-mcp-actor-id");
  const timestamp = req.header("x-mcp-assertion-time");
  const signature = req.header("x-mcp-assertion-signature");
  if (!actorId?.trim() || !timestamp || !/^\d{13}$/.test(timestamp) || !signature ||
      !/^[a-f0-9]{64}$/.test(signature) || Math.abs(Date.now() - Number(timestamp)) > 5 * 60 * 1000) {
    throw new HttpError(401, "invalid_mcp_assertion", "A valid Mesh MCP assertion is required");
  }
  const bodyHash = createHash("sha256").update(JSON.stringify(payload ?? null)).digest("hex");
  const expected = createHmac("sha256", secret).update(JSON.stringify([purpose, timestamp, actorId, bodyHash])).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
    throw new HttpError(401, "invalid_mcp_assertion", "A valid Mesh MCP assertion is required");
  }
  return actorId;
}

const reviewedTools = {
  h2r_activate_assignment: ["h2r", "Assignment", "activate", "write"],
  h2r_find_position: ["h2r", "Position", "find", "read"],
  h2r_find_employee: ["h2r", "Employee", "find", "read"],
  h2r_find_assignment: ["h2r", "Assignment", "find", "read"],
  h2r_find_employee_skill: ["h2r", "EmployeeSkill", "find", "read"],
  h2r_find_employee_availability: ["h2r", "EmployeeAvailability", "find", "read"],
  h2r_find_employee_cost_rate: ["h2r", "EmployeeCostRate", "find", "read"],
  h2r_find_labor_rate_card: ["h2r", "LaborRateCard", "find", "read"],
  h2r_find_timesheet: ["h2r", "Timesheet", "find", "read"],
  h2r_find_timesheet_import_batch: ["h2r", "TimesheetImportBatch", "find", "read"],
  h2r_find_timesheet_line: ["h2r", "TimesheetLine", "find", "read"],
  h2r_find_credential: ["h2r", "Credential", "find", "read"],
  h2r_find_authority_rule: ["h2r", "AuthorityRule", "find", "read"],
  h2r_find_vendor_rate: ["h2r", "VendorRate", "find", "read"],
  h2r_find_contractor_accrual: ["h2r", "ContractorAccrual", "find", "read"],
  p2p_find_supplier: ["p2p", "Supplier", "find", "read"],
  p2p_get_requisition: ["p2p", "Requisition", "get", "read"],
  p2p_create_requisition: ["p2p", "Requisition", "create", "write"],
  p2p_add_requisition_line: ["p2p", "Requisition", "addLine", "write"],
  p2p_update_requisition_line: ["p2p", "Requisition", "updateLine", "write"],
  p2p_remove_requisition_line: ["p2p", "Requisition", "removeLine", "write"],
  p2p_list_requisition_lines: ["p2p", "RequisitionLine", "list", "read"],
  p2p_submit_requisition: ["p2p", "Requisition", "submit", "write"],
  p2p_convert_requisition_to_po: ["p2p", "Requisition", "convertToPO", "write"],
  p2p_approve_po: ["p2p", "PurchaseOrder", "approve", "write"],
  p2p_send_po: ["p2p", "PurchaseOrder", "send", "write"],
  p2p_create_goods_receipt: ["p2p", "GoodsReceipt", "create", "write"],
  p2p_goods_receipt_receive: ["p2p", "GoodsReceipt", "receive", "write"],
  p2p_goods_receipt_accept: ["p2p", "GoodsReceipt", "accept", "write"],
  p2p_create_supplier_invoice: ["p2p", "SupplierInvoice", "create", "write"],
  p2p_validate_invoice: ["p2p", "SupplierInvoice", "validate", "write"],
  p2p_find_requisition: ["p2p", "Requisition", "find", "read"],
  p2p_find_requisition_line: ["p2p", "RequisitionLine", "find", "read"],
  p2p_find_purchase_order: ["p2p", "PurchaseOrder", "find", "read"],
  p2p_find_purchase_order_line: ["p2p", "PurchaseOrderLine", "find", "read"],
  p2p_find_goods_receipt: ["p2p", "GoodsReceipt", "find", "read"],
  p2p_find_supplier_invoice: ["p2p", "SupplierInvoice", "find", "read"],
  p2p_find_supplier_invoice_timesheet_accrual: ["p2p", "SupplierInvoiceTimesheetAccrual", "find", "read"],
  p2p_find_ap_payment: ["p2p", "ApPayment", "find", "read"],
  o2c_find_customer: ["o2c", "Customer", "find", "read"],
  o2c_find_contract: ["o2c", "Contract", "find", "read"],
  o2c_find_contract_version: ["o2c", "ContractVersion", "find", "read"],
  o2c_find_quote: ["o2c", "Quote", "find", "read"],
  o2c_find_quote_line: ["o2c", "QuoteLine", "find", "read"],
  o2c_find_sales_order: ["o2c", "SalesOrder", "find", "read"],
  o2c_find_sales_order_line: ["o2c", "SalesOrderLine", "find", "read"],
  o2c_find_invoice: ["o2c", "Invoice", "find", "read"],
  o2c_find_invoice_line: ["o2c", "InvoiceLine", "find", "read"],
  o2c_find_payment: ["o2c", "Payment", "find", "read"],
  o2c_find_shipment: ["o2c", "Shipment", "find", "read"],
  r2r_find_account_segment_value: ["r2r", "AccountSegmentValue", "find", "read"],
  r2r_find_coa_combination_rule: ["r2r", "CoaCombinationRule", "find", "read"],
  r2r_find_coa_combination_rule_condition: ["r2r", "CoaCombinationRuleCondition", "find", "read"],
  r2r_find_coa_segment_definition: ["r2r", "CoaSegmentDefinition", "find", "read"],
  r2r_find_legal_entity: ["r2r", "LegalEntity", "find", "read"],
  inv_find_sku: ["inv", "Sku", "find", "read"],
  inv_find_organization: ["inv", "Organization", "find", "read"],
  inv_find_bin: ["inv", "Bin", "find", "read"],
  proj_find_project: ["proj", "Project", "find", "read"],
  proj_find_wbs_element: ["proj", "WbsElement", "find", "read"],
  erp_get_my_work: ["sys", "Approval", "get", "read"],
  erp_get_approval: ["sys", "Approval", "get", "read"],
  erp_get_approval_status: ["sys", "Approval", "get", "read"],
  erp_get_next_steps: ["sys", "NextSteps", "get", "read"]
} as const;

export function isReviewedMcpV2Tool(tool: McpTool): boolean {
  if (!Object.prototype.hasOwnProperty.call(reviewedTools, tool.name)) return false;
  const expected = reviewedTools[tool.name as keyof typeof reviewedTools];
  return tool.domain === expected[0] && tool.entity === expected[1] &&
    tool.action === expected[2] && tool.kind === expected[3];
}

export function listReviewedMcpV2Tools(registry: McpRegistry, filter: { domain?: string; entity?: string } = {}): McpTool[] {
  const normalized = {
    ...filter,
    entity: filter.entity?.replace(/[_-]/g, "")
  };
  return registry.list(normalized).filter(isReviewedMcpV2Tool);
}

export async function dispatchMcpV2(
  input: McpV2Dependencies, actorId: string, body: z.infer<typeof requestSchema>,
  navigatorAssertion: { timestamp?: string; signature?: string }
): Promise<{ functionName: string; result: unknown }> {
  const { config } = input;
  const { functionName, input: toolInput, dryRun, idempotencyKey } = body;
  const tool = input.registry.get(functionName);
  if (!tool) throw new HttpError(404, "function_not_found", `Unknown MCP function: ${functionName}`);
  if (!isReviewedMcpV2Tool(tool)) {
    throw new HttpError(503, "mcp_tool_not_ready", "This MCP v2 tool is not enabled yet");
  }

  if (functionName === "h2r_activate_assignment" && dryRun === true) {
    await requireReadAccess(config, actorId, "H2R", "assignment");
    const { context: _context, ...result } = await previewAssignmentActivation(config, tool, toolInput, actorId);
    return { functionName, result };
  }
  if (functionName === "p2p_submit_requisition") {
    await requireReadAccess(config, actorId, "P2P", "requisition");
    if (dryRun === true) return { functionName, result: await previewRequisitionSubmission(config, tool, toolInput, actorId) };
    if (!idempotencyKey) throw new HttpError(400, "invalid_request", "An idempotency key is required");
    return { functionName, result: await proposeRequisitionSubmission(config, tool, toolInput, actorId, idempotencyKey) };
  }
  if (functionName === "p2p_convert_requisition_to_po") {
    await requireReadAccess(config, actorId, "P2P", "requisition");
    if (dryRun === true) return { functionName, result: await previewRequisitionConversion(config, tool, toolInput, actorId) };
    if (!idempotencyKey) throw new HttpError(400, "invalid_request", "An idempotency key is required");
    return { functionName, result: await proposeRequisitionConversion(config, tool, toolInput, actorId, idempotencyKey) };
  }
  if (functionName === "p2p_approve_po") {
    await requireReadAccess(config, actorId, "P2P", "purchase_order");
    if (dryRun === true) return { functionName, result: await previewPurchaseOrderApproval(config, tool, toolInput, actorId) };
    if (!idempotencyKey) throw new HttpError(400, "invalid_request", "An idempotency key is required");
    return { functionName, result: await proposePurchaseOrderApproval(config, tool, toolInput, actorId, idempotencyKey) };
  }
  if (functionName === "p2p_send_po") {
    await requireReadAccess(config, actorId, "P2P", "purchase_order");
    return { functionName, result: await sendPurchaseOrderForMcp(config, tool, toolInput, actorId, dryRun === true, idempotencyKey) };
  }
  if (functionName === "p2p_create_goods_receipt") {
    await requireReadAccess(config, actorId, "P2P", "purchase_order");
    await requireReadAccess(config, actorId, "P2P", "goods_receipt");
    return { functionName, result: await createGoodsReceiptForMcp(config, tool, toolInput, actorId, dryRun === true, idempotencyKey) };
  }
  if (functionName === "p2p_goods_receipt_receive" || functionName === "p2p_goods_receipt_accept") {
    await requireReadAccess(config, actorId, "P2P", "goods_receipt");
    await requireReadAccess(config, actorId, "P2P", "purchase_order");
    return { functionName, result: await mutateGoodsReceiptForMcp(
      config, tool, toolInput, actorId, dryRun === true, idempotencyKey,
      functionName === "p2p_goods_receipt_receive" ? "receive" : "accept"
    ) };
  }
  if (functionName === "p2p_create_supplier_invoice") {
    await requireReadAccess(config, actorId, "P2P", "supplier_invoice");
    await requireReadAccess(config, actorId, "P2P", "goods_receipt");
    await requireReadAccess(config, actorId, "P2P", "purchase_order");
    return { functionName, result: await createSupplierInvoiceForMcp(config, tool, toolInput, actorId, dryRun === true, idempotencyKey) };
  }
  if (functionName === "p2p_validate_invoice") {
    await requireReadAccess(config, actorId, "P2P", "supplier_invoice");
    await requireReadAccess(config, actorId, "P2P", "purchase_order");
    await requireReadAccess(config, actorId, "P2P", "goods_receipt");
    return { functionName, result: await validateSupplierInvoiceForMcp(config, tool, toolInput, actorId, dryRun === true, idempotencyKey) };
  }
  if (functionName === "p2p_create_requisition") {
    await requireReadAccess(config, actorId, "P2P", "requisition");
    return { functionName, result: await createRequisitionForMcp(config, tool, toolInput, actorId, dryRun === true, idempotencyKey) };
  }
  if (functionName === "p2p_add_requisition_line") {
    await requireReadAccess(config, actorId, "P2P", "requisition");
    await requireReadAccess(config, actorId, "P2P", "requisition_line");
    return { functionName, result: await addRequisitionLineForMcp(config, tool, toolInput, actorId, dryRun === true, idempotencyKey) };
  }
  if (functionName === "p2p_update_requisition_line" || functionName === "p2p_remove_requisition_line") {
    await requireReadAccess(config, actorId, "P2P", "requisition");
    await requireReadAccess(config, actorId, "P2P", "requisition_line");
    return { functionName, result: await mutateRequisitionLineForMcp(
      config, tool, toolInput, actorId, dryRun === true, idempotencyKey,
      functionName === "p2p_update_requisition_line" ? "update" : "remove"
    ) };
  }
  if (functionName === "h2r_activate_assignment" && dryRun !== true) {
    if (!idempotencyKey) throw new HttpError(400, "invalid_request", "An idempotency key is required");
    await requireReadAccess(config, actorId, "H2R", "assignment");
    const result = await proposeAssignmentActivation(config, tool, toolInput, actorId, idempotencyKey);
    return { functionName, result };
  }
  if (dryRun === true && tool.kind === "read") {
    throw new HttpError(400, "invalid_request", "Dry runs are only supported for writes");
  }
  if (functionName === "erp_get_next_steps") {
    const parameters = nextStepsInputSchema.safeParse(toolInput);
    if (!parameters.success) throw new HttpError(400, "invalid_input", "Only H2R assignment next steps are supported");
    const readTier = await requireReadAccess(config, actorId, "H2R", "assignment");
    const result = await getAssignmentNextSteps(config, input.registry, parameters.data.entityId, actorId, readTier);
    return { functionName, result };
  }
  if (functionName === "erp_get_my_work") {
    const parameters = myWorkInputSchema.safeParse(toolInput);
    if (!parameters.success) throw new HttpError(400, "invalid_input", "Invalid my-work input");
    const result = await getMyWork(config, actorId, parameters.data, navigatorAssertion.timestamp, navigatorAssertion.signature);
    return { functionName, result };
  }
  if (functionName === "erp_get_approval" || functionName === "erp_get_approval_status") {
    const parameters = approvalReadInputSchema.safeParse(toolInput);
    if (!parameters.success) throw new HttpError(400, "invalid_input", "Invalid approval request");
    const result = await getApprovalRead(config, actorId, parameters.data,
      functionName === "erp_get_approval" ? "detail" : "status",
      navigatorAssertion.timestamp, navigatorAssertion.signature);
    return { functionName, result };
  }
  if (functionName === "p2p_get_requisition") {
    const parameters = requisitionReadInputSchema.safeParse(toolInput);
    if (!parameters.success) throw new HttpError(400, "invalid_input", "A requisition ID is required");
    await requireReadAccess(config, actorId, "P2P", "requisition");
    return { functionName, result: getRequisitionForMcp(parameters.data.id) };
  }
  if (functionName === "p2p_list_requisition_lines") {
    const parameters = requisitionLinesInputSchema.safeParse(toolInput);
    if (!parameters.success) throw new HttpError(400, "invalid_input", "Invalid requisition line list input");
    await requireReadAccess(config, actorId, "P2P", "requisition");
    await requireReadAccess(config, actorId, "P2P", "requisition_line");
    return { functionName, result: listRequisitionLinesForMcp(parameters.data) };
  }
  if (functionName === "h2r_find_employee" || functionName === "p2p_find_supplier" ||
      functionName === "o2c_find_customer" || functionName === "r2r_find_legal_entity" ||
      functionName === "r2r_find_account_segment_value" ||
      functionName === "r2r_find_coa_combination_rule" ||
      functionName === "r2r_find_coa_combination_rule_condition" ||
      functionName === "r2r_find_coa_segment_definition" ||
      functionName === "o2c_find_contract" ||
      functionName === "o2c_find_contract_version" ||
      functionName === "o2c_find_quote" ||
      functionName === "o2c_find_quote_line" ||
      functionName === "o2c_find_sales_order" ||
      functionName === "o2c_find_sales_order_line" ||
      functionName === "o2c_find_invoice" ||
      functionName === "o2c_find_invoice_line" ||
      functionName === "o2c_find_payment" ||
      functionName === "o2c_find_shipment" ||
      functionName === "inv_find_sku" || functionName === "inv_find_organization" || functionName === "inv_find_bin" ||
      functionName === "proj_find_project" || functionName === "proj_find_wbs_element" ||
      functionName === "h2r_find_assignment" || functionName === "h2r_find_employee_skill" ||
      functionName === "h2r_find_employee_availability" || functionName === "h2r_find_employee_cost_rate" ||
      functionName === "h2r_find_labor_rate_card" || functionName === "h2r_find_timesheet" ||
      functionName === "h2r_find_timesheet_import_batch" || functionName === "h2r_find_vendor_rate" ||
      functionName === "h2r_find_timesheet_line" ||
      functionName === "h2r_find_credential" ||
      functionName === "h2r_find_authority_rule" ||
      functionName === "h2r_find_contractor_accrual" ||
      functionName === "p2p_find_requisition" || functionName === "p2p_find_purchase_order" ||
      functionName === "p2p_find_goods_receipt" || functionName === "p2p_find_supplier_invoice" ||
      functionName === "p2p_find_ap_payment" || functionName === "p2p_find_requisition_line" ||
      functionName === "p2p_find_purchase_order_line" ||
      functionName === "p2p_find_supplier_invoice_timesheet_accrual") {
    const search = lookupInputSchema.safeParse(toolInput);
    if (!search.success) throw new HttpError(400, "invalid_input", "Invalid lookup input");
    const target = {
      h2r_find_employee: { domain: "H2R", resource: "employee", table: "h2r_employee" },
      h2r_find_assignment: { domain: "H2R", resource: "assignment", table: "h2r_assignment" },
      h2r_find_employee_skill: { domain: "H2R", resource: "employee_skill", table: "h2r_employee_skill" },
      h2r_find_employee_availability: { domain: "H2R", resource: "employee_availability", table: "h2r_employee_availability" },
      h2r_find_employee_cost_rate: { domain: "H2R", resource: "employee_cost_rate", table: "h2r_employee_cost_rate" },
      h2r_find_labor_rate_card: { domain: "H2R", resource: "labor_rate_card", table: "h2r_labor_rate_card" },
      h2r_find_timesheet: { domain: "H2R", resource: "timesheet", table: "h2r_timesheet" },
      h2r_find_timesheet_import_batch: { domain: "H2R", resource: "timesheet_import_batch", table: "h2r_timesheet_import_batch" },
      h2r_find_timesheet_line: { domain: "H2R", resource: "timesheet_line", table: "h2r_timesheet_line" },
      h2r_find_credential: { domain: "H2R", resource: "credential", table: "h2r_credential" },
      h2r_find_authority_rule: { domain: "H2R", resource: "authority_rule", table: "h2r_authority_rule" },
      h2r_find_vendor_rate: { domain: "H2R", resource: "vendor_rate", table: "h2r_vendor_rate" },
      h2r_find_contractor_accrual: { domain: "H2R", resource: "contractor_accrual", table: "h2r_contractor_accrual" },
      p2p_find_supplier: { domain: "P2P", resource: "supplier", table: "p2p_supplier" },
      p2p_find_requisition: { domain: "P2P", resource: "requisition", table: "p2p_requisition" },
      p2p_find_requisition_line: { domain: "P2P", resource: "requisition_line", table: "p2p_requisition_line" },
      p2p_find_purchase_order: { domain: "P2P", resource: "purchase_order", table: "p2p_purchase_order" },
      p2p_find_purchase_order_line: { domain: "P2P", resource: "purchase_order_line", table: "p2p_purchase_order_line" },
      p2p_find_goods_receipt: { domain: "P2P", resource: "goods_receipt", table: "p2p_goods_receipt" },
      p2p_find_supplier_invoice: { domain: "P2P", resource: "supplier_invoice", table: "p2p_supplier_invoice" },
      p2p_find_supplier_invoice_timesheet_accrual: { domain: "P2P", resource: "supplier_invoice_timesheet_accrual", table: "p2p_supplier_invoice_timesheet_accrual" },
      p2p_find_ap_payment: { domain: "P2P", resource: "ap_payment", table: "p2p_ap_payment" },
      o2c_find_customer: { domain: "O2C", resource: "customer", table: "o2c_customer" },
      o2c_find_contract: { domain: "O2C", resource: "contract", table: "o2c_contract" },
      o2c_find_contract_version: { domain: "O2C", resource: "contract_version", table: "o2c_contract_version" },
      o2c_find_quote: { domain: "O2C", resource: "quote", table: "o2c_quote" },
      o2c_find_quote_line: { domain: "O2C", resource: "quote_line", table: "o2c_quote_line" },
      o2c_find_sales_order: { domain: "O2C", resource: "sales_order", table: "o2c_sales_order" },
      o2c_find_sales_order_line: { domain: "O2C", resource: "sales_order_line", table: "o2c_sales_order_line" },
      o2c_find_invoice: { domain: "O2C", resource: "invoice", table: "o2c_invoice" },
      o2c_find_invoice_line: { domain: "O2C", resource: "invoice_line", table: "o2c_invoice_line" },
      o2c_find_payment: { domain: "O2C", resource: "payment", table: "o2c_payment" },
      o2c_find_shipment: { domain: "O2C", resource: "shipment", table: "o2c_shipment" },
      r2r_find_account_segment_value: { domain: "R2R", resource: "account_segment_value", table: "r2r_account_segment_value" },
      r2r_find_coa_combination_rule: { domain: "R2R", resource: "coa_combination_rule", table: "r2r_coa_combination_rule" },
      r2r_find_coa_combination_rule_condition: { domain: "R2R", resource: "coa_combination_rule_condition", table: "r2r_coa_combination_rule_condition" },
      r2r_find_coa_segment_definition: { domain: "R2R", resource: "coa_segment_definition", table: "r2r_coa_segment_definition" },
      r2r_find_legal_entity: { domain: "R2R", resource: "legal_entity", table: "r2r_legal_entity" },
      inv_find_sku: { domain: "INV", resource: "sku", table: "inv_sku" },
      inv_find_organization: { domain: "INV", resource: "organization", table: "inv_organization" },
      inv_find_bin: { domain: "INV", resource: "bin", table: "inv_bin" },
      proj_find_project: { domain: "PROJ", resource: "project", table: "proj_project" },
      proj_find_wbs_element: { domain: "PROJ", resource: "wbs_element", table: "proj_wbs_element" }
    } as const;
    const { domain, resource, table } = target[functionName];
    await requireReadAccess(config, actorId, domain, resource);
    const raw = functionName === "h2r_find_employee"
      ? await input.invoke(functionName, search.data, { type: "user", id: actorId })
      : functionName === "h2r_find_assignment"
        ? findAssignmentForMcpV2(search.data)
        : functionName === "h2r_find_employee_skill"
          ? findEmployeeSkillForMcpV2(search.data)
        : functionName === "h2r_find_employee_availability"
          ? findEmployeeAvailabilityForMcpV2(search.data)
        : functionName === "h2r_find_employee_cost_rate"
          ? findEmployeeCostRateForMcpV2(search.data)
        : functionName === "h2r_find_labor_rate_card"
          ? findLaborRateCardForMcpV2(search.data)
        : functionName === "h2r_find_timesheet"
          ? findTimesheetForMcpV2(search.data)
        : functionName === "h2r_find_timesheet_import_batch"
          ? findTimesheetImportBatchForMcpV2(search.data)
        : functionName === "h2r_find_vendor_rate"
          ? findVendorRateForMcpV2(search.data)
        : functionName === "h2r_find_timesheet_line"
          ? findTimesheetLineForMcpV2(search.data)
        : functionName === "h2r_find_credential"
          ? findCredentialForMcpV2(search.data)
        : functionName === "h2r_find_authority_rule"
          ? findAuthorityRuleForMcpV2(search.data)
        : functionName === "h2r_find_contractor_accrual"
          ? findContractorAccrualForMcpV2(search.data)
        : functionName === "o2c_find_contract"
          ? findContractForMcpV2(search.data)
        : functionName === "o2c_find_contract_version"
          ? findContractVersionForMcpV2(search.data)
        : functionName === "o2c_find_quote"
          ? findQuoteForMcpV2(search.data)
        : functionName === "o2c_find_quote_line"
          ? findQuoteLineForMcpV2(search.data)
        : functionName === "o2c_find_sales_order"
          ? findSalesOrderForMcpV2(search.data)
        : functionName === "o2c_find_sales_order_line"
          ? findSalesOrderLineForMcpV2(search.data)
        : functionName === "o2c_find_invoice"
          ? findInvoiceForMcpV2(search.data)
        : functionName === "o2c_find_invoice_line"
          ? findInvoiceLineForMcpV2(search.data)
        : functionName === "o2c_find_payment"
          ? findPaymentForMcpV2(search.data)
        : functionName === "o2c_find_shipment"
          ? findShipmentForMcpV2(search.data)
        : functionName === "r2r_find_account_segment_value"
          ? findAccountSegmentValueForMcpV2(search.data)
        : functionName === "r2r_find_coa_combination_rule"
          ? findCoaCombinationRuleForMcpV2(search.data)
        : functionName === "r2r_find_coa_combination_rule_condition"
          ? findCoaCombinationRuleConditionForMcpV2(search.data)
        : functionName === "r2r_find_coa_segment_definition"
          ? findCoaSegmentDefinitionForMcpV2(search.data)
        : functionName === "p2p_find_requisition"
          ? findRequisitionForMcpV2(search.data)
        : functionName === "p2p_find_purchase_order"
          ? findPurchaseOrderForMcpV2(search.data)
        : functionName === "p2p_find_goods_receipt"
          ? findGoodsReceiptForMcpV2(search.data)
        : functionName === "p2p_find_supplier_invoice"
          ? findSupplierInvoiceForMcpV2(search.data)
        : functionName === "p2p_find_ap_payment"
          ? findApPaymentForMcpV2(search.data)
        : functionName === "p2p_find_requisition_line"
          ? findRequisitionLineForMcpV2(search.data)
        : functionName === "p2p_find_purchase_order_line"
          ? findPurchaseOrderLineForMcpV2(search.data)
        : functionName === "p2p_find_supplier_invoice_timesheet_accrual"
          ? findSupplierInvoiceTimesheetAccrualForMcpV2(search.data)
        : functionName === "r2r_find_legal_entity"
        ? findLegalEntityForMcpV2(search.data)
        : functionName === "inv_find_sku"
          ? findSkuForMcpV2(search.data)
          : functionName === "inv_find_organization"
            ? findInventoryOrganizationForMcpV2(search.data)
            : functionName === "inv_find_bin"
              ? findInventoryBinForMcpV2(search.data)
              : functionName === "proj_find_project"
                ? findProjectForMcpV2(search.data)
                : functionName === "proj_find_wbs_element"
                  ? findProjectWbsForMcpV2(search.data)
                  : findBusinessPartnerForMcpV2(functionName === "p2p_find_supplier" ? "supplier" : "customer", search.data);
    const result = lookupResultSchema.safeParse(raw);
    if (!result.success || result.data.table !== table || result.data.query !== search.data.text ||
        result.data.candidates.length > (search.data.limit ?? 10)) {
      throw new HttpError(500, "invalid_mcp_result", "Lookup returned an invalid result");
    }
    return { functionName, result: result.data };
  }
  if (functionName !== "h2r_find_position") {
    throw new HttpError(503, "mcp_tool_not_ready", "This MCP v2 tool is not enabled yet");
  }
  await requireReadAccess(config, actorId, "H2R", "position");
  const result = await input.invoke(functionName, toolInput, { type: "user", id: actorId });
  return { functionName, result };
}

export function createMcpV2Router(input: McpV2Dependencies) {
  const router = Router();
  router.post("/invoke", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const actorId = authenticateMcpActor(input.config, req, "foundation-mcp-invoke-v1", req.body);
      const parsed = requestSchema.safeParse(req.body);
      if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid MCP invocation");
      const result = await dispatchMcpV2(input, actorId, parsed.data, {
        timestamp: req.header("x-mcp-navigator-assertion-time"), signature: req.header("x-mcp-navigator-assertion-signature")
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });
  return router;
}
