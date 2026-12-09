// Service metrics (src/metrics.ts) and the OpenRouter provider feed (src/api/openrouter.ts).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { modelPrice, routePrice, usdPerTokenString } from "@p2pai/shared/pricing";
import {
  MAX_TRACKED_MODELS,
  type Outcome,
  PUBLIC_MIN_REQUESTS,
  ServiceMetrics,
  classifyOutcome,
  publicMetrics,
  quantile,
  servedModels,
} from "../src/metrics";
import { commonQuantization, openRouterModelDocs, parseOpenRouterModels, toOpenRouterQuantization } from "../src/api/openrouter";

const MIN = 60_000;
function clock(start = Date.UTC(2026, 11, 8, 12, 0, 0)) {
  const c = { t: start, now: () => c.t, advance: (ms: number) => void (c.t += ms) };
  return c;
}
const ok = (model: string, ttftMs = 400, completionTokens = 100, durationMs = 2_000) => ({ model, outcome: "success" as const, ttftMs, completionTokens, durationMs });
const bad = (model: string, outcome: Outcome) => ({ model, outcome, ttftMs: null, completionTokens: 0, durationMs: 15_000 });

describe("classifyOutcome (OpenRouter's uptime rules)", () => {
  const failed = (httpStatus: number) => classifyOutcome({ status: "failed", error: { httpStatus } });
  it("counts 5xx and 404 (a served model gone missing) as failures", () => {
    for (const s of [500, 502, 503, 404]) assert.equal(failed(s), "failure", String(s));
  });
  it("keeps buyer errors out of uptime and 429s apart", () => {
    for (const s of [400, 402, 413]) assert.equal(failed(s), "user_error", String(s));
    assert.equal(failed(429), "rate_limited");
  });
  it("maps completed and client_closed", () => {
    assert.equal(classifyOutcome({ status: "completed", error: null }), "success");
    assert.equal(classifyOutcome({ status: "client_closed", error: null }), "cancelled");
  });
});

describe("quantile", () => {
  it("is null for an empty histogram", () => assert.equal(quantile(new Map(), 0.5), null));
  it("is within 5 % of the true nearest-rank value", () => {
    const m = new ServiceMetrics(clock().now);
    for (let v = 1; v <= 1000; v++) m.record(ok("q", v));
    const p = m.snapshot().models[0]!.windows["5m"].ttftMs!;
    assert.ok(Math.abs(p.p50 - 500) / 500 < 0.05, `p50 ${p.p50}`);
    assert.ok(Math.abs(p.p90 - 900) / 900 < 0.05, `p90 ${p.p90}`);
  });
});

describe("ServiceMetrics", () => {
  it("computes uptime from successes and failures only", () => {
    const m = new ServiceMetrics(clock().now);
    for (let i = 0; i < 18; i++) m.record(ok("a"));
    m.record(bad("a", "failure"));
    m.record(bad("a", "failure"));
    m.record(bad("a", "user_error"));
    m.record(bad("a", "rate_limited"));
    m.record(bad("a", "cancelled"));
    const w = m.snapshot().models[0]!.windows["5m"];
    assert.deepEqual(
      { requests: w.requests, succeeded: w.succeeded, failed: w.failed, userErrors: w.userErrors, rateLimited: w.rateLimited, cancelled: w.cancelled, uptime: w.uptime },
      { requests: 23, succeeded: 18, failed: 2, userErrors: 1, rateLimited: 1, cancelled: 1, uptime: 0.9 },
    );
  });

  it("measures throughput over the whole request, time to first token included (OpenRouter's definition)", () => {
    const m = new ServiceMetrics(clock().now);
    m.record(ok("a", 500, 100, 2_000)); // 100 tokens / 2 s
    const w = m.snapshot().models[0]!.windows["5m"];
    assert.ok(Math.abs(w.throughputTps!.p50 - 50) / 50 < 0.05, `tps ${w.throughputTps!.p50}`);
    assert.ok(Math.abs(w.ttftMs!.p50 - 500) / 500 < 0.05);
  });

  it("takes latency and throughput from successful requests only", () => {
    const m = new ServiceMetrics(clock().now);
    m.record({ model: "a", outcome: "failure", ttftMs: 90_000, completionTokens: 5, durationMs: 100_000 });
    const w = m.snapshot().models[0]!.windows["5m"];
    assert.equal(w.ttftMs, null);
    assert.equal(w.throughputTps, null);
  });

  it("keeps each window to its own minutes and forgets data after 24 h", () => {
    const c = clock();
    const m = new ServiceMetrics(c.now);
    m.record(bad("a", "failure"));
    c.advance(10 * MIN);
    m.record(ok("a"));
    const w = m.snapshot().models[0]!.windows;
    assert.equal(w["5m"].uptime, 1);
    assert.equal(w["1h"].uptime, 0.5);
    c.advance(24 * 60 * MIN);
    assert.equal(m.snapshot().models.length, 0, "a model with no data left is dropped");
  });

  it("aggregates every model in overall", () => {
    const m = new ServiceMetrics(clock().now);
    m.record(ok("a"));
    m.record(bad("b", "failure"));
    assert.equal(m.snapshot().overall["5m"].uptime, 0.5);
    assert.deepEqual(m.snapshot().models.map((x) => x.id), ["a", "b"]);
  });

  it("samples availability: share of minutes the model had a verified host", () => {
    const c = clock();
    const m = new ServiceMetrics(c.now);
    m.sampleAvailability(["a"]);
    c.advance(MIN);
    m.sampleAvailability(["a"]);
    c.advance(MIN);
    m.sampleAvailability([]);
    c.advance(MIN);
    m.sampleAvailability([]);
    const w = m.snapshot().models.find((x) => x.id === "a")!.windows["5m"];
    assert.equal(w.availability, 0.5);
    assert.equal(w.uptime, null, "no traffic: no uptime");
  });

  it("stops sampling a model gone for a whole day, so it ages out a day later", () => {
    const c = clock();
    const m = new ServiceMetrics(c.now);
    m.sampleAvailability(["gone"]);
    for (let i = 0; i < 24 * 60; i++) {
      c.advance(MIN);
      m.sampleAvailability([]);
    }
    assert.equal(m.snapshot().models[0]!.windows["24h"].availability, 0, "the whole day down is still shown");
    for (let i = 0; i < 24 * 60; i++) {
      c.advance(MIN);
      m.sampleAvailability([]);
    }
    assert.equal(m.tracks("gone"), false);
  });

  it(`tracks at most ${MAX_TRACKED_MODELS} models: traffic evicts the least recently active, samples never evict`, () => {
    const c = clock();
    const m = new ServiceMetrics(c.now);
    for (let i = 0; i < MAX_TRACKED_MODELS; i++) {
      m.record(ok(`m${i}`));
      c.advance(1_000);
    }
    c.advance(MIN);
    m.sampleAvailability(["listed-only"]);
    assert.equal(m.tracks("listed-only"), false);
    m.record(ok("new"));
    assert.equal(m.tracks("new"), true);
    assert.equal(m.tracks("m0"), false, "oldest evicted");
    assert.equal(m.snapshot().models.length, MAX_TRACKED_MODELS);
  });
});

