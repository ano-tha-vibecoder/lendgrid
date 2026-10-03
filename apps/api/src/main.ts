import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Logger } from '@nestjs/common';
import { createApp, createLogger } from './app.js';
import { loadConfig } from './config.js';
import { openDatabase } from './common/database.js';
import { openRedis } from './common/redis.js';

// Local dev reads the repo-root .env; deployed environments inject real variables.
for (const candidate of ['.env', '../../.env']) {
  const path = resolve(process.cwd(), candidate);
  if (existsSync(path)) {
    process.loadEnvFile(path);
    break;
  }
}

const config = loadConfig();
// Apply the production log format before anything logs (migrations run inside openDatabase).
const logger = createLogger(config);
if (logger && !Array.isArray(logger)) Logger.overrideLogger(logger);
const database = await openDatabase(config);
const redis = await openRedis(config.REDIS_URL);
const app = await createApp(config, database, redis);
// enableShutdownHooks closes the HTTP server on SIGTERM; release connections after in-flight requests finish.
(app.getHttpServer() as import('node:http').Server).on('close', () => {
  void database.close();
  redis?.disconnect();
});
await app.listen(config.PORT);
new Logger('Bootstrap').log(`LendGrid API listening on port ${config.PORT} (${config.NODE_ENV})`);
