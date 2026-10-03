import { Redis } from 'ioredis';

export const REDIS = Symbol('REDIS');

/**
 * Opens the shared Redis connection, or returns null when REDIS_URL is unset (local dev, tests;
 * config refuses that in production). Commands fail fast instead of queueing while Redis is down,
 * so a Redis outage shows up as errors and a failing readiness probe rather than hung logins.
 */
export async function openRedis(url: string | undefined): Promise<Redis | null> {
  if (!url) return null;
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
  await redis.connect();
  return redis;
}
