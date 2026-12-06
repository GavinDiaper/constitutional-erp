import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import type Database from "better-sqlite3";
import type { AppConfig } from "../config/env";
import { McpApprovalOutbox } from "../domain/stores/mcpApprovalOutbox";

const proposalSchema = z.object({
  toolName: z.string().min(1),
  requesterId: z.string().min(1),
  domain: z.string().min(1),
  input: z.record(z.unknown()),
  contractVersion: z.string().min(1)
}).passthrough();

const acknowledgementSchema = z.object({
  approvalRequestId: z.string().uuid(),
  proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.literal("EXECUTED")
});

export type McpDeliveryResult =
  | { status: "idle" }
  | { status: "delivered"; approvalRequestId: string }
  | { status: "failed"; approvalRequestId: string; error: string };

export class McpApprovalDelivery {
  constructor(
    private readonly outbox: McpApprovalOutbox,
    private readonly config: {
      foundationUrl: string;
      foundationApiKey: string;
      ingressIdHeader: string;
      ingressId: string;
      secret: string;
    }
  ) {
    if (config.secret.length < 32) throw new Error("A Navigator handoff secret of at least 32 characters is required");
  }

  async deliverOne(): Promise<McpDeliveryResult> {
    const item = this.outbox.claim(new Date(), 60_000);
    if (!item) return { status: "idle" };
    try {
      if (item.status !== "APPROVED" || !item.idempotencyKey?.trim() || !item.approvedBy?.trim() || !item.approvedAt ||
          !Number.isFinite(Date.parse(item.approvedAt)) ||
          !Number.isInteger(item.requiredTier) || item.requiredTier === null || item.requiredTier < 1 || item.requiredTier > 5) {
        throw new Error("Invalid approval evidence");
      }
      if (!/^[a-f0-9]{64}$/.test(item.proposalHash) ||
          createHash("sha256").update(item.proposalJson).digest("hex") !== item.proposalHash) {
        throw new Error("Proposal hash mismatch");
      }
      const proposal = proposalSchema.parse(JSON.parse(item.proposalJson) as unknown);
      if (proposal.requesterId !== item.requesterId || proposal.domain !== item.domain || proposal.toolName !== item.toolName) {
        throw new Error("Proposal does not match approval evidence");
      }
      const body = {
        approvalRequestId: item.approvalRequestId,
        idempotencyKey: item.idempotencyKey,
        proposal,
        proposalHash: item.proposalHash,
        approval: { approverId: item.approvedBy, approvedAt: item.approvedAt, requiredTier: item.requiredTier }
      };
      const serialized = JSON.stringify(body);
      const timestamp = String(Date.now());
      const bodyHash = createHash("sha256").update(serialized).digest("hex");
      const signature = createHmac("sha256", this.config.secret)
        .update(JSON.stringify(["foundation-mcp-execution-v1", timestamp, bodyHash]))
        .digest("hex");
      const response = await fetch(`${this.config.foundationUrl.replace(/\/+$/, "")}/api/v1/mcp/approved-executions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.config.foundationApiKey,
          [this.config.ingressIdHeader]: this.config.ingressId,
          "x-navigator-assertion-time": timestamp,
          "x-navigator-assertion-signature": signature
        },
        body: serialized,
        redirect: "error",
        signal: AbortSignal.timeout(10_000)
      });
      if (response.status !== 200) throw new Error(`Foundation handoff returned HTTP ${response.status}`);
      const acknowledgement = acknowledgementSchema.safeParse(await response.json());
      if (!acknowledgement.success || acknowledgement.data.approvalRequestId !== item.approvalRequestId ||
          acknowledgement.data.proposalHash !== item.proposalHash) {
        throw new Error("Foundation returned an invalid execution acknowledgement");
      }
      this.outbox.delivered(item, new Date());
      return { status: "delivered", approvalRequestId: item.approvalRequestId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.outbox.failed(item, new Date(), message);
      return { status: "failed", approvalRequestId: item.approvalRequestId, error: message };
    }
  }
}

export function createConfiguredMcpApprovalDelivery(config: AppConfig, db: Database.Database): McpApprovalDelivery | undefined {
  if (!config.mcpDeliveryEnabled) return undefined;
  const secret = config.navigatorMcpHandoffSecret;
  if (!secret || secret.length < 32 || secret === config.meshAssertionSecret || secret === config.foundationMcpProposalSecret) {
    throw new Error("MCP delivery requires a distinct NAVIGATOR_MCP_HANDOFF_SECRET of at least 32 characters");
  }
  if (!config.foundationErpApiKey.trim() || config.foundationErpApiKey === "change-me") {
    throw new Error("MCP delivery requires a non-default FOUNDATION_ERP_API_KEY");
  }
  let url: URL;
  try {
    url = new URL(config.foundationErpUrl);
  } catch {
    throw new Error("MCP delivery requires a valid FOUNDATION_ERP_URL");
  }
  const localHttp = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!localHttp && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw new Error("MCP delivery requires HTTPS for non-loopback Foundation URLs without credentials, query or fragment");
  }
  return new McpApprovalDelivery(new McpApprovalOutbox(db), {
    foundationUrl: config.foundationErpUrl, foundationApiKey: config.foundationErpApiKey,
    ingressIdHeader: config.foundationErpIngressIdHeader, ingressId: config.foundationErpIngressId, secret
  });
}

export function startMcpApprovalDeliveryWorker(
  delivery: Pick<McpApprovalDelivery, "deliverOne">,
  options: { pollIntervalMs?: number; logger?: Pick<Console, "info" | "error"> } = {}
): { stop(): Promise<void> } {
  const interval = options.pollIntervalMs ?? 5_000;
  if (!Number.isInteger(interval) || interval < 1) throw new Error("MCP delivery poll interval must be a positive integer");
  const logger = options.logger ?? console;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  const run = () => {
    timer = undefined;
    inFlight = (async () => {
      let delay = interval;
      try {
        const result = await delivery.deliverOne();
        if (result.status === "delivered") {
          logger.info("MCP approval delivered", { approvalRequestId: result.approvalRequestId });
          delay = 0;
        } else if (result.status === "failed") {
          logger.error("MCP approval delivery failed", { approvalRequestId: result.approvalRequestId, error: result.error });
        }
      } catch (error) {
        logger.error("MCP approval delivery worker failed", error);
      }
      if (!stopped) timer = setTimeout(run, delay);
    })();
  };
  timer = setTimeout(run, 0);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await inFlight;
    }
  };
}
