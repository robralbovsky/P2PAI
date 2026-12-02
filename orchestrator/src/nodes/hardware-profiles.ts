// Memory-bandwidth tables for Apple Silicon and NVIDIA GPUs. LLM decode is memory-bound: every generated
// token streams (roughly) all dense weights through memory once, so
//   max tok/s  ≈  bandwidth (GB/s) / model weights (GB)
// Real systems reach ~50–80% of this. A node measured well ABOVE the ceiling for the hardware
// it claims is lying about it (e.g. proxying to a datacenter GPU).
import type { HardwareInfo, ModelInfo } from "@p2pai/shared";

interface ChipProfile {
  match: RegExp;
  /** GB/s. Function form handles binned variants keyed by GPU core count. */
  bandwidth: number | ((gpuCores: number | null) => number);
}

const PROFILES: ChipProfile[] = [
  { match: /\bM1 Ultra\b/i, bandwidth: 800 },
  { match: /\bM1 Max\b/i, bandwidth: 400 },
  { match: /\bM1 Pro\b/i, bandwidth: 200 },
  { match: /\bM1\b/i, bandwidth: 68.25 },
  { match: /\bM2 Ultra\b/i, bandwidth: 800 },
  { match: /\bM2 Max\b/i, bandwidth: 400 },
  { match: /\bM2 Pro\b/i, bandwidth: 200 },
  { match: /\bM2\b/i, bandwidth: 100 },
  { match: /\bM3 Ultra\b/i, bandwidth: 819 },
  { match: /\bM3 Max\b/i, bandwidth: (g) => (g !== null && g <= 30 ? 300 : 400) },
  { match: /\bM3 Pro\b/i, bandwidth: 150 },
  { match: /\bM3\b/i, bandwidth: 100 },
  { match: /\bM4 Max\b/i, bandwidth: (g) => (g !== null && g <= 32 ? 410 : 546) },
  { match: /\bM4 Pro\b/i, bandwidth: 273 },
  { match: /\bM4\b/i, bandwidth: 120 },
  { match: /\bM5\b(?! (Pro|Max|Ultra))/i, bandwidth: 153 },
];

/** Lenient default for Apple chips newer than this table (never false-positive). */
const UNKNOWN_APPLE_BANDWIDTH = 1200;

export function chipBandwidthGBps(hw: HardwareInfo | null): number | null {
  if (!hw?.chip || !/apple/i.test(hw.chip)) return null;
  const p = PROFILES.find((x) => x.match.test(hw.chip!));
  if (!p) return UNKNOWN_APPLE_BANDWIDTH;
  return typeof p.bandwidth === "function" ? p.bandwidth(hw.gpuCores) : p.bandwidth;
}

/** `rtx("4070 Ti Super")` → /\bRTX\s*4070\s*Ti\s*Super\b/i (nvidia-smi: "NVIDIA GeForce RTX 4070 Ti SUPER"). */
const rtx = (model: string, bandwidth: number) => ({
  match: new RegExp(String.raw`\bRTX\s*${model.replace(/ /g, String.raw`\s*`)}\b`, "i"),
  bandwidth,
});

/**
 * NVIDIA cards by the name nvidia-smi reports (host-agent/src/hardware.ts), GB/s. First match wins, so every
 * Ti / Super variant sits above its base card. Laptop GPUs share the desktop name with equal or lower
 * bandwidth, so the desktop number is a safe ceiling for them. Memory variants sold under one name (RTX 3060 Ti
 * GDDR6X 608, RTX 3080 12 GB 912) stay below table × spoofTolerance (1.5), so they can't trip the check either.
 */
const NVIDIA_PROFILES: ReadonlyArray<{ match: RegExp; bandwidth: number }> = [
  // Datacenter HBM cards are faster than UNKNOWN_CUDA_BANDWIDTH × spoofTolerance could cover: highest variant each.
  { match: /\bG?B[1-3]00\b/i, bandwidth: 8000 }, // B100 / B200 / B300 / GB200
  { match: /\bG?H200\b/i, bandwidth: 4900 }, // H200, GH200 (HBM3e)
  { match: /\bH[18]00\b/i, bandwidth: 3900 }, // H100 NVL; SXM 3350, PCIe 2000; H800
  { match: /\bA[18]00\b/i, bandwidth: 2039 }, // A100 / A800 80 GB SXM
  rtx("5090", 1792),
  rtx("5080", 960),
  rtx("5070 Ti", 896),
  rtx("5070", 672),
  rtx("4090", 1008),
  rtx("4080 Super", 736),
  rtx("4080", 717),
  rtx("4070 Ti Super", 672),
  rtx("4070 Ti", 504),
  rtx("4070 Super", 504),
  rtx("4070", 504),
  rtx("4060 Ti", 288),
  rtx("4060", 272),
  rtx("3090 Ti", 1008),
  rtx("3090", 936),
  rtx("3080 Ti", 912),
  rtx("3080", 760),
  rtx("3070 Ti", 608),
  rtx("3070", 448),
  rtx("3060 Ti", 448),
  rtx("3060", 360),
  rtx("A6000", 768),
  rtx("A5000", 768),
  rtx("A4000", 448),
];

