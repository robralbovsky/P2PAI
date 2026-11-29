// Mint secrets directly in the configured store (SQLite or DATABASE_URL Postgres):
//   npm run key:create   -w orchestrator -- <userId> [label]
//   npm run token:create -w orchestrator -- <userId> [label]
// In normal use, users create these themselves on the web dashboards.
import { config } from "../src/config";
import { createStore } from "../src/db";
import { createApiKey, createJoinToken } from "../src/api/admin";

const [kind, userId, label = "cli"] = process.argv.slice(2);
if ((kind !== "key" && kind !== "token") || !userId) {
  console.error("usage: create-key.ts <key|token> <userId> [label]");
  process.exit(2);
}
const store = createStore(config);
await store.init();
const out = kind === "key" ? await createApiKey(store, userId, label) : await createJoinToken(store, userId, label);
console.log(JSON.stringify(out, null, 2));
await store.close();
