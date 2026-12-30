import { createHash, createHmac } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import type { AppConfig } from "../config/env";
import { HttpError } from "../utils/errors";
import { approvalDetailSchema, approvalListSchema, approvalStatusSchema } from "./mcpApprovals.routes";

const requestSchema = z.object({
  functionName: z.string().min(1),
  input: z.record(z.unknown()).default({}),
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict();
const proposalResultSchema = z.object({
  status: z.literal("PROPOSED"),
  approvalRequestId: z.string().uuid(),
  preview: z.object({
    tool: z.literal("h2r_activate_assignment"),
    input: z.object({ assignmentId: z.string().min(1) }).strict(),
    entityType: z.literal("Assignment"),
    entityId: z.string().min(1),
    state: z.literal("Planned")
  }).strict(),
  requiredTier: z.number().int().min(1).max(5)
}).strict();
const requisitionSubmissionProposalResultSchema = z.object({
  status: z.literal("PROPOSED"),
  approvalRequestId: z.string().uuid(),
  preview: z.object({
    tool: z.literal("p2p_submit_requisition"),
    input: z.object({ requisitionId: z.string().min(1) }).strict(),
    entityType: z.literal("Requisition"),
    entityId: z.string().min(1),
    state: z.literal("Draft")
  }).strict(),
  requiredTier: z.number().int().min(1).max(5)
}).strict();
const lookupInputSchema = z.object({
  text: z.string().min(1), limit: z.number().int().min(1).max(25).optional()
}).strict();
const myWorkInputSchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(512).optional()
}).strict();
const approvalReadInputSchema = z.object({ approvalRequestId: z.string().uuid() }).strict();
const requisitionReadInputSchema = z.object({ id: z.string().min(1) }).strict();
const requisitionCreationInputSchema = z.object({
  department: z.string().min(1), currencyCode: z.string().regex(/^[A-Z]{3}$/),
  neededByDate: z.string().date(), legalEntityId: z.string().min(1)
}).strict();
const requisitionAddLineInputSchema = z.object({
  requisitionId: z.string().min(1), expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  description: z.string().min(1), quantity: z.number().finite().positive(), unitPrice: z.number().finite().nonnegative()
}).strict();
const requisitionUpdateLineInputSchema = z.object({
  requisitionId: z.string().min(1), requisitionLineId: z.string().min(1), expectedVersion: z.number().int().positive().safe(),
  description: z.string().min(1), quantity: z.number().finite().positive(), unitPrice: z.number().finite().nonnegative()
}).strict();
const requisitionRemoveLineInputSchema = z.object({
  requisitionId: z.string().min(1), requisitionLineId: z.string().min(1), expectedVersion: z.number().int().positive().safe()
}).strict();
const requisitionSubmissionInputSchema = z.object({ requisitionId: z.string().min(1) }).strict();
const requisitionConvertInputSchema = z.object({
  requisitionId: z.string().min(1), supplierId: z.string().min(1), legalEntityId: z.string().min(1).optional()
}).strict();
const poApproveInputSchema = z.object({ poId: z.string().min(1) }).strict();
const poSendInputSchema = z.object({
  poId: z.string().min(1), expectedVersion: z.number().int().positive().safe()
}).strict();
const goodsReceiptCreateInputSchema = z.object({
  poId: z.string().min(1), expectedPoVersion: z.number().int().positive().safe()
}).strict();
const goodsReceiptReceiveInputSchema = z.object({
  receiptId: z.string().min(1),
  expectedReceiptVersion: z.number().int().positive().safe(),
  expectedPoVersion: z.number().int().positive().safe()
}).strict();
const goodsReceiptAcceptInputSchema = goodsReceiptReceiveInputSchema.extend({
  isPartial: z.boolean()
}).strict();
const supplierInvoiceCreateInputSchema = z.object({
  receiptId: z.string().min(1),
  expectedReceiptVersion: z.number().int().positive().safe(),
  expectedPoVersion: z.number().int().positive().safe(),
  invoiceDate: z.string().date().optional(),
  dueDate: z.string().date().optional(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/).optional()
}).strict();
const supplierInvoiceValidateInputSchema = z.object({
  supplierInvoiceId: z.string().min(1),
  expectedVersion: z.number().int().positive().safe()
}).strict();
const policyAuthoritySchema = z.object({
  allowed: z.boolean(), effectiveTier: z.number().int().min(0).max(5), requiredTier: z.number().int().min(0).max(5),
  reasons: z.array(z.string())
}).strict();
const policyGovernanceSchema = z.object({
  allowed: z.boolean(), requiresApproval: z.boolean(), requiredApproverTier: z.number().int().min(1).max(5).optional(),
  escalatedToTier: z.number().int().min(1).max(5).optional(), riskLevel: z.enum(["Low", "Medium", "High"]).optional(),
  violations: z.array(z.string()), constraints: z.array(z.string()), matchedRules: z.array(z.string())
}).strict();
const requisitionConvertPreviewResultSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  preview: z.object({
    tool: z.literal("p2p_convert_requisition_to_po"), input: requisitionConvertInputSchema,
    entityType: z.literal("Requisition"), entityId: z.string().min(1), state: z.literal("Approved"),
    supplierId: z.string().min(1), legalEntityId: z.string().min(1), amount: z.number().finite().nonnegative()
  }).strict(), authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional(),
  requiredTier: z.number().int().min(1).max(5).optional()
}).strict();
const requisitionConvertProposalResultSchema = z.object({
  status: z.literal("PROPOSED"), approvalRequestId: z.string().uuid(),
  preview: z.object({
    tool: z.literal("p2p_convert_requisition_to_po"), input: requisitionConvertInputSchema,
    entityType: z.literal("Requisition"), entityId: z.string().min(1), state: z.literal("Approved")
  }).strict(), requiredTier: z.number().int().min(1).max(5)
}).strict();
const poApprovePreviewResultSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  preview: z.object({
    tool: z.literal("p2p_approve_po"), input: poApproveInputSchema,
    entityType: z.literal("PurchaseOrder"), entityId: z.string().min(1), state: z.literal("Draft"),
    supplierId: z.string().min(1), amount: z.number().finite().nonnegative()
  }).strict(), authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional(),
  requiredTier: z.number().int().min(1).max(5).optional()
}).strict();
const poApproveProposalResultSchema = z.object({
  status: z.literal("PROPOSED"), approvalRequestId: z.string().uuid(),
  preview: z.object({
    tool: z.literal("p2p_approve_po"), input: poApproveInputSchema,
    entityType: z.literal("PurchaseOrder"), entityId: z.string().min(1), state: z.literal("Draft")
  }).strict(), requiredTier: z.number().int().min(1).max(5)
}).strict();
const poSendPreviewResultSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  preview: z.object({
    tool: z.literal("p2p_send_po"), input: poSendInputSchema,
    entityType: z.literal("PurchaseOrder"), entityId: z.string().min(1), state: z.literal("Approved"),
    supplierId: z.string().min(1), amount: z.number().finite().nonnegative()
  }).strict(), authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional()
}).strict();
const poSendResultSchema = z.object({
  status: z.literal("EXECUTED"), poId: z.string().min(1),
  version: z.number().int().positive().safe()
}).strict();
const goodsReceiptCreatePreviewResultSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  preview: z.object({
    tool: z.literal("p2p_create_goods_receipt"), input: goodsReceiptCreateInputSchema,
    entityType: z.literal("GoodsReceipt"), entityId: z.literal("new"), poId: z.string().min(1),
    poState: z.enum(["Sent", "PartiallyReceived"]), poVersion: z.number().int().positive().safe(),
    supplierId: z.string().min(1), amount: z.number().finite().nonnegative()
  }).strict(), authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional()
}).strict();
const goodsReceiptCreateResultSchema = z.object({
  status: z.literal("EXECUTED"), poId: z.string().min(1), receiptId: z.string().min(1),
  poVersion: z.number().int().positive().safe()
}).strict();
const goodsReceiptMutationPreviewResultSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  preview: z.object({
    tool: z.enum(["p2p_goods_receipt_receive", "p2p_goods_receipt_accept"]),
    input: z.record(z.unknown()),
    entityType: z.literal("GoodsReceipt"), entityId: z.string().min(1), poId: z.string().min(1),
    receiptState: z.enum(["Draft", "Received"]), targetState: z.enum(["Received", "Accepted"]),
    poVersion: z.number().int().positive().safe(), receiptVersion: z.number().int().positive().safe(),
    isPartial: z.boolean()
  }).strict(), authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional()
}).strict();
const goodsReceiptMutationResultSchema = z.object({
  status: z.literal("EXECUTED"), receiptId: z.string().min(1), poId: z.string().min(1),
  receiptVersion: z.number().int().positive().safe(), poVersion: z.number().int().positive().safe(),
  state: z.enum(["Received", "Accepted"])
}).strict();
const supplierInvoiceCreatePreviewResultSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  preview: z.object({
    tool: z.literal("p2p_create_supplier_invoice"), input: supplierInvoiceCreateInputSchema,
    entityType: z.literal("SupplierInvoice"), entityId: z.literal("new"), receiptId: z.string().min(1),
    poId: z.string().min(1), supplierId: z.string().min(1),
    amountDue: z.number().finite().nonnegative(), currencyCode: z.string().length(3).nullable()
  }).strict(), authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional()
}).strict();
const supplierInvoiceCreateResultSchema = z.object({
  status: z.literal("EXECUTED"), receiptId: z.string().min(1), supplierInvoiceId: z.string().min(1),
  poId: z.string().min(1), supplierId: z.string().min(1),
  amountDue: z.number().finite().nonnegative(), currencyCode: z.string().length(3).nullable()
}).strict();
const supplierInvoiceValidatePreviewResultSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  preview: z.object({
    tool: z.literal("p2p_validate_invoice"), input: supplierInvoiceValidateInputSchema,
    entityType: z.literal("SupplierInvoice"), entityId: z.string().min(1), state: z.literal("Draft"),
    poId: z.string().min(1), receiptId: z.string().min(1), supplierId: z.string().min(1),
    amount: z.number().finite().nonnegative()
  }).strict(), authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional()
}).strict();
const supplierInvoiceValidateResultSchema = z.object({
  status: z.literal("EXECUTED"), supplierInvoiceId: z.string().min(1),
  version: z.number().int().positive().safe()
}).strict();
const requisitionCreationPreviewSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional()
}).strict().refine((value) => {
  const allowed = value.authority.allowed && value.authority.effectiveTier >= 1 &&
    value.authority.effectiveTier >= value.authority.requiredTier;
  if (!allowed) return value.availability === "BLOCKED_AUTHORITY" && !value.governance;
  const governance = value.governance;
  if (!governance || (governance.requiresApproval && !governance.requiredApproverTier) ||
      (governance.allowed && (governance.requiresApproval || governance.escalatedToTier)) ||
      governance.constraints.some((reason) => reason.startsWith("SkippedRuleMissingContext:"))) return false;
  const blocked = governance.violations.length > 0 ||
    (!governance.allowed && !governance.requiresApproval && !governance.escalatedToTier);
  return value.availability === (blocked ? "BLOCKED_GOVERNANCE" :
    governance.requiresApproval || governance.escalatedToTier ||
      governance.riskLevel === "Medium" || governance.riskLevel === "High" ? "NEEDS_APPROVAL" : "AVAILABLE");
});
const requisitionAddLinePreviewSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  preview: z.object({ requisitionId: z.string().min(1), expectedVersion: z.number().int().positive().safe(),
    projectedTotal: z.number().finite().nonnegative() }).strict(),
  authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional()
}).strict().refine(({ preview: _preview, ...decision }) => requisitionCreationPreviewSchema.safeParse(decision).success);
const requisitionAddLineResultSchema = z.object({
  status: z.literal("EXECUTED"), requisitionId: z.string().min(1), requisitionLineId: z.string().min(1),
  version: z.number().int().positive().safe(), totalAmount: z.number().finite().nonnegative()
}).strict();
const requisitionLineMutationPreviewSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  preview: z.object({
    requisitionId: z.string().min(1), requisitionLineId: z.string().min(1),
    expectedVersion: z.number().int().positive().safe(), projectedTotal: z.number().finite().nonnegative()
  }).strict(), authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional()
}).strict().refine(({ preview: _preview, ...decision }) => requisitionCreationPreviewSchema.safeParse(decision).success);
const requisitionLineMutationResultSchema = z.object({
  status: z.literal("EXECUTED"), requisitionId: z.string().min(1), requisitionLineId: z.string().min(1),
  version: z.number().int().positive().safe(), totalAmount: z.number().finite().nonnegative()
}).strict();
const requisitionSubmissionResultSchema = z.object({
  status: z.literal("DRY_RUN"), availability: z.enum(["BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "NEEDS_APPROVAL", "AVAILABLE"]),
  executionEnabled: z.literal(false),
  preview: z.object({
    tool: z.literal("p2p_submit_requisition"), input: requisitionSubmissionInputSchema,
    entityType: z.literal("Requisition"), entityId: z.string().min(1), state: z.literal("Draft"),
    amount: z.number().finite().nonnegative(), currency: z.string().length(3).nullable()
  }).strict(),
  authority: policyAuthoritySchema, governance: policyGovernanceSchema.optional(), requiredTier: z.number().int().min(1).max(5).optional()
}).strict().refine((value) => {
  const allowed = value.authority.allowed && value.authority.effectiveTier >= 1 &&
    value.authority.effectiveTier >= value.authority.requiredTier;
  if (!allowed) return value.availability === "BLOCKED_AUTHORITY" && !value.governance && value.requiredTier === undefined;
  const governance = value.governance;
  if (!governance || (governance.requiresApproval && !governance.requiredApproverTier) ||
      (governance.allowed && (governance.requiresApproval || governance.escalatedToTier)) ||
      governance.constraints.some((reason) => reason.startsWith("SkippedRuleMissingContext:"))) return false;
  const blocked = governance.violations.length > 0 ||
    (!governance.allowed && !governance.requiresApproval && !governance.escalatedToTier);
  const expected = blocked ? "BLOCKED_GOVERNANCE" :
    governance.requiresApproval || governance.escalatedToTier ? "NEEDS_APPROVAL" : "AVAILABLE";
  return value.availability === expected && value.requiredTier === Math.max(
    1, value.authority.requiredTier, governance.requiredApproverTier ?? 0, governance.escalatedToTier ?? 0);
});
const requisitionLinesInputSchema = z.object({
  requisitionId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(200).optional()
}).strict();
const requisitionLinesResultSchema = z.object({
  requisitionId: z.string().min(1),
  lines: z.array(z.object({
    requisition_line_id: z.string().min(1), description: z.string(),
    quantity: z.number().finite(), unit_price: z.number().finite(), line_total: z.number().finite(),
    tax_code_id: z.string().nullable(), tax_applicability: z.string().nullable(),
    tax_rate_percent: z.number().finite().nullable(), tax_amount: z.number().finite()
  }).strict()).max(100),
  nextCursor: z.string().min(1).max(200).nullable()
}).strict();
const requisitionReadResultSchema = z.object({
  requisition_id: z.string().min(1),
  state: z.enum(["Draft", "Submitted", "Approved", "ConvertedToPO", "Rejected", "Cancelled"]),
  total_amount: z.number().finite(),
  currency_code: z.string().nullable(),
  needed_by_date: z.string().nullable(),
  version: z.number().int().positive()
}).strict();
const nextStepsInputSchema = z.object({
  entityType: z.literal("Assignment"), entityId: z.string().min(1)
}).strict();
const nextStepsResultSchema = z.object({
  entity: z.object({
    type: z.literal("Assignment"), id: z.string().min(1),
    state: z.enum(["Planned", "Active", "Completed", "Cancelled"])
  }).strict(),
  actor: z.object({ id: z.string().min(1), tier: z.number().int().min(0).max(5), domain: z.literal("H2R") }).strict(),
  steps: z.array(z.object({
    tool: z.literal("h2r_activate_assignment"), kind: z.literal("write"), risk: z.literal("Medium"),
    inputHints: z.object({ assignmentId: z.string().min(1) }).strict(),
    availability: z.enum(["BLOCKED_STATE", "BLOCKED_AUTHORITY", "BLOCKED_GOVERNANCE", "BLOCKED_APPROVAL", "NEEDS_APPROVAL"]),
    actorTier: z.number().int().min(0).max(5), requiredTier: z.number().int().min(0).max(5).nullable(),
    governanceMode: z.enum(["EXECUTE", "REQUEST_APPROVAL", "REJECT"]).nullable(),
    reasons: z.array(z.string()), eligibleApprovers: z.array(z.string().min(1)).max(100),
    eligibleApproversTruncated: z.boolean()
  }).strict()).length(1)
}).strict().refine((value) => {
  const step = value.steps[0];
  if (step.actorTier !== value.actor.tier || step.inputHints.assignmentId !== value.entity.id ||
      (step.eligibleApproversTruncated && step.eligibleApprovers.length !== 100)) return false;
  if (step.availability === "BLOCKED_STATE") {
    return step.actorTier >= 1 && step.requiredTier === null && step.governanceMode === null &&
      step.eligibleApprovers.length === 0 && !step.eligibleApproversTruncated;
  }
  if (value.entity.state !== "Planned" || step.requiredTier === null) return false;
  if (step.availability !== "BLOCKED_AUTHORITY" && step.actorTier < 1) return false;
  if (step.availability === "BLOCKED_AUTHORITY" || step.availability === "BLOCKED_GOVERNANCE") {
    return step.governanceMode === (step.availability === "BLOCKED_AUTHORITY" ? null : "REJECT") &&
      step.eligibleApprovers.length === 0 && !step.eligibleApproversTruncated;
  }
  return step.requiredTier >= 1 && (step.governanceMode === "EXECUTE" || step.governanceMode === "REQUEST_APPROVAL") &&
    (step.availability === "NEEDS_APPROVAL" ? step.eligibleApprovers.length > 0
      : step.eligibleApprovers.length === 0 && !step.eligibleApproversTruncated);
});
const lookupResultSchema = z.object({
  table: z.enum(["h2r_employee", "h2r_assignment", "h2r_employee_skill", "h2r_employee_availability", "h2r_employee_cost_rate", "h2r_labor_rate_card", "h2r_timesheet", "h2r_timesheet_import_batch", "h2r_timesheet_line", "h2r_credential", "h2r_authority_rule", "h2r_vendor_rate", "h2r_contractor_accrual", "p2p_supplier", "p2p_requisition", "p2p_requisition_line", "p2p_purchase_order", "p2p_purchase_order_line", "p2p_goods_receipt", "p2p_supplier_invoice", "p2p_supplier_invoice_timesheet_accrual", "p2p_ap_payment", "o2c_customer", "o2c_contract", "o2c_contract_version", "o2c_quote", "o2c_quote_line", "o2c_sales_order", "o2c_sales_order_line", "o2c_invoice", "o2c_invoice_line", "o2c_payment", "o2c_shipment", "r2r_account_segment_value", "r2r_coa_combination_rule", "r2r_coa_combination_rule_condition", "r2r_coa_segment_definition", "r2r_legal_entity", "inv_sku", "inv_organization", "inv_bin", "proj_project", "proj_wbs_element"]),
  query: z.string(),
  candidates: z.array(z.object({
    id: z.string().min(1), label: z.string().min(1), score: z.number().min(0).max(1)
  }).strict()).max(25),
  ambiguous: z.boolean(),
  resolved: z.string().min(1).optional()
}).strict().refine((value) => value.ambiguous
  ? value.resolved === undefined
  : value.candidates.length <= 1 && value.resolved === value.candidates[0]?.id);

type Invocation = z.infer<typeof requestSchema>;

function validateResult(invocation: Invocation, actorId: string, value: unknown): unknown {
  if (invocation.functionName === "p2p_validate_invoice") {
    const parameters = supplierInvoiceValidateInputSchema.safeParse(invocation.input);
    if (!parameters.success) throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid supplier invoice validation");
    if (invocation.dryRun === true) {
      const result = supplierInvoiceValidatePreviewResultSchema.safeParse(value);
      if (!result.success || result.data.preview.input.supplierInvoiceId !== parameters.data.supplierInvoiceId ||
          result.data.preview.input.expectedVersion !== parameters.data.expectedVersion ||
          result.data.preview.entityId !== parameters.data.supplierInvoiceId) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid supplier invoice validation preview");
      }
      return result.data;
    }
    const result = supplierInvoiceValidateResultSchema.safeParse(value);
    if (!invocation.idempotencyKey || !result.success || result.data.supplierInvoiceId !== parameters.data.supplierInvoiceId ||
        result.data.version !== parameters.data.expectedVersion + 1) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid supplier invoice validation result");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_create_supplier_invoice") {
    const parameters = supplierInvoiceCreateInputSchema.safeParse(invocation.input);
    if (!parameters.success) throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid supplier invoice result");
    if (invocation.dryRun === true) {
      const result = supplierInvoiceCreatePreviewResultSchema.safeParse(value);
      if (!result.success || result.data.preview.input.receiptId !== parameters.data.receiptId ||
          result.data.preview.receiptId !== parameters.data.receiptId ||
          result.data.preview.input.expectedReceiptVersion !== parameters.data.expectedReceiptVersion ||
          result.data.preview.input.expectedPoVersion !== parameters.data.expectedPoVersion) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid supplier invoice preview");
      }
      return result.data;
    }
    const result = supplierInvoiceCreateResultSchema.safeParse(value);
    if (!invocation.idempotencyKey || !result.success || result.data.receiptId !== parameters.data.receiptId ||
        !result.data.supplierInvoiceId) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid supplier invoice creation result");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_goods_receipt_receive" ||
      invocation.functionName === "p2p_goods_receipt_accept") {
    const parameters = invocation.functionName === "p2p_goods_receipt_receive"
      ? goodsReceiptReceiveInputSchema.safeParse(invocation.input)
      : goodsReceiptAcceptInputSchema.safeParse(invocation.input);
    if (!parameters.success) throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid goods receipt mutation");
    if (invocation.dryRun === true) {
      const result = goodsReceiptMutationPreviewResultSchema.safeParse(value);
      if (!result.success || result.data.preview.entityId !== parameters.data.receiptId ||
          result.data.preview.tool !== invocation.functionName ||
          result.data.preview.receiptVersion !== parameters.data.expectedReceiptVersion ||
          result.data.preview.poVersion !== parameters.data.expectedPoVersion) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid goods receipt mutation preview");
      }
      if (invocation.functionName === "p2p_goods_receipt_accept" &&
          result.data.preview.isPartial !== (parameters.data as z.infer<typeof goodsReceiptAcceptInputSchema>).isPartial) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid partial-receipt preview");
      }
      return result.data;
    }
    const result = goodsReceiptMutationResultSchema.safeParse(value);
    if (!invocation.idempotencyKey || !result.success || result.data.receiptId !== parameters.data.receiptId ||
        result.data.receiptVersion !== parameters.data.expectedReceiptVersion + 1 ||
        result.data.poVersion !== parameters.data.expectedPoVersion + (invocation.functionName === "p2p_goods_receipt_accept" ? 1 : 0)) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid goods receipt mutation result");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_create_goods_receipt") {
    const parameters = goodsReceiptCreateInputSchema.safeParse(invocation.input);
    if (!parameters.success) throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid goods receipt result");
    if (invocation.dryRun === true) {
      const result = goodsReceiptCreatePreviewResultSchema.safeParse(value);
      if (!result.success || result.data.preview.input.poId !== parameters.data.poId ||
          result.data.preview.input.expectedPoVersion !== parameters.data.expectedPoVersion ||
          result.data.preview.poId !== parameters.data.poId) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid goods receipt preview");
      }
      return result.data;
    }
    const result = goodsReceiptCreateResultSchema.safeParse(value);
    if (!invocation.idempotencyKey || !result.success || result.data.poId !== parameters.data.poId ||
        result.data.poVersion !== parameters.data.expectedPoVersion) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid goods receipt creation result");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_send_po") {
    const parameters = poSendInputSchema.safeParse(invocation.input);
    if (!parameters.success) throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid PO send result");
    if (invocation.dryRun === true) {
      const result = poSendPreviewResultSchema.safeParse(value);
      if (!result.success || result.data.preview.input.poId !== parameters.data.poId ||
          result.data.preview.input.expectedVersion !== parameters.data.expectedVersion ||
          result.data.preview.entityId !== parameters.data.poId) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid PO send preview");
      }
      return result.data;
    }
    const result = poSendResultSchema.safeParse(value);
    if (!invocation.idempotencyKey || !result.success || result.data.poId !== parameters.data.poId ||
        result.data.version !== parameters.data.expectedVersion + 1) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid PO send result");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_approve_po") {
    const parameters = poApproveInputSchema.safeParse(invocation.input);
    if (!parameters.success) throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid PO approval result");
    if (invocation.dryRun === true) {
      const result = poApprovePreviewResultSchema.safeParse(value);
      if (!result.success || result.data.preview.input.poId !== parameters.data.poId ||
          result.data.preview.entityId !== parameters.data.poId) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid PO approval preview");
      }
      return result.data;
    }
    const result = poApproveProposalResultSchema.safeParse(value);
    if (!invocation.idempotencyKey || !result.success || result.data.preview.input.poId !== parameters.data.poId ||
        result.data.preview.entityId !== parameters.data.poId) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid PO approval proposal");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_update_requisition_line" || invocation.functionName === "p2p_remove_requisition_line") {
    const parameters = invocation.functionName === "p2p_update_requisition_line"
      ? requisitionUpdateLineInputSchema.safeParse(invocation.input)
      : requisitionRemoveLineInputSchema.safeParse(invocation.input);
    if (!parameters.success) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition line mutation result");
    }
    if (invocation.dryRun === true) {
      const result = requisitionLineMutationPreviewSchema.safeParse(value);
      if (!result.success || result.data.preview.requisitionId !== parameters.data.requisitionId ||
          result.data.preview.requisitionLineId !== parameters.data.requisitionLineId ||
          result.data.preview.expectedVersion !== parameters.data.expectedVersion) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition line mutation preview");
      }
      return result.data;
    }
    const result = requisitionLineMutationResultSchema.safeParse(value);
    if (!invocation.idempotencyKey || !result.success || result.data.requisitionId !== parameters.data.requisitionId ||
        result.data.requisitionLineId !== parameters.data.requisitionLineId ||
        result.data.version !== parameters.data.expectedVersion + 1) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition line mutation result");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_add_requisition_line") {
    const parameters = requisitionAddLineInputSchema.safeParse(invocation.input);
    if (!parameters.success || !Number.isFinite(parameters.data.quantity * parameters.data.unitPrice)) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition line result");
    }
    if (invocation.dryRun === true) {
      const result = requisitionAddLinePreviewSchema.safeParse(value);
      if (!result.success || result.data.preview.requisitionId !== parameters.data.requisitionId ||
          result.data.preview.expectedVersion !== parameters.data.expectedVersion ||
          result.data.preview.projectedTotal < parameters.data.quantity * parameters.data.unitPrice) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition line preview");
      }
      return result.data;
    }
    const result = requisitionAddLineResultSchema.safeParse(value);
    if (!invocation.idempotencyKey || !result.success || result.data.requisitionId !== parameters.data.requisitionId ||
        result.data.version !== parameters.data.expectedVersion + 1 ||
        result.data.totalAmount < parameters.data.quantity * parameters.data.unitPrice) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition line result");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_create_requisition") {
    const parameters = requisitionCreationInputSchema.safeParse(invocation.input);
    const result = invocation.dryRun === true
      ? requisitionCreationPreviewSchema.safeParse(value)
      : z.object({ status: z.literal("EXECUTED"), requisitionId: z.string().min(1) }).strict().safeParse(value);
    if (!parameters.success || !result.success || (invocation.dryRun !== true && !invocation.idempotencyKey)) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition creation result");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_submit_requisition" && invocation.dryRun === true) {
    const parameters = requisitionSubmissionInputSchema.safeParse(invocation.input);
    const result = requisitionSubmissionResultSchema.safeParse(value);
    if (invocation.dryRun !== true || !parameters.success || !result.success ||
        result.data.preview.input.requisitionId !== parameters.data.requisitionId ||
        result.data.preview.entityId !== parameters.data.requisitionId) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition submission preview");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_list_requisition_lines") {
    const parameters = requisitionLinesInputSchema.safeParse(invocation.input);
    const result = requisitionLinesResultSchema.safeParse(value);
    if (!parameters.success || !result.success || result.data.requisitionId !== parameters.data.requisitionId ||
        result.data.lines.length > (parameters.data.limit ?? 25) ||
        result.data.lines.some((line, index) =>
          line.requisition_line_id <= (index === 0 ? (parameters.data.cursor ?? "") : result.data.lines[index - 1].requisition_line_id)) ||
        (result.data.nextCursor !== null && (result.data.lines.length !== (parameters.data.limit ?? 25) ||
          result.data.nextCursor !== result.data.lines[result.data.lines.length - 1].requisition_line_id))) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned invalid requisition lines");
    }
    return result.data;
  }
  if (invocation.functionName === "p2p_get_requisition") {
    const parameters = requisitionReadInputSchema.safeParse(invocation.input);
    const result = requisitionReadResultSchema.safeParse(value);
    if (!parameters.success || !result.success || result.data.requisition_id !== parameters.data.id) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition");
    }
    return result.data;
  }
  if (invocation.functionName === "h2r_activate_assignment" && invocation.dryRun !== true) {
    const proposal = proposalResultSchema.safeParse(value);
    if (!proposal.success || proposal.data.preview.input.assignmentId !== invocation.input.assignmentId ||
        proposal.data.preview.entityId !== proposal.data.preview.input.assignmentId) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid MCP proposal");
    }
    return proposal.data;
  }
  if (invocation.functionName === "p2p_submit_requisition" && invocation.dryRun !== true) {
    const proposal = requisitionSubmissionProposalResultSchema.safeParse(value);
    if (!proposal.success || proposal.data.preview.input.requisitionId !== invocation.input.requisitionId ||
        proposal.data.preview.entityId !== proposal.data.preview.input.requisitionId) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition submission proposal");
    }
    return proposal.data;
  }
  if (invocation.functionName === "p2p_convert_requisition_to_po") {
    const parameters = requisitionConvertInputSchema.safeParse(invocation.input);
    if (!parameters.success) throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition conversion");
    if (invocation.dryRun === true) {
      const result = requisitionConvertPreviewResultSchema.safeParse(value);
      if (!result.success || result.data.preview.input.requisitionId !== parameters.data.requisitionId ||
          result.data.preview.input.supplierId !== parameters.data.supplierId ||
          result.data.preview.entityId !== parameters.data.requisitionId) {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition conversion preview");
      }
      return result.data;
    }
    const result = requisitionConvertProposalResultSchema.safeParse(value);
    if (!result.success || result.data.preview.input.requisitionId !== parameters.data.requisitionId ||
        result.data.preview.input.supplierId !== parameters.data.supplierId ||
        result.data.preview.entityId !== parameters.data.requisitionId) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid requisition conversion proposal");
    }
    return result.data;
  }
  if (invocation.functionName === "h2r_find_employee" || invocation.functionName === "h2r_find_assignment" ||
      invocation.functionName === "p2p_find_supplier" || invocation.functionName === "p2p_find_requisition" ||
      invocation.functionName === "p2p_find_purchase_order" ||
      invocation.functionName === "p2p_find_goods_receipt" ||
      invocation.functionName === "p2p_find_supplier_invoice" ||
      invocation.functionName === "p2p_find_ap_payment" ||
      invocation.functionName === "p2p_find_requisition_line" ||
      invocation.functionName === "p2p_find_supplier_invoice_timesheet_accrual" ||
      invocation.functionName === "p2p_find_purchase_order_line" ||
      invocation.functionName === "o2c_find_customer" || invocation.functionName === "r2r_find_legal_entity" ||
      invocation.functionName === "o2c_find_contract" ||
      invocation.functionName === "o2c_find_contract_version" ||
      invocation.functionName === "o2c_find_quote" ||
      invocation.functionName === "o2c_find_quote_line" ||
      invocation.functionName === "o2c_find_sales_order" ||
      invocation.functionName === "o2c_find_sales_order_line" ||
      invocation.functionName === "o2c_find_invoice" ||
      invocation.functionName === "o2c_find_invoice_line" ||
      invocation.functionName === "o2c_find_payment" ||
      invocation.functionName === "o2c_find_shipment" ||
      invocation.functionName === "r2r_find_account_segment_value" ||
      invocation.functionName === "r2r_find_coa_combination_rule" ||
      invocation.functionName === "r2r_find_coa_combination_rule_condition" ||
      invocation.functionName === "r2r_find_coa_segment_definition" ||
      invocation.functionName === "inv_find_sku" || invocation.functionName === "inv_find_organization" ||
      invocation.functionName === "inv_find_bin" || invocation.functionName === "proj_find_project" ||
      invocation.functionName === "proj_find_wbs_element" || invocation.functionName === "h2r_find_employee_skill" ||
      invocation.functionName === "h2r_find_employee_availability" ||
      invocation.functionName === "h2r_find_employee_cost_rate" ||
      invocation.functionName === "h2r_find_labor_rate_card" ||
      invocation.functionName === "h2r_find_timesheet" ||
      invocation.functionName === "h2r_find_timesheet_import_batch" ||
      invocation.functionName === "h2r_find_vendor_rate" ||
      invocation.functionName === "h2r_find_timesheet_line" ||
      invocation.functionName === "h2r_find_credential" ||
      invocation.functionName === "h2r_find_authority_rule" ||
      invocation.functionName === "h2r_find_contractor_accrual" ||
      invocation.functionName === "p2p_find_requisition") {
    const search = lookupInputSchema.safeParse(invocation.input);
    const lookup = lookupResultSchema.safeParse(value);
    const table = {
      h2r_find_employee: "h2r_employee",
      h2r_find_assignment: "h2r_assignment",
      h2r_find_employee_skill: "h2r_employee_skill",
      h2r_find_employee_availability: "h2r_employee_availability",
      h2r_find_employee_cost_rate: "h2r_employee_cost_rate",
      h2r_find_labor_rate_card: "h2r_labor_rate_card",
      h2r_find_timesheet: "h2r_timesheet",
      h2r_find_timesheet_import_batch: "h2r_timesheet_import_batch",
      h2r_find_vendor_rate: "h2r_vendor_rate",
      h2r_find_timesheet_line: "h2r_timesheet_line",
      h2r_find_credential: "h2r_credential",
      h2r_find_authority_rule: "h2r_authority_rule",
      h2r_find_contractor_accrual: "h2r_contractor_accrual",
      p2p_find_supplier: "p2p_supplier",
      p2p_find_requisition: "p2p_requisition",
      p2p_find_purchase_order: "p2p_purchase_order",
      p2p_find_goods_receipt: "p2p_goods_receipt",
      p2p_find_supplier_invoice: "p2p_supplier_invoice",
      p2p_find_supplier_invoice_timesheet_accrual: "p2p_supplier_invoice_timesheet_accrual",
      p2p_find_ap_payment: "p2p_ap_payment",
      p2p_find_requisition_line: "p2p_requisition_line",
      p2p_find_purchase_order_line: "p2p_purchase_order_line",
      o2c_find_customer: "o2c_customer",
      o2c_find_contract: "o2c_contract",
      o2c_find_contract_version: "o2c_contract_version",
      o2c_find_quote: "o2c_quote",
      o2c_find_quote_line: "o2c_quote_line",
      o2c_find_sales_order: "o2c_sales_order",
      o2c_find_sales_order_line: "o2c_sales_order_line",
      o2c_find_invoice: "o2c_invoice",
      o2c_find_invoice_line: "o2c_invoice_line",
      o2c_find_payment: "o2c_payment",
      o2c_find_shipment: "o2c_shipment",
      r2r_find_account_segment_value: "r2r_account_segment_value",
      r2r_find_coa_combination_rule: "r2r_coa_combination_rule",
      r2r_find_coa_combination_rule_condition: "r2r_coa_combination_rule_condition",
      r2r_find_coa_segment_definition: "r2r_coa_segment_definition",
      r2r_find_legal_entity: "r2r_legal_entity",
      inv_find_sku: "inv_sku",
      inv_find_organization: "inv_organization",
      inv_find_bin: "inv_bin",
      proj_find_project: "proj_project",
      proj_find_wbs_element: "proj_wbs_element"
    }[invocation.functionName];
    if (!search.success || !lookup.success || lookup.data.table !== table || lookup.data.query !== search.data.text ||
        lookup.data.candidates.length > (search.data.limit ?? 10)) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid lookup");
    }
    return lookup.data;
  }
  if (invocation.functionName === "erp_get_next_steps") {
    const parameters = nextStepsInputSchema.safeParse(invocation.input);
    const steps = nextStepsResultSchema.safeParse(value);
    if (!parameters.success || !steps.success || steps.data.entity.id !== parameters.data.entityId ||
        steps.data.actor.id !== actorId) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned invalid next steps");
    }
    return steps.data;
  }
  if (invocation.functionName === "erp_get_my_work") {
    const parameters = myWorkInputSchema.safeParse(invocation.input);
    const work = approvalListSchema.safeParse(value);
    if (!parameters.success || !work.success || work.data.approvals.length > (parameters.data.limit ?? 50)) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid approval list");
    }
    return work.data;
  }
  if (invocation.functionName === "erp_get_approval" || invocation.functionName === "erp_get_approval_status") {
    const parameters = approvalReadInputSchema.safeParse(invocation.input);
    const result = (invocation.functionName === "erp_get_approval" ? approvalDetailSchema : approvalStatusSchema).safeParse(value);
    if (!parameters.success || !result.success || result.data.approvalRequestId !== parameters.data.approvalRequestId) {
      throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid approval response");
    }
    return result.data;
  }
  return value;
}

