import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { z } from "zod";
import {
  DEFAULT_BATCH_MAX_FILE_BYTES,
  DEFAULT_BATCH_MAX_REQUESTS,
  DEFAULT_BATCH_MAX_STORAGE_BYTES,
  DEFAULT_BATCH_RETENTION_MS,
  DEFAULT_FAILOVER_WAIT_MS,
  DEFAULT_MAX_CONCURRENT_PER_USER,
  DEFAULT_QUEUE_TIMEOUT_MS,
  DEFAULT_RATE_LIMIT_RPM,
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
} from "@p2pai/shared/limits";
import { type ModelPriceOverrides, perMillionUsdToMicrocents } from "@p2pai/shared/pricing";
import { parseCorsOrigins } from "./api/http-util";
import { parseOpenRouterModels } from "./api/openrouter";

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

/**
 * P2P_MODEL_PRICES: JSON object, model id → USD per 1M tokens, e.g.
 * {"my-org/rare-finetune-70b": {"prompt": 0.5, "completion": 1.5}}. Prices must be multiples of $0.01 / 1M.
 */
const UsdPerMillion = z.number().refine((v) => perMillionUsdToMicrocents(v) !== null, "must be >= 0 and a multiple of 0.01");
const ModelPricesJson = z.record(z.string().min(1), z.object({ prompt: UsdPerMillion, completion: UsdPerMillion }).strict());
export function parseModelPrices(raw: string | undefined): ModelPriceOverrides {
  if (!raw || !raw.trim()) return {};
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`P2P_MODEL_PRICES is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = ModelPricesJson.safeParse(json);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw new Error(`Invalid P2P_MODEL_PRICES at ${i?.path.join(".") || "(root)"}: ${i?.message ?? "bad value"}`);
  }
  return Object.fromEntries(
    Object.entries(parsed.data).map(([model, p]) => [
      model,
      { promptMicrocentsPerToken: perMillionUsdToMicrocents(p.prompt)!, completionMicrocentsPerToken: perMillionUsdToMicrocents(p.completion)! },
    ]),
  );
}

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
  /** How long a new request waits for a free host before 429 no_capacity (default 0: at once, see shared/src/limits.ts). */
  queueTimeoutMs: num("P2P_QUEUE_TIMEOUT_MS", DEFAULT_QUEUE_TIMEOUT_MS),
  /** How long a failover attempt waits for another free host before the request fails (503 upstream_failed). */
  failoverWaitMs: num("P2P_FAILOVER_WAIT_MS", DEFAULT_FAILOVER_WAIT_MS),
  /**
   * Requests that offer tools: first-token and stall timeouts are raised to at least this. Ollama sends a tool call
   * only when it is complete, so a host writing a long call (a whole file as an argument) streams nothing meanwhile.
   */
  toolCallTimeoutMs: num("P2P_TOOL_CALL_TIMEOUT_MS", DEFAULT_TOOL_CALL_TIMEOUT_MS),
  /**
   * Non-streaming requests still running after this long get their 200 headers and a newline every 15 s
   * (JSON allows leading whitespace), so Cloudflare's 100 s wait for the first byte never turns them into a
   * 524 HTML page. After that, an error is sent as an OpenAI error body with status 200.
   */
  nonStreamKeepaliveMs: num("P2P_NONSTREAM_KEEPALIVE_MS", 60_000),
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
  /** Requests per minute per API key (token bucket; 0 = unlimited). 429 + Retry-After above it. */
  rateLimitRpm: num("P2P_RATE_LIMIT_RPM", DEFAULT_RATE_LIMIT_RPM),
  /** Interactive requests one account may have running at once (0 = unlimited). Batch work is paced separately. */
  maxConcurrentPerUser: num("P2P_MAX_CONCURRENT_PER_USER", DEFAULT_MAX_CONCURRENT_PER_USER),
  /**
   * Completion tokens a request without max_tokens is assumed to use when reserving its cost. When the balance
   * can't cover even that, max_tokens is lowered to what the balance can pay for.
   */
  reserveCompletionTokens: num("P2P_RESERVE_COMPLETION_TOKENS", 4096),
  /** Per-model prices that override the size tiers (see parseModelPrices). */
  modelPrices: parseModelPrices(env("P2P_MODEL_PRICES")),
  /** Models offered in the OpenRouter provider feed, with the ids OpenRouter needs (see parseOpenRouterModels). null = all served. */
  openRouterModels: parseOpenRouterModels(env("P2P_OPENROUTER_MODELS")),
  /** Batch API: largest input file, how many batch requests run at once, how long files are kept. */
  batchMaxFileBytes: num("P2P_BATCH_MAX_FILE_BYTES", DEFAULT_BATCH_MAX_FILE_BYTES),
  batchMaxRequests: num("P2P_BATCH_MAX_REQUESTS", DEFAULT_BATCH_MAX_REQUESTS),
  batchConcurrency: num("P2P_BATCH_CONCURRENCY", 2),
  batchRetentionMs: num("P2P_BATCH_RETENTION_MS", DEFAULT_BATCH_RETENTION_MS),
  /** Batch API: most bytes of files (inputs and results) one account may keep stored at once. */
  batchMaxStorageBytes: num("P2P_BATCH_MAX_STORAGE_BYTES", DEFAULT_BATCH_MAX_STORAGE_BYTES),
  /** Discord webhook for operator alerts (new verified host, founding slot claimed, grid empty/recovered). Unset = off. */
  discordWebhookUrl: env("P2P_DISCORD_WEBHOOK_URL") || undefined,
  logLevel: env("P2P_LOG_LEVEL", "info")!,
};

export type Config = typeof config;