/** Lenient default for NVIDIA GPUs not in the table (older, newer or workstation cards): never false-positive. */
export const UNKNOWN_CUDA_BANDWIDTH = 1800;

const isNvidia = (name: string) => /\b(nvidia|geforce|quadro|tesla|titan|rtx)\b/i.test(name);

/**
 * Memory bandwidth of the claimed NVIDIA GPUs, or null if none is reported. Several GPUs add up: tensor-parallel
 * backends (vLLM, llama.cpp `--split-mode row`) can approach the sum, and a layer split stays below it, so the sum
 * is the ceiling that never quarantines an honest multi-GPU host.
 */
export function gpuBandwidthGBps(hw: HardwareInfo | null): number | null {
  const gpus = hw?.gpus.filter((g) => isNvidia(g.name)) ?? [];
  if (!gpus.length) return null;
  return gpus.reduce((sum, g) => sum + (NVIDIA_PROFILES.find((p) => p.match.test(g.name))?.bandwidth ?? UNKNOWN_CUDA_BANDWIDTH), 0);
}

/** Bandwidth the claimed hardware decodes from: the Apple chip, else the NVIDIA GPUs, else unknown (no check). */
export function bandwidthGBps(hw: HardwareInfo | null): number | null {
  return chipBandwidthGBps(hw) ?? gpuBandwidthGBps(hw);
}

/** What the ceiling was computed for, in quarantine reasons: "Apple M2 Pro", "NVIDIA GeForce RTX 3060". */
export function claimedAccelerator(hw: HardwareInfo | null): string {
  if (!hw) return "unknown hardware";
  if (chipBandwidthGBps(hw) !== null) return hw.chip!;
  const gpus = hw.gpus.filter((g) => isNvidia(g.name)).map((g) => g.name);
  return gpus.length ? gpus.join(" + ") : (hw.chip ?? hw.cpuModel);
}

/**
 * Gemma 4 E2B / E4B keep most of their file in Per-Layer Embedding (PLE) tables: per token only a few rows
 * of each table are read, not the whole thing, so the file size overstates the bytes streamed per step ~3x
 * and `bandwidth / size` would quarantine honest hosts (e.g. `gemma4:e4b-mlx` at ~40–60 tok/s on an M1 Pro).
 * Their dense per-step weights are capped here instead. Matches `gemma4:e4b`, `gemma4:e4b-mlx`, `gemma-4-e2b-it`.
 */
const PLE_DENSE_GB: ReadonlyArray<{ match: RegExp; denseGB: number }> = [
  { match: /gemma-?4[:_-]e2b/i, denseGB: 2.5 },
  { match: /gemma-?4[:_-]e4b/i, denseGB: 3.5 },
];

/** GB of weights streamed per decoded token: the file size, except for models whose file is mostly lookup tables. */
export function denseWeightGB(model: ModelInfo): number | null {
  if (!model.sizeBytes) return null;
  const gb = model.sizeBytes / 1e9;
  const ple = PLE_DENSE_GB.find((x) => x.match.test(model.id));
  return ple ? Math.min(gb, ple.denseGB) : gb;
}

/** Physical decode ceiling in tok/s for a dense model on the claimed Apple chip or NVIDIA GPU(s), or null if unknown. */
export function ceilingTps(hw: HardwareInfo | null, model: ModelInfo | undefined): number | null {
  if (!model?.sizeBytes || model.moe !== false) return null;
  const bw = bandwidthGBps(hw);
  if (bw === null) return null;
  const gb = denseWeightGB(model);
  return gb !== null && gb > 0.05 ? bw / gb : null;
}

/** Unified-memory sanity: the model must fit in claimed RAM (with OS headroom). */
export function fitsInMemory(hw: HardwareInfo | null, model: ModelInfo | undefined): boolean {
  if (!hw || !model?.sizeBytes) return true;
  return model.sizeBytes <= hw.totalMemBytes * 0.9;
}
