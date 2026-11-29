import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseCorsOrigins } from "./api/http-util";

const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
// Real env vars win over .env (loadEnvFile does not overwrite existing keys).
if (existsSync(rootEnv) && !process.env.P2P_SKIP_DOTENV) process.loadEnvFile(rootEnv);

const env = (k: string, d?: string) => process.env[k] ?? d;
const num = (k: string, d: number) => {
  const v = process.env[k];
  const n = v === undefined || v === "" ? d : Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for ${k}: ${v}`);
  return n;
};
const bool = (k: string, d: boolean) => {
  const v = process.env[k];
  return v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(v);
};

const orchestratorDir = fileURLToPath(new URL("..", import.meta.url));

export const config = {
  port: num("P2P_PORT", 8787),
  host: env("P2P_HOST", "0.0.0.0")!,
  dbPath: path.resolve(orchestratorDir, env("P2P_DB_PATH", "data/p2pai.sqlite")!),
  /** Supabase Postgres connection (Session pooler URI). Unset = local SQLite. */
  databaseUrl: env("DATABASE_URL"),
  /** require (encrypted, default) | verify (also check CA, see DATABASE_CA_CERT) | disable (local PG). */
  databaseSsl: (env("DATABASE_SSL", "require") as "require" | "verify" | "disable"),
  databaseCaCert: env("DATABASE_CA_CERT"),
  /** Owner of the seeded dev key/token. SQLite: defaults to "local-dev". Postgres: must be a real auth user id. */
  devUserId: env("P2P_DEV_USER_ID"),
  devApiKey: env("P2P_DEV_API_KEY"),
  /** Seeded as a join token owned by devUserId (P2P_JOIN_TOKEN accepted for Phase 1 .env files). */
  devJoinToken: env("P2P_DEV_JOIN_TOKEN") ?? env("P2P_JOIN_TOKEN"),
  adminToken: env("P2P_ADMIN_TOKEN"),
  /** Browser origins allowed to call the HTTP API (comma-separated). "*" = any (dev default). */
  corsOrigins: parseCorsOrigins(env("P2P_CORS_ORIGIN")),
  /**
   * Honour X-Forwarded-For / X-Forwarded-Proto / CF-Connecting-IP: "loopback" (default) trusts them
   * only from 127.0.0.1/::1 (cloudflared on the same VM); true = always; false = never.
   */
  trustProxy: ((v) => (v === undefined || v === "" || v === "loopback" ? "loopback" : /^(1|true|yes|on)$/i.test(v)))(env("P2P_TRUST_PROXY")) as boolean | "loopback",
  requireVerified: bool("P2P_REQUIRE_VERIFIED", true),
  maxAttempts: num("P2P_MAX_ATTEMPTS", 3),
  firstTokenTimeoutMs: num("P2P_FIRST_TOKEN_TIMEOUT_MS", 120_000),
  stallTimeoutMs: num("P2P_STALL_TIMEOUT_MS", 30_000),
  queueTimeoutMs: num("P2P_QUEUE_TIMEOUT_MS", 30_000),
  rebenchIntervalMs: num("P2P_REBENCH_INTERVAL_MS", 6 * 60 * 60 * 1000),
  benchRetryMs: num("P2P_BENCH_RETRY_MS", 10 * 60 * 1000),
  heartbeatIntervalMs: num("P2P_HEARTBEAT_INTERVAL_MS", 10_000),
  /** WS ping interval. Cloudflare Tunnel drops WebSockets idle for ~100 s; 20 s stays far below. */
  wsPingIntervalMs: num("P2P_WS_PING_INTERVAL_MS", 20_000),
  /** On SIGTERM: how long in-flight completions may keep streaming before sockets are cut. */
  shutdownGraceMs: num("P2P_SHUTDOWN_GRACE_MS", 8_000),
  /** /health fails (503) if the database does not answer `select 1` within this time. */
  healthDbTimeoutMs: num("P2P_HEALTH_DB_TIMEOUT_MS", 2_000),
  /** Node is considered dead after this long without any frame. */
  nodeStaleMs: num("P2P_NODE_STALE_MS", 35_000),
  /** Consecutive failures before a node enters cooldown. */
  failureStrikes: num("P2P_FAILURE_STRIKES", 3),
  cooldownMs: num("P2P_COOLDOWN_MS", 5 * 60 * 1000),
  /** Measured tok/s above ceiling * this factor => spoofed hardware claim. */
  spoofTolerance: num("P2P_SPOOF_TOLERANCE", 1.5),
  maxBodyBytes: num("P2P_MAX_BODY_BYTES", 4 * 1024 * 1024),
  logLevel: env("P2P_LOG_LEVEL", "info")!,
};

export type Config = typeof config;
