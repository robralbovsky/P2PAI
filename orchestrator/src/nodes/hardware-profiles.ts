// Memory-bandwidth table for Apple Silicon. LLM decode is memory-bound: every generated
// token streams (roughly) all dense weights through memory once, so
//   max tok/s  ≈  bandwidth (GB/s) / model weights (GB)
// Real systems reach ~50–80% of this. A node measured well ABOVE the ceiling for the chip
// it claims is lying about its hardware (e.g. proxying to a datacenter GPU).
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
  if (!hw?.chip || !/apple/i.test(hw.chip)) return null; // non-Apple: Phase 4 (CUDA table)
  const p = PROFILES.find((x) => x.match.test(hw.chip!));
  if (!p) return UNKNOWN_APPLE_BANDWIDTH;
  return typeof p.bandwidth === "function" ? p.bandwidth(hw.gpuCores) : p.bandwidth;
}

/** Physical decode ceiling in tok/s for a dense model on the claimed chip, or null if unknown. */
export function ceilingTps(hw: HardwareInfo | null, model: ModelInfo | undefined): number | null {
  if (!model?.sizeBytes || model.moe !== false) return null;
  const bw = chipBandwidthGBps(hw);
  if (bw === null) return null;
  const gb = model.sizeBytes / 1e9;
  return gb > 0.05 ? bw / gb : null;
}

/** Unified-memory sanity: the model must fit in claimed RAM (with OS headroom). */
export function fitsInMemory(hw: HardwareInfo | null, model: ModelInfo | undefined): boolean {
  if (!hw || !model?.sizeBytes) return true;
  return model.sizeBytes <= hw.totalMemBytes * 0.9;
}