function navigatorHeaders(config: AppConfig, actorId: string, invocation: Invocation): Record<string, string> {
  if (invocation.functionName !== "erp_get_my_work" && invocation.functionName !== "erp_get_approval" &&
      invocation.functionName !== "erp_get_approval_status") return {};
  const work = myWorkInputSchema.safeParse(invocation.input);
  const approval = approvalReadInputSchema.safeParse(invocation.input);
  if (invocation.dryRun === true ||
      (invocation.functionName === "erp_get_my_work" ? !work.success : !approval.success)) {
    throw new HttpError(400, "invalid_input", "Invalid approval read input");
  }
  if (!config.meshAssertionSecret || config.meshAssertionSecret.length < 32) {
    throw new HttpError(503, "assertion_not_configured", "A Mesh assertion secret of at least 32 characters is required");
  }
  const time = String(Date.now());
  const target = invocation.functionName === "erp_get_my_work" && work.success
    ? ["list", work.data.limit ?? 50, work.data.cursor ?? null]
    : [invocation.functionName === "erp_get_approval" ? "detail" : "status",
      approval.success ? approval.data.approvalRequestId : ""];
  return {
    "x-mcp-navigator-assertion-time": time,
    "x-mcp-navigator-assertion-signature": createHmac("sha256", config.meshAssertionSecret)
      .update(JSON.stringify(["navigator-mcp-approval-read-v1", time, actorId, ...target])).digest("hex")
  };
}

