// Service metrics per model, measured the way OpenRouter scores providers, so we see our score before they do:
//  - uptime = succeeded / (succeeded + failed). Failures: 5xx (no_capacity included), mid-stream errors, and 404 for a
//    model we serve or served (the caller records only those). Buyer errors (400, 402, other 4xx) are left out, and 429s
//    are counted apart, as OpenRouter does. OpenRouter also counts 401/402 against a provider: from its own key, those
//    mean our setup or its prepaid balance with us is broken, which we can't see here.
//  - latency = time to first token, from the moment the request arrived (queueing for a free host included).
//  - throughput = completion tokens / the whole request time (time to first token included), for successful requests.
//  - availability = share of sampled minutes in which at least one verified host served the model (needs no traffic).
// In memory, like SpendGuard (one orchestrator process): one-minute buckets kept for 24 h, latencies in log-scale
// histograms, at most MAX_TRACKED_MODELS models, so memory stays bounded and the free-tier database sees no load.
import { TRUSTED_SUFFIX } from "@p2pai/shared";
import type { Registry } from "./nodes/registry";
import { log } from "./log";

export type Outcome = "success" | "failure" | "user_error" | "rate_limited" | "cancelled";

export interface RequestOutcome {
  /** Model id as buyers send it, route suffix included (`qwen3.5:9b`, `qwen3.5:9b:trusted`). */
  model: string;
  outcome: Outcome;
  /** Request arrival → first text or tool-call delta; null when nothing was produced. */
  ttftMs: number | null;
  completionTokens: number;
  /** Request arrival → end. */
  durationMs: number;
}

export const WINDOWS = { "5m": 5, "1h": 60, "24h": 1440 } as const;
export type WindowName = keyof typeof WINDOWS;
const RETAIN_MINUTES = WINDOWS["24h"];
const MINUTE_MS = 60_000;
/** Hosts choose model ids: a cap keeps a flood of one-off models from growing memory. */
export const MAX_TRACKED_MODELS = 50;
/** Public view: below this many counted requests in a window, rates are noise and are shown as null. */
export const PUBLIC_MIN_REQUESTS = 20;
export const AVAILABILITY_SAMPLE_MS = MINUTE_MS;

// Histogram bins grow by 10 %, so a reported percentile is within ~5 % of the true value.
const GROWTH = 1.1;
const LOG_GROWTH = Math.log(GROWTH);
const MIN_VALUE = 0.01;
type Histogram = Map<number, number>;
const binOf = (v: number) => Math.floor(Math.log(Math.max(v, MIN_VALUE)) / LOG_GROWTH);
const binValue = (b: number) => GROWTH ** (b + 0.5);

function addSample(h: Histogram, v: number) {
  const b = binOf(v);
  h.set(b, (h.get(b) ?? 0) + 1);
}

/** Nearest-rank quantile (0 < q ≤ 1) of a histogram, or null if it is empty. */
export function quantile(h: Histogram, q: number): number | null {
  let total = 0;
  for (const n of h.values()) total += n;
  if (total === 0) return null;
  const rank = Math.max(1, Math.ceil(q * total));
  let seen = 0;
  for (const b of [...h.keys()].sort((x, y) => x - y)) {
    seen += h.get(b)!;
    if (seen >= rank) return binValue(b);
  }
  return null;
}

const emptyCounts = (): Record<Outcome, number> => ({ success: 0, failure: 0, user_error: 0, rate_limited: 0, cancelled: 0 });

interface Bucket {
  counts: Record<Outcome, number>;
  ttft: Histogram;
  tps: Histogram;
  availSamples: number;
  availUp: number;
}

interface Series {
  buckets: Map<number, Bucket>;
  /** Last minute with traffic or a served sample: the least recently active series is evicted first. */
  lastActive: number;
}

export interface WindowMetrics {
  requests: number;
  succeeded: number;
  failed: number;
  userErrors: number;
  rateLimited: number;
  cancelled: number;
  /** succeeded / (succeeded + failed), 0..1; null with no counted request. */
  uptime: number | null;
  ttftMs: { p50: number; p90: number } | null;
  throughputTps: { p50: number; p90: number } | null;
  /** Share of sampled minutes with at least one verified host for the model, 0..1; null before the first sample. */
  availability: number | null;
}

