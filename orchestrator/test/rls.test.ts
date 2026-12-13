// Row Level Security in supabase/migrations/001_init.sql, exercised as real `authenticated`
// users on Postgres (PGlite). This is what protects the web app's direct Supabase access.
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { HOST_CREDIT_BONUS, HOST_PAYOUT_SHARE, STARTER_CREDIT_MICROCENTS as STARTER } from "@p2pai/shared/pricing";
import { AI_ASSISTANTS, ATTRIBUTION_SOURCES, parseAttribution } from "../../web/lib/attribution";
import { referralCodeFor } from "../../web/lib/referral";
import { applyMigrations, asServiceRole, asUser, createUsers, startPglite } from "./pglite";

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
      for (const t of ["profiles", "nodes", "api_keys", "join_tokens", "requests", "usage_ledger", "host_node_stats", "credit_balances", "stripe_payments"]) {
        await assert.rejects(q(`select 1 from ${t}`), /permission denied/, t);
      }
    } finally {
      await db.exec("reset role");
    }
  });
});

describe("Stripe credits (002_stripe_credits.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);
  const credit = (session: string, user: string, cents: number) =>
    q("select public.credit_user_from_stripe($1, $2, $3) as ok", [session, user, cents]).then((r) => r.rows[0]!.ok);
  const balance = async (user: string) =>
    Number((await q("select balance_microcents from credit_balances where user_id = $1", [user])).rows[0]?.balance_microcents ?? 0);

  before(async () => {
    ({ db } = await startPglite());
    await createUsers(db, [ALICE, BOB]);
  });
  after(() => db.close());

  it("service role credits a paid session once, in micro-cents, and ignores replays", async () => {
    await asServiceRole(db, async () => {
      assert.equal(await credit("cs_test_1", BOB, 500), true);
      assert.equal(await credit("cs_test_1", BOB, 500), false, "same session again (webhook retry)");
      assert.equal(await credit("cs_test_2", BOB, 1000), true);
    });
    assert.equal(await balance(BOB), STARTER + 1500 * 1_000_000); // $1 starter + $15.00 = 1.6e9 µ¢
    assert.equal((await q("select count(*)::int as n from stripe_payments")).rows[0]!.n, 2);
  });

  it("concurrent duplicate deliveries credit once", async () => {
    await asServiceRole(db, async () => {
      const results = await Promise.all([credit("cs_test_race", ALICE, 500), credit("cs_test_race", ALICE, 500)]);
      assert.deepEqual(results.sort(), [false, true]);
    });
    assert.equal(await balance(ALICE), STARTER + 500 * 1_000_000);
  });

  it("rejects bad amounts without recording the payment", async () => {
    await asServiceRole(db, async () => {
      await assert.rejects(credit("cs_test_zero", BOB, 0), /out of range/);
      await assert.rejects(credit("cs_test_huge", BOB, 10_000_000), /out of range/);
    });
    assert.equal((await q("select count(*)::int as n from stripe_payments where stripe_session_id like 'cs_test_%' and amount_cents <= 0")).rows[0]!.n, 0);
  });

  it("signed-in and anonymous users cannot call the credit function", async () => {
    await asUser(db, BOB, async () => {
      await assert.rejects(credit("cs_fake", BOB, 1000), /permission denied/);
    });
    await db.exec("set role anon");
    try {
      await assert.rejects(credit("cs_fake", BOB, 1000), /permission denied/);
    } finally {
      await db.exec("reset role");
    }
    assert.equal((await q("select count(*)::int as n from stripe_payments where stripe_session_id = 'cs_fake'")).rows[0]!.n, 0);
  });

  it("buyers read only their own balance and purchases, and cannot write either", async () => {
    await asUser(db, BOB, async () => {
      const bal = await q("select user_id, balance_microcents from credit_balances");
      assert.deepEqual(bal.rows.map((r) => r.user_id), [BOB]);
      const pays = await q("select stripe_session_id, amount_cents from stripe_payments order by stripe_session_id");
      assert.deepEqual(pays.rows.map((r) => r.stripe_session_id), ["cs_test_1", "cs_test_2"]);
      await assert.rejects(q("update credit_balances set balance_microcents = 1e15 where user_id = $1", [BOB]), /permission denied/);
      await assert.rejects(q("insert into stripe_payments (stripe_session_id, user_id, amount_cents) values ('cs_x', $1, 99999)", [BOB]), /permission denied/);
      await assert.rejects(q("insert into credit_balances (user_id, balance_microcents) values ($1, 1)", [BOB]), /permission denied/);
    });
    assert.equal(await balance(BOB), STARTER + 1500 * 1_000_000);
  });

  it("migrations can be re-run without losing balances or reopening access", async () => {
    await applyMigrations(db);
    assert.equal(await balance(BOB), STARTER + 1500 * 1_000_000);
    await asUser(db, BOB, async () => {
      await assert.rejects(credit("cs_fake_2", BOB, 1000), /permission denied/);
    });
  });
});

