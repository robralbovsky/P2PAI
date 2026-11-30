// GET /api/founding-slots → { slots, claimed } for the /host Founding Host Beta meter. Proxies the
// orchestrator's public /network/founding-hosts server-side (no browser CORS needed); the CDN caches it
// for 30 s and the orchestrator caches its query for 60 s, so page views never reach the database.
import { PUBLIC_API_URL } from "@/lib/env";
import { parseFoundingSlots } from "@/lib/founding";

export const dynamic = "force-dynamic";

const CACHE = "public, max-age=0, s-maxage=30, stale-while-revalidate=60";

export async function GET() {
  try {
    const res = await fetch(`${PUBLIC_API_URL}/network/founding-hosts`, { cache: "no-store", signal: AbortSignal.timeout(3000) });
    const slots = res.ok ? parseFoundingSlots(await res.json()) : null;
    if (slots) return Response.json(slots, { headers: { "Cache-Control": CACHE } });
    console.warn(`[api/founding-slots] ${PUBLIC_API_URL}/network/founding-hosts answered ${res.status} without a valid body`);
  } catch (err) {
    console.warn(`[api/founding-slots] ${PUBLIC_API_URL}/network/founding-hosts unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  return Response.json({ error: "unavailable" }, { status: 503, headers: { "Cache-Control": "public, max-age=0, s-maxage=5" } });
}
