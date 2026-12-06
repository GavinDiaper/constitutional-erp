import "dotenv/config";

export interface AppConfig {
  port: number;
  nodeEnv: string;
  apiKey: string;
  internalAllowlist: string[];
  ingressIdHeader: string;
  ingressIdValue: string;
  databasePath: string;
  authorityEngineUrl?: string;
  authorityEngineApiKey: string;
  governanceEngineUrl?: string;
  governanceEngineApiKey: string;
  navigatorMcpHandoffSecret?: string;
  meshAssertionSecret?: string;
  foundationMcpProposalSecret?: string;
  mcpMeshAssertionSecret?: string;
  navigatorUrl?: string;
  navigatorApiKey: string;
  pgeUrl?: string;
  pgeApiKey: string;
}

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

export function loadConfig(): AppConfig {
  return {
    port: Number(process.env.PORT ?? 3000),
    nodeEnv: process.env.NODE_ENV ?? "development",
    apiKey: required("API_KEY", "change-me"),
    internalAllowlist: (process.env.INTERNAL_ALLOWLIST ?? "127.0.0.1,::1")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    ingressIdHeader: (process.env.INGRESS_ID_HEADER ?? "x-ingress-id").toLowerCase(),
    ingressIdValue: process.env.INGRESS_ID_VALUE ?? "foundation-ingress",
    databasePath: process.env.DATABASE_PATH ?? "foundation.db",
    authorityEngineUrl: process.env.AUTHORITY_ENGINE_URL?.replace(/\/+$/, ""),
    authorityEngineApiKey: process.env.AUTHORITY_ENGINE_API_KEY ?? "change-me",
    governanceEngineUrl: process.env.GOVERNANCE_ENGINE_URL?.replace(/\/+$/, ""),
    governanceEngineApiKey: process.env.GOVERNANCE_ENGINE_API_KEY ?? "change-me",
    navigatorMcpHandoffSecret: process.env.NAVIGATOR_MCP_HANDOFF_SECRET?.trim() || undefined,
    meshAssertionSecret: process.env.MESH_ASSERTION_SECRET?.trim() || undefined,
    foundationMcpProposalSecret: process.env.FOUNDATION_MCP_PROPOSAL_SECRET?.trim() || undefined,
    mcpMeshAssertionSecret: process.env.MCP_MESH_ASSERTION_SECRET?.trim() || undefined,
    navigatorUrl: process.env.NAVIGATOR_URL?.replace(/\/+$/, ""),
    navigatorApiKey: process.env.NAVIGATOR_API_KEY ?? "change-me",
    pgeUrl: process.env.PGE_URL?.replace(/\/+$/, ""),
    pgeApiKey: process.env.PGE_API_KEY ?? "change-me"
  };
}
