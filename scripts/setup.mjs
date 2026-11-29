// Creates .env with random secrets. Idempotent: never overwrites existing values.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const path = new URL("../.env", import.meta.url);
const rand = (n) => randomBytes(n).toString("hex");
const defaults = {
  P2P_PORT: "8787",
  P2P_HOST: "0.0.0.0",
  P2P_ORCHESTRATOR_URL: "ws://localhost:8787",
  P2P_DEV_API_KEY: `sk-p2p-dev-${rand(16)}`,
  P2P_JOIN_TOKEN: `join-${rand(16)}`,
  P2P_ADMIN_TOKEN: `admin-${rand(16)}`,
  P2P_REQUIRE_VERIFIED: "true",
};

const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
const present = new Set(
  existing.split(/\r?\n/).map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=/)?.[1]).filter(Boolean),
);
const added = Object.entries(defaults).filter(([k]) => !present.has(k));
if (added.length) {
  const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
  writeFileSync(path, existing + prefix + added.map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
}
console.log(added.length ? `.env updated (${added.map(([k]) => k).join(", ")})` : ".env already complete");
console.log("Read a value with:  npm run -s env:get P2P_DEV_API_KEY");
