// Founding Host Beta: settlement math (operator script), the cached public counter, and the guarantee
// that payout code and per-host data never reach an HTTP route or the web app.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FOUNDING_HOST_SLOTS, HOST_PAYOUT_SHARE, TRUSTED_HOST_SHARE, modelPrice, priceAttempt, routePrice } from "@p2pai/shared/pricing";
import { platformFeeFromPayout, settleFoundingHosts, usdExact } from "../scripts/founding-settlement";
import { foundingSlotsReader } from "../src/api/founding";
import type { FoundingHostRecord } from "../src/db/store";

const root = fileURLToPath(new URL("../..", import.meta.url));

describe("founding host settlement", () => {
  it("owes the platform's share of the host's work, exactly, rounded down", () => {
    assert.equal(platformFeeFromPayout(80_000_000, HOST_PAYOUT_SHARE), 20_000_000, "$0.80 paid at 80% → $0.20 owed");
    assert.equal(platformFeeFromPayout(70, TRUSTED_HOST_SHARE), 30, ":trusted pays 70%, so 30/70 of it is owed");
    assert.equal(platformFeeFromPayout(4, 0.8), 1);
    assert.equal(platformFeeFromPayout(3, 0.8), 0, "floor, never a fraction of a µ¢");
    assert.equal(platformFeeFromPayout(0, 0.8), 0);
    assert.equal(platformFeeFromPayout(-5, 0.8), 0);
    assert.equal(platformFeeFromPayout(100, 1), 0, "no fee at a 100% share");
    // Large sums stay exact (float 0.2/0.8 is 0.24999999999999994).
    assert.equal(platformFeeFromPayout(8_000_000_000_000, 0.8), 2_000_000_000_000);
    assert.throws(() => platformFeeFromPayout(1.5, 0.8), /integer/);
  });

  it("brings a founder's ledger payout up to exactly 100% of the price, on every route", () => {
    const base = modelPrice("llama3.2:3b", 2e9);
    for (const trusted of [false, true]) {
      for (const batch of [false, true]) {
        const route = routePrice(base, { trusted, batch });
        const args = { price: route.price, promptTokens: 1000, completionTokens: 5000, billPrompt: true };
        const gross = priceAttempt({ ...args, hostShare: 1 }).payoutMicrocents;
        const paid = priceAttempt({ ...args, hostShare: route.hostShare }).payoutMicrocents;
        const totals = trusted
          ? { standardPayoutMicrocents: 0, trustedPayoutMicrocents: paid }
          : { standardPayoutMicrocents: paid, trustedPayoutMicrocents: 0 };
        const [row] = settleFoundingHosts([{ userId: "u", claimedAt: "2026-11-01T00:00:00.000Z" }], [
          { userId: "u", paidAttempts: 1, unknownRoutePaidAttempts: 0, ...totals },
        ]);
        assert.equal(row!.grossMicrocents, gross, `trusted=${trusted} batch=${batch}`);
        assert.equal(row!.ledgerPayoutMicrocents + row!.owedMicrocents, gross);
      }
    }
  });

  it("returns every founding host in slot order, with zeros for hosts that earned nothing", () => {
    const hosts: FoundingHostRecord[] = [
      { userId: "a", claimedAt: "2026-11-01T00:00:00.000Z" },
      { userId: "b", claimedAt: "2026-11-02T00:00:00.000Z" },
    ];
    const rows = settleFoundingHosts(hosts, [
      { userId: "b", paidAttempts: 3, standardPayoutMicrocents: 800, trustedPayoutMicrocents: 700, unknownRoutePaidAttempts: 1 },
      { userId: "not-a-founder", paidAttempts: 9, standardPayoutMicrocents: 9_999, trustedPayoutMicrocents: 0, unknownRoutePaidAttempts: 0 },
    ]);
    assert.deepEqual(rows, [
      { slot: 1, userId: "a", claimedAt: "2026-11-01T00:00:00.000Z", paidAttempts: 0, ledgerPayoutMicrocents: 0, owedMicrocents: 0, grossMicrocents: 0, unknownRoutePaidAttempts: 0 },
      { slot: 2, userId: "b", claimedAt: "2026-11-02T00:00:00.000Z", paidAttempts: 3, ledgerPayoutMicrocents: 1500, owedMicrocents: 200 + 300, grossMicrocents: 2000, unknownRoutePaidAttempts: 1 },
    ]);
  });

  it("formats µ¢ as exact USD", () => {
    assert.equal(usdExact(0), "0.00000000");
    assert.equal(usdExact(12_345_678), "0.12345678");
    assert.equal(usdExact(250_000_000), "2.50000000");
    assert.equal(usdExact(-1), "-0.00000001");
  });
});

