// Orchestrator URL forms. One public origin serves both the HTTP API (buyers, curl, SDKs) and the
// host WebSocket; behind Cloudflare that is https:// for HTTP and wss:// for agents.

function parse(input: string): URL {
  const trimmed = input.trim();
  return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
}

const strip = (u: URL) => u.toString().replace(/\/+$/, "");

/** http:// → ws://, https:// → wss:// (ws/wss kept). For the agent's --orchestrator flag. */
export function toWsUrl(input: string): string {
  const u = parse(input);
  if (u.protocol === "http:") u.protocol = "ws:";
  else if (u.protocol === "https:") u.protocol = "wss:";
  else if (u.protocol !== "ws:" && u.protocol !== "wss:") throw new Error(`Unsupported orchestrator URL scheme: ${u.protocol}`);
  return strip(u);
}

/** ws:// → http://, wss:// → https:// (http/https kept). For curl, SDK base URLs and server fetches. */
export function toHttpUrl(input: string): string {
  const u = parse(input);
  if (u.protocol === "ws:") u.protocol = "http:";
  else if (u.protocol === "wss:") u.protocol = "https:";
  else if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`Unsupported orchestrator URL scheme: ${u.protocol}`);
  return strip(u);
}
