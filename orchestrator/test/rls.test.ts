// Row Level Security in supabase/migrations/001_init.sql, exercised as real `authenticated`
// users on Postgres (PGlite). This is what protects the web app's direct Supabase access.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { asUser, createUsers, startPglite } from "./pglite";

const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // host
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // buyer

describe("RLS policies (001_init.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);

  before(async () => {
    ({ db } = await startPglite());
    await createUsers(db, [ALICE, BOB]);
    // Orchestrator-side writes (owner role, bypasses RLS)
    await q("insert into nodes (id, user_id, secret_hash, name) values ('node-alice', $1, 'secret', 'air')", [ALICE]);
    await q("insert into nodes (id, user_id, secret_hash, name) values ('node-bob', $1, 'secret', 'pc')", [BOB]);
    await q("insert into api_keys (id, user_id, key_hash, key_prefix) values ('key-bob', $1, 'hash-b', 'sk-p2p-bbbbb')", [BOB]);
    await q("insert into join_tokens (id, user_id, token_hash, token_prefix) values ('jt-alice', $1, 'hash-a', 'jt-p2p-aaaaa')", [ALICE]);
    await q("insert into requests (id, api_key_id, user_id, model, stream, status) values ('req-1', 'key-bob', $1, 'm', true, 'completed')", [BOB]);
    await q(
      `insert into usage_ledger (request_id, kind, status, model, node_id, host_user_id, api_key_id, buyer_user_id,
         prompt_tokens, completion_tokens, cost_microcents, payout_microcents, duration_ms)
       values ('req-1', 'inference', 'completed', 'm', 'node-alice', $1, 'key-bob', $2, 10, 20, 140, 112, 500)`,
      [ALICE, BOB],
    );
  });
  after(() => db.close());

  it("creates a profile for every new auth user", async () => {
    assert.equal((await q("select count(*)::int as n from profiles")).rows[0]!.n, 2);
  });

  it("hosts see only their own nodes and never the node secret", async () => {
    await asUser(db, ALICE, async () => {
      const { rows } = await q("select id, name, verified from nodes");
      assert.deepEqual(rows.map((r) => r.id), ["node-alice"]);
      await assert.rejects(q("select secret_hash from nodes"), /permission denied/);
    });
  });

  it("join tokens: own rows only, hash hidden, cannot create for someone else", async () => {
    await asUser(db, BOB, async () => {
      assert.equal((await q("select id from join_tokens")).rows.length, 0);
      await assert.rejects(
        q("insert into join_tokens (user_id, token_hash, token_prefix) values ($1, 'x', 'jt-p2p-x')", [ALICE]),
        /row-level security/,
      );
    });
    await asUser(db, ALICE, async () => {
      await assert.rejects(q("select token_hash from join_tokens"), /permission denied/);
      const ins = await q("insert into join_tokens (user_id, token_hash, token_prefix, label) values ($1, 'hash-a2', 'jt-p2p-zzzzz', 'mbp') returning id", [ALICE]);
      assert.equal(ins.rows.length, 1);
      await q("update join_tokens set revoked_at = now() where id = 'jt-alice'");
    });
    assert.notEqual((await q("select revoked_at from join_tokens where id = 'jt-alice'")).rows[0]!.revoked_at, null);
  });

  it("api keys: buyers create and revoke their own, cannot touch others' or read hashes", async () => {
    await asUser(db, ALICE, async () => {
      assert.equal((await q("select id from api_keys")).rows.length, 0);
      const upd = await q("update api_keys set revoked_at = now() where id = 'key-bob'");
      assert.equal(upd.affectedRows, 0, "RLS hides Bob's key from Alice");
      await assert.rejects(q("update api_keys set key_hash = 'pwn' where user_id = $1", [ALICE]), /permission denied/);
    });
    await asUser(db, BOB, async () => {
      await assert.rejects(q("select key_hash from api_keys"), /permission denied/);
      await q("insert into api_keys (user_id, key_hash, key_prefix, label) values ($1, 'hash-b2', 'sk-p2p-ccccc', 'ci')", [BOB]);
      assert.equal((await q("select id from api_keys")).rows.length, 2);
    });
    assert.equal((await q("select revoked_at from api_keys where id = 'key-bob'")).rows[0]!.revoked_at, null);
  });

  it("usage ledger: visible to buyer and host, counterparty ids hidden", async () => {
    for (const user of [ALICE, BOB]) {
      await asUser(db, user, async () => {
        const { rows } = await q("select request_id, prompt_tokens, completion_tokens, cost_microcents, payout_microcents from usage_ledger");
        assert.equal(rows.length, 1);
        await assert.rejects(q("select buyer_user_id from usage_ledger"), /permission denied/);
        await assert.rejects(q("select host_user_id from usage_ledger"), /permission denied/);
      });
    }
    await createUsers(db, ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"]);
    await asUser(db, "cccccccc-cccc-4ccc-8ccc-cccccccccccc", async () => {
      assert.equal((await q("select id from usage_ledger")).rows.length, 0, "third party sees nothing");
    });
  });

  it("requests: buyers see only their own; app users cannot write the ledger", async () => {
    await asUser(db, ALICE, async () => {
      assert.equal((await q("select id from requests")).rows.length, 0);
      await assert.rejects(
        q("insert into usage_ledger (request_id, kind, status, model, prompt_tokens, completion_tokens, duration_ms) values ('x','inference','completed','m',1,1,1)"),
        /permission denied/,
      );
    });
    await asUser(db, BOB, async () => {
      assert.equal((await q("select id from requests")).rows.length, 1);
    });
  });

  it("host_node_stats aggregates only the caller's nodes", async () => {
    await asUser(db, ALICE, async () => {
      const { rows } = await q("select node_id, jobs::int, completion_tokens::int, payout_microcents::int from host_node_stats");
      assert.deepEqual(rows, [{ node_id: "node-alice", jobs: 1, completion_tokens: 20, payout_microcents: 112 }]);
    });
    await asUser(db, BOB, async () => {
      const { rows } = await q("select node_id, jobs::int from host_node_stats");
      assert.deepEqual(rows, [{ node_id: "node-bob", jobs: 0 }]);
    });
  });

  it("anonymous users can read nothing", async () => {
    await db.exec("set role anon");
    try {
      for (const t of ["profiles", "nodes", "api_keys", "join_tokens", "requests", "usage_ledger", "host_node_stats"]) {
        await assert.rejects(q(`select 1 from ${t}`), /permission denied/, t);
      }
    } finally {
      await db.exec("reset role");
    }
  });
});
