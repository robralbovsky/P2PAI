// /sitemap.xml: the public pages from lib/geo.ts, plus /llms.txt. lastmod is when the page's content last changed
// (PAGE_UPDATED), not the build time, so crawlers aren't told every page changed on each deploy.
import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/env";
import { LAST_VERIFIED, PAGE_UPDATED, PUBLIC_PATHS } from "@/lib/geo";

export default function sitemap(): MetadataRoute.Sitemap {
  const at = (path: string) => new URL(path, SITE_URL).toString();
  return [
    ...PUBLIC_PATHS.map((path) => ({
      url: at(path),
      lastModified: PAGE_UPDATED[path],
      changeFrequency: "weekly" as const,
      priority: path === "/" ? 1 : path === "/buyer" || path.startsWith("/compare/") ? 0.8 : path === "/privacy" ? 0.3 : 0.7,
    })),
    { url: at("/llms.txt"), lastModified: LAST_VERIFIED, changeFrequency: "weekly", priority: 0.5 },
  ];
}
