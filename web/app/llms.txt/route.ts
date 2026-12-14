// GET /llms.txt: the plain-text summary for LLMs (llmstxt.org). Built from lib/geo.ts so prices and limits come from
// @p2pai/shared, and the model list from the live catalog (falls back to the last verified families if it can't be read).
// Cached at the CDN; the proxy skips this path (no Set-Cookie).
import { PUBLIC_API_URL, SITE_URL } from "@/lib/env";
import { llmsTxt } from "@/lib/geo";
import { getModels } from "@/lib/orchestrator";

export const dynamic = "force-dynamic";

export async function GET() {
  const models = await getModels();
  const served = models?.filter((m) => (m.p2p?.hosts ?? 1) > 0) ?? null;
  const live = served ? [...new Set(served.map((m) => m.id))] : null;
  const toolModels = served ? [...new Set(served.filter((m) => m.supported_parameters?.includes("tools")).map((m) => m.id))] : null;
  const body = llmsTxt({ siteUrl: SITE_URL.origin, apiUrl: PUBLIC_API_URL, models: live, toolModels });
  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400",
    },
  });
}