describe("publicMetrics", () => {
  it("shows no request counts, and no rates below the minimum sample", () => {
    const m = new ServiceMetrics(clock().now);
    m.sampleAvailability(["a", "b"]);
    for (let i = 0; i < PUBLIC_MIN_REQUESTS; i++) m.record(ok("a"));
    m.record(ok("b"));
    const view = publicMetrics(m.snapshot());
    const a = view.models.find((x) => x.id === "a")!.windows["5m"];
    const b = view.models.find((x) => x.id === "b")!.windows["5m"];
    assert.deepEqual(Object.keys(a).sort(), ["availability", "throughputTps", "ttftMs", "uptime"]);
    assert.equal(a.uptime, 1);
    assert.ok(a.ttftMs);
    assert.deepEqual(b, { uptime: null, ttftMs: null, throughputTps: null, availability: 1 });
    assert.doesNotMatch(JSON.stringify(view), /requests|succeeded|failed/);
  });
});

describe("servedModels", () => {
  it("lists the :trusted route when a vetted host serves the model", () => {
    const registry = { listModels: () => [{ id: "a", trustedNodes: 1 }, { id: "b", trustedNodes: 0 }] } as never;
    assert.deepEqual(servedModels(registry), ["a", "a:trusted", "b"]);
  });
});

// ── OpenRouter provider feed ──

type Listed = Parameters<typeof openRouterModelDocs>[0][number];
const listed = (over: Partial<Listed> = {}): Listed => ({
  id: "qwen3.5:9b",
  nodes: 2,
  available: 1,
  trustedNodes: 0,
  trustedAvailable: 0,
  toolNodes: 0,
  trustedToolNodes: 0,
  maxSizeBytes: 6.6e9,
  quantizations: ["Q4_K_M"],
  created: 1_765_000_000,
  ...over,
});

/** Keys OpenRouter's ModelDocumentV2 allows at the root (it rejects documents with any other key). */
const ROOT_KEYS = new Set([
  "schema_version", "id", "name", "hugging_face_id", "created", "quantization", "tokenizer", "description", "pricing", "capacity",
  "passthrough_parameters", "deprecation_date", "is_ready", "is_free", "service_tier", "variant", "discount_to_user", "openrouter",
  "datacenters", "deployment_region", "input_modalities", "output_modalities",
]);

