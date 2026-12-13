import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

// Monorepo root (one level up). On Vercel (Root Directory = "web") this makes Turbopack and output
// file tracing include ../shared and the hoisted ../node_modules instead of stopping at web/.
const monorepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // The shared workspace package ships TypeScript source.
  transpilePackages: ["@p2pai/shared"],
  turbopack: { root: monorepoRoot },
  outputFileTracingRoot: monorepoRoot,
  // One canonical origin for search engines and referral cookies: www.vramgrid.com → vramgrid.com (308, path and
  // query kept, so ?ref= survives). Config redirects run before proxy.ts. Inert until the www record points at Vercel.
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "www.vramgrid.com" }],
        destination: "https://vramgrid.com/:path*",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