describe("founding slots reader (public counter)", () => {
  const fakeStore = (n: number | (() => Promise<FoundingHostRecord[]>)) => {
    const calls: number[] = [];
    return {
      calls,
      listFoundingHosts: async (limit: number) => {
        calls.push(limit);
        if (typeof n === "function") return n();
        return Array.from({ length: Math.min(n, limit) }, (_, i) => ({ userId: `u${i}`, claimedAt: "2026-11-01T00:00:00.000Z" }));
      },
    };
  };

  it("returns only { slots, claimed }, capped at the slot count", async () => {
    const s = fakeStore(40);
    const value = await foundingSlotsReader(s)();
    assert.deepEqual(value, { slots: FOUNDING_HOST_SLOTS, claimed: FOUNDING_HOST_SLOTS });
    assert.deepEqual(Object.keys(value).sort(), ["claimed", "slots"]);
    assert.deepEqual(s.calls, [FOUNDING_HOST_SLOTS], "never asks for more rows than there are slots");
  });

  it("queries at most once per TTL and shares one query between concurrent callers", async () => {
    let t = 0;
    const s = fakeStore(3);
    const read = foundingSlotsReader(s, { ttlMs: 1000, now: () => t });
    const [a, b] = await Promise.all([read(), read()]);
    assert.deepEqual([a, b], [{ slots: 15, claimed: 3 }, { slots: 15, claimed: 3 }]);
    t = 999;
    await read();
    assert.equal(s.calls.length, 1);
    t = 1000;
    await read();
    assert.equal(s.calls.length, 2);
  });

  it("serves the last good count when the database fails, and rejects only without one", async () => {
    let t = 0;
    let fail = false;
    const s = fakeStore(async () => {
      if (fail) throw new Error("connection refused");
      return [{ userId: "u", claimedAt: "2026-11-01T00:00:00.000Z" }];
    });
    const read = foundingSlotsReader(s, { ttlMs: 10, now: () => t });
    assert.deepEqual(await read(), { slots: 15, claimed: 1 });
    fail = true;
    t = 50;
    assert.deepEqual(await read(), { slots: 15, claimed: 1 });
    await assert.rejects(foundingSlotsReader(s)(), /connection refused/);
  });
});

/** Source files under `dir` (no node_modules, build output or dotfiles). */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) out.push(p);
  }
  return out;
}
const rel = (p: string) => path.relative(root, p).split(path.sep).join("/");

describe("payout code is never exposed", () => {
  // Identifiers that only operator tooling may use.
  const PAYOUT_ONLY = /\b(hostPayoutTotals|settleFoundingHosts|platformFeeFromPayout|listFoundingHosts)\b|founding-settlement|founding-host-payouts/;

  it("the web app (server and client code) references no payout code or per-host founding data", () => {
    const hits = sources(path.join(root, "web")).filter((f) => PAYOUT_ONLY.test(readFileSync(f, "utf8")));
    assert.deepEqual(hits.map(rel), []);
  });

  it("orchestrator/src never imports scripts/, and payout totals are read only by the Store", () => {
    const files = sources(path.join(root, "orchestrator", "src"));
    const importsScripts = files.filter((f) => /from\s+["'][^"']*scripts\//.test(readFileSync(f, "utf8")));
    assert.deepEqual(importsScripts.map(rel), [], "the production bundle (src/index.ts) must not pull in operator scripts");
    const payoutReaders = files.filter((f) => /\bhostPayoutTotals\b/.test(readFileSync(f, "utf8"))).map(rel).sort();
    assert.deepEqual(payoutReaders, ["orchestrator/src/db/postgres.ts", "orchestrator/src/db/sqlite.ts", "orchestrator/src/db/store.ts"]);
    // The founding list (user ids, claim times) is read in exactly one served place, which returns only a count.
    const listReaders = files.filter((f) => /\blistFoundingHosts\b/.test(readFileSync(f, "utf8"))).map(rel).sort();
    assert.deepEqual(listReaders, [
      "orchestrator/src/api/founding.ts",
      "orchestrator/src/db/postgres.ts",
      "orchestrator/src/db/sqlite.ts",
      "orchestrator/src/db/store.ts",
    ]);
  });

  it("shared/ (bundled into the web app) carries no settlement code", () => {
    const hits = sources(path.join(root, "shared")).filter((f) => PAYOUT_ONLY.test(readFileSync(f, "utf8")));
    assert.deepEqual(hits.map(rel), []);
  });
});
