import { z } from "zod";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";
import { engineGet } from "./engineClients";
import { ReadModelEntry, getReadModelEntry, readModel, tableColumns } from "./readModel";
import type { McpToolDefinition } from "./registry";
import { myWorkTool } from "./myWork";
import { approvalReadTools } from "./approvalReads";
import { nextStepsTool } from "./nextSteps";

const MAX_LIMIT = 100;
const CHILD_ROW_LIMIT = 50;
const MAX_FIND_CANDIDATES = 200;

type Verb = "get" | "list" | "find" | "describe";

export function readToolNames(e: ReadModelEntry): Record<Verb, string | undefined> {
  return {
    get: e.primaryKey ? `${e.domain}_get_${e.entity}` : undefined,
    list: `${e.domain}_list_${e.plural}`,
    find: e.primaryKey ? `${e.domain}_find_${e.entity}` : undefined,
    describe: `${e.domain}_describe_${e.entity}`
  };
}

const quote = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;
const pascal = (value: string) => value.split("_").map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");

function visibleColumns(e: ReadModelEntry) {
  return tableColumns(e.table).filter((c) => !e.excludeColumns.includes(c.name));
}

function summaryColumns(e: ReadModelEntry, visible: string[]): string[] {
  const wanted = [
    ...(e.primaryKey && e.primaryKey !== "rowid" ? [e.primaryKey] : []),
    ...e.labelColumns,
    ...(e.stateColumn ? [e.stateColumn] : []),
    ...["created_at", "updated_at"]
  ];
  const picked = [...new Set(wanted)].filter((c) => visible.includes(c));
  return picked.length > 0 ? picked : visible.slice(0, 5);
}

function selectFields(e: ReadModelEntry, requested: string[] | undefined, fallback: "summary" | "all"): string[] {
  const visible = visibleColumns(e).map((c) => c.name);
  if (requested && requested.length > 0) {
    const unknown = requested.filter((f) => !visible.includes(f));
    if (unknown.length > 0) {
      throw new HttpError(400, "invalid_input", `Unknown field(s) ${unknown.join(", ")} on ${e.table}. Valid fields: ${visible.join(", ")}`);
    }
    return requested;
  }
  return fallback === "all" ? visible : summaryColumns(e, visible);
}

function pkColumn(e: ReadModelEntry): string {
  if (!e.primaryKey) {
    throw new HttpError(400, "invalid_input", `${e.table} has no primary key`);
  }
  return e.primaryKey === "rowid" ? "rowid" : quote(e.primaryKey);
}

function bindable(value: string | number | boolean): string | number {
  return typeof value === "boolean" ? (value ? 1 : 0) : value;
}

function pkValue(e: ReadModelEntry, id: string): string | number {
  return e.primaryKey === "rowid" && /^\d+$/.test(id) ? Number(id) : id;
}

interface ChildLink {
  table: string;
  entity: string;
  foreignKey: string;
  parentKey: string;
}

function childLinks(parent: ReadModelEntry): ChildLink[] {
  const links: ChildLink[] = [];
  for (const child of readModel) {
    if (!child.mcp || child.table === parent.table) continue;
    const fks = db.prepare(`PRAGMA foreign_key_list(${quote(child.table)})`).all() as Array<{ table: string; from: string; to: string | null }>;
    for (const fk of fks) {
      if (fk.table === parent.table) {
        links.push({ table: child.table, entity: child.entity, foreignKey: fk.from, parentKey: fk.to ?? parent.primaryKey ?? "" });
      }
    }
  }
  return links;
}

