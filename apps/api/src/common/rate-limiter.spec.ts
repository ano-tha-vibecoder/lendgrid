import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryRateLimiter, RedisRateLimiter } from './rate-limiter.js';

describe('MemoryRateLimiter', () => {
  it('allows `limit` hits per window, then returns seconds until the window resets', async () => {
    let now = 0;
    const limiter = new MemoryRateLimiter(() => now);
    for (let i = 0; i < 3; i++) expect(await limiter.hit('k', 3, 60_000)).toBe(0);
    now = 15_000;
    expect(await limiter.hit('k', 3, 60_000)).toBe(45);
    now = 60_000;
    expect(await limiter.hit('k', 3, 60_000)).toBe(0);
  });

  it('reset clears a key', async () => {
    const limiter = new MemoryRateLimiter();
    await limiter.hit('k', 1, 60_000);
    await limiter.reset('k');
    expect(await limiter.hit('k', 1, 60_000)).toBe(0);
  });
});

// Runs in CI against the Redis service container; skipped locally unless REDIS_URL is set.
describe.skipIf(!process.env.REDIS_URL)('RedisRateLimiter', () => {
  const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : null;
  afterAll(() => redis?.disconnect());

  it('counts across instances sharing one Redis', async () => {
    const key = `test:${randomUUID()}`;
    const a = new RedisRateLimiter(redis!);
    const b = new RedisRateLimiter(redis!);
    expect(await a.hit(key, 2, 60_000)).toBe(0);
    expect(await b.hit(key, 2, 60_000)).toBe(0);
    const wait = await a.hit(key, 2, 60_000);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60);
    await b.reset(key);
    expect(await a.hit(key, 2, 60_000)).toBe(0);
  });

  it('sets an expiry so windows end', async () => {
    const key = `test:${randomUUID()}`;
    await new RedisRateLimiter(redis!).hit(key, 1, 5_000);
    const ttl = await redis!.pttl(`lg:rl:${key}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(5_000);
  });
});