function verifiedActor(config: AppConfig, actor: unknown): { actorId: string; secret: string } {
  if (typeof actor !== "string" || !actor.trim()) {
    throw new HttpError(401, "authentication_required", "A valid user bearer token is required");
  }
  if (config.jwtSigningSecret === "change-me-signing-secret") {
    throw new HttpError(503, "identity_not_configured", "A non-default JWT signing secret is required");
  }
  const secret = config.mcpMeshAssertionSecret;
  if (!secret || secret.length < 32 || secret === config.meshAssertionSecret || secret === config.jwtSigningSecret) {
    throw new HttpError(503, "mcp_assertion_not_configured", "A distinct MCP Mesh assertion secret of at least 32 characters is required");
  }
  return { actorId: actor, secret };
}

const rpcMessageSchema = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number().int()]).optional(),
  method: z.string(), params: z.record(z.unknown()).optional()
}).strict();
const rpcCallSchema = z.object({ name: z.string().min(1), arguments: z.record(z.unknown()).default({}) }).passthrough();
const rpcFilterSchema = z.object({
  domain: z.string().min(1).max(30).optional(), entity: z.string().min(1).max(100).optional()
}).strict();
const rpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number().int(), z.null()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: z.string() }).strict().optional()
}).strict().refine((value) => ("result" in value) !== ("error" in value));
const rpcToolResultSchema = z.object({
  content: z.array(z.object({ type: z.literal("text"), text: z.string() }).strict()).length(1),
  structuredContent: z.record(z.unknown()).optional(),
  isError: z.boolean().optional()
}).strict();

