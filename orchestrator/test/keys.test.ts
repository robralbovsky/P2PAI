import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  API_KEY_PREFIX,
  DISPLAY_PREFIX_LENGTH,
  JOIN_TOKEN_PREFIX,
  generateApiKey,
  generateJoinToken,
  hashSecret,
  verifySecret,
} from "@p2pai/shared/keys";
import { HOST_PAYOUT_SHARE, formatUsd, priceAttempt, tierFor } from "@p2pai/shared";
import { SqliteStore } from "../src/db/sqlite";
import { createApiKey, createJoinToken } from "../src/api/admin";

describe("secret material", () => {
  it("generates prefixed, high-entropy, unique keys and tokens", () => {
    const a = generateApiKey();
    const b = generateApiKey();
    const t = generateJoinToken();
    assert.ok(a.raw.startsWith(API_KEY_PREFIX));
    assert.ok(t.raw.startsWith(JOIN_TOKEN_PREFIX));
    assert.notEqual(a.raw, b.raw);
    assert.match(a.raw.slice(API_KEY_PREFIX.length), /^[A-Za-z0-9_-]{43}$/, "32 bytes base64url");
    assert.equal(a.prefix, a.raw.slice(0, DISPLAY_PREFIX_LENGTH));
  });

  it("hashes with SHA-256 hex and never stores the raw value", () => {
    const k = generateApiKey();
    assert.equal(k.hash, createHash("sha256").update(k.raw).digest("hex"));
    assert.equal(hashSecret(k.raw), k.hash);
    assert.match(k.hash, /^[0-9a-f]{64}$/);
    assert.ok(!k.hash.includes(k.raw.slice(DISPLAY_PREFIX_LENGTH)));
  });

  it("verifies in constant time and rejects wrong/empty input", () => {
    const k = generateApiKey();
    assert.equal(verifySecret(k.raw, k.hash), true);
    assert.equal(verifySecret(k.raw + "x", k.hash), false);
    assert.equal(verifySecret("", k.hash), false);
    assert.equal(verifySecret(k.raw, null), false);
    assert.equal(verifySecret(k.raw, "not-hex"), false);
  });

  it("admin helpers return the raw secret once and persist only the hash", async () => {
    const store = new SqliteStore(":memory:");
    await store.init();
    const key = await createApiKey(store, "user-1", "app");
    const rec = await store.findApiKeyByHash(hashSecret(key.key));
    assert.equal(rec?.userId, "user-1");
    assert.equal(rec?.prefix, key.prefix);
    assert.equal(await store.findApiKeyByHash(key.key), null, "raw value is not a lookup key");
    const jt = await createJoinToken(store, "user-1", "mac");
    assert.equal((await store.findActiveJoinTokenByHash(hashSecret(jt.token)))?.userId, "user-1");
    await store.close();
  });
});

describe("pricing", () => {
  it("bills the prompt once but pays every host for its own work", () => {
    const tier = tierFor(2e9); // small
    const first = priceAttempt({ tier, promptTokens: 100, completionTokens: 50, billPrompt: true });
    const failover = priceAttempt({ tier, promptTokens: 100, completionTokens: 50, billPrompt: false });
    assert.equal(first.costMicrocents, 100 * 2 + 50 * 6);
    assert.equal(failover.costMicrocents, 50 * 6);
    assert.equal(failover.payoutMicrocents, Math.floor((100 * 2 + 50 * 6) * HOST_PAYOUT_SHARE));
    assert.ok(Number.isInteger(first.payoutMicrocents));
  });
  it("tiers by model size, unknown size = medium", () => {
    assert.equal(tierFor(2e9).name, "small");
    assert.equal(tierFor(1.5e10).name, "medium");
    assert.equal(tierFor(4e10).name, "large");
    assert.equal(tierFor(null).name, "medium");
  });
  it("formats micro-cents as USD", () => {
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(150_000_000), "$1.50");
    assert.equal(formatUsd(300), "$0.000003");
  });
});
