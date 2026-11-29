import type { Config } from "../config";
import { PostgresStore, pgClient } from "./postgres";
import { SqliteStore } from "./sqlite";
import type { Store } from "./store";

/** DATABASE_URL set → Supabase Postgres; otherwise the local SQLite file. */
export function createStore(cfg: Config): Store {
  if (cfg.databaseUrl) {
    return new PostgresStore(pgClient(cfg.databaseUrl, { ssl: cfg.databaseSsl, caFile: cfg.databaseCaCert }));
  }
  return new SqliteStore(cfg.dbPath);
}