function rpcInvocation(message: z.infer<typeof rpcMessageSchema>): Invocation | undefined {
  if (message.method !== "tools/call") return undefined;
  const call = rpcCallSchema.safeParse(message.params);
  if (!call.success) return undefined;
  if (call.data.name === "h2r_activate_assignment" || call.data.name === "p2p_submit_requisition" ||
      call.data.name === "p2p_create_requisition" || call.data.name === "p2p_add_requisition_line" ||
      call.data.name === "p2p_update_requisition_line" || call.data.name === "p2p_remove_requisition_line" ||
      call.data.name === "p2p_convert_requisition_to_po" || call.data.name === "p2p_approve_po" ||
      call.data.name === "p2p_send_po" || call.data.name === "p2p_create_goods_receipt" ||
      call.data.name === "p2p_goods_receipt_receive" || call.data.name === "p2p_goods_receipt_accept" ||
      call.data.name === "p2p_create_supplier_invoice" || call.data.name === "p2p_validate_invoice") {
    const { dryRun, idempotencyKey, ...input } = call.data.arguments;
    const invocation = requestSchema.safeParse({ functionName: call.data.name, input, dryRun, idempotencyKey });
    return invocation.success ? invocation.data : undefined;
  }
  return { functionName: call.data.name, input: call.data.arguments };
}

