// Limits that protect the relayer and faucet, counted in this server's memory. Each extra server would allow the full
// limits again, so limit-store.ts uses a shared database where several can run. A restart clears these counts.

const DAY = 86_400_000;

export interface Rule {
  key: string;
  limit: number;
  windowMs: number;
  /** Replaces the standard sentence. */
  message?: string;
}

export class RateLimitError extends Error {
  constructor(message: string, readonly retryAfterSeconds: number) {
    super(message);
  }
}

function inWords(ms: number): string {
  const [count, unit] = ms <= 90_000 ? [Math.ceil(ms / 1000), "second"]
    : ms <= 90 * 60_000 ? [Math.ceil(ms / 60_000), "minute"] : [Math.ceil(ms / 3_600_000), "hour"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

export const waitMessage = (ms: number) => `Too many requests. Try again in ${inWords(ms)}.`;

/** Sliding window: at most `limit` hits in any period of `windowMs`. */
export class RateLimiter {
  private readonly hits = new Map<string, { times: number[]; windowMs: number }>();

  constructor(private readonly maxKeys = 50_000, private readonly clock: () => number = Date.now) {}

  /** Counts one hit against every rule, or against none if any is full. Call the result to take the hit back. */
  take(...rules: Rule[]): () => void {
    const now = this.clock();
    for (const { key, limit, windowMs, message } of rules) {
      const entry = this.hits.get(key);
      const times = entry?.times.filter((t) => t > now - windowMs) ?? [];
      if (entry) entry.times = times;
      if (times.length >= limit) {
        const wait = (times[times.length - limit] ?? now) + windowMs - now;
        throw new RateLimitError(message ?? waitMessage(wait), Math.ceil(wait / 1000));
      }
    }
    if (this.hits.size + rules.length > this.maxKeys) {
      this.prune(now);
      // Refuse instead of forgetting old entries. Otherwise a flood of new addresses would reset everyone's limits.
      if (this.hits.size + rules.length > this.maxKeys) throw new RateLimitError("The server is busy. Try again soon.", 60);
    }
    for (const { key, windowMs } of rules) {
      const entry = this.hits.get(key);
      if (entry) entry.times.push(now);
      else this.hits.set(key, { times: [now], windowMs });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const { key } of rules) {
        const times = this.hits.get(key)?.times;
        const at = times?.indexOf(now) ?? -1;
        if (at >= 0) times!.splice(at, 1);
        if (times?.length === 0) this.hits.delete(key);
      }
    };
  }

  private prune(now: number): void {
    for (const [key, { times, windowMs }] of this.hits) {
      if (!times.some((t) => t > now - windowMs)) this.hits.delete(key);
    }
  }
}

/** A cap on ETH spent per UTC day. The worst case is reserved before sending, then corrected to the real cost. */
export class DailyBudget {
  private day = -1;
  private used = 0n;

  constructor(private readonly clock: () => number = Date.now) {}

  static usedUp(wait: number): RateLimitError {
    return new RateLimitError(`Today's shared gas budget is used up. Try again in ${inWords(wait)}.`, Math.ceil(wait / 1000));
  }

  get spent(): bigint {
    this.roll();
    return this.used;
  }

  reserve(amount: bigint, cap: bigint): (actual: bigint) => void {
    const day = this.roll();
    if (this.used + amount > cap) {
      throw DailyBudget.usedUp((day + 1) * DAY - this.clock());
    }
    this.used += amount;
    let settled = false;
    return (actual) => {
      if (settled) return;
      settled = true;
      if (this.roll() === day) this.used += actual - amount;
    };
  }

  private roll(): number {
    const day = Math.floor(this.clock() / DAY);
    if (day !== this.day) {
      this.day = day;
      this.used = 0n;
    }
    return day;
  }
}
