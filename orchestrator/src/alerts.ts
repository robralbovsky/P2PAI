// Optional operator alerts to a Discord channel (P2P_DISCORD_WEBHOOK_URL; unset = off, no timers, no queries).
// Delivery is fire-and-forget: send() never throws, never awaits the network, and every failure is only logged,
// so a slow or broken webhook can never stall routing or crash the process. Anti-spam is two-layered: the same
// alert key is sent once per dedupe window, and the whole channel is capped at a few messages per minute.
import type { HardwareInfo, ModelInfo } from "@p2pai/shared";
import type { FoundingSlots } from "./api/founding";
import { log } from "./log";

export interface AlertField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface Alert {
  /** Alerts with the same key are sent at most once per dedupe window. */
  key: string;
  title: string;
  description?: string;
  /** Embed side colour, 0xRRGGBB. */
  color: number;
  fields?: AlertField[];
  /** Overrides the notifier's dedupe window for this alert (0 = never deduplicated). */
  dedupeMs?: number;
}

export interface Notifier {
  readonly enabled: boolean;
  /** Queues an alert. Never throws, never blocks. false = not sent (disabled, duplicate or rate-limited). */
  send(alert: Alert): boolean;
  /** Resolves when every delivery started so far has settled (tests). */
  flush(): Promise<void>;
}

export interface NotifierOptions {
  webhookUrl: string | undefined;
  fetch?: typeof fetch;
  /** Per-delivery timeout. */
  timeoutMs?: number;
  /** Default dedupe window per alert key. */
  dedupeMs?: number;
  /** At most this many messages per `windowMs` across all keys (Discord allows ~30/min per webhook). */
  maxPerWindow?: number;
  windowMs?: number;
  now?: () => number;
}

export const ALERT_TIMEOUT_MS = 5_000;
export const ALERT_DEDUPE_MS = 10 * 60_000;
export const ALERT_MAX_PER_MINUTE = 10;
const USERNAME = "VRAMGrid ops";

export const COLORS = { info: 0x3b82f6, gold: 0xf5b301, bad: 0xe5484d, good: 0x30a46c } as const;

/** https, or http to a loopback address (local testing). Never logged: the URL itself is the secret. */
export function isValidWebhookUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

const clip = (s: string, max: number) => (s.length <= max ? s : s.slice(0, max - 1) + "…");

/**
 * Host-supplied text (node names, model ids, CPU strings) shown verbatim inside inline code, so it can't render
 * as markdown links or formatting in the operator channel. Mentions are disabled separately (allowed_mentions).
 */