export interface MetricsSnapshot {
  generatedAt: string;
  windows: Record<WindowName, number>;
  /** Every tracked model together. */
  overall: Record<WindowName, WindowMetrics>;
  models: Array<{ id: string; windows: Record<WindowName, WindowMetrics> }>;
}

/** Public shape: rates only (no request counts), and null where the window has too few requests to mean anything. */
export interface PublicWindowMetrics {
  uptime: number | null;
  ttftMs: { p50: number; p90: number } | null;
  throughputTps: { p50: number; p90: number } | null;
  availability: number | null;
}

/** How a finished request counts (see the header). The 404 rule relies on the caller recording only served models. */
export function classifyOutcome(r: { status: "completed" | "failed" | "client_closed"; error: { httpStatus: number } | null }): Outcome {
  if (r.status === "completed") return "success";
  if (r.status === "client_closed") return "cancelled";
  const status = r.error?.httpStatus ?? 500;
  if (status === 429) return "rate_limited";
  if (status === 404 || status >= 500) return "failure";
  return status >= 400 ? "user_error" : "failure";
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

export class ServiceMetrics {
  private readonly series = new Map<string, Series>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Whether this model has data, so a 404 for it means a model we served went missing. */
  tracks(model: string): boolean {
    return this.series.has(model);
  }

  record(o: RequestOutcome) {
    const minute = this.minute();
    const s = this.ensure(o.model, minute, true);
    if (!s) return;
    s.lastActive = minute;
    const b = this.bucket(s, minute);
    b.counts[o.outcome]++;
    if (o.outcome !== "success") return;
    if (o.ttftMs !== null) addSample(b.ttft, o.ttftMs);
    if (o.completionTokens > 0 && o.durationMs > 0) addSample(b.tps, o.completionTokens / (o.durationMs / 1000));
  }

  /**
   * One availability sample: `served` lists the models that have a verified host right now. Tracked models missing
   * from it were not served this minute. New models are tracked only while there is room: traffic (record) evicts,
   * a sample does not, so hosts listing many models can't push out the ones buyers use.
   */
  sampleAvailability(served: Iterable<string>) {
    const minute = this.minute();
    const up = new Set(served);
    for (const model of up) {
      const s = this.ensure(model, minute, false);
      if (s) s.lastActive = minute;
    }
    for (const [model, s] of this.series) {
      // A model gone for a whole retention period stops being sampled: its outage stays visible for one more window,
      // then the series ages out instead of holding a slot forever.
      if (!up.has(model) && s.lastActive <= minute - RETAIN_MINUTES) continue;
      const b = this.bucket(s, minute);
      b.availSamples++;
      if (up.has(model)) b.availUp++;
    }
    this.prune(minute);
  }

  snapshot(): MetricsSnapshot {
    const minute = this.minute();
    this.prune(minute);
    const all = [...this.series.values()];
    const windows = Object.fromEntries(Object.entries(WINDOWS)) as Record<WindowName, number>;
    const perWindow = (list: Series[]) =>
      Object.fromEntries((Object.keys(WINDOWS) as WindowName[]).map((w) => [w, summarize(list, minute - WINDOWS[w] + 1)])) as Record<WindowName, WindowMetrics>;
    return {
      generatedAt: new Date(this.now()).toISOString(),
      windows,
      overall: perWindow(all),
      models: [...this.series.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, s]) => ({ id, windows: perWindow([s]) })),
    };
  }

  private minute() {
    return Math.floor(this.now() / MINUTE_MS);
  }

  private ensure(model: string, minute: number, evict: boolean): Series | null {
    const existing = this.series.get(model);
    if (existing) return existing;
    if (this.series.size >= MAX_TRACKED_MODELS) {
      if (!evict) return null;
      let oldest: [string, Series] | null = null;
      for (const e of this.series) if (!oldest || e[1].lastActive < oldest[1].lastActive) oldest = e;
      if (oldest) {
        this.series.delete(oldest[0]);
        log.info("metrics: model evicted to stay under the cap", { evicted: oldest[0], model, cap: MAX_TRACKED_MODELS });
      }
    }
    const s: Series = { buckets: new Map(), lastActive: minute };
    this.series.set(model, s);
    return s;
  }

  private bucket(s: Series, minute: number): Bucket {
    let b = s.buckets.get(minute);
    if (!b) {
      b = { counts: emptyCounts(), ttft: new Map(), tps: new Map(), availSamples: 0, availUp: 0 };
      s.buckets.set(minute, b);
    }
    return b;
  }

  private prune(minute: number) {
    const oldest = minute - RETAIN_MINUTES + 1;
    for (const [model, s] of this.series) {
      for (const m of s.buckets.keys()) if (m < oldest) s.buckets.delete(m);
      if (s.buckets.size === 0) this.series.delete(model);
    }
  }
}

