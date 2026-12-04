import { loadConfig } from "./config.js";
import { AgentDatabase } from "./db.js";
import { HederaX402Service } from "./hederaX402.js";
import { SepoliaClient } from "./sepolia.js";
import { createAgentHttpServer } from "./server.js";
import { FeePassAgentService } from "./service.js";
import { errorMessage } from "./utils.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = new AgentDatabase(config.SQLITE_PATH);
  const sepolia = new SepoliaClient(config);
  const hedera = new HederaX402Service(config);
  const service = new FeePassAgentService({ config, db, sepolia, hedera });

  const server = createAgentHttpServer(service, { publicBaseUrl: config.PUBLIC_BASE_URL });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[feepass-agent] Received ${signal}; draining in-flight transitions and checkpointing SQLite WAL...`);
    await service.gracefulShutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    console.log("[feepass-agent] Shutdown complete.");
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  server.listen(config.PORT, config.HOST, () => {
    console.log(
      `[feepass-agent] Listening on http://${config.HOST}:${config.PORT} | Hook=${config.SEPOLIA_FEEPASS_HOOK} | Subregistry=${config.SEPOLIA_SUBREGISTRY} | Hedera=${config.HEDERA_ACCOUNT_ID} | HCS=${service.getHcsTopicId() ?? "pending"}`,
    );
    void service.bootstrap().catch((err) => {
      console.error(`[feepass-agent] Non-fatal bootstrap error: ${errorMessage(err)}`);
    });
  });
}

main().catch((err) => {
  console.error(`[feepass-agent] Fatal startup error: ${errorMessage(err)}`);
  process.exit(1);
});
