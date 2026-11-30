// GET /api/grid → live grid status for the landing page. Proxies the orchestrator's public /health
// server-side, so browsers need no CORS allowance and the CDN absorbs traffic spikes (15 s cache).
import { PUBLIC_API_URL } from "@/lib/env";
import { parseGridStatus, unreachableGrid } from "@/lib/grid";

export const dynamic = "force-dynamic";

const CACHE = "public, max-age=0, s-maxage=15, stale-while-revalidate=30";

export async function GET() {
  try {
    const res = await fetch(`${PUBLIC_API_URL}/health`, { cache: "no-store", signal: AbortSignal.timeout(3000) });
    const body: unknown = await res.json();
    return Response.json(parseGridStatus(body), { headers: { "Cache-Control": CACHE } });
  } catch (err) {
    console.warn(`[api/grid] ${PUBLIC_API_URL}/health unreachable: ${err instanceof Error ? err.message : String(err)}`);
    // Short cache so a recovering orchestrator shows up quickly.
    return Response.json(unreachableGrid(), { headers: { "Cache-Control": "public, max-age=0, s-maxage=5" } });
  }
}