describe("Starter credits (003_starter_credits.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);
  const balance = async (user: string) =>
    (await q("select balance_microcents from credit_balances where user_id = $1", [user])).rows.map((r) => Number(r.balance_microcents));
  const CAROL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  before(async () => {
    ({ db } = await startPglite());
    await createUsers(db, [ALICE, BOB]);
  });
  after(() => db.close());

  it("every new auth user starts with exactly $1.00 (matches STARTER_CREDIT_MICROCENTS)", async () => {
    assert.equal(STARTER, 100_000_000);
    assert.deepEqual(await balance(ALICE), [STARTER]);
    assert.deepEqual(await balance(BOB), [STARTER]);
  });

  it("the new user can read the balance under RLS straight after signup", async () => {
    await asUser(db, BOB, async () => {
      const { rows } = await q("select user_id, balance_microcents from credit_balances");
      assert.deepEqual(rows.map((r) => [r.user_id, Number(r.balance_microcents)]), [[BOB, STARTER]]);
    });
  });

  it("re-running migrations neither re-grants nor resets balances", async () => {
    await asServiceRole(db, () => q("select public.credit_user_from_stripe('cs_test_s1', $1, 500)", [BOB]));
    await q("update credit_balances set balance_microcents = 0 where user_id = $1", [ALICE]); // spent it
    await applyMigrations(db);
    assert.deepEqual(await balance(ALICE), [0]);
    assert.deepEqual(await balance(BOB), [STARTER + 500 * 1_000_000]);
  });

  it("a later signup gets its own $1.00, and deleting the account removes it", async () => {
    await createUsers(db, [CAROL]);
    assert.deepEqual(await balance(CAROL), [STARTER]);
    await q("delete from auth.users where id = $1", [CAROL]);
    assert.deepEqual(await balance(CAROL), []);
  });
});

describe("Credit spending (004_credit_spending.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);
  const credit = async (user: string) => {
    const { rows } = await q("select balance_microcents, promo_microcents from credit_balances where user_id = $1", [user]);
    return rows.map((r) => [Number(r.balance_microcents), Number(r.promo_microcents)]);
  };
  const CAROL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  before(async () => {
    ({ db } = await startPglite());
    await createUsers(db, [ALICE, BOB]);
  });
  after(() => db.close());

  it("tags each new signup's $1.00 as starter credit", async () => {
    assert.deepEqual(await credit(ALICE), [[STARTER, STARTER]]);
  });

  it("a Stripe purchase adds bought credit and leaves starter credit as it was", async () => {
    await asServiceRole(db, () => q("select public.credit_user_from_stripe('cs_test_p1', $1, 500)", [BOB]));
    assert.deepEqual(await credit(BOB), [[STARTER + 500 * 1_000_000, STARTER]]);
  });

  it("backfills balances from before 004: whatever Stripe did not pay for is starter credit", async () => {
    // Rebuild the pre-004 state: no promo column, CAROL signed up before 003 (no starter) and bought $10.
    await createUsers(db, [CAROL]);
    await q("update credit_balances set balance_microcents = 0 where user_id = $1", [CAROL]);
    await asServiceRole(db, () => q("select public.credit_user_from_stripe('cs_test_p2', $1, 1000)", [CAROL]));
    await q("alter table public.credit_balances drop column promo_microcents");
    await applyMigrations(db);
    assert.deepEqual(await credit(ALICE), [[STARTER, STARTER]]);
    assert.deepEqual(await credit(BOB), [[STARTER + 500 * 1_000_000, STARTER]]);
    assert.deepEqual(await credit(CAROL), [[1000 * 1_000_000, 0]]);
  });

  it("re-running does not backfill again over spent starter credit", async () => {
    await q("update credit_balances set promo_microcents = 0, balance_microcents = 400 where user_id = $1", [ALICE]); // spent
    await applyMigrations(db);
    assert.deepEqual(await credit(ALICE), [[400, 0]]);
  });

  it("buyers read their own starter credit but cannot change it", async () => {
    await asUser(db, BOB, async () => {
      const { rows } = await q("select user_id, promo_microcents from credit_balances");
      assert.deepEqual(rows.map((r) => [r.user_id, Number(r.promo_microcents)]), [[BOB, STARTER]]);
      await assert.rejects(q("update credit_balances set promo_microcents = 0 where user_id = $1", [BOB]), /permission denied/);
    });
    await assert.rejects(q("update credit_balances set promo_microcents = -1 where user_id = $1", [BOB]), /credit_balances_promo_nonnegative/);
  });
});

