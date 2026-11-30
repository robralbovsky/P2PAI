// GET /api/grid → live grid status for the landing page and /host. Proxies the orchestrator's public /health
// server-side, so browsers need no CORS allowance and the CDN absorbs traffic spikes (15 s cache); page views
// never reach the orchestrator or its database directly.
import { PUBLIC_API_URL } from "@/lib/env";
import { parseGridStatus, unreachableGrid } from "@/lib/grid";

export const dynamic = "force-dynamic";

const CACHE = "public, max-age=0, s-maxage=15, stale-while-revalidate=30";
// Short, so a recovering orchestrator shows up quickly.
const DOWN_CACHE = "public, max-age=0, s-maxage=5";

export async function GET() {
  let grid = unreachableGrid();
  try {
    const res = await fetch(`${PUBLIC_API_URL}/health`, { cache: "no-store", signal: AbortSignal.timeout(3000) });
    // /health answers 503 with a JSON body when degraded; a tunnel/CDN error page is HTML and fails here.
    grid = parseGridStatus(await res.json().catch(() => null));
    if (!grid.reachable) console.warn(`[api/grid] ${PUBLIC_API_URL}/health answered ${res.status} without a /health body`);
  } catch (err) {
    console.warn(`[api/grid] ${PUBLIC_API_URL}/health unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  return Response.json(grid, { headers: { "Cache-Control": grid.reachable ? CACHE : DOWN_CACHE } });
}
