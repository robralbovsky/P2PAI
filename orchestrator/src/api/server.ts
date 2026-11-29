import { createServer, type Server } from "node:http";
import { HOST_WS_PATH } from "@p2pai/shared";
import { log } from "../log";
import type { Registry } from "../nodes/registry";
import type { AdminApi } from "./admin";
import { CORS_HEADERS, HttpError, sendError, sendJson } from "./http-util";
import type { OpenAiApi } from "./openai";

export function createHttpServer(deps: { registry: Registry; openai: OpenAiApi; admin: AdminApi }): Server {
  const { registry, openai, admin } = deps;
  const startedAt = Date.now();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    try {
      if (method === "OPTIONS") {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }
      if (method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
        const online = registry.online();
        return sendJson(res, 200, {
          ok: true,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          nodesOnline: online.length,
          nodesVerified: online.filter((s) => s.verified && !s.quarantined).length,
          models: registry.listModels().map((m) => m.id),
        });
      }
      if (method === "GET" && url.pathname === "/v1/models") return openai.models(res);
      if (method === "POST" && url.pathname === "/v1/chat/completions") return await openai.chatCompletions(req, res);
      if (await admin.handle(req, res, url)) return;
      throw new HttpError(404, `Unknown route ${method} ${url.pathname}`, "invalid_request_error", "not_found");
    } catch (err) {
      if (err instanceof HttpError) return sendError(res, err.status, err.message, err.type, err.code);
      log.error("unhandled request error", { path: url.pathname, err: err instanceof Error ? err.stack : String(err) });
      if (!res.headersSent) sendError(res, 500, "Internal server error", "server_error");
      else res.end();
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname === HOST_WS_PATH) registry.handleUpgrade(req, socket, head);
    else socket.destroy();
  });
  // Long streams must not be cut by Node's default request timeout.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  return server;
}