export function code(s: string, max = 200): string {
  const clean = s.replace(/[`\r\n]/g, "'").trim();
  return clean ? "`" + clip(clean, max) + "`" : "-";
}

/** Discord execute-webhook body with one embed, within Discord's field limits. */
export function discordPayload(alert: Alert, at: number) {
  return {
    username: USERNAME,
    allowed_mentions: { parse: [] as string[] },
    embeds: [
      {
        title: clip(alert.title, 256),
        ...(alert.description ? { description: clip(alert.description, 4096) } : {}),
        color: alert.color,
        fields: (alert.fields ?? []).slice(0, 25).map((f) => ({
          name: clip(f.name, 256),
          value: clip(f.value || "-", 1024),
          inline: f.inline ?? false,
        })),
        timestamp: new Date(at).toISOString(),
      },
    ],
  };
}

const disabled: Notifier = { enabled: false, send: () => false, flush: async () => {} };

export function createNotifier(opts: NotifierOptions): Notifier {
  const url = opts.webhookUrl?.trim();
  if (!url) return disabled;
  if (!isValidWebhookUrl(url)) {
    log.warn("P2P_DISCORD_WEBHOOK_URL is not an https URL; Discord alerts are off");
    return disabled;
  }
  const fetchFn = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? ALERT_TIMEOUT_MS;
  const defaultDedupeMs = opts.dedupeMs ?? ALERT_DEDUPE_MS;
  const maxPerWindow = opts.maxPerWindow ?? ALERT_MAX_PER_MINUTE;
  const windowMs = opts.windowMs ?? 60_000;
  const now = opts.now ?? Date.now;

  /** key → when it may be sent again. */
  const quietUntil = new Map<string, number>();
  const recent: number[] = [];
  const pending = new Set<Promise<void>>();

  const deliver = async (alert: Alert, at: number) => {
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(discordPayload(alert, at)),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) log.warn("discord alert rejected", { key: alert.key, status: res.status });
      await res.body?.cancel().catch(() => {}); // free the connection; the body is never needed
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      log.warn("discord alert failed", { key: alert.key, err: timedOut ? `timed out after ${timeoutMs} ms` : err instanceof Error ? err.message : String(err) });
    }
  };

  return {
    enabled: true,
    send(alert) {
      try {
        const t = now();
        for (const [k, until] of quietUntil) if (until <= t) quietUntil.delete(k);
        if (quietUntil.has(alert.key)) {
          log.debug("discord alert deduplicated", { key: alert.key });
          return false;
        }
        while (recent.length && recent[0]! <= t - windowMs) recent.shift();
        if (recent.length >= maxPerWindow) {
          log.warn("discord alert dropped: rate limit", { key: alert.key, maxPerWindow, windowMs });
          return false;
        }
        recent.push(t);
        const dedupeMs = alert.dedupeMs ?? defaultDedupeMs;
        if (dedupeMs > 0) quietUntil.set(alert.key, t + dedupeMs);
        const p = deliver(alert, t);
        pending.add(p);
        void p.finally(() => pending.delete(p));
        return true;
      } catch (err) {
        log.warn("discord alert not sent", { key: alert.key, err: err instanceof Error ? err.message : String(err) });
        return false;
      }
    },
    async flush() {
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}

// ── Alert builders ───────────────────────────────────────────────────────────

/** What the verifier reports when a node passes a benchmark after being unverified (new, or re-verified). */
export interface NodeVerifiedEvent {
  nodeId: string;
  name: string | null;
  hardware: HardwareInfo;
  models: ModelInfo[];
  /** The benchmarked model and its server-measured decode speed. */
  model: string;
  tps: number | null;
}

const GB = 1024 ** 3;

export function describeHardware(h: HardwareInfo): string {
  const parts = [h.chip ?? h.cpuModel];
  if (h.gpuCores) parts.push(`${h.gpuCores}-core GPU`);
  parts.push(`${Math.round(h.totalMemBytes / GB)} GB RAM`);
  for (const g of h.gpus.slice(0, 4)) parts.push(g.vramBytes ? `${g.name} (${Math.round(g.vramBytes / GB)} GB)` : g.name);
  if (h.gpus.length > 4) parts.push(`+${h.gpus.length - 4} GPUs`);
  return `${parts.join(", ")} · ${h.platform}/${h.arch}`;
}

export function hostVerifiedAlert(e: NodeVerifiedEvent): Alert {
  const shown = e.models.slice(0, 10).map((m) => code(m.id, 100));
  if (e.models.length > 10) shown.push(`+${e.models.length - 10} more`);
  return {
    key: `node-verified:${e.nodeId}`,
    dedupeMs: 24 * 60 * 60_000, // a node that flaps between failed and passed benchmarks is announced once a day
    title: "Host verified and online",
    color: COLORS.info,
    fields: [
      { name: "Node", value: code(e.nodeId), inline: true },
      { name: "Name", value: e.name ? code(e.name, 100) : "-", inline: true },
      { name: "Hardware", value: code(describeHardware(e.hardware), 300) },
      { name: "Benchmark", value: `${e.tps === null ? "n/a" : `${e.tps.toFixed(1)} tok/s`} on ${code(e.model, 100)}` },
      { name: `Models (${e.models.length})`, value: shown.join(", ") || "-" },
    ],
  };
}

export function foundingClaimedAlert(s: FoundingSlots): Alert {
  const full = s.claimed >= s.slots;
  return {
    key: `founding-claimed:${s.claimed}`,
    title: full ? "Founding Host Beta is full" : "Founding host slot claimed",
    description: `**${s.claimed} / ${s.slots}** founding slots claimed${full ? "." : `, ${s.slots - s.claimed} left.`}`,
    color: COLORS.gold,
  };
}

export function gridEmptyAlert(nodesOnline: number, emptyForMs: number): Alert {
  return {
    key: "grid-empty",
    title: "Grid empty: no node can take work",
    description: `nodesAvailable has been 0 for ${formatDuration(emptyForMs)}. Requests queue, then fail with 503.`,
    color: COLORS.bad,
    fields: [{ name: "Nodes online", value: String(nodesOnline), inline: true }],
  };
}

export function gridRecoveredAlert(nodesAvailable: number, nodesOnline: number, downMs: number): Alert {
  return {
    key: "grid-recovered",
    dedupeMs: 0, // only ever follows an announced outage, so never suppress it
    title: "Grid recovered",
    description: `Capacity is back after ${formatDuration(downMs)}.`,
    color: COLORS.good,
    fields: [
      { name: "Nodes available", value: String(nodesAvailable), inline: true },
      { name: "Nodes online", value: String(nodesOnline), inline: true },
    ],
  };
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

// ── Triggers ─────────────────────────────────────────────────────────────────

/** The slice of the Registry the triggers watch ("change" and "verified" events). */
export interface AlertRegistry {
  on(event: "change", fn: () => void): unknown;
  on(event: "verified", fn: (e: NodeVerifiedEvent) => void): unknown;
  off(event: "change", fn: () => void): unknown;
  off(event: "verified", fn: (e: NodeVerifiedEvent) => void): unknown;
  availableCount(): number;
  online(): unknown[];
}

export interface AlertOptions {
  /** nodesAvailable must stay 0 this long before "grid empty" (a single busy host shouldn't page anyone). */
  gridEmptyAfterMs?: number;
  /** Safety poll: cooldown expiry changes availability without emitting an event. */
  pollMs?: number;
  now?: () => number;
}

export const GRID_EMPTY_AFTER_MS = 60_000;

/**
 * Wires the three alerts to registry events. `foundingSlots` must be uncached (ttl 0): it is read once at start
 * as the baseline (so a restart announces nothing) and after every new verification, the only way a slot is claimed.
 */
export function startAlerts(
  notifier: Notifier,
  registry: AlertRegistry,
  foundingSlots: () => Promise<FoundingSlots>,
  opts: AlertOptions = {},
): { ready: Promise<void>; stop(): void } {
  if (!notifier.enabled) return { ready: Promise.resolve(), stop() {} };
  const now = opts.now ?? Date.now;
  const emptyAfterMs = opts.gridEmptyAfterMs ?? GRID_EMPTY_AFTER_MS;

  // Founding slots: alert when the count goes up. It can also go down (a quarantined founder), and a later
  // re-claim of that slot is announced again.
  let claimedBaseline: number | null = null;
  const readFounding = (reason: string) =>
    foundingSlots().then(
      (s) => s,
      (err) => {
        log.warn("alerts: founding slots unavailable", { reason, err: err instanceof Error ? err.message : String(err) });
        return null;
      },
    );
  const ready = readFounding("baseline").then((s) => {
    if (s && claimedBaseline === null) claimedBaseline = s.claimed;
  });
  const checkFounding = async () => {
    const s = await readFounding("after verification");
    if (!s) return;
    if (claimedBaseline !== null && s.claimed > claimedBaseline) notifier.send(foundingClaimedAlert(s));
    claimedBaseline = s.claimed;
  };

  const onVerified = (e: NodeVerifiedEvent) => {
    notifier.send(hostVerifiedAlert(e));
    void ready.then(checkFounding);
  };

  // Grid empty: >0 → 0 sustained for emptyAfterMs; "recovered" only follows an outage that was announced.
  let everAvailable = false;
  let zeroSince: number | null = null;
  let outage: { since: number; announced: boolean } | null = null;
  const checkGrid = () => {
    const available = registry.availableCount();
    const t = now();
    if (available > 0) {
      if (outage?.announced) notifier.send(gridRecoveredAlert(available, registry.online().length, t - outage.since));
      everAvailable = true;
      zeroSince = null;
      outage = null;
      return;
    }
    if (!everAvailable || outage) return; // nothing to lose yet, or already handled this outage
    zeroSince ??= t;
    if (t - zeroSince < emptyAfterMs) return;
    outage = { since: zeroSince, announced: notifier.send(gridEmptyAlert(registry.online().length, t - zeroSince)) };
  };

  registry.on("verified", onVerified);
  registry.on("change", checkGrid);
  const poll = setInterval(checkGrid, opts.pollMs ?? 5_000);
  poll.unref();
  log.info("Discord alerts on", { gridEmptyAfterMs: emptyAfterMs });

  return {
    ready,
    stop() {
      clearInterval(poll);
      registry.off("verified", onVerified);
      registry.off("change", checkGrid);
    },
  };
}
