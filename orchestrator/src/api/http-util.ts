import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly type = "invalid_request_error",
    readonly code: string | null = null,
    readonly extra: { param?: string | null; retryAfterSec?: number } = {},
  ) {
    super(message);
  }
}

const CORS_BASE = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, HTTP-Referer, X-Title",
  "Access-Control-Max-Age": "86400",
};

/**
 * The OpenAI-compatible API (/v1/*) is open to every browser origin: keys are bearer tokens, never cookies, so
 * a page on another site can't use a visitor's credentials. Browser SDKs add their own headers (the OpenAI SDK
 * sends x-stainless-*), so any header is allowed; `*` never covers Authorization, hence it is listed by name.
 * Retry-After is exposed so browser clients can honour it.
 */
const CORS_PUBLIC_API = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, *",
  "Access-Control-Expose-Headers": "Retry-After",
  "Access-Control-Max-Age": "86400",
};

/** Paths served with CORS_PUBLIC_API whatever P2P_CORS_ORIGIN says. */
export const isPublicApiPath = (pathname: string) => pathname === "/v1" || pathname.startsWith("/v1/");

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
export function corsHeaders(origin: string | undefined, allowed: string[], publicApi = false): Record<string, string> {
  if (publicApi) return { ...CORS_PUBLIC_API };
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

/** OpenAI error envelope. Retry-After goes with any error that carries a retry delay (429, 503). */
export function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  type = "invalid_request_error",
  code: string | null = null,
  extra: { param?: string | null; retryAfterSec?: number } = {},
) {
  const headers: Record<string, string> = extra.retryAfterSec ? { "Retry-After": String(Math.max(1, Math.ceil(extra.retryAfterSec))) } : {};
  sendJson(res, status, errorBody(message, type, code, extra.param ?? null), headers);
}

export const errorBody = (message: string, type: string, code: string | null, param: string | null = null) => ({ error: { message, type, param, code } });

export const sendHttpError = (res: ServerResponse, err: HttpError) => sendError(res, err.status, err.message, err.type, err.code, err.extra);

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
