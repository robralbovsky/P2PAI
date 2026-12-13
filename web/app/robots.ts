// /robots.txt: every public page (comparisons, docs, /ai-info, /llms.txt) is open to all crawlers, and the AI search /
// assistant crawlers are named explicitly so a later blanket rule can't shut them out by accident. Lists in lib/geo.ts.
import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/env";
import { AI_CRAWLERS, PRIVATE_PATHS, PUBLIC_PATHS } from "@/lib/geo";

export default function robots(): MetadataRoute.Robots {
  const allow = ["/", ...PUBLIC_PATHS.filter((p) => p !== "/"), "/llms.txt"];
  const disallow = [...PRIVATE_PATHS];
  return {
    rules: [
      { userAgent: [...AI_CRAWLERS], allow, disallow },
      { userAgent: "*", allow, disallow },
    ],
    sitemap: new URL("/sitemap.xml", SITE_URL).toString(),
    host: SITE_URL.origin,
  };
}
