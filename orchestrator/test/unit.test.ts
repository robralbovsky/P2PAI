import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HardwareInfo, ModelInfo } from "@p2pai/shared";
import { ceilingTps, chipBandwidthGBps, claimedAccelerator, gpuBandwidthGBps, UNKNOWN_CUDA_BANDWIDTH } from "../src/nodes/hardware-profiles";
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
    assert.equal(ceilingTps({ ...mac("x"), chip: null, platform: "win32" }, model(2)), null, "no Apple chip, no NVIDIA GPU");
    assert.equal(ceilingTps(mac("Apple M2"), { ...model(2), sizeBytes: null }), null, "unknown size");
  });
});

describe("bandwidth ceiling: NVIDIA / CUDA", () => {
  // What host-agent/src/hardware.ts reports on Windows/Linux: no chip, GPU names straight from nvidia-smi.
  const cuda = (...names: string[]): HardwareInfo => ({
    platform: "win32",
    arch: "x64",
    cpuModel: "AMD Ryzen 7 5800X 8-Core Processor",
    chip: null,
    cpuCores: 16,
    gpuCores: null,
    totalMemBytes: 32e9,
    gpus: names.map((name) => ({ name, vramBytes: 12 * 1024 ** 3 })),
  });
  const llama32_3b: ModelInfo = { id: "llama3.2:3b", backend: "ollama", sizeBytes: 2_019_393_189, quantization: "Q4_K_M", moe: false };

  it("maps every listed card, Ti and Super variants included", () => {
    const table: Array<[string, number]> = [
      ["NVIDIA GeForce RTX 3060", 360],
      ["NVIDIA GeForce RTX 3060 Ti", 448],
      ["NVIDIA GeForce RTX 3070", 448],
      ["NVIDIA GeForce RTX 3070 Ti", 608],
      ["NVIDIA GeForce RTX 3080", 760],
      ["NVIDIA GeForce RTX 3080 Ti", 912],
      ["NVIDIA GeForce RTX 3090", 936],
      ["NVIDIA GeForce RTX 3090 Ti", 1008],
      ["NVIDIA GeForce RTX 4060", 272],
      ["NVIDIA GeForce RTX 4060 Ti", 288],
      ["NVIDIA GeForce RTX 4070", 504],
      ["NVIDIA GeForce RTX 4070 SUPER", 504],
      ["NVIDIA GeForce RTX 4070 Ti", 504],
      ["NVIDIA GeForce RTX 4070 Ti SUPER", 672],
      ["NVIDIA GeForce RTX 4080", 717],
      ["NVIDIA GeForce RTX 4080 SUPER", 736],
      ["NVIDIA GeForce RTX 4090", 1008],
      ["NVIDIA GeForce RTX 5070", 672],
      ["NVIDIA GeForce RTX 5070 Ti", 896],
      ["NVIDIA GeForce RTX 5080", 960],
      ["NVIDIA GeForce RTX 5090", 1792],
      ["NVIDIA RTX A4000", 448],
      ["NVIDIA RTX A5000", 768],
      ["NVIDIA RTX A6000", 768],
      ["GeForce RTX 3060", 360], // older drivers drop the "NVIDIA" prefix
      ["NVIDIA GeForce RTX 3060 Laptop GPU", 360], // laptop parts are no faster than the desktop card
    ];
    for (const [name, bw] of table) assert.equal(gpuBandwidthGBps(cuda(name)), bw, name);
  });

  it("falls back high for NVIDIA cards it doesn't know", () => {
    for (const name of ["NVIDIA GeForce RTX 3050", "Tesla T4", "NVIDIA RTX 6000 Ada Generation", "NVIDIA GeForce RTX 6090"]) {
      assert.equal(gpuBandwidthGBps(cuda(name)), UNKNOWN_CUDA_BANDWIDTH, name);
    }
  });

  it("never quarantines an honest card at 100% of its real peak bandwidth (spoofTolerance 1.5)", () => {
    // Quarantine needs tok/s > 1.5 × table / size, and an honest card can't beat peak / size: so table × 1.5 >= peak.
    // Datacenter HBM is above UNKNOWN_CUDA_BANDWIDTH × 1.5, hence its own rows; memory variants share a name.
    const peaks: Array<[string, number]> = [
      ["NVIDIA A100-SXM4-80GB", 2039],
      ["NVIDIA H100 80GB HBM3", 3350],
      ["NVIDIA H100 NVL", 3938],
      ["NVIDIA H200", 4800],
      ["NVIDIA GH200 480GB", 4900],
      ["NVIDIA B200", 8000],
      ["NVIDIA GeForce RTX 3060 Ti", 608], // GDDR6X edition
      ["NVIDIA GeForce RTX 3080", 912], // 12 GB edition
    ];
    for (const [name, peak] of peaks) assert.ok(gpuBandwidthGBps(cuda(name))! * 1.5 >= peak, name);
  });

  it("adds up several GPUs, ignores non-NVIDIA ones, and keeps Apple chips on the Apple table", () => {
    assert.equal(gpuBandwidthGBps(cuda("NVIDIA GeForce RTX 3090", "NVIDIA GeForce RTX 3090")), 1872);
    assert.equal(gpuBandwidthGBps(cuda("NVIDIA GeForce RTX 3060", "AMD Radeon RX 7900 XTX")), 360);
    assert.equal(ceilingTps(cuda("AMD Radeon RX 7900 XTX"), model(2)), null, "AMD: no table yet, no check");
    assert.equal(ceilingTps({ ...mac("Apple M1 Pro"), gpus: [{ name: "Apple M1 Pro", vramBytes: null }] }, model(2)), 100);
  });

  it("names the claimed GPU in quarantine reasons", () => {
    assert.equal(claimedAccelerator(cuda("NVIDIA GeForce RTX 3060")), "NVIDIA GeForce RTX 3060");
    assert.equal(claimedAccelerator(cuda("NVIDIA GeForce RTX 3090", "NVIDIA GeForce RTX 3090")), "NVIDIA GeForce RTX 3090 + NVIDIA GeForce RTX 3090");
    assert.equal(claimedAccelerator(mac("Apple M2 Pro")), "Apple M2 Pro");
  });

  it("RTX 3060 + llama3.2:3b: ~80–120 tok/s passes, a spoofed 400+ tok/s quarantines", async () => {
    // 360 GB/s / 2.02 GB ≈ 178 tok/s ceiling; quarantine above 1.5x that (~267 tok/s).
    const ceiling = ceilingTps(cuda("NVIDIA GeForce RTX 3060"), llama32_3b)!;
    assert.ok(ceiling > 175 && ceiling < 180, String(ceiling));

    const honest = harness(cuda("NVIDIA GeForce RTX 3060"), llama32_3b);
    for (const tps of [80, 100, 120]) {
      assert.equal(await honest.verifier.checkThroughput(honest.node, "llama3.2:3b", { tps, completionTokens: 200, decodeMs: (200 / tps) * 1000 }), true);
    }
    assert.deepEqual(honest.quarantined, []);

    const spoofed = harness(cuda("NVIDIA GeForce RTX 3060"), llama32_3b);
    assert.equal(await spoofed.verifier.checkThroughput(spoofed.node, "llama3.2:3b", { tps: 420, completionTokens: 256, decodeMs: (256 / 420) * 1000 }), false);
    assert.equal(spoofed.quarantined.length, 1);
    assert.match(spoofed.quarantined[0]!, /exceeds physical ceiling 178\.\d tok\/s for claimed NVIDIA GeForce RTX 3060$/);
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
