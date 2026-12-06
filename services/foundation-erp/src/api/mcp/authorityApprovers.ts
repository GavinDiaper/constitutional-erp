import { z } from "zod";
import type { AppConfig } from "../../config/env";
import { HttpError } from "../../utils/errors";

export async function getEligibleApprovers(config: AppConfig, domain: string, tier: number): Promise<string[]> {
  if (!config.authorityEngineUrl) throw new HttpError(503, "authority_not_configured", "Authority engine URL is required");
  const params = new URLSearchParams({ domain, tier: String(tier) });
  let response: Response;
  try {
    response = await fetch(`${config.authorityEngineUrl}/authority/eligible-approvers?${params}`, {
      headers: { "x-api-key": config.authorityEngineApiKey }, redirect: "error", signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    throw new HttpError(503, "authority_unavailable", `Authority engine unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new HttpError(503, "authority_unavailable", `Authority engine returned HTTP ${response.status}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(502, "invalid_authority_response", "Authority returned an invalid eligible-approver list");
  }
  const parsed = z.object({ approvers: z.array(z.string().min(1).refine((value) => value.trim().length > 0)) }).safeParse(body);
  if (!parsed.success) throw new HttpError(502, "invalid_authority_response", "Authority returned an invalid eligible-approver list");
  return parsed.data.approvers;
}
