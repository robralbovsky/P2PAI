// Hardware verification. Benchmarks are indistinguishable from paid jobs on the wire.
//  1. Nonce echo   → proves a real instruction-following model produced the output.
//  2. Throughput   → measured server-side; too slow = not useful, faster than the memory-bandwidth
//                    ceiling of the *claimed* chip = hardware claim is false → quarantine.
// Passive checks: every real job's throughput is also checked against the ceiling.
import { randomInt } from "node:crypto";
import type { InferFrame, ModelInfo } from "@p2pai/shared";
import type { NodeVerifiedEvent } from "../alerts";
import type { Config } from "../config";
import type { Store } from "../db/store";
import { measuredTps, runAttempt, describeOutcome, type AttemptResult } from "../inference/attempt";
import { log } from "../log";
import { newId } from "../util/ids";
import { creditUsage } from "../util/tokens";
import { ceilingTps, claimedAccelerator, fitsInMemory } from "./hardware-profiles";
import type { Registry } from "./registry";
import type { NodeSession } from "./session";

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const normalize = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

export function makeNonce(): string {
  const pick = () => Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
  return `${pick()}-${pick()}`;
}

/**
 * Smallest model with real weights (sizeBytes > 0): fastest to load, least disruptive to the host, and
 * never an Ollama `:cloud` proxy (size 0, runs on ollama.com) while a local model exists. Unknown/zero
 * sizes only as a last resort. Same rule as the agent's `doctor` (host-agent/src/doctor.ts).
 */
export function pickBenchmarkModel<M extends Pick<ModelInfo, "sizeBytes">>(models: readonly M[]): M | undefined {
  const local = models.filter((m) => (m.sizeBytes ?? 0) > 0).sort((a, b) => a.sizeBytes! - b.sizeBytes!);
  return local[0] ?? models[0];
}

/**
 * Short bursts are too noisy to accuse a host of lying: WebSocket chunk coalescing and timer granularity can
 * squeeze a 10-token answer into a few ms and spike measured tok/s far above anything real. The physical-ceiling
 * quarantine only fires on a sample this large; smaller ones still update the node's throughput estimate.
 */
export const QUARANTINE_MIN_COMPLETION_TOKENS = 32;
export const QUARANTINE_MIN_DECODE_MS = 500;

export interface ThroughputSample {
  tps: number;
  completionTokens: number;
  /** `(lastTokenAt ?? endedAt) - firstTokenAt`, measured by the orchestrator. */
  decodeMs: number;
}

/** Build a sample from an attempt; null when there is no throughput to judge. */
export function throughputSample(r: AttemptResult, completionTokens: number): ThroughputSample | null {
  const tps = measuredTps(r, completionTokens);
  if (tps === null || r.firstTokenAt === null) return null;
  return { tps, completionTokens, decodeMs: (r.lastTokenAt ?? r.endedAt) - r.firstTokenAt };
}

export function quarantineEligible(sample: Pick<ThroughputSample, "completionTokens" | "decodeMs">): boolean {
  return sample.completionTokens >= QUARANTINE_MIN_COMPLETION_TOKENS && sample.decodeMs >= QUARANTINE_MIN_DECODE_MS;
}

/**
 * Nonce echo plus counting to 80: ~180 tokens, so even a node at ~350 tok/s decodes for > 500 ms and the
 * benchmark is a large enough sample for the physical-ceiling quarantine (QUARANTINE_MIN_*), while a base M1
 * finishes in a few seconds.
 */
export function benchmarkFrame(modelId: string, code: string): InferFrame {
  return {
    type: "infer",
    requestId: newId("bench"),
    model: modelId,
    messages: [
      { role: "system", content: "You are a precise assistant. Follow the instructions exactly." },
      {
        role: "user",
        content: `Write the code ${code} on the first line. On the second line write the numbers from 1 to 80 separated by spaces. Output nothing else.`,
      },
    ],
    params: { temperature: 0, max_tokens: 256, seed: 7 },
    continuation: null,
  };
}

export class Verifier {
  private timer: NodeJS.Timeout | undefined;
  private readonly minTps = Number(process.env.P2P_MIN_TPS ?? 3);

  constructor(private readonly store: Store, private readonly registry: Registry, private readonly cfg: Config) {}

  start() {
    this.timer = setInterval(() => this.tick(), 2_000);
    this.registry.on("connected", () => setImmediate(() => this.tick()));
  }

  stop() {
    clearInterval(this.timer);
  }

  private tick() {
    const now = Date.now();
    for (const s of this.registry.online()) {
      if (s.verifying || s.quarantined || now < s.nextBenchAt) continue;
      if (!s.availability.available || s.activeJobs >= s.maxConcurrency || !s.models.length) continue;
      s.verifying = true;
      this.benchmark(s)
        .catch((err) => log.error("benchmark crashed", { nodeId: s.id, err: String(err) }))
        .finally(() => {
          s.verifying = false;
        });
    }
  }

