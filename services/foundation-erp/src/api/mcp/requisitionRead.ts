import { z } from "zod";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";

export const requisitionReadInputSchema = z.object({ id: z.string().min(1) }).strict();
export const requisitionLinesInputSchema = z.object({
  requisitionId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(200).optional()
}).strict();
const requisitionSchema = z.object({
  requisition_id: z.string().min(1),
  state: z.enum(["Draft", "Submitted", "Approved", "ConvertedToPO", "Rejected", "Cancelled"]),
  total_amount: z.number().finite(),
  currency_code: z.string().nullable(),
  needed_by_date: z.string().nullable(),
  version: z.number().int().positive()
}).strict();
const requisitionLineSchema = z.object({
  requisition_line_id: z.string().min(1), description: z.string(),
  quantity: z.number().finite(), unit_price: z.number().finite(), line_total: z.number().finite(),
  tax_code_id: z.string().nullable(), tax_applicability: z.string().nullable(),
  tax_rate_percent: z.number().finite().nullable(), tax_amount: z.number().finite()
}).strict();

export function getRequisitionForMcp(id: string) {
  const row: unknown = db.prepare(
    `SELECT requisition_id, state, total_amount, currency_code, needed_by_date, version
     FROM p2p_requisition WHERE requisition_id = ?`
  ).get(id);
  if (!row) throw new HttpError(404, "entity_not_found", "Requisition not found");
  const parsed = requisitionSchema.safeParse(row);
  if (!parsed.success) throw new HttpError(500, "invalid_requisition", "Stored requisition is invalid");
  return parsed.data;
}

export function listRequisitionLinesForMcp(input: z.infer<typeof requisitionLinesInputSchema>) {
  const parent = db.prepare("SELECT 1 FROM p2p_requisition WHERE requisition_id = ?").get(input.requisitionId);
  if (!parent) throw new HttpError(404, "entity_not_found", "Requisition not found");
  const limit = input.limit ?? 25;
  const rows: unknown = db.prepare(
    `SELECT requisition_line_id, description, quantity, unit_price, line_total,
            tax_code_id, tax_applicability, tax_rate_percent, tax_amount
     FROM p2p_requisition_line
     WHERE requisition_id = ? AND requisition_line_id > ?
     ORDER BY requisition_line_id ASC LIMIT ?`
  ).all(input.requisitionId, input.cursor ?? "", limit + 1);
  const parsed = z.array(requisitionLineSchema).max(limit + 1).safeParse(rows);
  if (!parsed.success) throw new HttpError(500, "invalid_requisition_lines", "Stored requisition lines are invalid");
  const lines = parsed.data.slice(0, limit);
  return {
    requisitionId: input.requisitionId,
    lines,
    nextCursor: parsed.data.length > limit ? lines[lines.length - 1].requisition_line_id : null
  };
}
