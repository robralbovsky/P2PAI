// One contract, two implementations: SqliteStore (dev/tests) and PostgresStore (Supabase).
// PostgresStore runs against real Postgres (PGlite) with supabase/migrations/001_init.sql applied.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HardwareInfo, ModelInfo } from "@p2pai/shared";
import { PostgresStore } from "../src/db/postgres";
import { SqliteStore } from "../src/db/sqlite";
import type { Store, UsageEntryInput } from "../src/db/store";
import { createUsers, startPglite } from "./pglite";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U4 = "44444444-4444-4444-8444-444444444444";
const tick = () => new Promise((r) => setTimeout(r, 15));

const hw = (chip: string): HardwareInfo => ({
  platform: "darwin", arch: "arm64", cpuModel: chip, chip, cpuCores: 8, gpuCores: 7, totalMemBytes: 8 * 1024 ** 3, gpus: [],
});
const models: ModelInfo[] = [{ id: "llama3.2:3b", backend: "ollama", sizeBytes: 2e9, quantization: "Q4_K_M", moe: false }];

const usage = (over: Partial<UsageEntryInput>): UsageEntryInput => ({
  requestId: "req-1", kind: "inference", status: "completed", model: "llama3.2:3b", nodeId: "node-a", hostUserId: U1,
  apiKeyId: "key-1", buyerUserId: U2, partial: false, reported: { promptTokens: 10, completionTokens: 20 },
  credited: { promptTokens: 10, completionTokens: 20 }, costMicrocents: 140, payoutMicrocents: 112, durationMs: 900, tps: 25.5, error: null,
  ...over,
});

/** Set a balance the way each backend can in tests (SQLite: dev helper; Postgres: SQL as the owner). */
type Fund = (userId: string, balanceMicrocents: number, promoMicrocents: number) => Promise<void>;

