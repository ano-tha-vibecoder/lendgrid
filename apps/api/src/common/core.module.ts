import { Global, Module, type DynamicModule } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { CryptoService } from './crypto.service.js';
import { DATABASE, DB, type Database } from './database.js';
import { MemoryRateLimiter, RateLimiter, RedisRateLimiter } from './rate-limiter.js';
import { REDIS } from './redis.js';

/** Process-wide infrastructure available to every module. */
@Global()
@Module({})
export class CoreModule {
  static forRoot(config: AppConfig, database: Database, redis: Redis | null): DynamicModule {
    return {
      module: CoreModule,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: DB, useValue: database.db },
        { provide: DATABASE, useValue: database },
        { provide: REDIS, useValue: redis },
        { provide: CryptoService, useValue: new CryptoService(config.DATA_ENCRYPTION_KEY) },
        { provide: RateLimiter, useValue: redis ? new RedisRateLimiter(redis) : new MemoryRateLimiter() },
      ],
      exports: [APP_CONFIG, DB, DATABASE, REDIS, CryptoService, RateLimiter],
    };
  }
}
