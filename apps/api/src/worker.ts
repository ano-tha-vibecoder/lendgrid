import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Logger } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { createApp, createLogger } from './app.js';
import { loadConfig } from './config.js';
import { todayInHarare } from './common/business-date.js';
import { openDatabase } from './common/database.js';
import { openRedis } from './common/redis.js';
import { CollectionsService, NotificationsService } from './modules/collections/index.js';
import { TenancyService } from './modules/tenancy/index.js';

/**
 * Background jobs (BullMQ on Redis, docs/03-ARCHITECTURE.md §2): the daily job every morning (aging, interest due,
 * penalties, cases, reminders; it catches up missed days itself) and message dispatch every few minutes. Run as a
 * separate process from the same image: `node dist/worker.js`. Jobs are idempotent, so a retry or a second worker is
 * safe; concurrency is 1 to keep load on the database predictable.
 */
for (const candidate of ['.env', '../../.env']) {
  const path = resolve(process.cwd(), candidate);
  if (existsSync(path)) {
    process.loadEnvFile(path);
    break;
  }
}

const config = loadConfig();
const logger = createLogger(config);
if (logger && !Array.isArray(logger)) Logger.overrideLogger(logger);
const log = new Logger('Worker');
if (!config.REDIS_URL) {
  log.error('REDIS_URL is required for the worker. In development, run the daily job with POST /v1/collections/run instead.');
  process.exit(1);
}

const database = await openDatabase(config);
const redis = await openRedis(config.REDIS_URL);
const app = await createApp(config, database, redis);
await app.init();
const tenancy = app.get(TenancyService);
const collections = app.get(CollectionsService);
const notifications = app.get(NotificationsService);

const QUEUE = 'lendgrid-jobs';
// BullMQ needs its own connections with unlimited retries (blocking commands).
const connection = () => new Redis(config.REDIS_URL!, { maxRetriesPerRequest: null });
const queue = new Queue(QUEUE, { connection: connection() });
// 05:00 in Harare: before branches open, after the previous day's payments are in.
await queue.upsertJobScheduler('daily', { pattern: '0 5 * * *', tz: 'Africa/Harare' }, { name: 'daily', opts: { attempts: 3, backoff: { type: 'exponential', delay: 60_000 } } });
await queue.upsertJobScheduler('dispatch', { every: 5 * 60_000 }, { name: 'dispatch', opts: { attempts: 1 } });

const worker = new Worker(
  QUEUE,
  async (job) => {
    const tenants = await tenancy.operationalTenantIds();
    for (const tenantId of tenants) {
      try {
        if (job.name === 'daily') {
          const runs = await collections.runUpTo(tenantId, todayInHarare());
          log.log(`Tenant ${tenantId}: daily job ${runs.map((r) => `${r.as_of} ${r.status}`).join(', ')}`);
          await notifications.dispatch(tenantId);
        } else if (job.name === 'dispatch') {
          await notifications.dispatch(tenantId);
          await notifications.refreshDelivery(tenantId);
        }
      } catch (err) {
        // One tenant's failure must not stop the others; the next run picks it up (jobs are idempotent).
        log.error(`Tenant ${tenantId}: ${job.name} failed: ${(err as Error).message.slice(0, 200)}`);
      }
    }
  },
  { connection: connection(), concurrency: 1 },
);
worker.on('failed', (job, err) => log.error(`Job ${job?.name} failed: ${err.message.slice(0, 200)}`));
log.log(`Worker started (${config.NODE_ENV}): daily job at 05:00 Africa/Harare, dispatch every 5 minutes`);

const shutdown = async () => {
  log.log('Stopping worker');
  await worker.close();
  await queue.close();
  await app.close();
  await database.close();
  redis?.disconnect();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
