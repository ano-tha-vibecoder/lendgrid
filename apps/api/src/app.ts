import 'reflect-metadata';
import { Module, type DynamicModule, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type { AppConfig } from './config.js';
import { CoreModule } from './common/core.module.js';
import type { Database } from './common/database.js';
import { ProblemFilter } from './common/problem.filter.js';
import { AuditModule } from './modules/audit/index.js';
import { DecisioningModule } from './modules/decisioning/index.js';
import { HealthModule } from './modules/health/health.controller.js';
import { IdentityModule } from './modules/identity/index.js';
import { TenancyModule } from './modules/tenancy/index.js';

@Module({})
class AppModule {
  static forRoot(config: AppConfig, database: Database): DynamicModule {
    return {
      module: AppModule,
      imports: [CoreModule.forRoot(config, database), TenancyModule, AuditModule, IdentityModule, HealthModule, DecisioningModule],
    };
  }
}

/** Builds a configured app (used by main.ts and by the e2e tests). */
export async function createApp(config: AppConfig, database: Database): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config, database), {
    logger: config.NODE_ENV === 'test' ? false : ['log', 'warn', 'error'],
  });
  app.setGlobalPrefix('v1');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cookieParser());
  // Large enough for a six-month statement (up to 5,000 rows) sent with a score run.
  app.useBodyParser('json', { limit: '1mb' });
  app.enableCors({ origin: config.WEB_ORIGIN.split(',').map((o) => o.trim()), credentials: true });
  app.useGlobalFilters(new ProblemFilter());
  app.enableShutdownHooks();
  return app;
}
