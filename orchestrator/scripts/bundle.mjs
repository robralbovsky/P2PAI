// Production build: one ESM file at orchestrator/dist/index.mjs, run by systemd with plain `node`
// (no tsx at runtime). npm dependencies stay external (installed by `npm ci`); the workspace
// package @p2pai/shared ships TypeScript source, so it is bundled in.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const external = Object.keys(pkg.dependencies).filter((d) => !d.startsWith("@p2pai/"));

await build({
  entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
  outfile: fileURLToPath(new URL("../dist/index.mjs", import.meta.url)),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  external,
  // dist/ sits at the same depth as src/, so config.ts's import.meta.url-relative paths
  // (../../.env, ../data) resolve identically in both.
  banner: { js: "import { createRequire as __p2pCreateRequire } from 'node:module'; const require = __p2pCreateRequire(import.meta.url);" },
  logLevel: "info",
});
