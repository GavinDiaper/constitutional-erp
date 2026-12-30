import { Router } from "express";
import { z } from "zod";
import { HttpError } from "../../utils/errors";
import { authenticateMcpActor, dispatchMcpV2, listReviewedMcpV2Tools, type McpV2Dependencies } from "./mcpV2.routes";
import { requisitionAddLineInputSchema } from "./requisitionAddLine";
import { requisitionUpdateLineInputSchema, requisitionRemoveLineInputSchema } from "./requisitionLineMutation";
import { goodsReceiptCreateInputSchema } from "./goodsReceiptCreate";
import { goodsReceiptReceiveInputSchema, goodsReceiptAcceptInputSchema } from "./goodsReceiptMutation";
import { supplierInvoiceCreateInputSchema } from "./supplierInvoiceCreate";
import { supplierInvoiceValidateInputSchema } from "./supplierInvoiceValidate";

const version = "2025-06-18";
const messageSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number().int()]).optional(),
  method: z.string().min(1),
  params: z.record(z.unknown()).optional()
}).strict();
const initializeSchema = z.object({
  protocolVersion: z.string().min(1),
  capabilities: z.record(z.unknown()),
  clientInfo: z.object({ name: z.string().min(1), version: z.string().min(1) }).passthrough()
}).passthrough();
const callSchema = z.object({
  name: z.string().min(1), arguments: z.record(z.unknown()).default({})
}).passthrough();
const activationSchema = z.object({
  assignmentId: z.string().min(1), dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const requisitionSubmissionSchema = z.object({
  requisitionId: z.string().min(1), dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const requisitionConvertSchema = z.object({
  requisitionId: z.string().min(1), supplierId: z.string().min(1),
  legalEntityId: z.string().min(1).optional(), dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const poApproveSchema = z.object({
  poId: z.string().min(1), dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const poSendSchema = z.object({
  poId: z.string().min(1),
  expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const goodsReceiptCreateSchema = goodsReceiptCreateInputSchema.extend({
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const goodsReceiptReceiveSchema = goodsReceiptReceiveInputSchema.extend({
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const goodsReceiptAcceptSchema = goodsReceiptAcceptInputSchema.extend({
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const supplierInvoiceCreateSchema = supplierInvoiceCreateInputSchema.extend({
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const supplierInvoiceValidateSchema = supplierInvoiceValidateInputSchema.extend({
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const requisitionCreationSchema = z.object({
  department: z.string().min(1), currencyCode: z.string().regex(/^[A-Z]{3}$/),
  neededByDate: z.string().date(), legalEntityId: z.string().min(1),
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const requisitionAddLineSchema = requisitionAddLineInputSchema.extend({
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const requisitionUpdateLineSchema = requisitionUpdateLineInputSchema.extend({
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const requisitionRemoveLineSchema = requisitionRemoveLineInputSchema.extend({
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).refine((value) => value.trim().length > 0).optional()
}).strict().refine((value) => value.dryRun === true || value.idempotencyKey !== undefined);
const filterSchema = z.object({
  domain: z.string().min(1).max(30).optional(),
  entity: z.string().min(1).max(100).optional()
}).strict();

export function createMcpRpcRouter(input: McpV2Dependencies) {
  const router = Router();
  const limits = new Map<string, { started: number; count: number }>();
  const error = (id: string | number | null, code: number, message: string) =>
    ({ jsonrpc: "2.0", id, error: { code, message } });

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.header("origin") !== undefined) {
      res.status(403).json({ error: "Origin is not allowed" });
      return;
    }
    next();
  });
  router.get("/", (_req, res) => {
    res.set("Allow", "POST").sendStatus(405);
  });
  router.post("/", async (req, res, next) => {
    try {
      if (!req.is("application/json")) {
        res.status(415).json(error(null, -32600, "Content-Type must be application/json"));
        return;
      }
      const filter = filterSchema.safeParse(req.query);
      if (!filter.success) {
        res.status(400).json(error(null, -32600, "Invalid query filter"));
        return;
      }
      const protocolVersion = req.header("mcp-protocol-version") ?? null;
      const actorId = authenticateMcpActor(input.config, req, "foundation-mcp-rpc-v1", {
        message: req.body, domain: filter.data.domain ?? null, entity: filter.data.entity ?? null, protocolVersion
      });
      const message = messageSchema.safeParse(req.body);
      if (!message.success) {
        res.status(400).json(error(null, -32600, "Invalid JSON-RPC message"));
        return;
      }
      const { id, method, params } = message.data;
      if ((protocolVersion !== null && protocolVersion !== version) ||
          (method !== "initialize" && protocolVersion !== version)) {
        res.status(400).json(error(id ?? null, -32600, "Unsupported MCP protocol version"));
        return;
      }
      if (id === undefined) {
        if (!method.startsWith("notifications/")) {
          res.status(400).json(error(null, -32600, "Invalid notification"));
          return;
        }
        res.status(202).end();
        return;
      }
      if (method.startsWith("notifications/")) {
        res.status(400).json(error(id, -32600, "Notifications cannot have an id"));
        return;
      }
      if (method === "initialize") {
        if (!initializeSchema.safeParse(params).success) {
          res.json(error(id, -32602, "Invalid initialize parameters"));
          return;
        }
        res.json({ jsonrpc: "2.0", id, result: {
          protocolVersion: version, capabilities: { tools: {} },
          serverInfo: { name: "constitutional-erp", version: "2.0.0" }
        } });
        return;
      }
      if (method === "ping") {
        res.json({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (method === "tools/list") {
        if (params && params.cursor !== undefined) {
          res.json(error(id, -32602, "Invalid cursor"));
          return;
        }
        const tools = listReviewedMcpV2Tools(input.registry, filter.data).map((tool) => {
          if (!tool.inputSchema) throw new HttpError(503, "mcp_tool_not_ready", "Tool schema is unavailable");
          const inputSchema = tool.name === "h2r_activate_assignment" ? {
            type: "object",
            properties: {
              assignmentId: { type: "string", minLength: 1 },
              dryRun: { type: "boolean", description: "Preview policy without creating a proposal." },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["assignmentId"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_create_requisition" ? {
            type: "object",
            properties: {
              department: { type: "string", minLength: 1 }, currencyCode: { type: "string", pattern: "^[A-Z]{3}$" },
              neededByDate: { type: "string", format: "date" }, legalEntityId: { type: "string", minLength: 1 },
              dryRun: { type: "boolean" }, idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["department", "currencyCode", "neededByDate", "legalEntityId"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_add_requisition_line" ? {
            type: "object",
            properties: {
              requisitionId: { type: "string", minLength: 1 }, expectedVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              description: { type: "string", minLength: 1 }, quantity: { type: "number", exclusiveMinimum: 0 },
              unitPrice: { type: "number", minimum: 0 }, dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["requisitionId", "expectedVersion", "description", "quantity", "unitPrice"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_update_requisition_line" ? {
            type: "object",
            properties: {
              requisitionId: { type: "string", minLength: 1 }, requisitionLineId: { type: "string", minLength: 1 },
              expectedVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              description: { type: "string", minLength: 1 }, quantity: { type: "number", exclusiveMinimum: 0 },
              unitPrice: { type: "number", minimum: 0 }, dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["requisitionId", "requisitionLineId", "expectedVersion", "description", "quantity", "unitPrice"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_remove_requisition_line" ? {
            type: "object",
            properties: {
              requisitionId: { type: "string", minLength: 1 }, requisitionLineId: { type: "string", minLength: 1 },
              expectedVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              dryRun: { type: "boolean" }, idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["requisitionId", "requisitionLineId", "expectedVersion"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_submit_requisition" ? {
            type: "object",
            properties: {
              requisitionId: { type: "string", minLength: 1 },
              dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["requisitionId"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_convert_requisition_to_po" ? {
            type: "object",
            properties: {
              requisitionId: { type: "string", minLength: 1 }, supplierId: { type: "string", minLength: 1 },
              legalEntityId: { type: "string", minLength: 1 },
              dryRun: { type: "boolean" }, idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["requisitionId", "supplierId"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_approve_po" ? {
            type: "object",
            properties: {
              poId: { type: "string", minLength: 1 },
              dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["poId"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_send_po" ? {
            type: "object",
            properties: {
              poId: { type: "string", minLength: 1 },
              expectedVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["poId", "expectedVersion"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_create_goods_receipt" ? {
            type: "object",
            properties: {
              poId: { type: "string", minLength: 1 },
              expectedPoVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["poId", "expectedPoVersion"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_goods_receipt_receive" ? {
            type: "object",
            properties: {
              receiptId: { type: "string", minLength: 1 },
              expectedReceiptVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              expectedPoVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["receiptId", "expectedReceiptVersion", "expectedPoVersion"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_goods_receipt_accept" ? {
            type: "object",
            properties: {
              receiptId: { type: "string", minLength: 1 },
              expectedReceiptVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              expectedPoVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              isPartial: { type: "boolean" },
              dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["receiptId", "expectedReceiptVersion", "expectedPoVersion", "isPartial"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_create_supplier_invoice" ? {
            type: "object",
            properties: {
              receiptId: { type: "string", minLength: 1 },
              expectedReceiptVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              expectedPoVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              invoiceDate: { type: "string", format: "date" },
              dueDate: { type: "string", format: "date" },
              currencyCode: { type: "string", pattern: "^[A-Z]{3}$" },
              dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["receiptId", "expectedReceiptVersion", "expectedPoVersion"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_validate_invoice" ? {
            type: "object",
            properties: {
              supplierInvoiceId: { type: "string", minLength: 1 },
              expectedVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
              dryRun: { type: "boolean" },
              idempotencyKey: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }
            },
            required: ["supplierInvoiceId", "expectedVersion"],
            anyOf: [{ properties: { dryRun: { const: true } }, required: ["dryRun"] }, { required: ["idempotencyKey"] }],
            additionalProperties: false
          } : tool.name === "p2p_get_requisition" ? {
            type: "object",
            properties: { id: { type: "string", minLength: 1, description: "Requisition ID" } },
            required: ["id"],
            additionalProperties: false
          } : tool.name === "p2p_list_requisition_lines" ? {
            type: "object",
            properties: {
              requisitionId: { type: "string", minLength: 1 },
              limit: { type: "integer", minimum: 1, maximum: 100 },
              cursor: { type: "string", minLength: 1, maxLength: 200 }
            },
            required: ["requisitionId"],
            additionalProperties: false
          } : tool.inputSchema;
          const description = tool.name === "p2p_update_requisition_line"
            ? "Update an untaxed line on a verified requester's Draft requisition with an exact version."
            : tool.name === "p2p_remove_requisition_line"
            ? "Remove an untaxed line from a verified requester's Draft requisition with an exact version."
            : tool.name === "p2p_add_requisition_line"
            ? "Add an untaxed line to a verified requester's Draft requisition when policy allows, or preview with dryRun. Approval-required additions are not enabled."
            : tool.name === "p2p_create_requisition"
            ? "Create an authenticated requester's Draft requisition when policy allows, or preview with dryRun. Approval-required creation is not yet enabled."
            : tool.name === "p2p_submit_requisition"
            ? "Preview requisition submission or create an approval proposal. Use dryRun: true for preview or idempotencyKey for a proposal."
            : tool.name === "p2p_convert_requisition_to_po"
            ? "Preview or propose conversion of an Approved requisition into a Draft purchase order."
            : tool.name === "p2p_approve_po"
            ? "Preview or propose approval of a Draft purchase order."
            : tool.name === "p2p_send_po"
            ? "Send an Approved purchase order with an exact version, or preview the policy."
            : tool.name === "p2p_create_goods_receipt"
            ? "Create a Draft goods receipt from a Sent or PartiallyReceived PO."
            : tool.name === "p2p_goods_receipt_receive"
            ? "Mark a Draft goods receipt as Received."
            : tool.name === "p2p_goods_receipt_accept"
            ? "Accept a Received goods receipt and update the PO receipt state."
            : tool.name === "p2p_create_supplier_invoice"
            ? "Create a Draft supplier invoice from an Accepted goods receipt using server-derived PO totals."
            : tool.name === "p2p_validate_invoice"
            ? "Validate a Draft supplier invoice using exact server-derived invoice, PO and receipt context."
            : tool.name === "p2p_get_requisition"
            ? "Get a requisition's state, total, currency, needed-by date and version. Requester and line details are excluded."
            : tool.name === "p2p_list_requisition_lines"
            ? "List a requisition's lines, quantities, prices and tax details. Returns up to 100 lines with a cursor."
            : tool.name === "p2p_find_supplier"
            ? "Find suppliers by name or ID. Returns minimal candidates; ambiguous matches are never resolved automatically."
            : tool.name === "p2p_find_requisition"
            ? "Find P2P requisitions by requisition ID. Returns minimal candidates; requester, state and amounts are excluded."
            : tool.name === "p2p_find_purchase_order"
            ? "Find P2P purchase orders by PO ID. Returns minimal candidates; requisition, supplier, state and amount are excluded."
            : tool.name === "p2p_find_goods_receipt"
            ? "Find P2P goods receipts by receipt ID or state. Returns minimal candidates; PO, receive time and timestamps are excluded."
            : tool.name === "p2p_find_supplier_invoice"
            ? "Find P2P supplier invoices by invoice ID or state. Returns minimal candidates; PO, amounts and timestamps are excluded."
            : tool.name === "p2p_find_ap_payment"
            ? "Find P2P AP payments by payment ID or state. Returns minimal candidates; invoice, amount and execution timestamps are excluded."
            : tool.name === "p2p_find_requisition_line"
            ? "Find P2P requisition lines by line ID or description. Returns minimal candidates; requisition, quantity, prices and totals are excluded."
            : tool.name === "p2p_find_purchase_order_line"
            ? "Find P2P purchase-order lines by line ID or description. Returns minimal candidates; PO, quantity, prices and totals are excluded."
            : tool.name === "p2p_find_supplier_invoice_timesheet_accrual"
            ? "Find P2P supplier-invoice timesheet-accrual matches by invoice or accrual ID. Returns only accrual IDs; matched amounts are excluded."
            : tool.name === "h2r_find_assignment"
            ? "Find assignments by assignment, employee or position ID. Returns minimal candidates; state and dates are excluded."
            : tool.name === "h2r_find_employee_skill"
            ? "Find employee skills by skill name or ID. Returns minimal candidates; employee and proficiency details are excluded."
            : tool.name === "h2r_find_employee_availability"
            ? "Find employee availability by date or availability ID. Returns minimal candidates; employee and hours are excluded."
            : tool.name === "h2r_find_employee_cost_rate"
            ? "Find employee cost-rate records by ID or effective date. Returns minimal candidates; employee, organization, currency and hourly-rate details are excluded."
            : tool.name === "h2r_find_labor_rate_card"
            ? "Find labor rate cards by ID or card type. Returns minimal candidates; employee, organization, currency, compensation and approval details are excluded."
            : tool.name === "h2r_find_timesheet"
            ? "Find timesheets by ID or status. Returns minimal candidates; employee, period, hours, cost and approval details are excluded."
            : tool.name === "h2r_find_timesheet_import_batch"
            ? "Find timesheet import batches by ID or status. Returns minimal candidates; filenames, hashes, row data and importer details are excluded."
            : tool.name === "h2r_find_vendor_rate"
            ? "Find vendor rates by vendor name or rate ID. Returns minimal candidates; contractor, role, hourly rate, currency and effective dates are excluded."
            : tool.name === "h2r_find_contractor_accrual"
            ? "Find contractor accruals by accrual ID or status. Returns minimal candidates; timesheet, labor, contractor, supplier, project, currency, amount and journal links are excluded."
            : tool.name === "h2r_find_timesheet_line"
            ? "Find timesheet lines by line ID or work date. Returns minimal candidates; timesheet, project, task, cost, hours, rates and line descriptions are excluded."
            : tool.name === "h2r_find_credential"
            ? "Find credentials by credential ID, type or status. Returns minimal candidates; employee, issue/expiry dates and timestamps are excluded."
            : tool.name === "h2r_find_authority_rule"
            ? "Find authority rules by rule ID or domain. Returns minimal candidates; thresholds, required tiers and timestamps are excluded."
            : tool.name === "o2c_find_customer"
            ? "Find customers by name or ID. Returns minimal candidates; ambiguous matches are never resolved automatically."
            : tool.name === "o2c_find_contract"
            ? "Find O2C contracts by name, external reference or contract ID. Returns minimal candidates; customer, version, creator and timestamps are excluded."
            : tool.name === "o2c_find_contract_version"
            ? "Find O2C contract versions by version ID or number. Returns minimal candidates; contract, status, value, currency, dates, scope and approvals are excluded."
            : tool.name === "o2c_find_quote"
            ? "Find O2C quotes by quote ID or state. Returns minimal candidates; customer, currency, amount, version and timestamps are excluded."
            : tool.name === "o2c_find_quote_line"
            ? "Find O2C quote lines by line ID or SKU. Returns minimal candidates; quote parent, quantity, prices, totals and timestamps are excluded."
            : tool.name === "o2c_find_sales_order"
            ? "Find O2C sales orders by order ID or state. Returns minimal candidates; quote, customer, legal entity, project, contract, currency, amount, version and billing details are excluded."
            : tool.name === "o2c_find_sales_order_line"
            ? "Find O2C sales-order lines by line ID or SKU. Returns minimal candidates; order parent, quantities, prices, totals, tax, project, WBS and contract details are excluded."
            : tool.name === "o2c_find_invoice"
            ? "Find O2C invoices by invoice ID or state. Returns minimal candidates; order, amounts, version and timestamps are excluded."
            : tool.name === "o2c_find_invoice_line"
            ? "Find O2C invoice lines by line ID or SKU. Returns minimal candidates; invoice, order line, quantities, prices, tax and payable totals are excluded."
            : tool.name === "o2c_find_payment"
            ? "Find O2C payments by payment ID or state. Returns minimal candidates; invoice, amount, receive time, version and timestamps are excluded."
            : tool.name === "o2c_find_shipment"
            ? "Find O2C shipments by shipment ID, tracking number or state. Returns minimal candidates; order, ship date, carrier, version and timestamps are excluded."
            : tool.name === "r2r_find_account_segment_value"
            ? "Find R2R account segment values by value or segment-definition ID. Returns minimal candidates; account links and timestamps are excluded."
            : tool.name === "r2r_find_coa_combination_rule"
            ? "Find R2R COA combination rules by rule ID or name. Returns minimal candidates; description, active flag, conditions and timestamps are excluded."
            : tool.name === "r2r_find_coa_combination_rule_condition"
            ? "Find R2R COA combination-rule conditions by condition ID or expected value. Returns minimal candidates; rule and segment-definition links and timestamps are excluded."
            : tool.name === "r2r_find_coa_segment_definition"
            ? "Find R2R COA segment definitions by segment ID, code or name. Returns minimal candidates; sort order, required flag and timestamps are excluded."
            : tool.name === "r2r_find_legal_entity"
            ? "Find legal entities by name or ID. Returns minimal candidates; ambiguous matches are never resolved automatically."
            : tool.name === "inv_find_sku"
            ? "Find inventory SKUs by SKU code or ID. Returns minimal candidates; ambiguous matches are never resolved automatically."
            : tool.name === "inv_find_organization"
            ? "Find inventory organizations by name or ID. Returns minimal candidates; ambiguous matches are never resolved automatically."
            : tool.name === "inv_find_bin"
            ? "Find inventory bins by bin code or ID. Returns minimal candidates; ambiguous matches are never resolved automatically."
            : tool.name === "proj_find_project"
            ? "Find projects by name or ID. Returns minimal candidates; ambiguous matches are never resolved automatically."
            : tool.name === "proj_find_wbs_element"
            ? "Find project WBS elements by code, name or ID. Returns minimal candidates; ambiguous matches are never resolved automatically."
            : tool.description;
          return { name: tool.name, description, inputSchema };
        });
        res.json({ jsonrpc: "2.0", id, result: { tools } });
        return;
      }
      if (method !== "tools/call") {
        res.json(error(id, -32601, "Method not found"));
        return;
      }
      const call = callSchema.safeParse(params);
      if (!call.success) {
        res.json(error(id, -32602, "Invalid tool call"));
        return;
      }
      const tool = listReviewedMcpV2Tools(input.registry).find((candidate) => candidate.name === call.data.name);
      if (!tool) {
        res.json(error(id, -32602, "Unknown tool"));
        return;
      }
      let invocation: { functionName: string; input: Record<string, unknown>; dryRun?: boolean; idempotencyKey?: string };
      if (tool.name === "h2r_activate_assignment") {
        const activation = activationSchema.safeParse(call.data.arguments);
        if (!activation.success) {
          res.json(error(id, -32602, "Invalid assignment activation arguments"));
          return;
        }
        const { assignmentId, dryRun, idempotencyKey } = activation.data;
        invocation = { functionName: tool.name, input: { assignmentId }, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_add_requisition_line") {
        const addition = requisitionAddLineSchema.safeParse(call.data.arguments);
        if (!addition.success) {
          res.json(error(id, -32602, "Invalid requisition line arguments"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = addition.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_update_requisition_line") {
        const mutation = requisitionUpdateLineSchema.safeParse(call.data.arguments);
        if (!mutation.success) {
          res.json(error(id, -32602, "Invalid requisition line update arguments"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = mutation.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_remove_requisition_line") {
        const mutation = requisitionRemoveLineSchema.safeParse(call.data.arguments);
        if (!mutation.success) {
          res.json(error(id, -32602, "Invalid requisition line removal arguments"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = mutation.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_create_requisition") {
        const creation = requisitionCreationSchema.safeParse(call.data.arguments);
        if (!creation.success) {
          res.json(error(id, -32602, "Invalid requisition creation arguments"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = creation.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_submit_requisition") {
        const submission = requisitionSubmissionSchema.safeParse(call.data.arguments);
        if (!submission.success) {
          res.json(error(id, -32602, "Requisition submission requires a requisition ID and either dryRun: true or idempotencyKey"));
          return;
        }
        const { requisitionId, dryRun, idempotencyKey } = submission.data;
        invocation = { functionName: tool.name, input: { requisitionId }, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_convert_requisition_to_po") {
        const conversion = requisitionConvertSchema.safeParse(call.data.arguments);
        if (!conversion.success) {
          res.json(error(id, -32602, "Requisition conversion requires requisition and supplier IDs"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = conversion.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_approve_po") {
        const approval = poApproveSchema.safeParse(call.data.arguments);
        if (!approval.success) {
          res.json(error(id, -32602, "Purchase order approval requires a PO ID"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = approval.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_send_po") {
        const send = poSendSchema.safeParse(call.data.arguments);
        if (!send.success) {
          res.json(error(id, -32602, "PO send requires poId and expectedVersion"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = send.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_create_goods_receipt") {
        const creation = goodsReceiptCreateSchema.safeParse(call.data.arguments);
        if (!creation.success) {
          res.json(error(id, -32602, "Goods receipt creation requires poId and expectedPoVersion"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = creation.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_goods_receipt_receive") {
        const receive = goodsReceiptReceiveSchema.safeParse(call.data.arguments);
        if (!receive.success) {
          res.json(error(id, -32602, "Invalid goods receipt receive arguments"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = receive.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_goods_receipt_accept") {
        const accept = goodsReceiptAcceptSchema.safeParse(call.data.arguments);
        if (!accept.success) {
          res.json(error(id, -32602, "Invalid goods receipt accept arguments"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = accept.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_create_supplier_invoice") {
        const create = supplierInvoiceCreateSchema.safeParse(call.data.arguments);
        if (!create.success) {
          res.json(error(id, -32602, "Invalid supplier invoice creation arguments"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = create.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else if (tool.name === "p2p_validate_invoice") {
        const validate = supplierInvoiceValidateSchema.safeParse(call.data.arguments);
        if (!validate.success) {
          res.json(error(id, -32602, "Invalid supplier invoice validation arguments"));
          return;
        }
        const { dryRun, idempotencyKey, ...parameters } = validate.data;
        invocation = { functionName: tool.name, input: parameters, dryRun, idempotencyKey };
      } else {
        invocation = { functionName: tool.name, input: call.data.arguments };
      }
      const now = Date.now();
      const limit = limits.get(actorId);
      if (!limit || now - limit.started >= 60_000) {
        for (const [key, value] of limits) if (now - value.started >= 60_000) limits.delete(key);
        if (limits.size >= 10_000) throw new HttpError(503, "mcp_rate_limit_capacity", "MCP rate limiter is at capacity");
        limits.set(actorId, { started: now, count: 1 });
      } else {
        if (limit.count >= 60) {
          res.set("Retry-After", String(Math.ceil((limit.started + 60_000 - now) / 1000)));
          throw new HttpError(429, "mcp_rate_limited", "MCP tool invocation rate limit exceeded");
        }
        limit.count++;
      }
      try {
        const result = await dispatchMcpV2(input, actorId, invocation, {
          timestamp: req.header("x-mcp-navigator-assertion-time"),
          signature: req.header("x-mcp-navigator-assertion-signature")
        });
        const structured = z.record(z.unknown()).safeParse(result.result);
        if (!structured.success) throw new HttpError(500, "invalid_mcp_result", "Tool returned an invalid result");
        res.json({ jsonrpc: "2.0", id, result: {
          content: [{ type: "text", text: JSON.stringify(structured.data) }], structuredContent: structured.data
        } });
      } catch (cause) {
        if (!(cause instanceof HttpError)) throw cause;
        res.json({ jsonrpc: "2.0", id, result: {
          content: [{ type: "text", text: JSON.stringify({ code: cause.code, message: cause.message, status: cause.status }) }],
          isError: true
        } });
      }
    } catch (cause) {
      next(cause);
    }
  });
  return router;
}
