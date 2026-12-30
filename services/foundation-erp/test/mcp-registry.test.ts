import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { z } from "zod";
import { mcpCatalog } from "../src/api/mcp/catalog";
import { mcpRegistry } from "../src/api/mcp/mcp.routes";
import { dispatchMcpV2, isReviewedMcpV2Tool, listReviewedMcpV2Tools } from "../src/api/mcp/mcpV2.routes";
import { buildRegistry, inferKind, validateHandlerCoverage } from "../src/api/mcp/registry";
import { loadConfig } from "../src/config/env";

test("registry exposes every catalog function with a handler each", () => {
  const registered = new Set(mcpRegistry.list().map((tool) => tool.name));
  const missing = mcpCatalog.map((fn) => fn.name).filter((name) => !registered.has(name));
  assert.deepEqual(missing, []);
  for (const tool of mcpRegistry.list()) {
    assert.equal(typeof tool.handler, "function", `${tool.name} has no handler`);
  }
});

test("catalog handler coverage rejects missing and unlisted handlers", () => {
  const definitions = [{ name: "example" }];
  assert.doesNotThrow(() => validateHandlerCoverage(definitions, { example: () => null }));
  assert.throws(() => validateHandlerCoverage(definitions, {}), /missing \[example\]/);
  assert.throws(() => validateHandlerCoverage(definitions, { example: () => null, extra: () => null }), /unlisted \[extra\]/);
});

test("every write tool exposes validated inputs and an output contract", () => {
  const writes = mcpRegistry.list({ kind: "write" });
  assert.ok(writes.length > 50);
  for (const tool of writes) {
    assert.ok(tool.zodSchema, `${tool.name} has no zod input schema`);
    assert.equal(tool.inputSchema?.type, "object", `${tool.name} has no JSON input schema`);
    assert.ok(tool.outputSchema, `${tool.name} has no output schema`);
    assert.ok(tool.zodSchema?.safeParse({}).success || (tool.inputSchema?.required?.length ?? 0) > 0, `${tool.name} has an empty contract`);
  }
  assert.ok(mcpRegistry.get("p2p_submit_requisition")?.stateGuard);
  assert.equal(mcpRegistry.get("p2p_create_requisition")?.stateGuard, undefined);

  const createContract = mcpRegistry.get("o2c_create_contract");
  assert.equal(createContract?.zodSchema?.safeParse({
    customerId: "CUS-1",
    name: "Services",
    version: { contractValue: 100, currencyCode: "USD", effectiveFrom: "2026-01-01" }
  }).success, true);
  assert.equal(createContract?.zodSchema?.safeParse({
    customerId: "CUS-1",
    name: "Services",
    version: { contractValue: -1, currencyCode: "usd", effectiveFrom: "invalid" }
  }).success, false);
  assert.equal(mcpRegistry.get("p2p_add_requisition_line")?.zodSchema?.safeParse({
    requisitionId: "REQ-1", description: "Line", quantity: 1, unitPrice: -1
  }).success, false);
  assert.equal(
    mcpRegistry.get("o2c_create_quote")?.inputSchema?.properties?.projectId?.["x-lookup"],
    "query/proj_project"
  );
});

test("every hypermedia mcpFunction link resolves to a registered tool", () => {
  const dir = path.join(__dirname, "../src/api/hypermedia");
  const referenced = new Set<string>();
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    for (const match of fs.readFileSync(path.join(dir, file), "utf8").matchAll(/mcpFunction:\s*"([^"]+)"/g)) {
      referenced.add(match[1]);
    }
  }
  const missing = [...referenced].filter((name) => !mcpRegistry.get(name));
  assert.deepEqual(missing, []);
});

test("kind is inferred from the action and can be filtered", () => {
  assert.equal(inferKind("list"), "read");
  assert.equal(inferKind("get"), "read");
  assert.equal(inferKind("approve"), "write");
  assert.equal(mcpRegistry.get("proj_list_projects")?.kind, "read");
  assert.equal(mcpRegistry.get("p2p_approve_requisition")?.kind, "write");
  assert.ok(mcpRegistry.list({ kind: "read" }).every((tool) => tool.kind === "read"));
  assert.ok(mcpRegistry.list({ domain: "h2r" }).every((tool) => tool.domain === "h2r"));
});

test("describe() omits server-side internals", () => {
  for (const entry of mcpRegistry.describe()) {
    assert.equal("handler" in entry, false);
    assert.equal("zodSchema" in entry, false);
    assert.equal("stateGuard" in entry, false);
  }
});

