/**
 * Fixed-window counter. In-memory, so limits are per API process.
 * TODO(before running more than one API instance): Redis token bucket (docs/03-ARCHITECTURE.md §8).
 */
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Records a hit; returns seconds to wait if the key is over `limit` in the current window, else 0. */
  hit(key: string, limit: number, windowMs: number): number {
    const t = this.now();
    let w = this.windows.get(key);
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + windowMs };
      this.windows.set(key, w);
    }
    w.count += 1;
    if (this.windows.size > 50_000) this.sweep(t);
    return w.count > limit ? Math.ceil((w.resetAt - t) / 1000) : 0;
  }

  reset(key: string): void {
    this.windows.delete(key);
  }

  private sweep(t: number): void {
    for (const [k, w] of this.windows) if (w.resetAt <= t) this.windows.delete(k);
  }
}
