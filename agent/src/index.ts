import { loadConfig } from "./config.js";
import { AgentDatabase } from "./db.js";
import { HederaX402Service } from "./hederaX402.js";
import { SepoliaClient } from "./sepolia.js";
import { createAgentHttpServer } from "./server.js";
import { FeePassAgentService } from "./service.js";
import { errorMessage, logJson } from "./utils.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const db = new AgentDatabase(config.SQLITE_PATH);
  const sepolia = new SepoliaClient(config);
  const hedera = new HederaX402Service(config);
  const service = new FeePassAgentService({
    config,
    db,
    sepolia,
    hedera,
    requireBootReconcile: true,
  });

  const server = createAgentHttpServer(service, {
    publicBaseUrl: config.PUBLIC_BASE_URL,
    rateLimitPassPerMin: config.RATE_LIMIT_PASS_PER_MIN,
    rateLimitCheatPerMin: config.RATE_LIMIT_CHEAT_PER_MIN,
    trustProxyHops: config.TRUST_PROXY_HOPS,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logJson("info", "shutdown_started", { signal });
    // Stop accepting new TCP sockets first, then drain in-flight outbox writes & checkpoint WAL
    const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
    await service.gracefulShutdown();
    const forceCloseTimer = setTimeout(() => {
      server.closeAllConnections?.();
    }, 5_000);
    forceCloseTimer.unref();
    await Promise.race([serverClosed, new Promise<void>((resolve) => setTimeout(resolve, 6_000))]);
    clearTimeout(forceCloseTimer);
    logJson("info", "shutdown_complete", { signal });
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  server.listen(config.PORT, config.HOST, () => {
    logJson("info", "agent_listening", {
      host: config.HOST,
      port: config.PORT,
      sepoliaHook: config.SEPOLIA_FEEPASS_HOOK,
      sepoliaSubregistry: config.SEPOLIA_SUBREGISTRY,
      hederaAccountId: config.HEDERA_ACCOUNT_ID,
      hcsTopicId: service.getHcsTopicId(),
      liveSlashDemoArmed: config.ALLOW_LIVE_BOND_SLASH_DEMO,
    });
    void service.bootstrap().catch((err) => {
      logJson("error", "bootstrap_non_fatal_error", { error: errorMessage(err) });
    });
  });
}

main().catch((err) => {
  logJson("error", "fatal_startup_error", { error: errorMessage(err) });
  process.exit(1);
});
