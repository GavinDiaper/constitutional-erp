import { createApp, navigatorDependencies } from "./app";
import { loadConfig } from "./config/env";
import { runMigrations } from "./db/migrate";
import { setStartupStatus } from "./domain/runtimeState";
import { db } from "./db/connection";
import { createConfiguredMcpApprovalDelivery, startMcpApprovalDeliveryWorker } from "./services/mcpApprovalDelivery";

async function main() {
  const config = loadConfig();
  const delivery = createConfiguredMcpApprovalDelivery(config, db);
  runMigrations();

  setStartupStatus("Booting");
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`navigator-ai listening on ${config.port}`);
  });
  let worker: ReturnType<typeof startMcpApprovalDeliveryWorker> | undefined;
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    setStartupStatus("Booting");
    server.close((error) => {
      if (error) {
        console.error("navigator-ai shutdown failed", error);
        process.exitCode = 1;
      }
    });
    void worker?.stop().catch((error: unknown) => {
      console.error("MCP delivery worker shutdown failed", error);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    await navigatorDependencies.llmClient.validateConnectivity();
    if (stopping) return;
    setStartupStatus("Ready");
    if (delivery) {
      worker = startMcpApprovalDeliveryWorker(delivery);
      console.info("MCP approval delivery enabled");
    }
    console.log("navigator-ai startup checks complete; service is ready");
  } catch (error) {
    if (stopping) return;
    const message = error instanceof Error ? error.message : "Unknown startup error";
    setStartupStatus("Failed", message);
    console.error("navigator-ai startup failed", error);
    server.close(() => {
      process.exit(1);
    });
  }
}

main().catch((error) => {
  console.error("navigator-ai fatal startup error", error);
  process.exit(1);
});
