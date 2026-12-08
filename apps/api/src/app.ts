import 'reflect-metadata';
import { Logger, Module, type DynamicModule, type INestApplication, type LoggerService, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type { Redis } from 'ioredis';
import type { AppConfig } from './config.js';
import { CoreModule } from './common/core.module.js';
import type { Database } from './common/database.js';
import { JsonLogger, requestLogging } from './common/logging.js';
import { ProblemFilter } from './common/problem.filter.js';
import { ApplicationsModule } from './modules/applications/index.js';
import { AuditModule } from './modules/audit/index.js';
import { BorrowersModule } from './modules/borrowers/index.js';
import { CollectionsModule } from './modules/collections/index.js';
import { DecisioningModule } from './modules/decisioning/index.js';
import { FilesModule } from './modules/files/index.js';
import { HealthModule } from './modules/health/health.controller.js';
import { IdentityModule } from './modules/identity/index.js';
import { LedgerModule } from './modules/ledger/index.js';
import { LoansModule } from './modules/loans/index.js';
import { PaymentsModule } from './modules/payments/index.js';
import { ProductsModule } from './modules/products/index.js';
import { ReportsModule } from './modules/reports/index.js';
import { MigrationModule } from './modules/migration/index.js';
import { PrivacyModule } from './modules/privacy/index.js';
import { StatementsModule } from './modules/statements/index.js';
import { SyncModule } from './modules/sync/index.js';
import { TenancyModule } from './modules/tenancy/index.js';

@Module({})
class AppModule {
  static forRoot(config: AppConfig, database: Database, redis: Redis | null): DynamicModule {
    return {
      module: AppModule,
      imports: [CoreModule.forRoot(config, database, redis), TenancyModule, AuditModule, IdentityModule, HealthModule, DecisioningModule, LedgerModule, ProductsModule, FilesModule, BorrowersModule, StatementsModule, ApplicationsModule, LoansModule, PaymentsModule, CollectionsModule, ReportsModule, MigrationModule, PrivacyModule, SyncModule],
    };
  }
}

const LOG_LEVELS: LogLevel[] = ['log', 'warn', 'error', 'fatal'];

export function createLogger(config: AppConfig): LoggerService | LogLevel[] | false {
  if (config.NODE_ENV === 'test') return false;
  return config.logFormat === 'json' ? new JsonLogger(LOG_LEVELS) : LOG_LEVELS;
}

/** Builds a configured app (used by main.ts and by the e2e tests). */
export async function createApp(config: AppConfig, database: Database, redis: Redis | null = null): Promise<INestApplication> {
  const logger = createLogger(config);
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config, database, redis), { logger });
  app.setGlobalPrefix('v1');
  app.set('trust proxy', config.TRUST_PROXY);
  app.use(requestLogging(new Logger('HTTP')));
  app.use(helmet());
  // Responses carry borrower data: never kept by browsers or proxies unless a handler says otherwise (security review S12).
  app.use((_req: unknown, res: { setHeader(k: string, v: string): void }, next: () => void) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  app.use(cookieParser());
  // Large enough for a six-month statement (up to 5,000 rows) sent with a score run.
  app.useBodyParser('json', { limit: '1mb' });
  // Paynow posts its result-URL notifications form-encoded.
  app.useBodyParser('urlencoded', { extended: false, limit: '20kb' });
  app.enableCors({ origin: config.WEB_ORIGIN.split(',').map((o) => o.trim()), credentials: true });
  app.useGlobalFilters(new ProblemFilter());
  app.enableShutdownHooks();
  return app;
}
