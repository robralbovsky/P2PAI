// In-process Postgres (PGlite = real Postgres compiled to WASM) with just enough of Supabase's
// `auth` schema and roles to run every supabase/migrations/*.sql file, in order, unmodified.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { SqlClient } from "../src/db/postgres";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../supabase/migrations/", import.meta.url));
const MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();

const SUPABASE_STUBS = `
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key, email text, raw_user_meta_data jsonb);
create or replace function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
`;

/** Re-run every migration file (they must be idempotent: users paste them into the SQL editor again). */
export async function applyMigrations(db: PGlite) {
  for (const f of MIGRATIONS) await db.exec(readFileSync(MIGRATIONS_DIR + f, "utf8"));
}

export async function startPglite() {
  const db = new PGlite();
  await db.exec(SUPABASE_STUBS);
  await applyMigrations(db);
  const client: SqlClient = {
    async query(text, params) {
      const r = await db.query<Record<string, unknown>>(text, params as unknown[]);
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    },
    end: () => db.close(),
  };
  return { db, client };
}

/** Create Supabase auth users (the migration's trigger creates their profiles). */
export async function createUsers(db: PGlite, ids: string[]) {
  for (const id of ids) await db.query("insert into auth.users (id, email) values ($1, $2)", [id, `${id.slice(0, 8)}@example.test`]);
}

/** Run `fn` as Supabase's service role (what the web app's Stripe webhook uses), then reset. */
export async function asServiceRole<T>(db: PGlite, fn: () => Promise<T>): Promise<T> {
  await db.exec("set role service_role");
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
  }
}

/** Run `fn` as a signed-in Supabase user (role authenticated + JWT sub), then reset. */
export async function asUser<T>(db: PGlite, userId: string, fn: () => Promise<T>): Promise<T> {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
  await db.exec("set role authenticated");
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
  }
}