function listHandler(e: ReadModelEntry) {
  return (input: Record<string, any>) => {
    const visible = visibleColumns(e).map((c) => c.name);
    const fields = selectFields(e, input.fields, "summary");
    const where: string[] = [];
    const params: Array<string | number> = [];

    for (const [column, value] of Object.entries((input.filters ?? {}) as Record<string, string | number | boolean>)) {
      if (!visible.includes(column)) {
        throw new HttpError(400, "invalid_input", `Cannot filter ${e.table} by '${column}'. Valid columns: ${visible.join(", ")}`);
      }
      where.push(`${quote(column)} = ?`);
      params.push(bindable(value));
    }
    if (input.state !== undefined) {
      if (!e.stateColumn) {
        throw new HttpError(400, "invalid_input", `${e.table} has no state column; use filters instead`);
      }
      where.push(`${quote(e.stateColumn)} = ?`);
      params.push(input.state);
    }

    let orderBy: string;
    if (input.orderBy !== undefined) {
      if (!visible.includes(input.orderBy)) {
        throw new HttpError(400, "invalid_input", `Cannot order ${e.table} by '${input.orderBy}'`);
      }
      orderBy = `${quote(input.orderBy)} ${input.orderDir === "desc" ? "DESC" : "ASC"}`;
    } else if (visible.includes("created_at")) {
      orderBy = `${quote("created_at")} DESC`;
    } else {
      orderBy = e.primaryKey ? `${pkColumn(e)} ASC` : `${quote(visible[0])} ASC`;
    }

    const limit = input.limit ?? 25;
    const offset = input.offset ?? 0;
    const sql = `SELECT ${fields.map(quote).join(", ")} FROM ${quote(e.table)}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
    const rows = db.prepare(sql).all(...params, limit + 1, offset) as Array<Record<string, unknown>>;
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    return { table: e.table, rows: page, paging: { limit, offset, count: page.length, hasMore, nextOffset: hasMore ? offset + limit : null } };
  };
}

function getHandler(e: ReadModelEntry) {
  return (input: Record<string, any>) => {
    const fields = selectFields(e, input.fields, "all");
    const raw = db.prepare(`SELECT * FROM ${quote(e.table)} WHERE ${pkColumn(e)} = ?`).get(pkValue(e, input.id)) as Record<string, unknown> | undefined;
    if (!raw) {
      throw new HttpError(404, "not_found", `No ${e.entity} found for ${e.primaryKey}=${input.id}. Use ${readToolNames(e).find} to search by name.`);
    }
    const record = Object.fromEntries(fields.map((f) => [f, raw[f]]));

    const include = (input.include ?? []) as string[];
    if (include.length === 0) {
      return { table: e.table, record };
    }

    const links = childLinks(e);
    const unknown = include.filter((name) => !links.some((l) => l.table === name));
    if (unknown.length > 0) {
      throw new HttpError(400, "invalid_input", `Unknown child table(s) ${unknown.join(", ")}. Valid: ${links.map((l) => l.table).join(", ") || "none"}`);
    }
    const children: Record<string, unknown[]> = {};
    for (const link of links.filter((l) => include.includes(l.table))) {
      const child = getReadModelEntry(link.table)!;
      const cols = visibleColumns(child).map((c) => c.name);
      children[link.table] = db
        .prepare(`SELECT ${cols.map(quote).join(", ")} FROM ${quote(link.table)} WHERE ${quote(link.foreignKey)} = ? LIMIT ${CHILD_ROW_LIMIT}`)
        .all(raw[link.parentKey]);
    }
    return { table: e.table, record, children };
  };
}

function scoreCandidate(text: string, pk: string, label: string): number {
  const t = text.trim().toLowerCase();
  const l = label.toLowerCase();
  const tokens = t.split(/\s+/).filter(Boolean);
  if (l === t || pk.toLowerCase() === t) return 1;
  if (l.startsWith(t)) return 0.85;
  const words = l.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.every((tok) => words.includes(tok))) return 0.7;
  if (l.includes(t)) return 0.55;
  return 0.4;
}

function findHandler(e: ReadModelEntry) {
  return (input: Record<string, any>) => {
    const visible = visibleColumns(e).map((c) => c.name);
    const searchColumns = e.searchColumns.filter((c) => visible.includes(c));
    const tokens = String(input.text).trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || searchColumns.length === 0) {
      throw new HttpError(400, "invalid_input", "Provide non-empty search text");
    }

    const where = tokens.map(() => `(${searchColumns.map((c) => `CAST(${quote(c)} AS TEXT) LIKE ? ESCAPE '\\'`).join(" OR ")})`).join(" AND ");
    const params = tokens.flatMap((tok) => {
      const pattern = `%${tok.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      return searchColumns.map(() => pattern);
    });
    const fields = [...new Set([...summaryColumns(e, visible), ...e.labelColumns.filter((c) => visible.includes(c))])];
    const rows = db
      .prepare(`SELECT ${fields.map(quote).join(", ")} FROM ${quote(e.table)} WHERE ${where} LIMIT ${MAX_FIND_CANDIDATES + 1}`)
      .all(...params) as Array<Record<string, unknown>>;

    const pk = e.primaryKey && e.primaryKey !== "rowid" ? e.primaryKey : fields[0];
    const truncated = rows.length > MAX_FIND_CANDIDATES;
    const scored = rows.slice(0, MAX_FIND_CANDIDATES)
      .map((row) => {
        const label = e.labelColumns.map((c) => row[c]).filter((v) => v !== null && v !== undefined && v !== "").join(" ") || String(row[pk]);
        return {
          id: row[pk],
          label,
          state: e.stateColumn ? row[e.stateColumn] : undefined,
          score: scoreCandidate(input.text, String(row[pk]), label),
          summary: row
        };
      })
      .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));

    const ambiguous = scored.length > 1 || truncated;
    return {
      table: e.table,
      query: input.text,
      candidates: scored.slice(0, input.limit ?? 10),
      ambiguous,
      resolved: scored.length === 1 && !truncated ? scored[0].id : undefined
    };
  };
}

export function findBusinessPartnerForMcpV2(kind: "supplier" | "customer", input: { text: string; limit?: number }) {
  const domain = kind === "supplier" ? "p2p" : "o2c";
  const id = `${kind}_id`;
  const name = `${kind}_name`;
  const entry = getReadModelEntry(`${domain}_${kind}`);
  if (!entry || entry.domain !== domain || entry.entity !== kind || entry.primaryKey !== id) {
    throw new HttpError(503, "mcp_tool_not_ready", "Business partner lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: [name],
    searchColumns: [name, id],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "created_at", "updated_at"]
  })(input);
}

