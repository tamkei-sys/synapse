import { describe, expect, it } from 'vitest';

import { RateLimiter } from './rate-limit.js';

describe('RateLimiter', () => {
  it('allows up to the limit inside a window, then refuses with a retry hint', () => {
    const limiter = new RateLimiter(2, 60_000);
    expect(limiter.take('k', 1, 0)).toEqual({ ok: true });
    expect(limiter.take('k', 1, 10_000)).toEqual({ ok: true });
    expect(limiter.exhausted('k', 10_000)).toBe(true);
    expect(limiter.take('k', 1, 20_000)).toEqual({ ok: false, retryAfterSec: 40 });
  });

  it('starts a fresh window once the old one has passed', () => {
    const limiter = new RateLimiter(1, 60_000);
    expect(limiter.take('k', 1, 0).ok).toBe(true);
    expect(limiter.take('k', 1, 59_999).ok).toBe(false);
    expect(limiter.take('k', 1, 60_000).ok).toBe(true);
  });

  it('keeps keys independent and does not count a refused or zero-cost take', () => {
    const limiter = new RateLimiter(2, 60_000);
    expect(limiter.take('a', 2, 0).ok).toBe(true);
    expect(limiter.take('b', 1, 0).ok).toBe(true);
    expect(limiter.take('b', 5, 0).ok).toBe(false);
    expect(limiter.take('b', 0, 0).ok).toBe(true);
    expect(limiter.take('b', 1, 0).ok).toBe(true);
  });
});
