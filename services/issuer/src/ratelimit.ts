/**
 * Fixed-window rate limits kept in memory: per API key and per client IP on /v1, per IP on login and
 * on the unauthenticated showroom writes. One process, so memory is the right place; a restart resets
 * the windows. Behind a reverse proxy, TRUST_PROXY=1 makes the client IP come from X-Forwarded-For.
 */
import { HttpError } from "./errors.ts";

export class RateLimiter {
  private windows = new Map<string, { start: number; count: number }>();
  private sweepAt = Date.now() + 60_000;

  constructor(private readonly windowMs = 60_000) {}

  /**
   * Throws 429 when `key` already has `limit` hits in this window, without counting one. With
   * `count(key)` on each failure, this limits failures only: the caller who gets it right is not
   * slowed, and one who keeps getting it wrong is locked out for the rest of the minute.
   */
  check(key: string, limit: number, what: string): void {
    if (limit <= 0) return;
    const now = Date.now();
    const window = this.windows.get(key);
    if (!window || now - window.start >= this.windowMs || window.count < limit) return;
    const retryAfter = Math.ceil((window.start + this.windowMs - now) / 1000);
    throw new RateLimitedError(`Too many requests ${what}: at most ${limit} a minute. Retry in ${retryAfter}s.`, retryAfter);
  }

  /** Counts one hit for `key` and never throws. */
  count(key: string): void {
    const now = Date.now();
    let window = this.windows.get(key);
    if (!window || now - window.start >= this.windowMs) {
      window = { start: now, count: 0 };
      this.windows.set(key, window);
    }
    window.count++;
  }

  /** Counts one hit for `key`; throws 429 rate_limited above `limit` per window. 0 disables. */
  hit(key: string, limit: number, what: string): void {
    if (limit <= 0) return;
    const now = Date.now();
    if (now > this.sweepAt) {
      for (const [k, w] of this.windows) if (now - w.start >= this.windowMs) this.windows.delete(k);
      this.sweepAt = now + this.windowMs;
    }
    let window = this.windows.get(key);
    if (!window || now - window.start >= this.windowMs) {
      window = { start: now, count: 0 };
      this.windows.set(key, window);
    }
    window.count++;
    if (window.count > limit) {
      const retryAfter = Math.ceil((window.start + this.windowMs - now) / 1000);
      throw new RateLimitedError(`Too many requests ${what}: at most ${limit} a minute. Retry in ${retryAfter}s.`, retryAfter);
    }
  }
}

export class RateLimitedError extends HttpError {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(429, "rate_limited", message);
  }
}