export function findContractForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_contract");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "contract" || entry.primaryKey !== "contract_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C contract lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["name"],
    searchColumns: ["name", "external_reference", "contract_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "customer_id", "current_version", "created_by",
      "created_at", "updated_at"]
  })(input);
}

export function findContractVersionForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_contract_version");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "contract_version" ||
      entry.primaryKey !== "contract_version_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C contract-version lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["version_number"],
    searchColumns: ["contract_version_id", "version_number"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "contract_id", "status", "contract_value",
      "currency_code", "effective_from", "effective_until", "sow_snapshot", "approved_by",
      "approved_at", "created_by", "created_at"]
  })(input);
}

export function findQuoteForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_quote");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "quote" || entry.primaryKey !== "quote_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C quote lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["state"],
    searchColumns: ["quote_id", "state"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "customer_id", "currency_code", "total_amount",
      "version", "project_id", "contract_id", "contract_version_id", "created_at", "updated_at"]
  })(input);
}

export function findQuoteLineForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_quote_line");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "quote_line" ||
      entry.primaryKey !== "quote_line_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C quote-line lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["sku"],
    searchColumns: ["quote_line_id", "sku"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "quote_id", "quantity", "unit_price",
      "line_total", "created_at"]
  })(input);
}

export function findSalesOrderForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_sales_order");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "sales_order" ||
      entry.primaryKey !== "order_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C sales-order lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["state"],
    searchColumns: ["order_id", "state"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "quote_id", "customer_id", "currency_code",
      "total_amount", "version", "legal_entity_id", "project_id", "wbs_id",
      "contract_version_id", "billing_state", "created_at", "updated_at"]
  })(input);
}

export function findSalesOrderLineForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_sales_order_line");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "sales_order_line" ||
      entry.primaryKey !== "order_line_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C sales-order-line lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["sku"],
    searchColumns: ["order_line_id", "sku"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "order_id", "quantity", "unit_price", "line_total",
      "tax_code_id", "tax_applicability", "tax_rate_percent", "tax_amount", "project_id",
      "wbs_id", "contract_version_id", "wbs_element_id", "created_at"]
  })(input);
}

export function findInvoiceForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_invoice");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "invoice" ||
      entry.primaryKey !== "invoice_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C invoice lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["state"],
    searchColumns: ["invoice_id", "state"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "order_id", "amount_due", "amount_paid",
      "version", "order_amount", "tax_amount", "total_payable", "project_milestone_id",
      "created_at", "updated_at"]
  })(input);
}

export function findInvoiceLineForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_invoice_line");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "invoice_line" ||
      entry.primaryKey !== "invoice_line_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C invoice-line lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["sku"],
    searchColumns: ["invoice_line_id", "sku"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "invoice_id", "order_line_id", "quantity",
      "unit_price", "line_total", "tax_code_id", "tax_applicability", "tax_rate_percent",
      "tax_amount", "line_payable", "created_at"]
  })(input);
}

export function findPaymentForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_payment");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "payment" ||
      entry.primaryKey !== "payment_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C payment lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["state"],
    searchColumns: ["payment_id", "state"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "invoice_id", "amount", "received_at",
      "version", "created_at", "updated_at"]
  })(input);
}

export function findShipmentForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("o2c_shipment");
  if (!entry || entry.domain !== "o2c" || entry.entity !== "shipment" ||
      entry.primaryKey !== "shipment_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "O2C shipment lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["tracking_number"],
    searchColumns: ["shipment_id", "tracking_number", "state"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "order_id", "ship_date", "carrier",
      "version", "created_at", "updated_at"]
  })(input);
}

