import express from "express";
import helmet from "helmet";
import { apiKeyAuth } from "./middleware/apiKeyAuth";
import { internalTrafficGuard } from "./middleware/internalTraffic";
import { actorContext } from "./middleware/actorContext";
import { loadConfig } from "./config/env";
import { o2cRouter } from "./api/hypermedia/o2c.routes";
import { p2pRouter } from "./api/hypermedia/p2p.routes";
import { r2rRouter } from "./api/hypermedia/r2r.routes";
import { h2rRouter } from "./api/hypermedia/h2r.routes";
import { invRouter } from "./api/hypermedia/inv.routes";
import { invokeMcpTool, mcpRegistry, mcpRouter } from "./api/mcp/mcp.routes";
import { createApprovedExecutionsRouter } from "./api/mcp/approvedExecutions.routes";
import { createMcpV2Router } from "./api/mcp/mcpV2.routes";
import { createMcpRpcRouter } from "./api/mcp/mcpRpc.routes";
import { executeApprovedAssignment } from "./api/mcp/assignmentExecution";
import { executeApprovedRequisitionSubmission } from "./api/mcp/requisitionSubmissionExecution";
import { executeApprovedRequisitionConversion } from "./api/mcp/requisitionConvertExecution";
import { executeApprovedPurchaseOrderApproval } from "./api/mcp/purchaseOrderApproveExecution";
import { eventRouter } from "./api/events.routes";
import { queryRouter } from "./api/query.routes";
import { navlogRouter } from "./api/navlog/navlog.routes";
import { authRouter } from "./api/auth.routes";
import projectsRouter from "./api/projects";
import bomRouter from "./api/bom";
import costElementsRouter from "./api/costElements";
import internalTradesRouter from "./api/internalTrades";
import timesheetsRouter from "./api/timesheets";
import { toProblem } from "./utils/errors";
import { seedStarterAccounts } from "./domain/r2r/account/accountService";
import { seedTaxConfiguration } from "./domain/tax/taxSeedService";
import { seedDefaultLegalEntity } from "./domain/r2r/legalEntity/legalEntityService";
import { runMigrations } from "./db/migrate";

export function createApp() {
  const config = loadConfig();

  if (process.env.NODE_ENV === "production" && !process.env.MESH_ASSERTION_SECRET?.trim()) {
    throw new Error("MESH_ASSERTION_SECRET is required in production so only the Mesh Gateway can authorise writes");
  }

  runMigrations();
  seedStarterAccounts();
  seedTaxConfiguration();
  seedDefaultLegalEntity();

  const app = express();

  app.use(helmet());
  app.use("/api/v1/mcp/rpc", (req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.set("Cache-Control", "no-store");
    if (req.header("origin") !== undefined) {
      res.status(403).json({ error: "Origin is not allowed" });
      return;
    }
    next();
  }, express.json({ limit: "5mb", strict: false }), (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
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
  app.use(express.json({ limit: "5mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "foundation-erp" });
  });

  app.use(authRouter);

  app.use(
    "/api/v1",
    internalTrafficGuard({
      allowlist: config.internalAllowlist,
      ingressIdHeader: config.ingressIdHeader,
      ingressIdValue: config.ingressIdValue
    }),
    apiKeyAuth(config.apiKey),
    actorContext
  );

  app.use("/api/v1/o2c", o2cRouter);
  app.use("/api/v1/p2p", p2pRouter);
  app.use("/api/v1/r2r", r2rRouter);
  app.use("/api/v1/h2r", h2rRouter);
  app.use("/api/v1/inv", invRouter);
  app.use("/api/v1/projects", projectsRouter);
  app.use("/api/v1/bom", bomRouter);
  app.use("/api/v1/cost-elements", costElementsRouter);
  app.use("/api/v1/internal-trades", internalTradesRouter);
  app.use("/api/v1/timesheets", timesheetsRouter);
  app.use("/api/v1/mcp/approved-executions", createApprovedExecutionsRouter(
    config, (handoff) => handoff.proposal.toolName === "h2r_activate_assignment"
      ? executeApprovedAssignment(config, mcpRegistry, handoff)
      : handoff.proposal.toolName === "p2p_submit_requisition"
        ? executeApprovedRequisitionSubmission(config, mcpRegistry, handoff)
        : handoff.proposal.toolName === "p2p_convert_requisition_to_po"
          ? executeApprovedRequisitionConversion(config, mcpRegistry, handoff)
            : handoff.proposal.toolName === "p2p_approve_po"
              ? executeApprovedPurchaseOrderApproval(config, mcpRegistry, handoff)
              : Promise.reject(new Error("Approved MCP tool is not enabled"))
  ));
  app.use("/api/v1/mcp/v2", createMcpV2Router({ config, registry: mcpRegistry, invoke: invokeMcpTool }));
  app.use("/api/v1/mcp/rpc", createMcpRpcRouter({ config, registry: mcpRegistry, invoke: invokeMcpTool }));
  app.use("/api/v1/mcp", mcpRouter);
  app.use("/api/v1/hub", navlogRouter);
  app.use("/api/v1", eventRouter);
  app.use("/api/v1", queryRouter);

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const problem = toProblem(err);
    res.status(problem.status).json(problem.body);
  });

  return app;
}