const rpcToolDomains = {
  h2r_activate_assignment: ["h2r", "Assignment"],
  h2r_find_position: ["h2r", "Position"],
  h2r_find_employee: ["h2r", "Employee"],
  h2r_find_assignment: ["h2r", "Assignment"],
  h2r_find_employee_skill: ["h2r", "EmployeeSkill"],
  h2r_find_employee_availability: ["h2r", "EmployeeAvailability"],
  h2r_find_employee_cost_rate: ["h2r", "EmployeeCostRate"],
  h2r_find_labor_rate_card: ["h2r", "LaborRateCard"],
  h2r_find_timesheet: ["h2r", "Timesheet"],
  h2r_find_timesheet_import_batch: ["h2r", "TimesheetImportBatch"],
  h2r_find_vendor_rate: ["h2r", "VendorRate"],
  h2r_find_timesheet_line: ["h2r", "TimesheetLine"],
  h2r_find_credential: ["h2r", "Credential"],
  h2r_find_authority_rule: ["h2r", "AuthorityRule"],
  h2r_find_contractor_accrual: ["h2r", "ContractorAccrual"],
  p2p_find_supplier: ["p2p", "Supplier"],
  p2p_get_requisition: ["p2p", "Requisition"],
  p2p_create_requisition: ["p2p", "Requisition"],
  p2p_add_requisition_line: ["p2p", "Requisition"],
  p2p_update_requisition_line: ["p2p", "Requisition"],
  p2p_remove_requisition_line: ["p2p", "Requisition"],
  p2p_submit_requisition: ["p2p", "Requisition"],
  p2p_convert_requisition_to_po: ["p2p", "Requisition"],
  p2p_approve_po: ["p2p", "PurchaseOrder"],
  p2p_send_po: ["p2p", "PurchaseOrder"],
  p2p_create_goods_receipt: ["p2p", "GoodsReceipt"],
  p2p_goods_receipt_receive: ["p2p", "GoodsReceipt"],
  p2p_goods_receipt_accept: ["p2p", "GoodsReceipt"],
  p2p_create_supplier_invoice: ["p2p", "SupplierInvoice"],
  p2p_validate_invoice: ["p2p", "SupplierInvoice"],
  p2p_list_requisition_lines: ["p2p", "RequisitionLine"],
  p2p_find_requisition: ["p2p", "Requisition"],
  p2p_find_purchase_order: ["p2p", "PurchaseOrder"],
  p2p_find_goods_receipt: ["p2p", "GoodsReceipt"],
  p2p_find_supplier_invoice: ["p2p", "SupplierInvoice"],
  p2p_find_supplier_invoice_timesheet_accrual: ["p2p", "SupplierInvoiceTimesheetAccrual"],
  p2p_find_ap_payment: ["p2p", "ApPayment"],
  p2p_find_requisition_line: ["p2p", "RequisitionLine"],
  p2p_find_purchase_order_line: ["p2p", "PurchaseOrderLine"],
  o2c_find_customer: ["o2c", "Customer"],
  o2c_find_contract: ["o2c", "Contract"],
  o2c_find_contract_version: ["o2c", "ContractVersion"],
  o2c_find_quote: ["o2c", "Quote"],
  o2c_find_quote_line: ["o2c", "QuoteLine"],
  o2c_find_sales_order: ["o2c", "SalesOrder"],
  o2c_find_sales_order_line: ["o2c", "SalesOrderLine"],
  o2c_find_invoice: ["o2c", "Invoice"],
  o2c_find_invoice_line: ["o2c", "InvoiceLine"],
  o2c_find_payment: ["o2c", "Payment"],
  o2c_find_shipment: ["o2c", "Shipment"],
  r2r_find_account_segment_value: ["r2r", "AccountSegmentValue"],
  r2r_find_coa_combination_rule: ["r2r", "CoaCombinationRule"],
  r2r_find_coa_combination_rule_condition: ["r2r", "CoaCombinationRuleCondition"],
  r2r_find_coa_segment_definition: ["r2r", "CoaSegmentDefinition"],
  r2r_find_legal_entity: ["r2r", "LegalEntity"],
  inv_find_sku: ["inv", "Sku"],
  inv_find_organization: ["inv", "Organization"],
  inv_find_bin: ["inv", "Bin"],
  proj_find_project: ["proj", "Project"],
  proj_find_wbs_element: ["proj", "WbsElement"],
  erp_get_my_work: ["sys", "Approval"],
  erp_get_approval: ["sys", "Approval"],
  erp_get_approval_status: ["sys", "Approval"],
  erp_get_next_steps: ["sys", "NextSteps"]
} as const;