describe("Host earnings to credit (005_host_earnings.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);
  const credit = async (user: string) => {
    const { rows } = await q("select balance_microcents, promo_microcents from credit_balances where user_id = $1", [user]);
    return rows.map((r) => [Number(r.balance_microcents), Number(r.promo_microcents)])[0];
  };
  const earnings = (user: string) =>
    asUser(db, user, async () => {
      const r = (await q("select * from public.host_earnings()")).rows[0]!;
      return [Number(r.earned_microcents), Number(r.converted_microcents), Number(r.available_microcents)];
    });
  const convert = (user: string) =>
    asUser(db, user, async () => {
      const r = (await q("select * from public.convert_host_earnings()")).rows[0]!;
      return [Number(r.earnings_microcents), Number(r.credit_microcents)];
    });
  const pay = (host: string, payout: number) =>
    q(
      `insert into usage_ledger (request_id, kind, status, model, host_user_id, prompt_tokens, completion_tokens, cost_microcents, payout_microcents, duration_ms)
       values ('r', 'inference', 'completed', 'm', $1, 1, 1, $2, $3, 1)`,
      [host, Math.ceil(payout / HOST_PAYOUT_SHARE), payout],
    );

  before(async () => {
    ({ db } = await startPglite());
    await createUsers(db, [ALICE, BOB]);
  });
  after(() => db.close());

  it("the SQL bonus matches HOST_CREDIT_BONUS", () => {
    assert.equal(HOST_CREDIT_BONUS, 0.25);
  });

  it("counts only what the user earned as a host", async () => {
    await pay(ALICE, 4_000_000);
    await pay(ALICE, 1_000_000);
    await pay(BOB, 7);
    assert.deepEqual(await earnings(ALICE), [5_000_000, 0, 5_000_000]);
    assert.deepEqual(await earnings(BOB), [7, 0, 7]);
  });

  it("converts everything available: principal as bought credit, the 25% bonus as starter credit", async () => {
    assert.deepEqual(await convert(ALICE), [5_000_000, 6_250_000]);
    assert.deepEqual(await credit(ALICE), [STARTER + 6_250_000, STARTER + 1_250_000]);
    assert.deepEqual(await earnings(ALICE), [5_000_000, 5_000_000, 0]);
    assert.deepEqual(await convert(ALICE), [0, 0], "nothing left: a second click does nothing");
    assert.deepEqual(await credit(ALICE), [STARTER + 6_250_000, STARTER + 1_250_000]);
    await pay(ALICE, 2_000_000);
    assert.deepEqual(await convert(ALICE), [2_000_000, 2_500_000], "new earnings convert later");
  });

  it("users see only their own conversions and cannot write them; anonymous users cannot call either function", async () => {
    await asUser(db, BOB, async () => {
      assert.equal((await q("select * from host_credit_conversions")).rows.length, 0);
      await assert.rejects(
        q("insert into host_credit_conversions (user_id, earnings_microcents, credit_microcents) values ($1, 1, 1)", [BOB]),
        /permission denied/,
      );
    });
    await db.exec("set role anon");
    try {
      await assert.rejects(q("select * from public.convert_host_earnings()"), /permission denied/);
      await assert.rejects(q("select * from public.host_earnings()"), /permission denied/);
    } finally {
      await db.exec("reset role");
    }
  });

  it("re-running migrations keeps conversions", async () => {
    await applyMigrations(db);
    assert.deepEqual(await earnings(ALICE), [7_000_000, 7_000_000, 0]);
  });
});

