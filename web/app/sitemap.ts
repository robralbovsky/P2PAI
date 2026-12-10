// /sitemap.xml: the public pages from lib/geo.ts, plus /llms.txt.
import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/env";
import { LAST_VERIFIED, PUBLIC_PATHS } from "@/lib/geo";

export default function sitemap(): MetadataRoute.Sitemap {
  const at = (path: string) => new URL(path, SITE_URL).toString();
  return [
    ...PUBLIC_PATHS.map((path) => ({
      url: at(path),
      lastModified: path.startsWith("/compare/") || path === "/ai-info" ? LAST_VERIFIED : undefined,
      changeFrequency: "weekly" as const,
      priority: path === "/" ? 1 : path.startsWith("/compare/") ? 0.8 : 0.7,
    })),
    { url: at("/llms.txt"), lastModified: LAST_VERIFIED, changeFrequency: "weekly", priority: 0.5 },
  ];
}
