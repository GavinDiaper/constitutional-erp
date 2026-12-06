import express from "express";
import helmet from "helmet";
import { FoundationAdapter } from "./adapters/foundationAdapter";
import { AdapterRegistry } from "./adapters/registry";
import { createApprovalsRouter } from "./api/approvals.routes";
import { createMcpApprovalsRouter } from "./api/mcpApprovals.routes";
import { createMcpV2Router } from "./api/mcpV2.routes";
import { eventRouter } from "./api/events.routes";
import { createMeshRouter } from "./api/mesh.routes";
import { queryRouter } from "./api/query.routes";
import { AuthorityClient } from "./clients/authorityClient";
import { GovernanceClient } from "./clients/governanceClient";
import { AppConfig, loadConfig } from "./config/env";
import { checkDependencies } from "./domain/dependencyChecks";
import { apiKeyAuth } from "./middleware/apiKeyAuth";
import { jwtActorContext } from "./middleware/jwtActorContext";
import { toProblem } from "./utils/errors";

const defaultConfig = loadConfig();

interface AppOverrides {
  config?: AppConfig;
  authorityClient?: AuthorityClient;
  governanceClient?: GovernanceClient;
  adapterRegistry?: AdapterRegistry;
}

export function createApp(overrides: AppOverrides = {}) {
  const config = overrides.config ?? defaultConfig;
  const authorityClient = overrides.authorityClient ?? new AuthorityClient(config);
  const governanceClient = overrides.governanceClient ?? new GovernanceClient(config);
  const adapterRegistry = overrides.adapterRegistry ?? new AdapterRegistry([new FoundationAdapter(config)]);

  const app = express();

  app.use(helmet());
  app.use("/mesh/mcp-v2/rpc", (req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.set("Cache-Control", "no-store");
    if (req.header("origin") !== undefined) {
      res.status(403).json({ error: "Origin is not allowed" });
      return;
    }
    next();
  }, express.json({ limit: "3mb", strict: false }), (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (err instanceof Error && "type" in err && err.type === "entity.too.large") {
      res.status(413).json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } });
      return;
    }
    next(err);
  });
  app.use(express.json({ limit: "3mb" }));
  app.use(jwtActorContext(config));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "mesh-gateway" });
  });

  app.get("/mesh/ready", async (_req, res, next) => {
    try {
      const status = await checkDependencies({
        authorityClient,
        governanceClient,
        adapters: adapterRegistry.list()
      });

      if (!status.ready) {
        res.status(503).json(status);
        return;
      }

      res.json(status);
    } catch (error) {
      next(error);
    }
  });

  app.use("/mesh", apiKeyAuth(config.apiKey));
  app.use("/mesh/mcp-approvals", createMcpApprovalsRouter(config));
  app.use("/mesh/mcp-v2", createMcpV2Router(config));
  app.use(
    "/mesh/approvals",
    createApprovalsRouter({
      actorHeader: config.actorIdHeader,
      authorityClient,
      governanceClient,
      adapterRegistry
    })
  );

  app.use(
    "/mesh",
    createMeshRouter({
      enforcementMode: config.enforcementMode,
      actorHeader: config.actorIdHeader,
      authorityClient,
      governanceClient,
      adapterRegistry
    })
  );

  app.use("/api/v1", apiKeyAuth(config.apiKey), eventRouter);
  app.use("/api/v1", apiKeyAuth(config.apiKey), queryRouter);

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = toProblem(err);
    res.status(problem.status).json(problem.body);
  });

  return app;
}
