import { HOST_WS_PATH, toWsUrl } from "@p2pai/shared";

export const DEFAULT_ORCHESTRATOR_URL = "ws://localhost:8787";

/** Accepts http(s):// (as shown on the dashboard), ws(s):// or a bare host:port; adds /ws/host. */
export function normalizeOrchestratorUrl(input: string): string {
  const u = new URL(toWsUrl(input));
  if (u.pathname === "/" || u.pathname === "") u.pathname = HOST_WS_PATH;
  return u.toString().replace(/\/$/, "");
}