export function findAccountSegmentValueForMcpV2(input: { text: string; limit?: number }) {
  const text = input.text.trim();
  if (!text) throw new HttpError(400, "invalid_input", "Provide non-empty search text");
  const tokens = text.split(/\s+/).filter(Boolean);
  const searchColumns = ["segment_value", "segment_definition_id"];
  const where = tokens.map(() =>
    `(${searchColumns.map((column) => `CAST(${quote(column)} AS TEXT) LIKE ? ESCAPE '\\'`).join(" OR ")})`
  ).join(" AND ");
  const params = tokens.flatMap((token) => {
    const pattern = `%${token.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
    return searchColumns.map(() => pattern);
  });
  const rows = db.prepare(
    `SELECT segment_value, segment_definition_id
     FROM r2r_account_segment_value
     WHERE ${where}
     LIMIT ${MAX_FIND_CANDIDATES + 1}`
  ).all(...params) as Array<{ segment_value: string; segment_definition_id: string }>;
  const truncated = rows.length > MAX_FIND_CANDIDATES;
  const scored = rows.slice(0, MAX_FIND_CANDIDATES).map((row) => ({
    id: row.segment_value,
    label: row.segment_value,
    score: row.segment_value.toLowerCase() === text.toLowerCase() ? 1
      : row.segment_definition_id.toLowerCase() === text.toLowerCase() ? 0.85
      : 0.4
  })).sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const limit = input.limit ?? 10;
  const candidates = scored.slice(0, limit);
  const ambiguous = scored.length > 1 || truncated;
  return {
    table: "r2r_account_segment_value",
    query: input.text,
    candidates,
    ambiguous,
    resolved: scored.length === 1 && !truncated ? scored[0].id : undefined
  };
}

export function findCoaCombinationRuleForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("r2r_coa_combination_rule");
  if (!entry || entry.domain !== "r2r" || entry.entity !== "coa_combination_rule" ||
      entry.primaryKey !== "rule_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "R2R COA combination-rule lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["name"],
    searchColumns: ["rule_id", "name"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "description", "is_active", "created_at", "updated_at"]
  })(input);
}

export function findCoaCombinationRuleConditionForMcpV2(input: { text: string; limit?: number }) {
  const text = input.text.trim();
  if (!text) throw new HttpError(400, "invalid_input", "Provide non-empty search text");
  const tokens = text.split(/\s+/).filter(Boolean);
  const searchColumns = ["condition_id", "expected_value"];
  const where = tokens.map(() =>
    `(${searchColumns.map((column) => `CAST(${quote(column)} AS TEXT) LIKE ? ESCAPE '\\'`).join(" OR ")})`
  ).join(" AND ");
  const params = tokens.flatMap((token) => {
    const pattern = `%${token.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
    return searchColumns.map(() => pattern);
  });
  const rows = db.prepare(
    `SELECT condition_id, expected_value
     FROM r2r_coa_combination_rule_condition
     WHERE ${where}
     LIMIT ${MAX_FIND_CANDIDATES + 1}`
  ).all(...params) as Array<{ condition_id: string; expected_value: string }>;
  const truncated = rows.length > MAX_FIND_CANDIDATES;
  const scored = rows.slice(0, MAX_FIND_CANDIDATES).map((row) => ({
    id: row.condition_id,
    label: row.expected_value,
    score: row.expected_value.toLowerCase() === text.toLowerCase() ? 1
      : row.condition_id.toLowerCase() === text.toLowerCase() ? 0.85
      : 0.4
  })).sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const limit = input.limit ?? 10;
  const candidates = scored.slice(0, limit);
  const ambiguous = scored.length > 1 || truncated;
  return {
    table: "r2r_coa_combination_rule_condition",
    query: input.text,
    candidates,
    ambiguous,
    resolved: scored.length === 1 && !truncated ? scored[0].id : undefined
  };
}

export function findCoaSegmentDefinitionForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("r2r_coa_segment_definition");
  if (!entry || entry.domain !== "r2r" || entry.entity !== "coa_segment_definition" ||
      entry.primaryKey !== "segment_definition_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "R2R COA segment-definition lookup contract is unavailable");
  }
  const text = input.text.trim();
  if (!text) throw new HttpError(400, "invalid_input", "Provide non-empty search text");
  const tokens = text.split(/\s+/).filter(Boolean);
  const searchColumns = ["code", "name", "segment_definition_id"];
  const where = tokens.map(() =>
    `(${searchColumns.map((column) => `CAST(${quote(column)} AS TEXT) LIKE ? ESCAPE '\\'`).join(" OR ")})`
  ).join(" AND ");
  const params = tokens.flatMap((token) => {
    const pattern = `%${token.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
    return searchColumns.map(() => pattern);
  });
  const rows = db.prepare(
    `SELECT segment_definition_id, code, name
     FROM r2r_coa_segment_definition
     WHERE ${where}
     LIMIT ${MAX_FIND_CANDIDATES + 1}`
  ).all(...params) as Array<{ segment_definition_id: string; code: string; name: string }>;
  const truncated = rows.length > MAX_FIND_CANDIDATES;
  const scored = rows.slice(0, MAX_FIND_CANDIDATES).map((row) => ({
    id: row.segment_definition_id,
    label: row.name,
    score: row.code.toLowerCase() === text.toLowerCase() ||
      row.name.toLowerCase() === text.toLowerCase() ||
      row.segment_definition_id.toLowerCase() === text.toLowerCase() ? 1
      : row.name.toLowerCase().startsWith(text.toLowerCase()) ? 0.85
      : 0.4
  })).sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const limit = input.limit ?? 10;
  const candidates = scored.slice(0, limit);
  const ambiguous = scored.length > 1 || truncated;
  return {
    table: "r2r_coa_segment_definition",
    query: input.text,
    candidates,
    ambiguous,
    resolved: scored.length === 1 && !truncated ? scored[0].id : undefined
  };
}

export function findLegalEntityForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("r2r_legal_entity");
  if (!entry || entry.domain !== "r2r" || entry.entity !== "legal_entity" || entry.primaryKey !== "legal_entity_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "Legal entity lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["name"],
    searchColumns: ["name", "legal_entity_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "created_at", "updated_at"]
  })(input);
}

export function findSkuForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("inv_sku");
  if (!entry || entry.domain !== "inv" || entry.entity !== "sku" || entry.primaryKey !== "sku_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "Inventory SKU lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["sku_code"],
    searchColumns: ["sku_code", "sku_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "created_at", "updated_at"]
  })(input);
}

export function findInventoryOrganizationForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("inv_organization");
  if (!entry || entry.domain !== "inv" || entry.entity !== "organization" || entry.primaryKey !== "organization_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "Inventory organization lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["name"],
    searchColumns: ["name", "organization_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "created_at", "updated_at"]
  })(input);
}

export function findInventoryBinForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("inv_bin");
  if (!entry || entry.domain !== "inv" || entry.entity !== "bin" || entry.primaryKey !== "bin_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "Inventory bin lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["bin_code"],
    searchColumns: ["bin_code", "bin_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "created_at", "updated_at"]
  })(input);
}

export function findProjectForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("proj_project");
  if (!entry || entry.domain !== "proj" || entry.entity !== "project" || entry.primaryKey !== "project_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "Project lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["name"],
    searchColumns: ["name", "project_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "created_at", "updated_at"]
  })(input);
}

export function findProjectWbsForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("proj_wbs_element");
  if (!entry || entry.domain !== "proj" || entry.entity !== "wbs_element" || entry.primaryKey !== "wbs_element_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "Project WBS lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["name"],
    searchColumns: ["wbs_code", "name", "wbs_element_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "created_at", "updated_at"]
  })(input);
}

export function findAssignmentForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_assignment");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "assignment" || entry.primaryKey !== "assignment_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R assignment lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["assignment_id"],
    searchColumns: ["assignment_id", "employee_id", "position_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "created_at", "updated_at"]
  })(input);
}

export function findEmployeeSkillForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_employee_skill");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "employee_skill" || entry.primaryKey !== "skill_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R employee-skill lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["skill_name"],
    searchColumns: ["skill_name", "skill_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "employee_id", "proficiency", "created_at", "updated_at"]
  })(input);
}

export function findEmployeeAvailabilityForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_employee_availability");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "employee_availability" || entry.primaryKey !== "availability_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R employee-availability lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["work_date"],
    searchColumns: ["work_date", "availability_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "employee_id", "available_hours", "created_at", "updated_at"]
  })(input);
}

export function findEmployeeCostRateForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_employee_cost_rate");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "employee_cost_rate" || entry.primaryKey !== "employee_cost_rate_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R employee-cost-rate lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["effective_from"],
    searchColumns: ["employee_cost_rate_id", "effective_from"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "employee_id", "organization_id", "cost_element_id",
      "currency", "hourly_rate", "effective_until", "status", "approved_by", "approved_at",
      "created_by", "created_at", "updated_at"]
  })(input);
}

export function findLaborRateCardForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_labor_rate_card");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "labor_rate_card" || entry.primaryKey !== "rate_card_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R labor-rate-card lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["rate_card_type"],
    searchColumns: ["rate_card_id", "rate_card_type"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "organization_id", "employee_id", "cost_element_id",
      "currency", "base_rate", "effective_from", "effective_until", "approval_status",
      "approved_by", "approved_at", "created_by", "created_at", "version", "updated_at"]
  })(input);
}

export function findTimesheetForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_timesheet");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "timesheet" || entry.primaryKey !== "timesheet_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R timesheet lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["status"],
    searchColumns: ["timesheet_id", "status"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "organization_id", "employee_id", "timesheet_period_start",
      "timesheet_period_end", "timesheet_period_year", "timesheet_period_month", "total_hours",
      "total_cost", "approval_status", "submitted_by", "submitted_at", "approved_by",
      "approved_at", "rejection_reason", "line_count", "created_by", "created_at", "version", "updated_at"]
  })(input);
}

export function findTimesheetImportBatchForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_timesheet_import_batch");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "timesheet_import_batch" ||
      entry.primaryKey !== "import_batch_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R timesheet-import-batch lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["status"],
    searchColumns: ["import_batch_id", "status"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "organization_id", "source_filename", "content_hash",
      "row_count", "valid_row_count", "error_row_count", "normalized_rows_json",
      "validation_errors_json", "timesheet_ids_json", "imported_by", "created_at", "committed_at"]
  })(input);
}

export function findVendorRateForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_vendor_rate");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "vendor_rate" || entry.primaryKey !== "vendor_rate_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R vendor-rate lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["vendor_name"],
    searchColumns: ["vendor_name", "vendor_rate_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "contractor_id", "role", "hourly_rate", "currency",
      "effective_from", "effective_until", "status", "created_at", "updated_at"]
  })(input);
}

export function findContractorAccrualForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_contractor_accrual");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "contractor_accrual" ||
      entry.primaryKey !== "accrual_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R contractor-accrual lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["status"],
    searchColumns: ["accrual_id", "status"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "timesheet_line_id", "labor_entry_id", "contractor_id",
      "vendor_rate_id", "supplier_id", "project_id", "currency", "amount", "gl_journal_id",
      "supplier_invoice_id", "created_at", "updated_at"]
  })(input);
}

export function findTimesheetLineForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_timesheet_line");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "timesheet_line" ||
      entry.primaryKey !== "timesheet_line_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R timesheet-line lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["work_date"],
    searchColumns: ["timesheet_line_id", "work_date"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "timesheet_id", "line_number", "project_id", "task_id",
      "cost_element_id", "hours", "quantity_uom", "labor_rate_from", "hourly_rate", "line_cost",
      "description", "created_by", "created_at", "version", "updated_at", "resource_id",
      "resource_type", "vendor_rate_id", "project_labor_entry_id", "project_posted_at"]
  })(input);
}

export function findCredentialForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_credential");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "credential" ||
      entry.primaryKey !== "credential_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R credential lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["type"],
    searchColumns: ["credential_id", "type", "status"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "employee_id", "issued_date", "expiry_date",
      "created_at", "updated_at"]
  })(input);
}

export function findAuthorityRuleForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("h2r_authority_rule");
  if (!entry || entry.domain !== "h2r" || entry.entity !== "authority_rule" ||
      entry.primaryKey !== "rule_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "H2R authority-rule lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["domain"],
    searchColumns: ["rule_id", "domain"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "threshold", "required_tier", "created_at", "updated_at"]
  })(input);
}

export function findRequisitionForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("p2p_requisition");
  if (!entry || entry.domain !== "p2p" || entry.entity !== "requisition" || entry.primaryKey !== "requisition_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "P2P requisition lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["requisition_id"],
    searchColumns: ["requisition_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "requester", "state", "total_amount",
      "version", "created_at", "updated_at"]
  })(input);
}

export function findPurchaseOrderForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("p2p_purchase_order");
  if (!entry || entry.domain !== "p2p" || entry.entity !== "purchase_order" || entry.primaryKey !== "po_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "P2P purchase-order lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["po_id"],
    searchColumns: ["po_id"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "requisition_id", "supplier_id", "state",
      "total_amount", "version", "created_at", "updated_at"]
  })(input);
}

export function findGoodsReceiptForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("p2p_goods_receipt");
  if (!entry || entry.domain !== "p2p" || entry.entity !== "goods_receipt" || entry.primaryKey !== "receipt_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "P2P goods-receipt lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["state"],
    searchColumns: ["receipt_id", "state"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "po_id", "received_at", "version", "created_at", "updated_at"]
  })(input);
}

export function findSupplierInvoiceForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("p2p_supplier_invoice");
  if (!entry || entry.domain !== "p2p" || entry.entity !== "supplier_invoice" ||
      entry.primaryKey !== "supplier_invoice_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "P2P supplier-invoice lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["state"],
    searchColumns: ["supplier_invoice_id", "state"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "po_id", "amount_due", "amount_paid",
      "version", "created_at", "updated_at"]
  })(input);
}

export function findApPaymentForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("p2p_ap_payment");
  if (!entry || entry.domain !== "p2p" || entry.entity !== "ap_payment" || entry.primaryKey !== "ap_payment_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "P2P AP-payment lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["state"],
    searchColumns: ["ap_payment_id", "state"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "supplier_invoice_id", "amount", "executed_at",
      "version", "created_at", "updated_at"]
  })(input);
}

export function findRequisitionLineForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("p2p_requisition_line");
  if (!entry || entry.domain !== "p2p" || entry.entity !== "requisition_line" ||
      entry.primaryKey !== "requisition_line_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "P2P requisition-line lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["description"],
    searchColumns: ["requisition_line_id", "description"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "requisition_id", "quantity", "unit_price",
      "line_total", "created_at"]
  })(input);
}

export function findPurchaseOrderLineForMcpV2(input: { text: string; limit?: number }) {
  const entry = getReadModelEntry("p2p_purchase_order_line");
  if (!entry || entry.domain !== "p2p" || entry.entity !== "purchase_order_line" ||
      entry.primaryKey !== "po_line_id") {
    throw new HttpError(503, "mcp_tool_not_ready", "P2P purchase-order-line lookup contract is unavailable");
  }
  return findHandler({
    ...entry,
    labelColumns: ["description"],
    searchColumns: ["po_line_id", "description"],
    stateColumn: undefined,
    excludeColumns: [...entry.excludeColumns, "po_id", "quantity", "unit_price",
      "line_total", "created_at"]
  })(input);
}

export function findSupplierInvoiceTimesheetAccrualForMcpV2(input: { text: string; limit?: number }) {
  const text = input.text.trim();
  if (!text) throw new HttpError(400, "invalid_input", "Provide non-empty search text");
  const tokens = text.split(/\s+/).filter(Boolean);
  const searchColumns = ["supplier_invoice_id", "accrual_id"];
  const where = tokens.map(() => `(${searchColumns.map((c) => `CAST(${quote(c)} AS TEXT) LIKE ? ESCAPE '\\'`).join(" OR ")})`).join(" AND ");
  const params = tokens.flatMap((tok) => {
    const pattern = `%${tok.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    return searchColumns.map(() => pattern);
  });
  const rows = db.prepare(
    `SELECT supplier_invoice_id, accrual_id FROM p2p_supplier_invoice_timesheet_accrual
     WHERE ${where} LIMIT ${MAX_FIND_CANDIDATES + 1}`
  ).all(...params) as Array<{ supplier_invoice_id: string; accrual_id: string }>;
  const truncated = rows.length > MAX_FIND_CANDIDATES;
  const scored = rows.slice(0, MAX_FIND_CANDIDATES).map((row) => ({
    id: row.accrual_id,
    label: row.accrual_id,
    score: row.accrual_id.toLowerCase() === text.toLowerCase() ? 1
      : row.supplier_invoice_id.toLowerCase() === text.toLowerCase() ? 0.85
      : 0.4
  })).sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  const limit = input.limit ?? 10;
  const candidates = scored.slice(0, limit);
  const ambiguous = scored.length > 1 || truncated;
  return {
    table: "p2p_supplier_invoice_timesheet_accrual",
    query: input.text,
    candidates,
    ambiguous,
    resolved: scored.length === 1 && !truncated ? scored[0].id : undefined
  };
}

function describeHandler(e: ReadModelEntry) {
  return () => {
    const columns = visibleColumns(e);
    const references = (db.prepare(`PRAGMA foreign_key_list(${quote(e.table)})`).all() as Array<{ table: string; from: string; to: string | null }>).map((fk) => ({
      column: fk.from,
      table: fk.table,
      referencedColumn: fk.to
    }));
    const stateValues = e.stateColumn
      ? (db.prepare(`SELECT DISTINCT ${quote(e.stateColumn)} AS value FROM ${quote(e.table)} WHERE ${quote(e.stateColumn)} IS NOT NULL ORDER BY 1 LIMIT 25`).all() as Array<{ value: string }>).map((r) => r.value)
      : undefined;
    const rowCount = (db.prepare(`SELECT COUNT(*) AS n FROM ${quote(e.table)}`).get() as { n: number }).n;
    return {
      table: e.table,
      domain: e.domain,
      entity: e.entity,
      primaryKey: e.primaryKey,
      columns: columns.map((c) => ({ name: c.name, type: c.type, required: c.notNull })),
      labelColumns: e.labelColumns,
      searchColumns: e.searchColumns,
      stateColumn: e.stateColumn,
      stateValues,
      references,
      children: childLinks(e).map((l) => ({ table: l.table, foreignKey: l.foreignKey })),
      tools: readToolNames(e),
      rowCount
    };
  };
}

const scalar = z.union([z.string(), z.number(), z.boolean()]);

function generateForEntry(e: ReadModelEntry, taken: Set<string>): McpToolDefinition[] {
  const names = readToolNames(e);
  const label = e.entity.replace(/_/g, " ");
  const tag = (verb: string) => `${e.domain.toUpperCase()}.${pascal(e.entity)}.${verb}`;
  const defs: McpToolDefinition[] = [];

  const add = (verb: Verb, description: string, zodSchema: z.ZodTypeAny, handler: McpToolDefinition["handler"]) => {
    const name = names[verb];
    // Pre-existing catalog tools keep their name and semantics.
    if (!name || taken.has(name)) return;
    defs.push({
      name,
      domain: e.domain,
      entity: pascal(e.entity),
      action: verb,
      kind: "read",
      riskLevel: "Low",
      governanceTag: tag(pascal(verb)),
      description,
      zodSchema,
      handler
    });
  };

  const fieldsSchema = z.array(z.string()).optional().describe("Columns to return; defaults to a compact summary");

  add(
    "list",
    `List ${label} records (${e.table}). Filter by exact column values${e.stateColumn ? ` or state (${e.stateColumn})` : ""}; paged, max ${MAX_LIMIT} rows. Use ${names.describe} to see columns.`,
    z.object({
      filters: z.record(scalar).optional().describe("Exact-match filters keyed by column name"),
      ...(e.stateColumn ? { state: z.string().optional().describe(`Filter by ${e.stateColumn}`) } : {}),
      fields: fieldsSchema,
      orderBy: z.string().optional(),
      orderDir: z.enum(["asc", "desc"]).optional(),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe("Default 25"),
      offset: z.number().int().min(0).optional()
    }),
    listHandler(e)
  );

  if (e.primaryKey) {
    add(
      "get",
      `Get one ${label} by ${e.primaryKey}. Use ${names.find} when you only know a name.`,
      z.object({
        id: z.string().min(1).describe(e.primaryKey),
        fields: fieldsSchema,
        include: z.array(z.string()).optional().describe(`Child tables to include (see ${names.describe})`)
      }),
      getHandler(e)
    );
    add(
      "find",
      `Find ${label} records by name or text (${e.searchColumns.join(", ")}). Returns ranked candidates with ids; if several share the best score, ask the user which one is meant. Never guess ids.`,
      z.object({
        text: z.string().min(1).describe("Name or text to search for"),
        limit: z.number().int().min(1).max(25).optional().describe("Default 10")
      }),
      findHandler(e)
    );
  }

  add(
    "describe",
    `Describe ${label} (${e.table}): columns, key, states, relationships, child tables and row count.`,
    z.object({}),
    describeHandler(e)
  );

  return defs;
}

function safeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function crossCuttingTools(): McpToolDefinition[] {
  const base = { riskLevel: "Low" as const, kind: "read" as const };
  return [
    myWorkTool,
    ...approvalReadTools,
    nextStepsTool,
    {
      ...base,
      name: "erp_list_tables",
      domain: "sys",
      entity: "Table",
      action: "list",
      governanceTag: "SYS.Table.List",
      description: "List every readable table with its domain, entity and the read tools available for it",
      zodSchema: z.object({ domain: z.string().optional() }),
      handler: (input) => ({
        data: readModel
          .filter((e) => e.mcp && (!input.domain || e.domain === input.domain))
          .map((e) => ({ table: e.table, domain: e.domain, entity: e.entity, primaryKey: e.primaryKey, tools: readToolNames(e) }))
      })
    },
    {
      ...base,
      name: "erp_get_history",
      domain: "sys",
      entity: "History",
      action: "get",
      governanceTag: "SYS.History.Get",
      description: "Get the event history of any entity (newest first): who did what and when",
      zodSchema: z.object({
        entityId: z.string().min(1),
        entityType: z.string().optional().describe("Optional, e.g. Requisition"),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe("Default 25")
      }),
      handler: (input) => {
        const rows = db
          .prepare(
            `SELECT event_id, entity_id, entity_type, event_type, version, timestamp, actor, payload
             FROM event WHERE entity_id = ? ${input.entityType ? "AND entity_type = ?" : ""}
             ORDER BY timestamp DESC, version DESC LIMIT ?`
          )
          .all(...[input.entityId, ...(input.entityType ? [input.entityType] : []), input.limit ?? 25]) as Array<Record<string, any>>;
        return { events: rows.map((r) => ({ ...r, payload: safeJson(r.payload), actor: safeJson(r.actor) })) };
      }
    },
    {
      ...base,
      name: "authority_get_profile",
      domain: "h2r",
      entity: "AuthorityProfile",
      action: "get",
      governanceTag: "H2R.AuthorityProfile.Get",
      description: "Get an employee's authority: active positions, authority domain and tier, as held by the authority engine",
      zodSchema: z.object({ employeeId: z.string().min(1) }),
      handler: async (input) => {
        const subject = await engineGet<{ data: Record<string, unknown> }>("authority", `/api/v1/query/authority_subject/${encodeURIComponent(input.employeeId)}`);
        const positions = await engineGet<{ data: Array<Record<string, any>> }>("authority", "/api/v1/query/authority_position?limit=500");
        const mine = positions.data.filter((p) => p.employee_id === input.employeeId);
        const highestTierByDomain: Record<string, number> = {};
        for (const p of mine.filter((p) => p.active === 1)) {
          highestTierByDomain[p.authority_domain] = Math.max(highestTierByDomain[p.authority_domain] ?? 0, Number(p.authority_tier));
        }
        return { employee: subject.data, positions: mine, highestTierByDomain };
      }
    },
    {
      ...base,
      name: "authority_list_eligible_approvers",
      domain: "h2r",
      entity: "AuthorityApprover",
      action: "list",
      governanceTag: "H2R.AuthorityApprover.List",
      description: "List employees who hold at least the given authority tier in a domain and can therefore approve",
      zodSchema: z.object({ domain: z.enum(["O2C", "P2P", "R2R", "H2R", "PROJ", "INV"]), tier: z.number().int().min(1).max(5) }),
      handler: async (input) => engineGet("authority", `/authority/eligible-approvers?domain=${encodeURIComponent(input.domain)}&tier=${input.tier}`)
    },
    {
      ...base,
      name: "gov_get_parameters",
      domain: "sys",
      entity: "GovernanceParameter",
      action: "get",
      governanceTag: "SYS.GovernanceParameter.Get",
      description: "Get governance parameters (thresholds that drive approval requirements)",
      zodSchema: z.object({}),
      handler: async () => engineGet("governance", "/governance/parameters")
    }
  ];
}

export function generateReadTools(existingNames: Iterable<string>): McpToolDefinition[] {
  const taken = new Set(existingNames);
  const defs: McpToolDefinition[] = [];
  for (const e of readModel.filter((entry) => entry.mcp)) {
    defs.push(...generateForEntry(e, taken));
  }
  for (const def of crossCuttingTools()) {
    if (!taken.has(def.name)) defs.push(def);
  }
  const seen = new Set<string>();
  for (const def of defs) {
    if (seen.has(def.name)) {
      throw new Error(`MCP read tool name collision: ${def.name}`);
    }
    seen.add(def.name);
  }
  return defs;
}
