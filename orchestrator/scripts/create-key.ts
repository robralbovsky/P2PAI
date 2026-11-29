// Create a buyer API key directly in the DB:  npm run key:create -w orchestrator -- "my app"
import { config } from "../src/config";
import { SqliteStore } from "../src/db/sqlite";
import { createApiKey } from "../src/api/admin";

const store = new SqliteStore(config.dbPath);
await store.init();
console.log(JSON.stringify(await createApiKey(store, process.argv[2] ?? "cli"), null, 2));
await store.close();