function validateRpcResponse(
  body: unknown, request: z.infer<typeof rpcMessageSchema>, actorId: string,
  filter: z.infer<typeof rpcFilterSchema>
): unknown {
  const parsed = rpcResponseSchema.safeParse(body);
  if (!parsed.success || parsed.data.id !== request.id) {
    throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid MCP protocol response");
  }
  if (parsed.data.error) return parsed.data;
  if (request.method === "initialize") {
    const initialization = z.object({
      protocolVersion: z.literal("2025-06-18"),
      capabilities: z.object({ tools: z.object({}).passthrough() }).passthrough(),
      serverInfo: z.object({ name: z.string().min(1), version: z.string().min(1) }).passthrough()
    }).passthrough().safeParse(parsed.data.result);
    if (!initialization.success) throw new HttpError(502, "invalid_foundation_response", "Invalid MCP initialization response");
  } else if (request.method === "tools/list") {
    const catalog = z.object({
      tools: z.array(z.object({
        name: z.string().refine((name): name is keyof typeof rpcToolDomains =>
          Object.prototype.hasOwnProperty.call(rpcToolDomains, name)),
        description: z.string(), inputSchema: z.object({ type: z.literal("object") }).passthrough()
      }).strict()).max(Object.keys(rpcToolDomains).length)
    }).strict().safeParse(parsed.data.result);
    if (!catalog.success || new Set(catalog.data.tools.map((tool) => tool.name)).size !== catalog.data.tools.length ||
        catalog.data.tools.some((tool) => {
          const [domain, entity] = rpcToolDomains[tool.name];
          return (filter.domain !== undefined && filter.domain !== domain) ||
              (filter.entity !== undefined &&
                filter.entity.replace(/[_-]/g, "").toLowerCase() !== entity.toLowerCase());
        })) {
      throw new HttpError(502, "invalid_foundation_response", "Invalid MCP tool list");
    }
  } else if (request.method === "tools/call") {
    const invocation = rpcInvocation(request);
    const result = rpcToolResultSchema.safeParse(parsed.data.result);
    if (!invocation || !result.success || (!result.data.isError && !result.data.structuredContent)) {
      throw new HttpError(502, "invalid_foundation_response", "Invalid MCP tool result");
    }
    if (!result.data.isError) {
      const validated = validateResult(invocation, actorId, result.data.structuredContent);
      if (JSON.stringify(result.data.structuredContent) !== result.data.content[0].text) {
        throw new HttpError(502, "invalid_foundation_response", "MCP tool result content does not match");
      }
      return { jsonrpc: "2.0", id: request.id, result: {
        content: [{ type: "text", text: JSON.stringify(validated) }], structuredContent: validated
      } };
    }
    let detail: unknown;
    try {
      detail = JSON.parse(result.data.content[0].text);
    } catch {
      throw new HttpError(502, "invalid_foundation_response", "Invalid MCP tool error");
    }
    const toolError = z.object({
      code: z.string().min(1), message: z.string(), status: z.number().int().min(400).max(599)
    }).strict().safeParse(detail);
    if (!toolError.success || result.data.structuredContent !== undefined) {
      throw new HttpError(502, "invalid_foundation_response", "Invalid MCP tool error");
    }
  } else if (request.method !== "ping") {
    throw new HttpError(502, "invalid_foundation_response", "Unexpected MCP response");
  }
  return parsed.data;
}

