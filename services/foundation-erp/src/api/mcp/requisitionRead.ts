import { z } from "zod";
import { db } from "../../db/connection";
import { HttpError } from "../../utils/errors";

export const requisitionReadInputSchema = z.object({ id: z.string().min(1) }).strict();
const requisitionSchema = z.object({
  requisition_id: z.string().min(1),
  state: z.enum(["Draft", "Submitted", "Approved", "ConvertedToPO", "Rejected", "Cancelled"]),
  total_amount: z.number().finite(),
  currency_code: z.string().nullable(),
  needed_by_date: z.string().nullable(),
  version: z.number().int().positive()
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
