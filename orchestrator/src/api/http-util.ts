import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly type = "invalid_request_error", readonly code: string | null = null) {
    super(message);
  }
}

const CORS_BASE = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, HTTP-Referer, X-Title",
  "Access-Control-Max-Age": "86400",
};

/** P2P_CORS_ORIGIN: comma-separated origins, or "*" (default). Trailing slashes are ignored. */
export function parseCorsOrigins(raw: string | undefined): string[] {
  const list = (raw ?? "*")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return list.length ? list : ["*"];
}

/**
 * CORS headers for one request. "*" allows any origin (API keys are bearer tokens, never cookies,
 * so a wildcard cannot be abused for CSRF). With an allow-list the matching Origin is echoed back;
 * a non-matching browser origin gets no Allow-Origin header and the browser blocks the response.
 */
export function corsHeaders(origin: string | undefined, allowed: string[]): Record<string, string> {
  if (allowed.includes("*")) return { "Access-Control-Allow-Origin": "*", ...CORS_BASE };
  const headers: Record<string, string> = { Vary: "Origin", ...CORS_BASE };
  if (origin && allowed.includes(origin.replace(/\/+$/, ""))) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

const isLoopback = (addr: string | undefined) =>
  !!addr && (addr === "::1" || addr.startsWith("127.") || addr.startsWith("::ffff:127."));

const firstHeader = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(",")[0]?.trim() || undefined;

/**
 * Forwarded headers are only honoured from a trusted proxy: `trustProxy` true, or (default) the
 * direct peer is loopback — which is exactly the cloudflared-on-the-same-VM setup. Anyone else
 * could forge them.
 */
export function proxyInfo(req: IncomingMessage, trustProxy: boolean | "loopback"): { ip: string | undefined; proto: "http" | "https" } {
  const peer = req.socket.remoteAddress;
  const trusted = trustProxy === true || (trustProxy === "loopback" && isLoopback(peer));
  const direct = { ip: peer, proto: ("encrypted" in req.socket && req.socket.encrypted ? "https" : "http") as "http" | "https" };
  if (!trusted) return direct;
  const ip = firstHeader(req.headers["cf-connecting-ip"]) ?? firstHeader(req.headers["x-forwarded-for"]) ?? peer;
  const fwdProto = firstHeader(req.headers["x-forwarded-proto"])?.toLowerCase();
  return { ip, proto: fwdProto === "https" || fwdProto === "wss" ? "https" : fwdProto === "http" || fwdProto === "ws" ? "http" : direct.proto };
}

/** CORS headers are set per request in server.ts (res.setHeader) and merged by writeHead. */
export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...headers });
  res.end(data);
}

/** OpenAI error envelope. */
export function sendError(res: ServerResponse, status: number, message: string, type = "invalid_request_error", code: string | null = null) {
  sendJson(res, status, { error: { message, type, param: null, code } });
}

export async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, `Request body exceeds ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  if (!size) throw new HttpError(400, "Request body is empty");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body is not valid JSON");
  }
}

export function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1]?.trim() ?? null;
}