describe("Trusted hosts and batches (006_trusted_hosts_and_batches.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);
  before(async () => {
    ({ db } = await startPglite());
    await createUsers(db, [ALICE, BOB]);
    await q("insert into batch_files (id, user_id, purpose, filename, bytes, content) values ('file-1', $1, 'batch', 'a.jsonl', 2, '{}')", [BOB]);
  });
  after(() => db.close());

  it("app users cannot read or write batch tables, even their own rows", async () => {
    await asUser(db, BOB, async () => {
      await assert.rejects(q("select * from batch_files"), /permission denied/);
      await assert.rejects(q("select * from batches"), /permission denied/);
      await assert.rejects(q("insert into batch_files (id, user_id, purpose, filename, bytes, content) values ('f', $1, 'batch', 'x', 1, 'x')", [BOB]), /permission denied/);
    });
  });

  it("hosts can see whether their node is trusted but cannot set it", async () => {
    await q("insert into nodes (id, user_id, secret_hash) values ('n1', $1, 'h')", [ALICE]);
    await asUser(db, ALICE, async () => {
      assert.deepEqual((await q("select id, trusted from nodes")).rows, [{ id: "n1", trusted: false }]);
      await assert.rejects(q("update nodes set trusted = true where id = 'n1'"), /permission denied/);
    });
  });
});

describe("API key spend limits (007_key_spend_limits.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);
  before(async () => {
    ({ db } = await startPglite());
    await createUsers(db, [ALICE, BOB]);
    await q("insert into api_keys (id, user_id, key_hash, key_prefix, label) values ('kb', $1, 'hb', 'sk-b', 'bob'), ('ka', $2, 'ha', 'sk-a', 'alice')", [BOB, ALICE]);
  });
  after(() => db.close());

  it("owners set and read their key's limit and spend, but cannot change spend or touch others' keys", async () => {
    await asUser(db, BOB, async () => {
      await q("update api_keys set spend_limit_microcents = 500000000 where id = 'kb'");
      assert.deepEqual((await q("select id, spend_limit_microcents, spent_microcents from api_keys")).rows.map((r) => [r.id, Number(r.spend_limit_microcents), Number(r.spent_microcents)]), [
        ["kb", 500_000_000, 0],
      ]);
      await assert.rejects(q("update api_keys set spent_microcents = 0 where id = 'kb'"), /permission denied/);
      const other = await q("update api_keys set spend_limit_microcents = 1 where id = 'ka'");
      assert.equal(other.affectedRows ?? 0, 0, "RLS hides other users' keys");
      await assert.rejects(q("update api_keys set spend_limit_microcents = -1 where id = 'kb'"), /api_keys_spend_limit_nonnegative/);
      await q("insert into api_keys (user_id, key_hash, key_prefix, label, spend_limit_microcents) values ($1, 'hb2', 'sk-b2', 'capped', 100)", [BOB]);
    });
    assert.equal(Number((await q("select spend_limit_microcents from api_keys where id = 'ka'")).rows[0]!.spend_limit_microcents ?? -1), -1);
  });
});

