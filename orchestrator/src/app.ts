// Composition root, separate from index.ts so tests/scripts can boot it programmatically.
import type { Config } from "./config";
import { SqliteStore } from "./db/sqlite";
import type { Store } from "./db/store";
import { AdminApi } from "./api/admin";
import { OpenAiApi } from "./api/openai";
import { createHttpServer } from "./api/server";
import { Dispatcher } from "./inference/dispatcher";
import { log } from "./log";
import { Registry } from "./nodes/registry";
import { Verifier } from "./nodes/verifier";
import { newId, sha256 } from "./util/ids";

export async function startOrchestrator(cfg: Config, store: Store = new SqliteStore(cfg.dbPath)) {
  await store.init();

  // Self-healing on boot: nothing from a previous process is live anymore.
  const offline = await store.markAllNodesOffline();
  const aborted = await store.abortRunningRequests();
  if (offline || aborted) log.info("recovered from previous run", { nodesMarkedOffline: offline, requestsAborted: aborted });

  if (cfg.devApiKey && !(await store.apiKeyExists(sha256(cfg.devApiKey)))) {
    await store.createApiKey({ id: newId("key", 8), hash: sha256(cfg.devApiKey), label: "dev (P2P_DEV_API_KEY)" });
    log.info("seeded dev API key from P2P_DEV_API_KEY");
  }
  if (!cfg.joinToken) log.warn("P2P_JOIN_TOKEN not set: new hosts cannot enroll (run `npm run setup`)");

  const registry = new Registry(store, cfg);
  const verifier = new Verifier(store, registry, cfg);
  const dispatcher = new Dispatcher(store, registry, verifier, cfg);
  const server = createHttpServer({
    registry,
    openai: new OpenAiApi(store, registry, dispatcher, cfg),
    admin: new AdminApi(store, registry, cfg),
  });
  verifier.start();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : cfg.port;
  log.info("orchestrator listening", {
    api: `http://localhost:${port}/v1`,
    hostsWs: `ws://localhost:${port}/ws/host`,
    requireVerified: cfg.requireVerified,
    db: cfg.dbPath,
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    verifier.stop();
    registry.stop();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await store.markAllNodesOffline();
    await store.close();
  };
  return { server, port, registry, store, stop };
}
