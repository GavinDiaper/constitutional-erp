import { z } from "zod";
import { HttpError } from "../../utils/errors";

export const authoritySchema = z.object({
  allowed: z.boolean(),
  effectiveTier: z.number().int().min(0).max(5),
  requiredTier: z.number().int().min(0).max(5),
  reasons: z.array(z.string())
});

export const governanceSchema = z.object({
  allowed: z.boolean(),
  requiresApproval: z.boolean(),
  requiredApproverTier: z.number().int().min(1).max(5).optional(),
  escalatedToTier: z.number().int().min(1).max(5).optional(),
  riskLevel: z.enum(["Low", "Medium", "High"]).optional(),
  violations: z.array(z.string()),
  constraints: z.array(z.string()),
  matchedRules: z.array(z.string())
});

export function parseAuthority(value: unknown) {
  const parsed = authoritySchema.safeParse(value);
  if (!parsed.success) throw new HttpError(502, "invalid_authority_response", "Authority returned an invalid decision");
  return parsed.data;
}

export function parseGovernance(value: unknown) {
  const parsed = governanceSchema.safeParse(value);
  if (!parsed.success ||
      (parsed.data.requiresApproval && !parsed.data.requiredApproverTier) ||
      (parsed.data.allowed && (parsed.data.requiresApproval || parsed.data.escalatedToTier))) {
    throw new HttpError(502, "invalid_governance_response", "Governance returned an invalid decision");
  }
  if (parsed.data.constraints.some((reason) => reason.startsWith("SkippedRuleMissingContext:"))) {
    throw new HttpError(503, "incomplete_governance_context", "Governance could not evaluate all applicable rules");
  }
  return parsed.data;
}

export function directWriteAvailability(governance: z.infer<typeof governanceSchema>) {
  const blocked = governance.violations.length > 0 ||
    (!governance.allowed && !governance.requiresApproval && !governance.escalatedToTier);
  if (blocked) return "BLOCKED_GOVERNANCE" as const;
  if (governance.requiresApproval || governance.escalatedToTier ||
      governance.riskLevel === "Medium" || governance.riskLevel === "High") return "NEEDS_APPROVAL" as const;
  return "AVAILABLE" as const;
}

export async function postPolicy(url: string | undefined, apiKey: string, engine: "authority" | "governance", body: unknown): Promise<unknown> {
  if (!url) throw new HttpError(503, `${engine}_not_configured`, `${engine} engine URL is required`);
  let response: Response;
  try {
    response = await fetch(`${url}/${engine}/${engine === "authority" ? "check" : "evaluate"}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    throw new HttpError(503, `${engine}_unavailable`, `${engine} engine unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new HttpError(503, `${engine}_unavailable`, `${engine} engine returned HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new HttpError(502, `invalid_${engine}_response`, `${engine} engine returned invalid JSON`);
  }
}
