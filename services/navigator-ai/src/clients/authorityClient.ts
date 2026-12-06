import { AppConfig } from "../config/env";
import { requestJson } from "./http";
import { z } from "zod";
import { HttpError } from "../utils/errors";

export interface AuthorityDecision {
  allowed: boolean;
  requiresApproval?: boolean;
  requiredTier?: number;
  reasons?: string[];
}

export class AuthorityClient {
  constructor(private readonly config: AppConfig) {}

  async check(input: {
    actorId: string;
    action: string;
    domain: string;
    context: Record<string, unknown>;
  }): Promise<AuthorityDecision> {
    const response = await requestJson<AuthorityDecision>(`${this.config.authorityEngineUrl}/authority/check`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.config.authorityEngineApiKey
      },
      body: JSON.stringify(input)
    });

    return response.data;
  }

  async getEligibleApprovers(domain: string, tier: number): Promise<string[]> {
    const params = new URLSearchParams({ domain, tier: String(tier) });
    let response: { status: number; data: unknown };
    try {
      response = await requestJson<unknown>(`${this.config.authorityEngineUrl}/authority/eligible-approvers?${params}`, {
        headers: { "x-api-key": this.config.authorityEngineApiKey },
        signal: AbortSignal.timeout(10000)
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "authority_unavailable", `Authority service unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const parsed = z.object({ approvers: z.array(z.string().min(1)) }).safeParse(response.data);
    if (!parsed.success) throw new HttpError(502, "invalid_authority_response", "Authority returned an invalid eligible-approver list");
    return parsed.data.approvers;
  }

  async canReadMcpApproval(actorId: string, domain: string, resourceType: string): Promise<boolean> {
    let response: Response;
    try {
      response = await fetch(`${this.config.authorityEngineUrl}/authority/check`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": this.config.authorityEngineApiKey },
        body: JSON.stringify({ actorId, action: "read", domain, context: { requesterId: actorId, resourceType } }),
        redirect: "error",
        signal: AbortSignal.timeout(10000)
      });
    } catch (error) {
      throw new HttpError(503, "authority_unavailable", `Authority service unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) throw new HttpError(503, "authority_unavailable", `Authority returned HTTP ${response.status}`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new HttpError(502, "invalid_authority_response", "Authority returned an invalid read decision");
    }
    const parsed = z.object({
      allowed: z.boolean(), effectiveTier: z.number().int().min(0).max(5), requiredTier: z.number().int().min(0).max(5),
      reasons: z.array(z.string())
    }).safeParse(body);
    if (!parsed.success) throw new HttpError(502, "invalid_authority_response", "Authority returned an invalid read decision");
    return parsed.data.allowed && parsed.data.effectiveTier >= 1 && parsed.data.effectiveTier >= parsed.data.requiredTier;
  }
}
