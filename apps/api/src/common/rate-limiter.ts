import type { Redis } from 'ioredis';

/**
 * Fixed-window counter keyed by caller-supplied strings (e.g. `login:ip:<ip>`).
 * Use RedisRateLimiter whenever more than one API process runs; MemoryRateLimiter is per process.
 */
export abstract class RateLimiter {
  /** Records a hit; resolves to seconds to wait if the key is over `limit` in the current window, else 0. */
  abstract hit(key: string, limit: number, windowMs: number): Promise<number>;
  abstract reset(key: string): Promise<void>;
}

export class MemoryRateLimiter extends RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number = Date.now) {
    super();
  }

  async hit(key: string, limit: number, windowMs: number): Promise<number> {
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

  async reset(key: string): Promise<void> {
    this.windows.delete(key);
  }

  private sweep(t: number): void {
    for (const [k, w] of this.windows) if (w.resetAt <= t) this.windows.delete(k);
  }
}

// INCR and set the expiry on the first hit in one round trip, atomically; returns [count, ms left].
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {count, ttl}`;

/** Shared across API instances. Keys are prefixed so the Redis can also hold BullMQ queues. */
export class RedisRateLimiter extends RateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'lg:rl:',
  ) {
    super();
  }

  async hit(key: string, limit: number, windowMs: number): Promise<number> {
    const [count, ttl] = (await this.redis.eval(HIT_SCRIPT, 1, this.prefix + key, windowMs)) as [number, number];
    return count > limit ? Math.max(1, Math.ceil(ttl / 1000)) : 0;
  }

  async reset(key: string): Promise<void> {
    await this.redis.del(this.prefix + key);
  }
}
