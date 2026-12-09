// Composition root, separate from index.ts so tests/scripts can boot it programmatically.
import { hashSecret } from "@p2pai/shared/keys";
import { MICROCENTS_PER_USD } from "@p2pai/shared/pricing";
import type { Config } from "./config";
import { createStore } from "./db";
import { SqliteStore } from "./db/sqlite";
import type { Store } from "./db/store";
import { createNotifier, startAlerts } from "./alerts";
import { AdminApi } from "./api/admin";
import { BatchApi } from "./api/batches";
import { foundingSlotsReader } from "./api/founding";
import { OpenAiApi } from "./api/openai";
import { createHttpServer } from "./api/server";
import { BatchRunner } from "./inference/batch-runner";
import { Dispatcher } from "./inference/dispatcher";
import { log } from "./log";
import { startAvailabilitySampler } from "./metrics";
import { Registry } from "./nodes/registry";
import { Verifier } from "./nodes/verifier";
import { newId } from "./util/ids";

/** SQLite dev user's starting balance: bought credit (not starter credit), so local hosts earn payouts too. */
const DEV_CREDIT_MICROCENTS = 100 * MICROCENTS_PER_USD;

/**
 * Dev convenience: seed P2P_DEV_API_KEY / P2P_DEV_JOIN_TOKEN as secrets owned by a dev user, so the
 * local quick-start works without the web dashboard. On Postgres this only happens when
 * P2P_DEV_USER_ID names a real Supabase auth user (foreign keys require it).
 */
async function seedDevSecrets(cfg: Config, store: Store) {
  const userId = cfg.devUserId ?? (store.kind === "sqlite" ? "local-dev" : undefined);
  if (!userId) {
    if (cfg.devApiKey || cfg.devJoinToken) log.info("Postgres mode: dev key/token not seeded (set P2P_DEV_USER_ID to a Supabase user id to enable)");
    return;
  }
  // SQLite has no Stripe or signup trigger; without this the dev key would get 402 on its first request.
  if (store instanceof SqliteStore && !(await store.getCreditBalance(userId))) {
    await store.setDevCredits(userId, { balanceMicrocents: DEV_CREDIT_MICROCENTS, promoMicrocents: 0 });
    log.info("seeded dev credit", { userId, usd: DEV_CREDIT_MICROCENTS / MICROCENTS_PER_USD });
  }
  if (cfg.devApiKey && !(await store.apiKeyExists(hashSecret(cfg.devApiKey)))) {
    await store.createApiKey({ id: newId("key", 8), userId, hash: hashSecret(cfg.devApiKey), prefix: cfg.devApiKey.slice(0, 12), label: "dev (P2P_DEV_API_KEY)" });
    log.info("seeded dev API key", { userId });
  }
  if (cfg.devJoinToken && !(await store.joinTokenExists(hashSecret(cfg.devJoinToken)))) {
    await store.createJoinToken({ id: newId("jt", 8), userId, hash: hashSecret(cfg.devJoinToken), prefix: cfg.devJoinToken.slice(0, 12), label: "dev (P2P_DEV_JOIN_TOKEN)", expiresAt: null });
    log.info("seeded dev join token", { userId });
  }
}

export async function startOrchestrator(cfg: Config, store: Store = createStore(cfg)) {
  await store.init();
  log.info("store ready", { kind: store.kind });

  // Self-healing on boot: nothing from a previous process is live anymore.
  const offline = await store.markAllNodesOffline();
  const aborted = await store.abortRunningRequests();
  if (offline || aborted) log.info("recovered from previous run", { nodesMarkedOffline: offline, requestsAborted: aborted });

  await seedDevSecrets(cfg, store);

  const registry = new Registry(store, cfg);
  const verifier = new Verifier(store, registry, cfg);
  const dispatcher = new Dispatcher(store, registry, verifier, cfg);
  const openai = new OpenAiApi(store, registry, dispatcher, cfg);
  const batchRunner = new BatchRunner(store, openai, cfg);
  const server = createHttpServer({
    registry,
    openai,
    admin: new AdminApi(store, registry, cfg, openai.metrics),
    batches: new BatchApi(store, openai, cfg, () => batchRunner.kick()),
    store,
    cfg,
  });
  // Uncached reader: the public counter caches 60 s, but an alert must see the claim the moment it happens.
  const alerts = startAlerts(createNotifier({ webhookUrl: cfg.discordWebhookUrl }), registry, foundingSlotsReader(store, { ttlMs: 0 }));
  await alerts.ready; // founding baseline before any node can verify, so a restart announces nothing
  verifier.start();
  batchRunner.start();
  const sampler = startAvailabilitySampler(openai.metrics, registry);
  // A host becoming idle may unblock batch work, so look right away instead of on the next tick.
  registry.on("change", () => batchRunner.kick());

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : cfg.port;
  log.info("orchestrator listening", {
    api: `http://localhost:${port}/v1`,
    hostsWs: `ws://localhost:${port}/ws/host`,
    bind: cfg.host,
    corsOrigins: cfg.corsOrigins.join(","),
    trustProxy: cfg.trustProxy,
    requireVerified: cfg.requireVerified,
    store: store.kind === "sqlite" ? cfg.dbPath : "postgres (DATABASE_URL)",
  });

  if (cfg.corsOrigins.includes("*") && process.env.NODE_ENV === "production") {
    log.warn("P2P_CORS_ORIGIN is '*'; set it to your web origin(s) in production, e.g. https://your-app.vercel.app");
  }

  /**
   * Graceful shutdown (systemd stop/restart): refuse new work, let running completions finish for up
   * to shutdownGraceMs, then close host sockets (1012 → agents reconnect), HTTP, and the DB pool.
   */
  let stopping: Promise<void> | null = null;
  const stop = () =>
    (stopping ??= (async () => {
      server.state.draining = true;
      alerts.stop(); // before registry.stop(): closing every host socket is not a "grid empty" outage
      sampler.stop(); // likewise not an availability gap
      verifier.stop();
      await batchRunner.stop(); // in-flight batch lines are aborted and run again after the restart
      const closed = new Promise<void>((r) => server.close(() => r())); // stop accepting connections
      server.closeIdleConnections();
      const deadline = Date.now() + cfg.shutdownGraceMs;
      if (server.state.inflight) log.info("draining in-flight requests", { inflight: server.state.inflight, graceMs: cfg.shutdownGraceMs });
      while (server.state.inflight > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      if (server.state.inflight) log.warn("grace period over; cutting remaining requests", { inflight: server.state.inflight });
      registry.stop(); // in-flight jobs fail over → none left → they end with an error event
      server.closeAllConnections();
      await closed;
      try {
        await store.markAllNodesOffline();
      } catch (err) {
        log.warn("could not mark nodes offline during shutdown", { err: String(err) });
      }
      await store.close();
      log.info("orchestrator stopped");
    })());
  return { server, port, registry, store, stop };
}
