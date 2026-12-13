import { createServer, type Server } from "node:http";
import { HOST_WS_PATH } from "@p2pai/shared";
import type { Config } from "../config";
import type { Store } from "../db/store";
import { log } from "../log";
import { publicMetrics } from "../metrics";
import type { Registry } from "../nodes/registry";
import type { AdminApi } from "./admin";
import type { BatchApi } from "./batches";
import { foundingSlotsReader } from "./founding";
import { HttpError, corsHeaders, isPublicApiPath, proxyInfo, sendError, sendHttpError, sendJson } from "./http-util";
import type { OpenAiApi } from "./openai";

export interface HttpDeps {
  registry: Registry;
  openai: OpenAiApi;
  admin: AdminApi;
  batches: BatchApi;
  store: Store;
  cfg: Pick<Config, "corsOrigins" | "trustProxy" | "healthDbTimeoutMs">;
}

/** Shared with app.ts so shutdown can drain: stop taking work, then wait for in-flight completions. */
export interface ServerState {
  draining: boolean;
  inflight: number;
}

export type HttpServer = Server & { state: ServerState };

/** Retry-After while draining: systemd restarts the orchestrator within a few seconds. */
export const RESTART_RETRY_AFTER_SEC = 5;

/** `select 1` with a deadline. Returns a generic reason only: driver errors can contain hostnames. */
export async function checkDb(store: Store, timeoutMs: number): Promise<{ ok: true; latencyMs: number } | { ok: false; error: "timeout" | "unreachable" }> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs)));
    const res = await Promise.race([store.ping().then(() => "ok" as const), timeout]);
    if (res === "timeout") {
      log.warn("health: database ping timed out", { kind: store.kind, timeoutMs });
      return { ok: false, error: "timeout" };
    }
    return { ok: true, latencyMs: Date.now() - started };
  } catch (err) {
    log.warn("health: database ping failed", { kind: store.kind, err: err instanceof Error ? err.message : String(err) });
    return { ok: false, error: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

export function createHttpServer(deps: HttpDeps): HttpServer {
  const { registry, openai, admin, batches, store, cfg } = deps;
  const startedAt = Date.now();
  const state: ServerState = { draining: false, inflight: 0 };
  const foundingSlots = foundingSlotsReader(store);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    for (const [k, v] of Object.entries(corsHeaders(req.headers.origin, cfg.corsOrigins, isPublicApiPath(url.pathname)))) res.setHeader(k, v);
    try {
      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
        const db = await checkDb(store, cfg.healthDbTimeoutMs);
        const online = registry.online();
        const ok = db.ok && !state.draining;
        return sendJson(
          res,
          ok ? 200 : 503,
          {
            ok,
            status: state.draining ? "shutting_down" : db.ok ? "ok" : "db_unavailable",
            uptimeSec: Math.round((Date.now() - startedAt) / 1000),
            db: { kind: store.kind, ...db },
            nodesOnline: online.length,
            nodesVerified: online.filter((s) => s.verified && !s.quarantined).length,
            nodesAvailable: registry.availableCount(),
            models: registry.listModels().map((m) => m.id),
          },
          { "Cache-Control": "no-store" },
        );
      }
      if (method === "GET" && url.pathname === "/v1/models") return openai.models(res);
      // Public, like OpenRouter's own provider pages: rates only, no request counts (those are on /admin/metrics).
      if (method === "GET" && url.pathname === "/network/metrics") {
        return sendJson(res, 200, publicMetrics(openai.metrics.snapshot()), { "Cache-Control": "public, max-age=15" });
      }
      if (method === "GET" && url.pathname === "/network/openrouter/models") return openai.openRouterModels(res);
      if (method === "GET" && url.pathname === "/network/founding-hosts") {
        // Public: the count only. Who holds a slot and what they are owed is operator-only (scripts/).
        const slots = await foundingSlots().catch(() => null);
        if (!slots) throw new HttpError(503, "Founding host count unavailable, retry shortly", "server_error", "service_unavailable");
        return sendJson(res, 200, slots, { "Cache-Control": "public, max-age=30" });
      }
      if (method === "POST" && url.pathname === "/v1/chat/completions") {
        if (state.draining) {
          throw new HttpError(503, "Orchestrator is restarting, retry in a few seconds", "server_error", "service_unavailable", { retryAfterSec: RESTART_RETRY_AFTER_SEC });
        }
        state.inflight++;
        try {
          return await openai.chatCompletions(req, res);
        } finally {
          state.inflight--;
        }
      }
      if (await batches.handle(req, res, url, state.draining)) return;
      if (await admin.handle(req, res, url)) return;
      throw new HttpError(404, `Unknown route ${method} ${url.pathname}`, "invalid_request_error", "not_found");
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) return sendHttpError(res, err);
        log.warn("error after the response started", { path: url.pathname, status: err.status, err: err.message });
        return void res.end();
      }
      log.error("unhandled request error", {
        path: url.pathname,
        ip: proxyInfo(req, cfg.trustProxy).ip,
        err: err instanceof Error ? err.stack : String(err),
      });
      if (!res.headersSent) sendError(res, 500, "Internal server error", "server_error", "internal_error");
      else res.end();
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname === HOST_WS_PATH && !state.draining) registry.handleUpgrade(req, socket, head, proxyInfo(req, cfg.trustProxy).ip);
    else socket.destroy();
  });
  // Long streams must not be cut by Node's default request timeout.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  // Above Cloudflare's own keep-alive to the origin, so the tunnel never reuses a socket we just closed.
  server.keepAliveTimeout = 65_000;
  return Object.assign(server, { state });
}
