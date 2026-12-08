/**
 * Fixed-window rate limiter, in-process (security.md §4: 60 requests/min and
 * 10 writes/min per token). Deliberately tiny — one HTTP server process, no
 * shared store — so it needs no dependency.
 */
export type RateVerdict = { ok: true } | { ok: false; retryAfterSec: number };

type Window = { startedAt: number; count: number };

export class RateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number = 60_000,
  ) {}

  /** Count `cost` units against `key`; refuse if that would exceed the limit. */
  take(key: string, cost: number = 1, now: number = Date.now()): RateVerdict {
    if (cost <= 0) return { ok: true };
    let w = this.windows.get(key);
    if (!w || now - w.startedAt >= this.windowMs) {
      if (this.windows.size > 10_000) this.sweep(now);
      w = { startedAt: now, count: 0 };
      this.windows.set(key, w);
    }
    if (w.count + cost > this.limit) {
      const retryAfterSec = Math.max(1, Math.ceil((w.startedAt + this.windowMs - now) / 1000));
      return { ok: false, retryAfterSec };
    }
    w.count += cost;
    return { ok: true };
  }

  /** True when `key` has used up its current window (does not count a hit). */
  exhausted(key: string, now: number = Date.now()): boolean {
    const w = this.windows.get(key);
    return w !== undefined && now - w.startedAt < this.windowMs && w.count >= this.limit;
  }

  private sweep(now: number): void {
    for (const [key, w] of this.windows) {
      if (now - w.startedAt >= this.windowMs) this.windows.delete(key);
    }
  }
}