describe("API hardening (008_api_hardening.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);
  before(async () => {
    ({ db } = await startPglite());
    await createUsers(db, [ALICE, BOB]);
    await q("insert into api_keys (id, user_id, key_hash, key_prefix, label) values ('kb', $1, 'hb', 'sk-b', 'bob')", [BOB]);
    // Orchestrator-side writes (owner role): two recent requests for Bob, an old one for Bob, one for Alice.
    await q(
      `insert into requests (id, api_key_id, user_id, model, stream, status, prompt_tokens, completion_tokens, cost_microcents, created_at) values
         ('r1', 'kb', $1, 'm', true, 'completed', 10, 20, 300, now() - interval '1 day'),
         ('r2', 'kb', $1, 'm', false, 'failed', 5, 0, 0, now()),
         ('r-old', 'kb', $1, 'm', false, 'completed', 1000, 1000, 99999, now() - interval '31 days'),
         ('r-alice', null, $2, 'm', false, 'completed', 7, 7, 70, now())`,
      [BOB, ALICE],
    );
  });
  after(() => db.close());

  it("a revoked key can't be restored, by its owner or anyone else", async () => {
    await asUser(db, BOB, async () => {
      await q("update api_keys set revoked_at = now() where id = 'kb'");
      await assert.rejects(q("update api_keys set revoked_at = null where id = 'kb'"), /revoked and cannot be restored/);
      await q("update api_keys set label = 'old bob key' where id = 'kb'"); // other columns stay editable
    });
    await assert.rejects(q("update api_keys set revoked_at = null where id = 'kb'"), /cannot be restored/, "not even the orchestrator's role");
    const row = (await q("select revoked_at, label from api_keys where id = 'kb'")).rows[0]!;
    assert.notEqual(row.revoked_at, null);
    assert.equal(row.label, "old bob key");
  });

  it("buyer_usage_30d sums only the caller's requests from the last 30 days, without the 1000-row cap", async () => {
    await asUser(db, BOB, async () => {
      const { rows } = await q("select user_id, requests, tokens, cost_microcents from buyer_usage_30d");
      assert.deepEqual(
        rows.map((r) => [r.user_id, Number(r.requests), Number(r.tokens), Number(r.cost_microcents)]),
        [[BOB, 2, 35, 300]],
      );
    });
    await asUser(db, ALICE, async () => {
      const { rows } = await q("select requests, tokens, cost_microcents from buyer_usage_30d");
      assert.deepEqual(rows.map((r) => [Number(r.requests), Number(r.tokens), Number(r.cost_microcents)]), [[1, 14, 70]]);
      await assert.rejects(q("insert into buyer_usage_30d (user_id) values ($1)", [ALICE]), /permission denied|cannot insert/);
    });
  });

  it("anonymous users can't read the usage view, and re-running migrations keeps all of it", async () => {
    await db.exec("set role anon");
    try {
      await assert.rejects(q("select * from buyer_usage_30d"), /permission denied/);
    } finally {
      await db.exec("reset role");
    }
    await applyMigrations(db);
    await assert.rejects(q("update api_keys set revoked_at = null where id = 'kb'"), /cannot be restored/);
    await asUser(db, BOB, async () => assert.equal((await q("select requests from buyer_usage_30d")).rows.length, 1));
  });
});

describe("Referral attribution (009_referral_attribution.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);
  const CAROL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const profile = async (id: string) => (await q("select referred_by, referred_at from profiles where id = $1", [id])).rows[0]!;
  // What web/proxy.ts sends: the update only matches while referred_by is still null.
  const attach = (code: string) => q("update profiles set referred_by = $1 where id = (select auth.uid()) and referred_by is null", [code]);

  before(async () => {
    ({ db } = await startPglite());
    await createUsers(db, [ALICE, BOB, CAROL]);
  });
  after(() => db.close());

  it("new accounts have no referrer; the owner can set one, and the time it was attached is stamped", async () => {
    assert.deepEqual(await profile(BOB), { referred_by: null, referred_at: null });
    await asUser(db, BOB, async () => {
      assert.equal((await attach(referralCodeFor(ALICE))).affectedRows, 1);
    });
    const p = await profile(BOB);
    assert.equal(p.referred_by, referralCodeFor(ALICE));
    assert.ok(p.referred_at instanceof Date);
  });

  it("is set once: a later link matches nothing, and a direct overwrite is refused for every role", async () => {
    await asUser(db, BOB, async () => {
      assert.equal((await attach("someone-else")).affectedRows, 0);
      await assert.rejects(q("update profiles set referred_by = 'someone-else' where id = $1", [BOB]), /already has a referrer/);
      await assert.rejects(q("update profiles set referred_by = null where id = $1", [BOB]), /already has a referrer/);
    });
    await assert.rejects(q("update profiles set referred_by = 'x' where id = $1", [BOB]), /already has a referrer/, "not even the owner role");
    assert.equal((await profile(BOB)).referred_by, referralCodeFor(ALICE));
  });

  it("refuses malformed codes and self-referral", async () => {
    await asUser(db, CAROL, async () => {
      await assert.rejects(attach("bad code!"), /profiles_referred_by_format/);
      await assert.rejects(attach("x".repeat(33)), /profiles_referred_by_format/);
      await assert.rejects(attach(referralCodeFor(CAROL)), /profiles_referred_by_not_self/);
      await assert.rejects(attach(referralCodeFor(CAROL).toUpperCase()), /profiles_referred_by_not_self/);
    });
    assert.deepEqual(await profile(CAROL), { referred_by: null, referred_at: null });
  });

  it("users can't set someone else's referrer or write referred_at", async () => {
    await asUser(db, CAROL, async () => {
      const r = await q("update profiles set referred_by = 'carols-code' where id = $1", [ALICE]);
      assert.equal(r.affectedRows, 0, "RLS hides Alice's profile from Carol");
      await assert.rejects(q("update profiles set referred_at = now() where id = $1", [CAROL]), /permission denied/);
      await assert.rejects(q("update profiles set email = 'x@example.test' where id = $1", [CAROL]), /permission denied/);
      assert.deepEqual((await q("select id from profiles")).rows.map((r) => r.id), [CAROL], "a referrer can't list who they referred");
    });
    assert.equal((await profile(ALICE)).referred_by, null);
  });

  it("re-running migrations keeps referrers and the set-once rule", async () => {
    await applyMigrations(db);
    assert.equal((await profile(BOB)).referred_by, referralCodeFor(ALICE));
    await asUser(db, BOB, async () => {
      await assert.rejects(q("update profiles set referred_by = 'again' where id = $1", [BOB]), /already has a referrer/);
    });
  });
});