function contract(name: string, setup: () => Promise<{ store: Store; fund: Fund; teardown: () => Promise<void> }>) {
  describe(`Store contract: ${name}`, () => {
    let store: Store;
    let fund: Fund;
    let teardown: () => Promise<void>;
    before(async () => {
      ({ store, fund, teardown } = await setup());
      await store.init();
    });
    after(async () => {
      await store.close();
      await teardown();
    });

    it("creates and reads nodes with owner, hardware and models", async () => {
      await store.createNode({ id: "node-a", userId: U1, secretHash: "a".repeat(64), name: "air" });
      await store.recordNodeConnect("node-a", { name: "air", agentVersion: "0.2.0", hardware: hw("Apple M1"), models });
      const n = await store.getNode("node-a");
      assert.equal(n?.userId, U1);
      assert.equal(n?.online, true);
      assert.equal(n?.hardware?.chip, "Apple M1");
      assert.deepEqual(n?.models, models);
      assert.equal(typeof n?.createdAt, "string");
      assert.equal(await store.getNode("missing"), null);
    });

    it("tracks verification, tps EMA, and resets both when the hardware claim changes", async () => {
      await store.setNodeVerified("node-a", true);
      await store.setNodeTps("node-a", "llama3.2:3b", 10);
      await store.setNodeTps("node-a", "llama3.2:3b", 20);
      let n = await store.getNode("node-a");
      assert.equal(n?.verified, true);
      assert.ok(Math.abs(n!.tps["llama3.2:3b"]! - 13) < 1e-9, "EMA 0.7*10 + 0.3*20");
      await store.recordNodeConnect("node-a", { name: null, agentVersion: "0.2.0", hardware: hw("Apple M1"), models });
      assert.equal((await store.getNode("node-a"))?.verified, true, "same hardware keeps verification");
      await store.recordNodeConnect("node-a", { name: null, agentVersion: "0.2.0", hardware: hw("Apple M4 Max"), models });
      n = await store.getNode("node-a");
      assert.equal(n?.verified, false);
      assert.deepEqual(n?.tps, {});
      assert.equal(n?.name, "air", "null name keeps the old one");
    });

    it("quarantines, lists and marks nodes offline", async () => {
      await store.setNodeQuarantine("node-a", true, "too fast");
      assert.equal((await store.getNode("node-a"))?.quarantineReason, "too fast");
      await store.setNodeQuarantine("node-a", false, null);
      await store.createNode({ id: "node-b", userId: U2, secretHash: "b".repeat(64), name: null });
      assert.deepEqual((await store.listNodes()).map((n) => n.id).sort(), ["node-a", "node-b"]);
      assert.equal(await store.markAllNodesOffline(), 1);
      assert.equal((await store.getNode("node-a"))?.online, false);
    });

    it("records node events and benchmarks", async () => {
      await store.addNodeEvent("node-a", "connected", { models: ["x"] });
      await store.addNodeEvent("node-a", "bench_passed");
      const ev = await store.listNodeEvents("node-a", 10);
      assert.deepEqual(ev.map((e) => e.type), ["bench_passed", "connected"]);
      assert.deepEqual(ev[1]?.detail, { models: ["x"] });
      await store.addBenchmark({ nodeId: "node-a", model: "llama3.2:3b", passed: true, reason: null, tps: 20, ttftMs: 300, ceilingTps: 34 });
    });

    it("finds only active (unexpired) join tokens by hash", async () => {
      await store.createJoinToken({ id: "jt-1", userId: U1, hash: "h1", prefix: "jt-p2p-abcde", label: "mac", expiresAt: null });
      await store.createJoinToken({ id: "jt-2", userId: U1, hash: "h2", prefix: "jt-p2p-fghij", label: "old", expiresAt: "2000-01-01T00:00:00.000Z" });
      const t = await store.findActiveJoinTokenByHash("h1");
      assert.equal(t?.userId, U1);
      assert.equal(t?.label, "mac");
      assert.equal(await store.findActiveJoinTokenByHash("h2"), null, "expired");
      assert.equal(await store.findActiveJoinTokenByHash("nope"), null);
      await store.markJoinTokenUsed("jt-1");
      assert.equal(await store.joinTokenExists("h2"), true);
    });

    it("stores API keys by hash with their owner", async () => {
      await store.createApiKey({ id: "key-1", userId: U2, hash: "kh1", prefix: "sk-p2p-xyz12", label: "app" });
      const k = await store.findApiKeyByHash("kh1");
      assert.deepEqual({ id: k?.id, userId: k?.userId, prefix: k?.prefix, revoked: k?.revoked }, { id: "key-1", userId: U2, prefix: "sk-p2p-xyz12", revoked: false });
      await store.touchApiKey("key-1");
      assert.equal(await store.findApiKeyByHash("other"), null);
      assert.equal(await store.apiKeyExists("kh1"), true);
    });

    it("records requests with cost and aborts stale running ones", async () => {
      await store.createRequest({ id: "req-1", apiKeyId: "key-1", userId: U2, model: "llama3.2:3b", stream: true });
      await store.finishRequest("req-1", { status: "completed", attempts: 2, usage: { promptTokens: 10, completionTokens: 30 }, costMicrocents: 200, error: null });
      await store.createRequest({ id: "req-2", apiKeyId: "key-1", userId: U2, model: "llama3.2:3b", stream: false });
      assert.equal(await store.abortRunningRequests(), 1);
      const reqs = await store.listRequests(10);
      const r1 = reqs.find((r) => r.id === "req-1")!;
      assert.deepEqual(
        { status: r1.status, attempts: r1.attempts, p: r1.promptTokens, c: r1.completionTokens, cost: r1.costMicrocents, user: r1.userId, stream: r1.stream },
        { status: "completed", attempts: 2, p: 10, c: 30, cost: 200, user: U2, stream: true },
      );
      assert.equal(reqs.find((r) => r.id === "req-2")?.status, "aborted");
    });

    it("writes usage rows and aggregates payouts per node", async () => {
      await store.addUsageEntry(usage({ status: "failed", partial: true, reported: null, credited: { promptTokens: 10, completionTokens: 5 }, costMicrocents: 50, payoutMicrocents: 40, error: "disconnect" }));
      await store.addUsageEntry(usage({ nodeId: "node-b", hostUserId: U2 }));
      await store.addUsageEntry(usage({ requestId: "bench-1", kind: "benchmark", apiKeyId: null, buyerUserId: null, costMicrocents: 0, payoutMicrocents: 0 }));
      await store.addUsageEntry(usage({ requestId: "req-3", status: "failed", nodeId: null, hostUserId: null, credited: { promptTokens: 0, completionTokens: 0 }, costMicrocents: 0, payoutMicrocents: 0, reported: null, error: "no capacity" }));

      const rows = await store.listUsageEntries("req-1");
      assert.equal(rows.length, 2);
      assert.deepEqual(
        { s: rows[0]!.status, partial: rows[0]!.partial, reported: rows[0]!.reported, c: rows[0]!.credited.completionTokens, err: rows[0]!.error },
        { s: "failed", partial: true, reported: null, c: 5, err: "disconnect" },
      );
      assert.deepEqual(rows[1]!.reported, { promptTokens: 10, completionTokens: 20 });
      assert.equal(rows[1]!.tps, 25.5);
      assert.equal((await store.listUsageEntries("req-3"))[0]?.nodeId, null);

      const summary = await store.ledgerSummary();
      assert.equal(summary.length, 2, "rows without a node are excluded");
      const a = summary.find((s) => s.nodeId === "node-a")!;
      assert.deepEqual(
        { jobs: a.jobs, partial: a.partialJobs, p: a.promptTokens, c: a.completionTokens, payout: a.payoutMicrocents, bench: a.benchmarkJobs, host: a.hostUserId },
        { jobs: 1, partial: 1, p: 10, c: 5, payout: 40, bench: 1, host: U1 },
      );
      for (const v of Object.values(a)) assert.notEqual(typeof v, "bigint");
    });

    it("stores batch files and batches, appends results atomically, and purges old data", async () => {
      await store.createBatchFile({ id: "file-in", userId: U2, purpose: "batch", filename: "in.jsonl", content: "line1\n" });
      await store.createBatchFile({ id: "file-out", userId: U2, purpose: "batch_output", filename: "out.jsonl", content: "" });
      await store.createBatchFile({ id: "file-err", userId: U2, purpose: "batch_output", filename: "err.jsonl", content: "" });
      assert.deepEqual(
        (({ id, userId, purpose, filename, bytes }) => ({ id, userId, purpose, filename, bytes }))((await store.getBatchFile("file-in"))!),
        { id: "file-in", userId: U2, purpose: "batch", filename: "in.jsonl", bytes: 6 },
      );
      assert.equal(await store.getBatchFileContent("file-in"), "line1\n");
      assert.equal(await store.getBatchFile("nope"), null);
      assert.equal(await store.batchStorageBytes(U2), 6, "inputs and (still empty) result files");
      assert.equal(await store.batchStorageBytes(U1), 0);

      const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
      await store.createBatch({
        id: "batch_1", userId: U2, apiKeyId: null, inputFileId: "file-in", outputFileId: "file-out", errorFileId: "file-err",
        endpoint: "/v1/chat/completions", completionWindow: "24h", total: 3, metadata: { job: "nightly" }, expiresAt,
      });
      let b = (await store.getBatch("batch_1"))!;
      assert.deepEqual([b.status, b.total, b.cursor, b.completed, b.failed, b.metadata, b.errors], ["in_progress", 3, 0, 0, 0, { job: "nightly" }, null]);
      assert.equal(typeof b.inProgressAt, "string");
      assert.deepEqual((await store.listActiveBatches()).map((x) => x.id), ["batch_1"]);

      await store.recordBatchLine("batch_1", { cursor: 1, ok: true, line: '{"a":1}' });
      await store.recordBatchLine("batch_1", { cursor: 2, ok: false, line: '{"b":2}' });
      await store.recordBatchLine("batch_1", { cursor: 3, ok: true, line: '{"c":3}' });
      b = (await store.getBatch("batch_1"))!;
      assert.deepEqual([b.cursor, b.completed, b.failed], [3, 2, 1]);
      assert.equal(await store.getBatchFileContent("file-out"), '{"a":1}\n{"c":3}\n');
      assert.equal(await store.getBatchFileContent("file-err"), '{"b":2}\n');
      assert.equal((await store.getBatchFile("file-out"))!.bytes, 16);
      assert.equal(await store.batchStorageBytes(U2), 6 + 16 + 8, "appended results count toward the cap");
      assert.equal(typeof (await store.batchStorageBytes(U2)), "number", "not a bigint from Postgres");

      assert.equal(await store.setBatchStatus("batch_1", "cancelled", { onlyFrom: ["cancelling"] }), false, "guarded transition");
      assert.equal(await store.setBatchStatus("batch_1", "failed", { errors: [{ code: "x", message: "y", line: 3 }], errorFileId: null, onlyFrom: ["in_progress"] }), true);
      b = (await store.getBatch("batch_1"))!;
      assert.deepEqual([b.status, b.errors, b.errorFileId, b.outputFileId], ["failed", [{ code: "x", message: "y", line: 3 }], null, "file-out"]);
      assert.equal(typeof b.failedAt, "string");
      assert.deepEqual(await store.listActiveBatches(), []);
      assert.deepEqual((await store.listBatches(U2, 10)).map((x) => x.id), ["batch_1"]);
      assert.deepEqual(await store.listBatches(U1, 10), []);

      await store.deleteBatchFile("file-err");
      assert.equal(await store.getBatchFile("file-err"), null);
      assert.equal(await store.purgeBatchData(new Date(Date.now() - 60_000).toISOString()), 0, "nothing old yet");
      assert.equal(await store.purgeBatchData(new Date(Date.now() + 60_000).toISOString()), 3, "the batch and its two files");
      assert.equal(await store.getBatch("batch_1"), null);
      assert.equal(await store.batchStorageBytes(U2), 0, "purged files free the space");
    });

    it("adds a debit to the API key's spend and stores its limit", async () => {
      await store.createApiKey({ id: "key-lim", userId: U2, hash: "f".repeat(64), prefix: "sk-p2p-lim", label: "limited" });
      let k = (await store.getApiKey("key-lim"))!;
      assert.deepEqual([k.spendLimitMicrocents, k.spentMicrocents], [null, 0]);
      assert.equal(await store.getApiKey("missing"), null);
      await store.setApiKeySpendLimit("key-lim", 5000);
      await fund(U2, 10_000, 0);
      await store.debitCredits(U2, 1200, "key-lim");
      await store.debitCredits(U2, 300, "key-lim");
      await store.debitCredits(U2, 999); // no key: the key's spend is untouched
      k = (await store.findApiKeyByHash("f".repeat(64)))!;
      assert.deepEqual([k.spendLimitMicrocents, k.spentMicrocents], [5000, 1500]);
      assert.equal((await store.getCreditBalance(U2))!.balanceMicrocents, 10_000 - 1200 - 300 - 999);
      const U3 = "33333333-3333-4333-8333-333333333333";
      assert.equal(await store.debitCredits(U3, 10, "key-lim"), null);
      assert.equal((await store.getApiKey("key-lim"))!.spentMicrocents, 1500, "no balance row: nothing charged to the key either");
    });

    it("debits credit atomically, starter credit first, and may overdraw", async () => {
      const U3 = "33333333-3333-4333-8333-333333333333"; // no balance row
      assert.equal(await store.getCreditBalance(U3), null);
      assert.equal(await store.debitCredits(U3, 10), null, "no row: nothing to debit");
      assert.equal(await store.getCreditBalance(U3), null);

      await fund(U2, 1000, 300);
      assert.deepEqual(await store.getCreditBalance(U2), { balanceMicrocents: 1000, promoMicrocents: 300 });
      assert.deepEqual(await store.debitCredits(U2, 200), { balanceMicrocents: 1000, promoMicrocents: 300 }, "returns the balance before");
      assert.deepEqual(await store.getCreditBalance(U2), { balanceMicrocents: 800, promoMicrocents: 100 });
      await store.debitCredits(U2, 500);
      assert.deepEqual(await store.getCreditBalance(U2), { balanceMicrocents: 300, promoMicrocents: 0 });

      // Concurrent debits never lose an update; the balance may end below zero.
      await Promise.all(Array.from({ length: 8 }, () => store.debitCredits(U2, 100)));
      const after = await store.getCreditBalance(U2);
      assert.deepEqual(after, { balanceMicrocents: -500, promoMicrocents: 0 });
      for (const v of Object.values(after!)) assert.equal(typeof v, "number");
    });

    it("lists founding hosts by first passed benchmark per account, skipping quarantined machines", async () => {
      // node-a (U1) passed a benchmark in an earlier test; node-b (U2) has none yet.
      assert.deepEqual((await store.listFoundingHosts(15)).map((h) => h.userId), [U1]);
      const u1Claim = (await store.listFoundingHosts(15))[0]!.claimedAt;
      assert.ok(!Number.isNaN(Date.parse(u1Claim)), "claimedAt is a timestamp");

      await tick();
      await store.createNode({ id: "node-q", userId: U4, secretHash: "q".repeat(64), name: "spoofer" });
      await store.addBenchmark({ nodeId: "node-q", model: "llama3.2:3b", passed: true, reason: null, tps: 90, ttftMs: 100, ceilingTps: 30 });
      await store.setNodeQuarantine("node-q", true, "exceeds physical ceiling");
      await tick();
      await store.addBenchmark({ nodeId: "node-b", model: "llama3.2:3b", passed: false, reason: "too slow: 1.0 tok/s < 3", tps: 1, ttftMs: 900, ceilingTps: 34 });
      assert.deepEqual((await store.listFoundingHosts(15)).map((h) => h.userId), [U1], "failed and quarantined machines claim nothing");

      await tick();
      await store.addBenchmark({ nodeId: "node-b", model: "llama3.2:3b", passed: true, reason: null, tps: 12, ttftMs: 300, ceilingTps: 34 });
      await store.addBenchmark({ nodeId: "node-a", model: "llama3.2:3b", passed: true, reason: null, tps: 20, ttftMs: 300, ceilingTps: 34 });
      const hosts = await store.listFoundingHosts(15);
      assert.deepEqual(hosts.map((h) => h.userId), [U1, U2]);
      assert.equal(hosts[0]!.claimedAt, u1Claim, "a later re-benchmark keeps the original claim");
      assert.deepEqual((await store.listFoundingHosts(1)).map((h) => h.userId), [U1], "limit");
      assert.deepEqual(await store.listFoundingHosts(0), []);

      // Lifting the quarantine restores the account's place, which predates node-b's pass.
      await store.setNodeQuarantine("node-q", false, null);
      assert.deepEqual((await store.listFoundingHosts(15)).map((h) => h.userId), [U1, U4, U2]);
      await store.setNodeQuarantine("node-q", true, "exceeds physical ceiling");
    });

    it("totals host payouts per route within a half-open time window", async () => {
      await tick();
      const t0 = new Date().toISOString();
      await tick();
      await store.createRequest({ id: "req-f1", apiKeyId: "key-1", userId: U2, model: "llama3.2:3b", stream: true });
      await store.createRequest({ id: "req-f2", apiKeyId: "key-1", userId: U2, model: "llama3.2:3b:trusted", stream: true });
      const row = (o: Partial<UsageEntryInput>) => store.addUsageEntry(usage({ requestId: "req-f1", ...o }));
      await row({ payoutMicrocents: 800 });
      await row({ payoutMicrocents: 200, partial: true, status: "failed" }); // failover attempt: paid too
      await row({ requestId: "req-f2", payoutMicrocents: 700 }); // :trusted route
      await row({ requestId: "req-orphan", payoutMicrocents: 80 }); // no request row: route unknown
      await row({ payoutMicrocents: 0 }); // starter credit / self-served: not a paid attempt
      await row({ requestId: "bench-f", kind: "benchmark", payoutMicrocents: 0 });
      await row({ nodeId: "node-b", hostUserId: U2, payoutMicrocents: 400 });
      await tick();
      const t1 = new Date().toISOString();
      await tick();
      await row({ payoutMicrocents: 1000 });

      const inWindow = await store.hostPayoutTotals([U1, U2, U4], { since: t0, until: t1 });
      assert.deepEqual(inWindow, [
        { userId: U1, paidAttempts: 4, standardPayoutMicrocents: 1080, trustedPayoutMicrocents: 700, unknownRoutePaidAttempts: 1 },
        { userId: U2, paidAttempts: 1, standardPayoutMicrocents: 400, trustedPayoutMicrocents: 0, unknownRoutePaidAttempts: 0 },
      ]);
      const later = await store.hostPayoutTotals([U1], { since: t1, until: null });
      assert.deepEqual(later, [{ userId: U1, paidAttempts: 1, standardPayoutMicrocents: 1000, trustedPayoutMicrocents: 0, unknownRoutePaidAttempts: 0 }]);
      const allTime = (await store.hostPayoutTotals([U1], { since: null, until: null }))[0]!;
      assert.ok(allTime.standardPayoutMicrocents >= 2080, "unbounded window includes everything");
      assert.equal(allTime.trustedPayoutMicrocents, 700);
      assert.deepEqual(await store.hostPayoutTotals([U2], { since: null, until: t0 }), [
        { userId: U2, paidAttempts: 1, standardPayoutMicrocents: 112, trustedPayoutMicrocents: 0, unknownRoutePaidAttempts: 0 },
      ], "until is exclusive of later rows");
      assert.deepEqual(await store.hostPayoutTotals([], { since: null, until: null }), []);
      assert.deepEqual(await store.hostPayoutTotals([U4], { since: null, until: null }), [], "no paid rows: omitted");
    });
  });
}

contract("SqliteStore", async () => {
  const store = new SqliteStore(":memory:");
  const fund: Fund = (userId, balanceMicrocents, promoMicrocents) => store.setDevCredits(userId, { balanceMicrocents, promoMicrocents });
  return { store, fund, teardown: async () => {} };
});

contract("PostgresStore (PGlite + all migrations)", async () => {
  const { db, client } = await startPglite();
  await createUsers(db, [U1, U2, U4]);
  const fund: Fund = async (userId, balance, promo) => {
    await client.query("update public.credit_balances set balance_microcents = $2, promo_microcents = $3 where user_id = $1", [userId, balance, promo]);
  };
  return { store: new PostgresStore(client), fund, teardown: async () => {} };
});

describe("PostgresStore.init", () => {
  it("fails with an actionable message when the migration has not been applied", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const raw = new PGlite();
    const store = new PostgresStore({
      query: async (t, p) => {
        const r = await raw.query<Record<string, unknown>>(t, p as unknown[]);
        return { rows: r.rows, rowCount: r.affectedRows ?? 0 };
      },
      end: () => raw.close(),
    });
    await assert.rejects(store.init(), /001_init\.sql/);
    await store.close();
  });
});
