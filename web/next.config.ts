import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // The shared workspace package ships TypeScript source.
  transpilePackages: ["@p2pai/shared"],
};

export default nextConfig;
