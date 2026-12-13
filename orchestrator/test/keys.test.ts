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
import {
  BATCH_PRICE_MULTIPLIER,
  HOST_PAYOUT_SHARE,
  TRUSTED_HOST_SHARE,
  TRUSTED_PRICE_MULTIPLIER,
  formatUsd,
  modelPrice,
  parseModelRoute,
  payableMicrocents,
  perMillionUsdToMicrocents,
  priceAttempt,
  routePrice,
  scalePrice,
  splitDebit,
  tierFor,
  usdPerTokenString,
} from "@p2pai/shared";
import { parseModelPrices } from "../src/config";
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
    const price = tierFor(2e9); // small
    const first = priceAttempt({ price, promptTokens: 100, completionTokens: 50, billPrompt: true });
    const failover = priceAttempt({ price, promptTokens: 100, completionTokens: 50, billPrompt: false });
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
  it("spends starter credit first, then bought credit, and calls the rest overdraft", () => {
    assert.deepEqual(splitDebit({ balanceMicrocents: 1000, promoMicrocents: 300 }, 200), { promoMicrocents: 200, paidMicrocents: 0, unfundedMicrocents: 0 });
    assert.deepEqual(splitDebit({ balanceMicrocents: 1000, promoMicrocents: 300 }, 500), { promoMicrocents: 300, paidMicrocents: 200, unfundedMicrocents: 0 });
    assert.deepEqual(splitDebit({ balanceMicrocents: 1000, promoMicrocents: 0 }, 1500), { promoMicrocents: 0, paidMicrocents: 1000, unfundedMicrocents: 500 });
    assert.deepEqual(splitDebit({ balanceMicrocents: 50, promoMicrocents: 50 }, 80), { promoMicrocents: 50, paidMicrocents: 0, unfundedMicrocents: 30 });
    assert.deepEqual(splitDebit({ balanceMicrocents: -40, promoMicrocents: 0 }, 10), { promoMicrocents: 0, paidMicrocents: 0, unfundedMicrocents: 10 });
  });
  it("pays hosts only the share backed by bought credit", () => {
    assert.equal(payableMicrocents(400, 1), 400);
    assert.equal(payableMicrocents(400, 0), 0, "starter credit or overdraft");
    assert.equal(payableMicrocents(401, 0.5), 200, "rounds down, never overpays");
    assert.equal(payableMicrocents(400, 7), 400, "share is clamped to [0, 1]");
  });
  it("prices a model by override first, then by size tier", () => {
    const overrides = { "rare/finetune": { promptMicrocentsPerToken: 50, completionMicrocentsPerToken: 150 } };
    assert.deepEqual(modelPrice("rare/finetune", 2e9, overrides), { promptMicrocentsPerToken: 50, completionMicrocentsPerToken: 150 });
    assert.deepEqual(modelPrice("llama3.2:3b", 2e9, overrides), { promptMicrocentsPerToken: 2, completionMicrocentsPerToken: 6 });
    assert.deepEqual(modelPrice("toString", 2e9, overrides), { promptMicrocentsPerToken: 2, completionMicrocentsPerToken: 6 }, "no prototype keys");
  });
  it("prices built-in models from MODEL_PRICES, unless an operator override says otherwise", () => {
    assert.deepEqual(modelPrice("qwen3.5:9b", 6e9), { promptMicrocentsPerToken: 4, completionMicrocentsPerToken: 12 }, "$0.04 / $0.12 per 1M");
    assert.deepEqual(modelPrice("gemma4:12b", 8e9), { promptMicrocentsPerToken: 5, completionMicrocentsPerToken: 15 }, "$0.05 / $0.15 per 1M");
    const overrides = { "gemma4:12b": { promptMicrocentsPerToken: 9, completionMicrocentsPerToken: 27 } };
    assert.deepEqual(modelPrice("gemma4:12b", 8e9, overrides), { promptMicrocentsPerToken: 9, completionMicrocentsPerToken: 27 });
  });
  it("trusted route: 2x price, host keeps 70%; batch route: half price; both stay integral", () => {
    const small = modelPrice("m", 2e9);
    const trusted = routePrice(small, { trusted: true, batch: false });
    assert.deepEqual(trusted.price, { promptMicrocentsPerToken: 2 * TRUSTED_PRICE_MULTIPLIER, completionMicrocentsPerToken: 6 * TRUSTED_PRICE_MULTIPLIER });
    assert.equal(trusted.hostShare, TRUSTED_HOST_SHARE);
    const batch = routePrice(small, { trusted: false, batch: true });
    assert.deepEqual(batch.price, { promptMicrocentsPerToken: 2 * BATCH_PRICE_MULTIPLIER, completionMicrocentsPerToken: 6 * BATCH_PRICE_MULTIPLIER });
    assert.equal(batch.hostShare, HOST_PAYOUT_SHARE);
    assert.deepEqual(scalePrice({ promptMicrocentsPerToken: 1, completionMicrocentsPerToken: 0 }, 0.5), { promptMicrocentsPerToken: 1, completionMicrocentsPerToken: 0 }, "never rounds to free");
    // A trusted host earns more per token than on the normal route.
    const normalPay = priceAttempt({ price: small, promptTokens: 0, completionTokens: 1000, billPrompt: true }).payoutMicrocents;
    const trustedPay = priceAttempt({ price: trusted.price, hostShare: trusted.hostShare, promptTokens: 0, completionTokens: 1000, billPrompt: true }).payoutMicrocents;
    assert.ok(trustedPay > normalPay * 1.7);
  });
  it("parses the :trusted route suffix", () => {
    assert.deepEqual(parseModelRoute("llama3.2:3b:trusted"), { model: "llama3.2:3b", trusted: true });
    assert.deepEqual(parseModelRoute("llama3.2:3b"), { model: "llama3.2:3b", trusted: false });
    assert.deepEqual(parseModelRoute(":trusted"), { model: ":trusted", trusted: false });
  });
  it("converts configured USD-per-1M prices and prints OpenRouter per-token strings", () => {
    assert.equal(perMillionUsdToMicrocents(0.06), 6);
    assert.equal(perMillionUsdToMicrocents(1.5), 150);
    assert.equal(perMillionUsdToMicrocents(0.015), null, "below $0.01 / 1M precision");
    assert.equal(perMillionUsdToMicrocents(-1), null);
    assert.equal(usdPerTokenString(6), "0.00000006");
    assert.equal(usdPerTokenString(150), "0.0000015");
    assert.equal(usdPerTokenString(0), "0");
  });
  it("parses P2P_MODEL_PRICES and rejects bad entries with the model in the message", () => {
    assert.deepEqual(parseModelPrices(undefined), {});
    assert.deepEqual(parseModelPrices('{"rare/ft": {"prompt": 0.5, "completion": 1.5}}'), {
      "rare/ft": { promptMicrocentsPerToken: 50, completionMicrocentsPerToken: 150 },
    });
    assert.throws(() => parseModelPrices("{nope"), /not valid JSON/);
    assert.throws(() => parseModelPrices('{"x": {"prompt": 0.001, "completion": 1}}'), /x\.prompt/);
    assert.throws(() => parseModelPrices('{"x": {"prompt": 1}}'), /x\.completion/);
  });
  it("formats micro-cents as USD", () => {
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(150_000_000), "$1.50");
    assert.equal(formatUsd(300), "$0.000003");
    assert.equal(formatUsd(800), "$0.000008");
    assert.equal(formatUsd(120_000), "$0.0012"); // trailing zeros trimmed down to 4 decimals
    assert.equal(formatUsd(100_000), "$0.0010");
    assert.equal(formatUsd(1_000), "$0.00001");
    assert.equal(formatUsd(50), "$0.000001");
    assert.equal(formatUsd(49), "<$0.000001"); // never "$0.000000" for a non-zero amount
    assert.equal(formatUsd(999_999), "$0.01"); // rounds into the 2-decimal format, not "$0.0100"
    assert.equal(formatUsd(1_000_000), "$0.01");
    assert.equal(formatUsd(-120_000), "$-0.0012");
    assert.equal(formatUsd(-150_000_000), "$-1.50");
  });
});
