// Public Founding Host Beta counter for the /host page: how many of the slots are claimed. Only the count
// leaves this module: no user ids, dates or earnings (those are for orchestrator/scripts/founding-host-payouts.ts).
// Cached in memory so page views and the web's CDN revalidations never put load on the free-tier database.
import { FOUNDING_HOST_SLOTS } from "@p2pai/shared/pricing";
import type { Store } from "../db/store";
import { log } from "../log";

export interface FoundingSlots {
  slots: number;
  claimed: number;
}

export const FOUNDING_SLOTS_TTL_MS = 60_000;

/**
 * Returns a reader that queries at most once per `ttlMs` (concurrent callers share one query). If a refresh
 * fails, the last good value is served; with no value yet, it rejects.
 */
export function foundingSlotsReader(
  store: Pick<Store, "listFoundingHosts">,
  opts: { slots?: number; ttlMs?: number; now?: () => number } = {},
): () => Promise<FoundingSlots> {
  const slots = opts.slots ?? FOUNDING_HOST_SLOTS;
  const ttlMs = opts.ttlMs ?? FOUNDING_SLOTS_TTL_MS;
  const now = opts.now ?? Date.now;
  let cached: { value: FoundingSlots; at: number } | null = null;
  let inflight: Promise<FoundingSlots> | null = null;

  const refresh = async (): Promise<FoundingSlots> => {
    try {
      const hosts = await store.listFoundingHosts(slots);
      const value = { slots, claimed: Math.min(hosts.length, slots) };
      cached = { value, at: now() };
      return value;
    } catch (err) {
      log.warn("founding slots: query failed", { err: err instanceof Error ? err.message : String(err), stale: cached !== null });
      if (cached) return cached.value;
      throw err;
    } finally {
      inflight = null;
    }
  };

  return () => {
    if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.value);
    inflight ??= refresh();
    return inflight;
  };
}
