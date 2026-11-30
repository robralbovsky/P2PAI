// Live grid status as shown on the landing page and /host. Pure (no Next/server imports) so it is unit-tested
// from orchestrator/test/production.test.ts.
import { z } from "zod";

const count = z.number().int().nonnegative();

/** The public fields of the orchestrator's /health body. Unknown fields are ignored. */
const HealthBody = z.object({
  ok: z.boolean(),
  status: z.string().optional(),
  nodesOnline: count,
  nodesVerified: count,
  /** Added after the first deploy: an older orchestrator omits it, so the UI hides that number. */
  nodesAvailable: count.optional(),
  models: z.array(z.string()).max(500),
});

/** What /api/grid sends the browser. Validated again on receipt: a CDN or proxy error page must not render. */
const GridStatusBody = z.object({
  reachable: z.boolean(),
  ok: z.boolean(),
  status: z.string().max(64),
  nodesOnline: count,
  nodesVerified: count,
  nodesAvailable: count.nullable(),
  models: z.array(z.string().max(200)).max(500),
  checkedAt: z.string(),
});

export type GridStatus = z.infer<typeof GridStatusBody>;
// reachable: false = the orchestrator did not answer (or answered garbage); ok: true only when reachable and /health says ok.

export const unreachableGrid = (now = new Date()): GridStatus => ({
  reachable: false,
  ok: false,
  status: "unreachable",
  nodesOnline: 0,
  nodesVerified: 0,
  nodesAvailable: null,
  models: [],
  checkedAt: now.toISOString(),
});

/** /health answers 503 with a JSON body when degraded, so the body is parsed whatever the status. */
export function parseGridStatus(body: unknown, now = new Date()): GridStatus {
  const parsed = HealthBody.safeParse(body);
  if (!parsed.success) return unreachableGrid(now);
  const h = parsed.data;
  return {
    reachable: true,
    ok: h.ok,
    status: h.status ?? (h.ok ? "ok" : "degraded"),
    nodesOnline: h.nodesOnline,
    nodesVerified: h.nodesVerified,
    nodesAvailable: h.nodesAvailable ?? null,
    models: [...new Set(h.models)].sort(),
    checkedAt: now.toISOString(),
  };
}

/** Browser side: the /api/grid body, or null if it is not one (extra fields dropped). */
export function parseGridResponse(body: unknown): GridStatus | null {
  const p = GridStatusBody.safeParse(body);
  return p.success ? p.data : null;
}

export type GridTone = "emerald" | "amber" | "zinc";

/**
 * One headline for the grid. Unreachable never shows counts (no "0 nodes" during an outage); a reachable grid
 * with no hosts says so in words instead of a bare zero.
 */
export function gridHeadline(g: GridStatus | null): { tone: GridTone; label: string; showCounts: boolean } {
  if (!g?.reachable) return { tone: "zinc", label: "Grid status unavailable", showCounts: false };
  if (!g.ok) return { tone: "amber", label: "Grid degraded", showCounts: true };
  if (g.nodesOnline === 0) return { tone: "amber", label: "Grid online, waiting for hosts", showCounts: false };
  return { tone: "emerald", label: "Grid online", showCounts: true };
}