describe("parseOpenRouterModels", () => {
  it("is null when unset, and validates strictly", () => {
    assert.equal(parseOpenRouterModels(undefined), null);
    assert.equal(parseOpenRouterModels("  "), null);
    assert.deepEqual(parseOpenRouterModels('{"a": {"slug": "x/a", "contextLength": 8192, "quantization": "int4"}}'), {
      a: { slug: "x/a", contextLength: 8192, quantization: "int4" },
    });
    assert.throws(() => parseOpenRouterModels("{"), /not valid JSON/);
    assert.throws(() => parseOpenRouterModels('{"a": {"context": 8192}}'), /P2P_OPENROUTER_MODELS/);
    assert.throws(() => parseOpenRouterModels('{"a": {"quantization": "q4"}}'), /a\.quantization/);
  });
});

describe("quantization labels", () => {
  it("maps host labels to OpenRouter's enum, or null", () => {
    const cases: Array<[string, string | null]> = [
      ["Q4_K_M", "int4"], ["Q4_0", "int4"], ["IQ4_XS", "int4"], ["4bit", "int4"], ["Q8_0", "int8"], ["8bit", "int8"],
      ["F16", "fp16"], ["BF16", "bf16"], ["fp8", "fp8"], ["MXFP4", "mxfp4"], ["Q5_K_M", null], ["Q6_K", null],
    ];
    for (const [label, want] of cases) assert.equal(toOpenRouterQuantization(label), want, label);
  });
  it("declares one only when every host agrees", () => {
    assert.equal(commonQuantization(["Q4_K_M", "4bit"]), "int4");
    assert.equal(commonQuantization(["Q4_K_M", "Q8_0"]), null);
    assert.equal(commonQuantization([]), null);
  });
});

describe("openRouterModelDocs", () => {
  it("uses only keys OpenRouter accepts and quotes the /v1/models price as USD-per-token strings", () => {
    const { data } = openRouterModelDocs([listed()], { modelPrices: {}, offered: null });
    assert.equal(data.length, 1);
    const doc = data[0]!;
    for (const k of Object.keys(doc)) assert.ok(ROOT_KEYS.has(k), `unexpected root key ${k}`);
    assert.equal(doc.schema_version, "2.4");
    assert.equal(doc.quantization, "int4");
    const { price } = routePrice(modelPrice("qwen3.5:9b", 6.6e9, {}), { trusted: false, batch: false });
    const prompt = (doc.input_modalities[0] as { pricing: Array<{ cost_usd: string }> }).pricing[0]!;
    const completion = doc.output_modalities[0]!.pricing[0]!;
    assert.deepEqual(prompt, { type: "prompt", unit: "token", cost_usd: usdPerTokenString(price.promptMicrocentsPerToken) });
    assert.deepEqual(completion, { type: "completion", unit: "token", cost_usd: usdPerTokenString(price.completionMicrocentsPerToken) });
    for (const p of [prompt, completion]) assert.match(p.cost_usd, /^\d+(\.\d+)?$/);
    assert.equal(doc.output_modalities[0]!.streaming, true);
    assert.ok(!("tools" in doc.output_modalities[0]!.supported_parameters), "no tool host, no tools");
  });

  it("declines image, file and video input with empty sources (the guide's recipe), never on the text input", () => {
    const { data } = openRouterModelDocs([listed()], { modelPrices: {}, offered: null });
    const [text, ...media] = data[0]!.input_modalities;
    assert.deepEqual(Object.keys(text!.supported_inputs ?? {}), [], "text supported_inputs allows only context limits");
    assert.deepEqual(media, ["image", "file", "video"].map((type) => ({ type, supported_inputs: { sources: { type: "enum", values: [] } } })));
  });

  it("lists only the models the operator offered, with the ids they gave", () => {
    const { data } = openRouterModelDocs([listed(), listed({ id: "other:1b", toolNodes: 1 })], {
      modelPrices: {},
      offered: { "qwen3.5:9b": { slug: "qwen/qwen3.5-9b", huggingFaceId: "Qwen/Qwen3.5-9B", name: "Qwen3.5 9B", contextLength: 32768, maxOutputTokens: 8192, quantization: null } },
    });
    assert.deepEqual(data.map((d) => d.id), ["qwen3.5:9b"]);
    const doc = data[0]! as Record<string, unknown> & (typeof data)[number];
    assert.equal(doc.name, "Qwen3.5 9B");
    assert.equal(doc.hugging_face_id, "Qwen/Qwen3.5-9B");
    assert.deepEqual(doc.openrouter, { slug: "qwen/qwen3.5-9b" });
    assert.ok(!("quantization" in doc), "explicit null: not declared");
    assert.deepEqual(doc.input_modalities[0]!.supported_inputs, { max_context_length: { value: 32768, unit: "token" } });
    assert.deepEqual(doc.output_modalities[0]!.max_length, { value: 8192, unit: "token" });
  });

  it("offers tool parameters while a host serves tools for the model", () => {
    const { data } = openRouterModelDocs([listed({ toolNodes: 1 })], { modelPrices: {}, offered: null });
    const params: Record<string, unknown> = data[0]!.output_modalities[0]!.supported_parameters;
    assert.deepEqual(params.tools, { type: "boolean" });
    assert.ok("tool_choice" in params && "parallel_tool_calls" in params);
  });
});