test("MCP v2 discovery and dispatch share a fail-closed reviewed catalog", async () => {
  const reviewed = listReviewedMcpV2Tools(mcpRegistry);
  assert.deepEqual(reviewed.map((tool) => tool.name).sort(), [
    "erp_get_approval", "erp_get_approval_status",
    "erp_get_my_work", "erp_get_next_steps", "h2r_activate_assignment",
    "h2r_find_assignment", "h2r_find_authority_rule", "h2r_find_contractor_accrual", "h2r_find_credential", "h2r_find_employee", "h2r_find_employee_availability", "h2r_find_employee_cost_rate", "h2r_find_employee_skill", "h2r_find_labor_rate_card", "h2r_find_position", "h2r_find_timesheet", "h2r_find_timesheet_import_batch", "h2r_find_timesheet_line", "h2r_find_vendor_rate", "inv_find_bin", "inv_find_organization", "inv_find_sku",
    "o2c_find_contract", "o2c_find_contract_version", "o2c_find_customer", "o2c_find_invoice", "o2c_find_invoice_line", "o2c_find_payment", "o2c_find_quote", "o2c_find_quote_line", "o2c_find_sales_order", "o2c_find_sales_order_line", "o2c_find_shipment", "p2p_find_ap_payment", "p2p_find_goods_receipt", "p2p_find_purchase_order", "p2p_find_purchase_order_line", "p2p_find_requisition", "p2p_find_requisition_line", "p2p_find_supplier", "p2p_find_supplier_invoice", "p2p_find_supplier_invoice_timesheet_accrual", "proj_find_project", "proj_find_wbs_element", "r2r_find_account_segment_value", "r2r_find_coa_combination_rule", "r2r_find_coa_combination_rule_condition", "r2r_find_coa_segment_definition", "r2r_find_legal_entity"
  ].concat("p2p_get_requisition", "p2p_list_requisition_lines", "p2p_submit_requisition", "p2p_create_requisition", "p2p_add_requisition_line", "p2p_update_requisition_line", "p2p_remove_requisition_line", "p2p_convert_requisition_to_po", "p2p_approve_po", "p2p_send_po", "p2p_create_goods_receipt", "p2p_goods_receipt_receive", "p2p_goods_receipt_accept", "p2p_create_supplier_invoice", "p2p_validate_invoice").sort());
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "assignment" })
    .map((tool) => tool.name).sort(), ["h2r_activate_assignment", "h2r_find_assignment"].sort());
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "employee_skill" })
    .map((tool) => tool.name), ["h2r_find_employee_skill"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "employee_availability" })
    .map((tool) => tool.name), ["h2r_find_employee_availability"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "employee_cost_rate" })
    .map((tool) => tool.name), ["h2r_find_employee_cost_rate"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "labor_rate_card" })
    .map((tool) => tool.name), ["h2r_find_labor_rate_card"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "timesheet" })
    .map((tool) => tool.name), ["h2r_find_timesheet"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "timesheet_import_batch" })
    .map((tool) => tool.name), ["h2r_find_timesheet_import_batch"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "vendor_rate" })
    .map((tool) => tool.name), ["h2r_find_vendor_rate"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "contractor_accrual" })
    .map((tool) => tool.name), ["h2r_find_contractor_accrual"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "timesheet_line" })
    .map((tool) => tool.name), ["h2r_find_timesheet_line"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "credential" })
    .map((tool) => tool.name), ["h2r_find_credential"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "h2r", entity: "authority_rule" })
    .map((tool) => tool.name), ["h2r_find_authority_rule"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "p2p" }).map((tool) => tool.name).sort(),
    ["p2p_find_ap_payment", "p2p_find_goods_receipt", "p2p_find_purchase_order", "p2p_find_purchase_order_line", "p2p_find_requisition", "p2p_find_requisition_line", "p2p_find_supplier", "p2p_find_supplier_invoice", "p2p_find_supplier_invoice_timesheet_accrual", "p2p_get_requisition", "p2p_list_requisition_lines", "p2p_submit_requisition", "p2p_create_requisition", "p2p_add_requisition_line", "p2p_update_requisition_line", "p2p_remove_requisition_line", "p2p_convert_requisition_to_po", "p2p_approve_po", "p2p_send_po", "p2p_create_goods_receipt", "p2p_goods_receipt_receive", "p2p_goods_receipt_accept", "p2p_create_supplier_invoice", "p2p_validate_invoice"].sort());
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c" }).map((tool) => tool.name).sort(),
    ["o2c_find_contract", "o2c_find_contract_version", "o2c_find_customer", "o2c_find_invoice", "o2c_find_invoice_line", "o2c_find_payment", "o2c_find_quote", "o2c_find_quote_line", "o2c_find_sales_order", "o2c_find_sales_order_line", "o2c_find_shipment"].sort());
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "contract" })
    .map((tool) => tool.name), ["o2c_find_contract"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "contract_version" })
    .map((tool) => tool.name), ["o2c_find_contract_version"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "quote" })
    .map((tool) => tool.name), ["o2c_find_quote"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "quote_line" })
    .map((tool) => tool.name), ["o2c_find_quote_line"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "sales_order" })
    .map((tool) => tool.name), ["o2c_find_sales_order"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "sales_order_line" })
    .map((tool) => tool.name), ["o2c_find_sales_order_line"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "invoice" })
    .map((tool) => tool.name), ["o2c_find_invoice"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "invoice_line" })
    .map((tool) => tool.name), ["o2c_find_invoice_line"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "payment" })
    .map((tool) => tool.name), ["o2c_find_payment"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "o2c", entity: "shipment" })
    .map((tool) => tool.name), ["o2c_find_shipment"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "r2r" }).map((tool) => tool.name).sort(),
    ["r2r_find_account_segment_value", "r2r_find_coa_combination_rule", "r2r_find_coa_combination_rule_condition", "r2r_find_coa_segment_definition", "r2r_find_legal_entity"].sort());
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "r2r", entity: "account_segment_value" })
    .map((tool) => tool.name), ["r2r_find_account_segment_value"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "r2r", entity: "coa_combination_rule" })
    .map((tool) => tool.name), ["r2r_find_coa_combination_rule"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "r2r", entity: "coa_combination_rule_condition" })
    .map((tool) => tool.name), ["r2r_find_coa_combination_rule_condition"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "r2r", entity: "coa_segment_definition" })
    .map((tool) => tool.name), ["r2r_find_coa_segment_definition"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "inv", entity: "sku" }).map((tool) => tool.name), ["inv_find_sku"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "inv", entity: "organization" })
    .map((tool) => tool.name), ["inv_find_organization"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "inv", entity: "bin" }).map((tool) => tool.name), ["inv_find_bin"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "proj", entity: "project" })
    .map((tool) => tool.name), ["proj_find_project"]);
  assert.deepEqual(listReviewedMcpV2Tools(mcpRegistry, { domain: "proj", entity: "wbs_element" })
    .map((tool) => tool.name), ["proj_find_wbs_element"]);

  const assignment = mcpRegistry.get("h2r_activate_assignment");
  assert.ok(assignment);
  assert.equal(isReviewedMcpV2Tool({ ...assignment, kind: "read" }), false);
  assert.equal(isReviewedMcpV2Tool({ ...assignment, domain: "p2p" }), false);
  assert.equal(isReviewedMcpV2Tool({ ...assignment, entity: "Employee" }), false);
  assert.equal(isReviewedMcpV2Tool({ ...assignment, action: "get" }), false);
  assert.equal(isReviewedMcpV2Tool({ ...assignment, name: "unreviewed_tool" }), false);

  const registry = buildRegistry([{ ...assignment, domain: "p2p" }]);
  assert.deepEqual(listReviewedMcpV2Tools(registry), []);
  await assert.rejects(dispatchMcpV2({
    config: loadConfig(), registry,
    invoke: async () => { throw new Error("Unreviewed handler must not run"); }
  }, "EMP-1", {
    functionName: assignment.name, input: { assignmentId: "ASSIGNMENT-1" }, dryRun: true
  }, {}), { code: "mcp_tool_not_ready" });
});

test("zod schemas become JSON Schema and duplicate names are rejected", () => {
  const registry = buildRegistry([
    {
      name: "demo_get_thing",
      domain: "h2r",
      description: "demo",
      action: "get",
      zodSchema: z.object({ id: z.string().min(1), limit: z.number().optional() }),
      handler: (input) => input
    }
  ]);
  const tool = registry.get("demo_get_thing");
  assert.equal(tool?.inputSchema?.type, "object");
  assert.deepEqual(tool?.inputSchema?.required, ["id"]);
  assert.equal(tool?.zodSchema?.safeParse({}).success, false);
  assert.throws(() => registry.register({ name: "demo_get_thing", domain: "h2r", description: "dup", handler: () => null }));
  assert.throws(() => registry.register({ name: "no_handler", domain: "h2r", description: "x" }));
});
