// Live grid status as shown on the landing page. Pure (no Next/server imports) so it is unit-tested
// from orchestrator/test/production.test.ts.
import { z } from "zod";

/** The public fields of the orchestrator's /health body. Unknown fields are ignored. */
const HealthBody = z.object({
  ok: z.boolean(),
  status: z.string().optional(),
  nodesOnline: z.number().int().nonnegative(),
  nodesVerified: z.number().int().nonnegative(),
  models: z.array(z.string()).max(500),
});

export interface GridStatus {
  /** false = the orchestrator did not answer (or answered garbage). */
  reachable: boolean;
  /** true only when reachable and /health says ok. */
  ok: boolean;
  status: string;
  nodesOnline: number;
  nodesVerified: number;
  models: string[];
  checkedAt: string;
}

export const unreachableGrid = (now = new Date()): GridStatus => ({
  reachable: false,
  ok: false,
  status: "unreachable",
  nodesOnline: 0,
  nodesVerified: 0,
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
    models: [...new Set(h.models)].sort(),
    checkedAt: now.toISOString(),
  };
}
