// In-memory accounting of what in-flight requests could still cost, per buyer and per API key.
// A request reserves its worst-case cost before it starts and releases it when it ends, so concurrent
// requests can't jointly spend more than the balance (or a key's limit). One orchestrator process owns
// all routing, so memory is the right place; a restart simply starts from zero reservations.

export interface Reservation {
  release(): void;
}

interface UserState {
  reserved: number;
  inflight: number;
}

export class SpendGuard {
  private readonly users = new Map<string, UserState>();
  private readonly keys = new Map<string, number>();

  /** µ¢ held by this buyer's in-flight requests. */
  reservedFor(userId: string): number {
    return this.users.get(userId)?.reserved ?? 0;
  }

  /** µ¢ held by in-flight requests made with this key. */
  reservedForKey(apiKeyId: string): number {
    return this.keys.get(apiKeyId) ?? 0;
  }

  /** Requests this buyer has running right now. */
  inflight(userId: string): number {
    return this.users.get(userId)?.inflight ?? 0;
  }

  reserve(userId: string, apiKeyId: string | null, microcents: number): Reservation {
    const amount = Math.max(0, Math.ceil(microcents));
    const u = this.users.get(userId) ?? { reserved: 0, inflight: 0 };
    u.reserved += amount;
    u.inflight++;
    this.users.set(userId, u);
    if (apiKeyId) this.keys.set(apiKeyId, (this.keys.get(apiKeyId) ?? 0) + amount);
    let released = false;
    return {
      release: () => {
        if (released) return; // every request releases exactly once, even if called twice on an error path
        released = true;
        u.reserved -= amount;
        u.inflight--;
        if (u.inflight <= 0) this.users.delete(userId);
        if (apiKeyId) {
          const left = (this.keys.get(apiKeyId) ?? 0) - amount;
          if (left <= 0) this.keys.delete(apiKeyId);
          else this.keys.set(apiKeyId, left);
        }
      },
    };
  }
}

/** Requests per minute per API key, as a token bucket (bursts up to the limit, refills continuously). */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private takes = 0;

  constructor(private readonly perMinute: number) {}

  /** 0 if the request may go now, else milliseconds until it may. A limit of 0 disables limiting. */
  take(key: string, now = Date.now()): number {
    if (this.perMinute <= 0) return 0;
    if (++this.takes % 1000 === 0) this.prune(now);
    const rate = this.perMinute / 60_000; // tokens per ms
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, at: now };
    b.tokens = Math.min(this.perMinute, b.tokens + (now - b.at) * rate);
    b.at = now;
    this.buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) / rate);
  }

  /** Forget buckets that have refilled completely: they behave exactly like a new key. */
  private prune(now: number) {
    for (const [k, b] of this.buckets) {
      if (b.tokens + (now - b.at) * (this.perMinute / 60_000) >= this.perMinute) this.buckets.delete(k);
    }
  }
}