  /** Returns false if the node got quarantined. */
  async checkThroughput(s: NodeSession, modelId: string, sample: ThroughputSample): Promise<boolean> {
    const { tps } = sample;
    const model = s.model(modelId);
    const ceiling = ceilingTps(s.hardware, model);
    if (ceiling !== null && tps > ceiling * this.cfg.spoofTolerance && quarantineEligible(sample)) {
      await this.registry.quarantine(
        s,
        `measured ${tps.toFixed(1)} tok/s on ${modelId} exceeds physical ceiling ${ceiling.toFixed(1)} tok/s for claimed ${claimedAccelerator(s.hardware)}`,
      );
      return false;
    }
    s.tps[modelId] = s.tps[modelId] === undefined ? tps : s.tps[modelId]! * 0.7 + tps * 0.3;
    await this.store.setNodeTps(s.id, modelId, tps);
    return true;
  }

  async benchmark(s: NodeSession): Promise<void> {
    const model = pickBenchmarkModel(s.models);
    if (!model) return;
    if (!fitsInMemory(s.hardware, model)) {
      log.warn("model larger than claimed memory", { nodeId: s.id, model: model.id });
    }
    const code = makeNonce();
    const frame = benchmarkFrame(model.id, code);
    log.info("benchmark start", { nodeId: s.id, model: model.id });
    const r = await runAttempt(s, frame, {
      firstTokenTimeoutMs: this.cfg.firstTokenTimeoutMs + 60_000,
      stallTimeoutMs: this.cfg.stallTimeoutMs,
      signal: new AbortController().signal,
    });
    const o = r.outcome;

    if (o.kind === "disconnect" || o.kind === "send_failed" || o.kind === "aborted") {
      s.nextBenchAt = Date.now() + 30_000; // no verdict; try again soon
      return;
    }
    if (o.kind === "error" && o.message.startsWith("busy")) {
      s.nextBenchAt = Date.now() + 15_000;
      return;
    }

    const { reported, credited } = creditUsage({
      reported: o.kind === "done" ? o.usage : null,
      messages: frame.messages,
      continuation: null,
      deliveredText: r.text,
      chunkCount: r.chunkCount,
    });
    const sample = throughputSample(r, credited.completionTokens);
    const tps = sample?.tps ?? null;
    const ceiling = ceilingTps(s.hardware, model);
    const ttftMs = r.firstTokenAt === null ? null : r.firstTokenAt - r.startedAt;

    let reason: string | null = null;
    if (o.kind !== "done") reason = describeOutcome(o);
    else if (!normalize(r.text).includes(normalize(code))) reason = "nonce not echoed (output not from a real model)";
    else if (tps !== null && tps < this.minTps) reason = `too slow: ${tps.toFixed(1)} tok/s < ${this.minTps}`;
    const passed = reason === null;

    // Benchmarks are logged for transparency but are neither billed nor paid.
    await this.store.addUsageEntry({
      requestId: frame.requestId,
      kind: "benchmark",
      status: o.kind === "done" ? "completed" : "failed",
      model: model.id,
      nodeId: s.id,
      hostUserId: s.userId,
      apiKeyId: null,
      buyerUserId: null,
      partial: o.kind !== "done" && r.chunkCount > 0,
      reported,
      credited,
      costMicrocents: 0,
      payoutMicrocents: 0,
      durationMs: r.endedAt - r.startedAt,
      tps,
      error: reason,
    });
    await this.store.addBenchmark({ nodeId: s.id, model: model.id, passed, reason, tps, ttftMs, ceilingTps: ceiling });

    if (passed && sample !== null && !(await this.checkThroughput(s, model.id, sample))) return;

    if (passed) {
      const wasVerified = s.verified; // from the DB on reconnect, so a known host coming back is not "new"
      s.benchFailures = 0;
      s.verified = true;
      s.nextBenchAt = Date.now() + this.cfg.rebenchIntervalMs;
      this.registry.recordSuccess(s);
      await this.store.setNodeVerified(s.id, true);
      await this.store.addNodeEvent(s.id, "bench_passed", { model: model.id, tps, ttftMs, ceiling });
      log.info("node verified", { nodeId: s.id, model: model.id, tps: tps?.toFixed(1) ?? null, ttftMs, ceilingTps: ceiling?.toFixed(0) ?? null });
      if (!wasVerified) {
        const event: NodeVerifiedEvent = { nodeId: s.id, name: s.name, hardware: s.hardware, models: s.models, model: model.id, tps };
        this.registry.emit("verified", event);
      }
    } else {
      s.benchFailures++;
      s.verified = false;
      s.nextBenchAt = Date.now() + this.cfg.benchRetryMs * Math.min(2 ** (s.benchFailures - 1), 16);
      await this.store.setNodeVerified(s.id, false);
      await this.store.addNodeEvent(s.id, "bench_failed", { model: model.id, reason, tps });
      log.warn("benchmark failed", { nodeId: s.id, model: model.id, reason, retryInMs: s.nextBenchAt - Date.now() });
    }
    this.registry.emit("change");
  }
}