describe("Signup attribution (010_signup_attribution.sql)", () => {
  let db: PGlite;
  const q = (sql: string, params: unknown[] = []) => db.query<Record<string, unknown>>(sql, params);
  const DAN = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const ERIN = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const FAY = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const GUS = "99999999-9999-4999-8999-999999999999";
  const signUp = (id: string, meta: unknown) =>
    q("insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)", [id, `${id.slice(0, 8)}@example.test`, meta === undefined ? null : JSON.stringify(meta)]);
  const row = async (id: string) =>
    (await q("select source, ai_assistant, ai_prompt from signup_attribution where user_id = $1", [id])).rows[0] ?? null;

  before(async () => {
    ({ db } = await startPglite());
  });
  after(() => db.close());

  it("stores what the web's parser sends, for every source and assistant it offers", async () => {
    const form = new Map([
      ["hear_source", "ai_assistant"],
      ["ai_assistant", "perplexity"],
      ["ai_prompt", "cheapest openai compatible api for llama"],
    ]);
    await signUp(DAN, { attribution: parseAttribution(form) });
    assert.deepEqual(await row(DAN), { source: "ai_assistant", ai_assistant: "perplexity", ai_prompt: "cheapest openai compatible api for llama" });
    // The SQL lists match lib/attribution.ts: every id the form offers survives the trigger and the table's checks.
    for (const src of ATTRIBUTION_SOURCES) {
      const id = randomUUID();
      await signUp(id, { attribution: { source: src.id } });
      assert.equal((await row(id))?.source, src.id);
    }
    for (const ai of AI_ASSISTANTS) {
      const id = randomUUID();
      await signUp(id, { attribution: { source: "ai_assistant", ai_assistant: ai.id } });
      assert.equal((await row(id))?.ai_assistant, ai.id);
    }
  });

  it("never blocks a signup: no answer → no row, bad values are dropped", async () => {
    await signUp(ERIN, undefined);
    assert.equal(await row(ERIN), null);
    await signUp(FAY, { attribution: { source: "tv-ad", ai_prompt: "x" } });
    assert.equal(await row(FAY), null);
    await signUp(GUS, { attribution: { source: "ai_assistant", ai_assistant: "hal9000", ai_prompt: "p".repeat(900) } });
    const r = await row(GUS);
    assert.equal(r?.ai_assistant, null);
    assert.equal((r?.ai_prompt as string).length, 500);
    const created = await q("select count(*)::int as n from profiles where id = any($1::uuid[])", [[ERIN, FAY, GUS]]);
    assert.equal(created.rows[0]!.n, 3, "every account was still created");
  });

  it("is operator-only: signed-in users can't read or write it", async () => {
    await asUser(db, DAN, async () => {
      await assert.rejects(q("select * from signup_attribution"), /permission denied/);
      await assert.rejects(q("insert into signup_attribution (user_id, source) values ($1, 'search')", [DAN]), /permission denied/);
      await assert.rejects(q("select public.capture_signup_attribution()"), /permission denied|trigger functions can only be called as triggers/);
    });
  });

  it("re-running migrations keeps the answers", async () => {
    await applyMigrations(db);
    assert.equal((await row(DAN))?.ai_assistant, "perplexity");
  });
});
