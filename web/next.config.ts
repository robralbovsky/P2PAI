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
};

export default nextConfig;