function summarize(list: Series[], fromMinute: number): WindowMetrics {
  const counts = emptyCounts();
  const ttft: Histogram = new Map();
  const tps: Histogram = new Map();
  let availSamples = 0;
  let availUp = 0;
  for (const s of list) {
    for (const [m, b] of s.buckets) {
      if (m < fromMinute) continue;
      for (const k of Object.keys(counts) as Outcome[]) counts[k] += b.counts[k];
      for (const [bin, n] of b.ttft) ttft.set(bin, (ttft.get(bin) ?? 0) + n);
      for (const [bin, n] of b.tps) tps.set(bin, (tps.get(bin) ?? 0) + n);
      availSamples += b.availSamples;
      availUp += b.availUp;
    }
  }
  const counted = counts.success + counts.failure;
  const pair = (h: Histogram, digits: number) => {
    const p50 = quantile(h, 0.5);
    const p90 = quantile(h, 0.9);
    return p50 === null || p90 === null ? null : { p50: round(p50, digits), p90: round(p90, digits) };
  };
  return {
    requests: counts.success + counts.failure + counts.user_error + counts.rate_limited + counts.cancelled,
    succeeded: counts.success,
    failed: counts.failure,
    userErrors: counts.user_error,
    rateLimited: counts.rate_limited,
    cancelled: counts.cancelled,
    uptime: counted ? round(counts.success / counted, 4) : null,
    ttftMs: pair(ttft, 0),
    throughputTps: pair(tps, 1),
    availability: availSamples ? round(availUp / availSamples, 4) : null,
  };
}

/** What `/network/metrics` shows: rates without counts, null below `minRequests` counted requests in the window. */
export function publicMetrics(snap: MetricsSnapshot, minRequests = PUBLIC_MIN_REQUESTS) {
  const view = (w: WindowMetrics): PublicWindowMetrics => {
    const enough = w.succeeded + w.failed >= minRequests;
    return {
      uptime: enough ? w.uptime : null,
      ttftMs: enough ? w.ttftMs : null,
      throughputTps: enough ? w.throughputTps : null,
      availability: w.availability,
    };
  };
  const windows = (ws: Record<WindowName, WindowMetrics>) =>
    Object.fromEntries(Object.entries(ws).map(([k, w]) => [k, view(w)])) as Record<WindowName, PublicWindowMetrics>;
  return {
    generatedAt: snap.generatedAt,
    minRequests,
    overall: windows(snap.overall),
    models: snap.models.map((m) => ({ id: m.id, windows: windows(m.windows) })),
  };
}

/** Models with at least one verified, not quarantined host right now, route suffix included (the metrics' keys). */
export function servedModels(registry: Pick<Registry, "listModels">): string[] {
  const out: string[] = [];
  for (const m of registry.listModels()) {
    out.push(m.id);
    if (m.trustedNodes > 0) out.push(`${m.id}${TRUSTED_SUFFIX}`);
  }
  return out;
}

/** Samples availability once a minute until stopped. The timer never keeps the process alive. */
export function startAvailabilitySampler(metrics: ServiceMetrics, registry: Pick<Registry, "listModels">, intervalMs = AVAILABILITY_SAMPLE_MS) {
  const sample = () => {
    try {
      metrics.sampleAvailability(servedModels(registry));
    } catch (err) {
      log.warn("metrics: availability sample failed", { err: err instanceof Error ? err.message : String(err) });
    }
  };
  sample();
  const timer = setInterval(sample, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
