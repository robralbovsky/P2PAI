// /pricing and /buyer show per-model rates parsed from /v1/models (web/lib/model-rates.ts). These tests build the
// `pricing` strings the way OpenAiApi.models() does (modelPrice → routePrice → usdPerTokenString) and check that the
// web reads back exactly the price the dispatcher bills.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PRICE_TIERS,
  TRUSTED_SUFFIX,
  type ModelPrice,
  type ModelPriceOverrides,
  modelPrice,
  perMillionLabel,
  perMillionUsd,
  routePrice,
  tierForPrice,
  usdPerTokenString,
  usdPerTokenStringToMicrocents,
} from "@p2pai/shared/pricing";
import { modelRate, modelRates } from "../../web/lib/model-rates";

/** One /v1/models entry, priced exactly like orchestrator/src/api/openai.ts. */
function entry(id: string, sizeBytes: number | null, trusted = false, overrides: ModelPriceOverrides = {}) {
  const { price } = routePrice(modelPrice(id, sizeBytes, overrides), { trusted, batch: false });
  return {
    id: trusted ? `${id}${TRUSTED_SUFFIX}` : id,
    object: "model",
    pricing: { prompt: usdPerTokenString(price.promptMicrocentsPerToken), completion: usdPerTokenString(price.completionMicrocentsPerToken) },
    p2p: { hosts: 3, available_hosts: 2, trusted },
  };
}

const billed = (id: string, sizeBytes: number | null, trusted = false, overrides: ModelPriceOverrides = {}): ModelPrice =>
  routePrice(modelPrice(id, sizeBytes, overrides), { trusted, batch: false }).price;

describe("usdPerTokenStringToMicrocents", () => {
  it("inverts usdPerTokenString for every whole µ¢ price", () => {
    for (const m of [0, 1, 2, 6, 24, 60, 150, 12_345, 100_000_000, 250_000_001]) {
      assert.equal(usdPerTokenStringToMicrocents(usdPerTokenString(m)), m, `${m} µ¢`);
    }
  });
  it("rejects sub-µ¢, negative and malformed prices", () => {
    for (const s of ["0.000000001", "-0.00000006", "", "abc", "1e-8", "0.", ".5", " 0.1"]) {
      assert.equal(usdPerTokenStringToMicrocents(s), null, JSON.stringify(s));
    }
  });
});

describe("tier display helpers", () => {
  it("matches a price to its tier, and an override to none", () => {
    for (const t of PRICE_TIERS) assert.equal(tierForPrice(t)?.name, t.name);
    assert.equal(tierForPrice({ promptMicrocentsPerToken: 50, completionMicrocentsPerToken: 150 }), null);
  });
  it("prints USD per 1M exactly", () => {
    assert.equal(perMillionUsd(6), "$0.06");
    assert.equal(perMillionUsd(150), "$1.50");
    assert.equal(perMillionLabel(6), "$0.06 / 1M");
  });
  it("every tier has a parameter-size hint", () => {
    for (const t of PRICE_TIERS) assert.ok(t.paramsHint.length > 0, t.name);
  });
});

describe("modelRates (/pricing, /buyer)", () => {
  it("shows exactly the billed price and its tier for each size tier", () => {
    for (const [size, tier] of [
      [2e9, "small"],
      [9e9, "medium"],
      [40e9, "large"],
      [null, "medium"],
    ] as const) {
      const r = modelRate(entry("m", size));
      assert.ok(r);
      assert.deepEqual(r.price, billed("m", size), `size ${size}`);
      assert.equal(r.tier, tier);
      assert.equal(r.trusted, false);
    }
  });
  it("resolves :trusted entries to the base tier at the scaled price", () => {
    const r = modelRate(entry("llama3.2:3b", 2e9, true));
    assert.ok(r);
    assert.equal(r.id, "llama3.2:3b:trusted");
    assert.equal(r.trusted, true);
    assert.deepEqual(r.price, billed("llama3.2:3b", 2e9, true));
    assert.equal(r.tier, "small");
  });
  it("labels an operator price override as custom, at the override price", () => {
    const overrides = { "rare/ft": { promptMicrocentsPerToken: 50, completionMicrocentsPerToken: 150 } };
    const r = modelRate(entry("rare/ft", 2e9, false, overrides));
    assert.ok(r);
    assert.equal(r.tier, "custom");
    assert.deepEqual(r.price, overrides["rare/ft"]);
  });
  it("shows no price rather than a wrong one for missing or malformed pricing", () => {
    assert.deepEqual(modelRate({ id: "x" }), { id: "x", trusted: false, price: null, tier: null, hosts: 0, availableHosts: 0 });
    assert.equal(modelRate({ id: "x", pricing: { prompt: "free", completion: "0" } })?.price, null);
    assert.equal(modelRate({ id: "" }), null);
    assert.equal(modelRate("garbage"), null);
  });
  it("drops malformed entries and keeps each :trusted route right after its model", () => {
    const rates = modelRates([entry("llama3.2:3b", 2e9, true), null, entry("qwen3:32b", 19e9), entry("llama3.2:3b", 2e9), entry("llama3.2", 2e9)]);
    assert.deepEqual(
      rates.map((r) => r.id),
      ["llama3.2", "llama3.2:3b", "llama3.2:3b:trusted", "qwen3:32b"],
    );
    assert.equal(rates[0]!.availableHosts, 2);
    assert.equal(rates[0]!.hosts, 3);
  });
});
