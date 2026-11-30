// Spend reservations, per-key rate limits, and the dashboard's spend-limit parser.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter, SpendGuard } from "../src/inference/spend-guard";
import { parseSpendLimit } from "../../web/lib/spend-limit";

describe("SpendGuard", () => {
  it("tracks reserved cost and in-flight count per buyer and per key, and releases exactly once", () => {
    const g = new SpendGuard();
    const a = g.reserve("u1", "k1", 100);
    const b = g.reserve("u1", "k2", 50.2);
    const c = g.reserve("u2", null, 7);
    assert.deepEqual([g.reservedFor("u1"), g.inflight("u1"), g.reservedForKey("k1"), g.reservedForKey("k2")], [151, 2, 100, 51]);
    assert.deepEqual([g.reservedFor("u2"), g.inflight("u2")], [7, 1]);
    a.release();
    a.release(); // double release is a no-op
    assert.deepEqual([g.reservedFor("u1"), g.inflight("u1"), g.reservedForKey("k1")], [51, 1, 0]);
    b.release();
    c.release();
    assert.deepEqual([g.reservedFor("u1"), g.inflight("u1"), g.reservedFor("u2"), g.reservedForKey("k2")], [0, 0, 0, 0]);
  });
});

describe("RateLimiter", () => {
  it("allows a burst of the per-minute limit, then refills continuously", () => {
    const r = new RateLimiter(60); // 1 per second
    const t0 = 1_000_000;
    for (let i = 0; i < 60; i++) assert.equal(r.take("k", t0), 0);
    const wait = r.take("k", t0);
    assert.ok(wait > 0 && wait <= 1000, `waits about a second, got ${wait}`);
    assert.equal(r.take("k", t0 + 1000), 0, "one token back after a second");
    assert.ok(r.take("k", t0 + 1000) > 0);
    assert.equal(r.take("other", t0), 0, "keys are independent");
  });
  it("0 disables limiting", () => {
    const r = new RateLimiter(0);
    for (let i = 0; i < 1000; i++) assert.equal(r.take("k"), 0);
  });
});

describe("parseSpendLimit (API dashboard)", () => {
  it("accepts dollars and cents, empty = no limit", () => {
    assert.deepEqual(parseSpendLimit(""), { ok: true, microcents: null });
    assert.deepEqual(parseSpendLimit(null), { ok: true, microcents: null });
    assert.deepEqual(parseSpendLimit("5"), { ok: true, microcents: 500_000_000 });
    assert.deepEqual(parseSpendLimit(" $12.50 "), { ok: true, microcents: 1_250_000_000 });
    assert.deepEqual(parseSpendLimit("1,000"), { ok: true, microcents: 100_000_000_000 });
  });
  it("rejects anything that is not a positive amount in whole cents", () => {
    for (const bad of ["0", "-1", "abc", "1.234", "1e3", "100000.01"]) assert.equal(parseSpendLimit(bad).ok, false, bad);
  });
});