export function createMcpV2Router(config: AppConfig) {
  const router = Router();
  router.use("/rpc", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.header("origin") !== undefined) {
      res.status(403).json({ error: "Origin is not allowed" });
      return;
    }
    try {
      verifiedActor(config, res.locals.verifiedActorId);
      next();
    } catch (error) {
      next(error);
    }
  });
  router.get("/rpc", (_req, res) => {
    res.set("Allow", "POST").sendStatus(405);
  });
  router.post("/rpc", async (req, res, next) => {
    try {
      const { actorId, secret } = verifiedActor(config, res.locals.verifiedActorId);
      if (!req.is("application/json")) throw new HttpError(415, "invalid_content_type", "Content-Type must be application/json");
      const filter = rpcFilterSchema.safeParse(req.query);
      if (!filter.success) throw new HttpError(400, "invalid_request", "Invalid MCP query filter");
      const protocolVersion = req.header("mcp-protocol-version") ?? null;
      const message = rpcMessageSchema.safeParse(req.body);
      const invocation = message.success ? rpcInvocation(message.data) : undefined;
      const delegatedHeaders = invocation && (
        (invocation.functionName === "erp_get_my_work" && myWorkInputSchema.safeParse(invocation.input).success) ||
        ((invocation.functionName === "erp_get_approval" || invocation.functionName === "erp_get_approval_status") &&
          approvalReadInputSchema.safeParse(invocation.input).success)
      ) ? navigatorHeaders(config, actorId, invocation) : {};
      const payload = {
        message: req.body, domain: filter.data.domain ?? null, entity: filter.data.entity ?? null, protocolVersion
      };
      const timestamp = String(Date.now());
      const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const signature = createHmac("sha256", secret)
        .update(JSON.stringify(["foundation-mcp-rpc-v1", timestamp, actorId, hash])).digest("hex");
      const query = new URLSearchParams();
      if (filter.data.domain) query.set("domain", filter.data.domain);
      if (filter.data.entity) query.set("entity", filter.data.entity);
      let upstream: Response;
      try {
        upstream = await fetch(
          `${config.foundationAdapterBaseUrl.replace(/\/+$/, "")}${config.foundationAdapterBackendBasePath.replace(/\/+$/, "")}/mcp/rpc${query.size ? `?${query}` : ""}`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json", "x-api-key": config.foundationAdapterApiKey,
              [config.foundationAdapterIngressIdHeader]: config.foundationAdapterIngressId,
              "x-mcp-actor-id": actorId, "x-mcp-assertion-time": timestamp, "x-mcp-assertion-signature": signature,
              ...(protocolVersion === null ? {} : { "mcp-protocol-version": protocolVersion }), ...delegatedHeaders
            },
            body: JSON.stringify(req.body), redirect: "error", signal: AbortSignal.timeout(10_000)
          }
        );
      } catch (cause) {
        throw new HttpError(502, "foundation_unavailable", `Foundation MCP unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
      if (upstream.status === 202) {
        if (!message.success || message.data.id !== undefined || !message.data.method.startsWith("notifications/")) {
          throw new HttpError(502, "invalid_foundation_response", "Unexpected MCP notification acknowledgement");
        }
        res.status(202).end();
        return;
      }
      let body: unknown;
      try {
        body = await upstream.json();
      } catch {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned invalid MCP JSON");
      }
      if (upstream.ok) {
        if (upstream.status !== 200 || !message.success || message.data.id === undefined) {
          throw new HttpError(502, "invalid_foundation_response", "Unexpected MCP protocol response");
        }
        body = validateRpcResponse(body, message.data, actorId, filter.data);
      }
      if (upstream.status === 429 && upstream.headers.has("retry-after")) {
        res.set("Retry-After", upstream.headers.get("retry-after") ?? "");
      }
      res.status(upstream.status).json(body);
    } catch (error) {
      next(error);
    }
  });
  router.post("/invoke", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const { actorId, secret } = verifiedActor(config, res.locals.verifiedActorId);
      const parsed = requestSchema.safeParse(req.body);
      if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid MCP invocation");
      const delegatedHeaders = navigatorHeaders(config, actorId, parsed.data);
      const serialized = JSON.stringify(parsed.data);
      const timestamp = String(Date.now());
      const bodyHash = createHash("sha256").update(serialized).digest("hex");
      const signature = createHmac("sha256", secret)
        .update(JSON.stringify(["foundation-mcp-invoke-v1", timestamp, actorId, bodyHash]))
        .digest("hex");
      let upstream: Response;
      try {
        upstream = await fetch(
          `${config.foundationAdapterBaseUrl.replace(/\/+$/, "")}${config.foundationAdapterBackendBasePath.replace(/\/+$/, "")}/mcp/v2/invoke`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": config.foundationAdapterApiKey,
              [config.foundationAdapterIngressIdHeader]: config.foundationAdapterIngressId,
              "x-mcp-actor-id": actorId,
              "x-mcp-assertion-time": timestamp,
              "x-mcp-assertion-signature": signature,
              ...delegatedHeaders
            },
            body: serialized,
            redirect: "error",
            signal: AbortSignal.timeout(10_000)
          }
        );
      } catch (error) {
        throw new HttpError(502, "foundation_unavailable", `Foundation MCP unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
      let body: unknown;
      try {
        body = await upstream.json();
      } catch {
        throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid MCP response");
      }
      if (upstream.ok) {
        const result = z.object({ functionName: z.string(), result: z.unknown() }).safeParse(body);
        if (upstream.status !== 200 || !result.success || result.data.functionName !== parsed.data.functionName ||
            !Object.prototype.hasOwnProperty.call(result.data, "result")) {
          throw new HttpError(502, "invalid_foundation_response", "Foundation returned an invalid MCP response");
        }
        res.status(200).json({ functionName: result.data.functionName, result: validateResult(parsed.data, actorId, result.data.result) });
        return;
      }
      res.status(upstream.status).json(body);
    } catch (error) {
      next(error);
    }
  });
  return router;
}
