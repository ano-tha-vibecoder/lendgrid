import { Global, Module, type DynamicModule } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { CryptoService } from './crypto.service.js';
import { DB, type Database } from './database.js';
import { RateLimiter } from './rate-limiter.js';

/** Process-wide infrastructure available to every module. */
@Global()
@Module({})
export class CoreModule {
  static forRoot(config: AppConfig, database: Database): DynamicModule {
    return {
      module: CoreModule,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: DB, useValue: database.db },
        { provide: CryptoService, useValue: new CryptoService(config.DATA_ENCRYPTION_KEY) },
        { provide: RateLimiter, useValue: new RateLimiter() },
      ],
      exports: [APP_CONFIG, DB, CryptoService, RateLimiter],
    };
  }
}
