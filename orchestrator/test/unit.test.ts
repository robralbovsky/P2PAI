import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HardwareInfo, ModelInfo } from "@p2pai/shared";
import { ceilingTps, chipBandwidthGBps } from "../src/nodes/hardware-profiles";
import { creditUsage } from "../src/util/tokens";
import { makeNonce, pickBenchmarkModel } from "../src/nodes/verifier";

const mac = (chip: string, gpuCores: number | null = null): HardwareInfo => ({
  platform: "darwin",
  arch: "arm64",
  cpuModel: chip,
  chip,
  cpuCores: 10,
  gpuCores,
  totalMemBytes: 32e9,
  gpus: [],
});
const model = (sizeGB: number, moe: boolean | null = false): ModelInfo => ({
  id: "m",
  backend: "ollama",
  sizeBytes: sizeGB * 1e9,
  quantization: "Q4_K_M",
  moe,
});

describe("bandwidth ceiling (anti-spoofing)", () => {
  it("maps chips, including binned variants", () => {
    assert.equal(chipBandwidthGBps(mac("Apple M1")), 68.25);
    assert.equal(chipBandwidthGBps(mac("Apple M2 Pro")), 200);
    assert.equal(chipBandwidthGBps(mac("Apple M3 Max", 30)), 300);
    assert.equal(chipBandwidthGBps(mac("Apple M3 Max", 40)), 400);
    assert.equal(chipBandwidthGBps(mac("Apple M4 Max", 40)), 546);
    assert.equal(chipBandwidthGBps(mac("Apple M4")), 120);
  });

  it("computes tok/s ceiling = bandwidth / weights", () => {
    // M2 (100 GB/s) with a 2 GB model can't exceed ~50 tok/s.
    assert.equal(ceilingTps(mac("Apple M2"), model(2)), 50);
  });

  it("skips the check when it could false-positive", () => {
    assert.equal(ceilingTps(mac("Apple M2"), model(2, true)), null, "MoE");
    assert.equal(ceilingTps(mac("Apple M2"), model(2, null)), null, "unknown architecture");
    assert.equal(ceilingTps({ ...mac("x"), chip: null, platform: "win32" }, model(2)), null, "non-Apple");
    assert.equal(ceilingTps(mac("Apple M2"), { ...model(2), sizeBytes: null }), null, "unknown size");
  });
});

describe("usage crediting", () => {
  const messages = [{ role: "user" as const, content: "hi" }];
  it("caps inflated host-reported completion tokens at delivered bytes", () => {
    const r = creditUsage({ reported: { promptTokens: 5, completionTokens: 9999 }, messages, continuation: null, deliveredText: "hello", chunkCount: 2 });
    assert.equal(r.credited.completionTokens, 5);
  });
  it("caps inflated prompt tokens", () => {
    const r = creditUsage({ reported: { promptTokens: 1e6, completionTokens: 1 }, messages, continuation: null, deliveredText: "x", chunkCount: 1 });
    assert.ok(r.credited.promptTokens < 100);
  });
  it("uses the chunk count when the host died before reporting", () => {
    const r = creditUsage({ reported: null, messages, continuation: null, deliveredText: "a b c", chunkCount: 3 });
    assert.equal(r.credited.completionTokens, 3);
    assert.equal(r.reported, null);
  });
});

it("nonces are unique and well-formed", () => {
  const a = makeNonce();
  assert.match(a, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.notEqual(a, makeNonce());
});

describe("verifier benchmark model", () => {
  const m = (id: string, sizeBytes: number | null): ModelInfo => ({ id, backend: "ollama", sizeBytes, quantization: null, moe: null });

  it("picks the smallest model with real weights, skipping unknown and zero sizes (e.g. Ollama :cloud proxies)", () => {
    const models = [m("big", 9e9), m("gpt-oss:120b-cloud", 0), m("small", 2e9), m("unknown", null)];
    assert.equal(pickBenchmarkModel(models)?.id, "small");
  });

  it("falls back to an unsized model only when no sized model exists", () => {
    assert.equal(pickBenchmarkModel([m("glm-4.6:cloud", 0), m("unknown", null)])?.id, "glm-4.6:cloud");
    assert.equal(pickBenchmarkModel([]), undefined);
  });
});
