import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HardwareInfo, ModelInfo } from "@p2pai/shared";
import { ceilingTps, chipBandwidthGBps } from "../src/nodes/hardware-profiles";
import { creditUsage } from "../src/util/tokens";
import { benchmarkFrame, makeNonce, pickBenchmarkModel, QUARANTINE_MIN_COMPLETION_TOKENS, QUARANTINE_MIN_DECODE_MS, quarantineEligible, throughputSample, Verifier, type ThroughputSample } from "../src/nodes/verifier";
import type { AttemptResult } from "../src/inference/attempt";
import type { Config } from "../src/config";
import type { Store } from "../src/db/store";
import type { Registry } from "../src/nodes/registry";
import type { NodeSession } from "../src/nodes/session";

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

  it("asks for enough output to be a quarantine-sized sample even on fast hardware", () => {
    const f = benchmarkFrame("m", "ABCD-EFGH");
    assert.match(f.messages.at(-1)!.content, /ABCD-EFGH[\s\S]*from 1 to 80/);
    assert.equal(f.params.max_tokens, 256);
    // Counting to 80 is ~180 tokens: above the token minimum, and > 500 ms of decode up to ~350 tok/s.
    const expectedTokens = 180;
    assert.ok(expectedTokens >= QUARANTINE_MIN_COMPLETION_TOKENS && expectedTokens < f.params.max_tokens!);
    assert.ok((expectedTokens / 350) * 1000 >= QUARANTINE_MIN_DECODE_MS);
  });

  it("falls back to an unsized model only when no sized model exists", () => {
    assert.equal(pickBenchmarkModel([m("glm-4.6:cloud", 0), m("unknown", null)])?.id, "glm-4.6:cloud");
    assert.equal(pickBenchmarkModel([]), undefined);
  });
});

describe("Gemma 4 E2B / E4B (Per-Layer Embeddings)", () => {
  const gemma = (id: string, sizeGB: number): ModelInfo => ({ ...model(sizeGB), id });

  it("caps the dense weight size so PLE tables don't lower the ceiling", () => {
    // gemma4:e4b-mlx is ~9.6 GB on disk; only ~3.5 GB is streamed per token.
    assert.equal(ceilingTps(mac("Apple M1 Pro"), gemma("gemma4:e4b-mlx", 9.6)), 200 / 3.5);
    assert.equal(ceilingTps(mac("Apple M1 Pro"), gemma("GEMMA4:E2B", 7.2)), 200 / 2.5);
    assert.equal(ceilingTps(mac("Apple M1 Pro"), gemma("mlx-community/gemma-4-e4b-it-4bit", 9.6)), 200 / 3.5);
    // Smaller files than the cap keep their real size; other Gemma 4 sizes are dense as usual.
    assert.equal(ceilingTps(mac("Apple M1 Pro"), gemma("gemma4:e2b-q2", 2)), 100);
    assert.equal(ceilingTps(mac("Apple M1 Pro"), gemma("gemma4:27b", 10)), 20);
  });

  it("does not quarantine gemma4:e4b-mlx at ~41 tok/s on an M1 Pro", async () => {
    const { verifier, node, quarantined } = harness(mac("Apple M1 Pro"), gemma("gemma4:e4b-mlx", 9.6));
    assert.equal(await verifier.checkThroughput(node, "gemma4:e4b-mlx", { tps: 41, completionTokens: 200, decodeMs: 4850 }), true);
    assert.equal(await verifier.checkThroughput(node, "gemma4:e4b-mlx", { tps: 60, completionTokens: 300, decodeMs: 5000 }), true);
    assert.deepEqual(quarantined, []);
  });
});

describe("passive throughput quarantine: minimum sample", () => {
  it("needs >= 32 completion tokens and a >= 500 ms decode span", () => {
    assert.equal(quarantineEligible({ completionTokens: 31, decodeMs: 5000 }), false);
    assert.equal(quarantineEligible({ completionTokens: 500, decodeMs: 499 }), false);
    assert.equal(quarantineEligible({ completionTokens: 32, decodeMs: 500 }), true);
  });

  it("measures the decode span from the first token to the last (or the end of the attempt)", () => {
    const r = (lastTokenAt: number | null): AttemptResult => ({
      outcome: { kind: "disconnect" },
      text: "",
      chunkCount: 10,
      startedAt: 0,
      firstTokenAt: 1000,
      lastTokenAt,
      endedAt: 3000,
    } as AttemptResult);
    assert.equal(throughputSample(r(1500), 40)?.decodeMs, 500);
    assert.equal(throughputSample(r(1500), 5), null, "too few tokens to measure");
  });

  it("short bursts above the ceiling update tok/s but never quarantine", async () => {
    // M2 + 2 GB dense model: ceiling 50 tok/s, quarantine above 75.
    const { verifier, node, quarantined } = harness(mac("Apple M2"), model(2));
    const burst = (s: Partial<ThroughputSample>) => verifier.checkThroughput(node, "m", { tps: 900, completionTokens: 12, decodeMs: 12, ...s });
    assert.equal(await burst({}), true);
    assert.equal(await burst({ completionTokens: 31, decodeMs: 2000 }), true);
    assert.equal(await burst({ completionTokens: 400, decodeMs: 450 }), true);
    assert.deepEqual(quarantined, []);
    assert.ok(node.tps.m !== undefined);
  });

  it("still quarantines a dense model sustained above the ceiling", async () => {
    const { verifier, node, quarantined } = harness(mac("Apple M2"), model(2));
    assert.equal(await verifier.checkThroughput(node, "m", { tps: 200, completionTokens: 32, decodeMs: 500 }), false);
    assert.equal(quarantined.length, 1);
    assert.match(quarantined[0]!, /exceeds physical ceiling 50\.0 tok\/s/);
  });
});

function harness(hardware: HardwareInfo, m: ModelInfo) {
  const quarantined: string[] = [];
  const node = { id: "n1", hardware, tps: {} as Record<string, number>, model: (id: string) => (id === m.id ? m : undefined) } as unknown as NodeSession;
  const registry = { quarantine: async (_s: NodeSession, reason: string) => void quarantined.push(reason) } as unknown as Registry;
  const store = { setNodeTps: async () => {} } as unknown as Store;
  const verifier = new Verifier(store, registry, { spoofTolerance: 1.5 } as Config);
  return { verifier, node, quarantined };
}
