import { Global, Module, type DynamicModule } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import type { Redis } from 'ioredis';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { CryptoService } from './crypto.service.js';
import { DATABASE, DB, type Database } from './database.js';
import { MemoryRateLimiter, RateLimiter, RedisRateLimiter } from './rate-limiter.js';
import { REDIS } from './redis.js';
import { ConsoleSmsSender, SMS_SENDER, UnavailableSmsSender } from './sms.js';
import { EsmsSmsSender } from './sms-esms.js';
import { AfricalaSmsSender } from './sms-africala.js';
import { EcoPayBatchProvider, PAYOUT_PROVIDER, SimulatedPayoutProvider, UnavailablePayoutProvider } from './payout-provider.js';
import { DOCUMENT_READER, HttpDocumentReader, UnconfiguredReader } from './document-reader.js';
import { HttpStatementExtractor, STATEMENT_EXTRACTOR, UnconfiguredExtractor } from './statement-extractor.js';
import { LocalDiskStorage, OBJECT_STORAGE, S3Storage, type ObjectStorage } from './storage.js';
import { ClamdScanner, NoopScanner, VIRUS_SCANNER } from './virus-scan.js';

function storageFor(config: AppConfig, crypto: CryptoService): ObjectStorage {
  if (config.FILE_STORAGE === 'local') return new LocalDiskStorage(config.LOCAL_STORAGE_DIR, crypto);
  const client = (endpoint: string | undefined) =>
    new S3Client({
      region: config.S3_REGION,
      ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
      ...(config.S3_ACCESS_KEY_ID && config.S3_SECRET_ACCESS_KEY
        ? { credentials: { accessKeyId: config.S3_ACCESS_KEY_ID, secretAccessKey: config.S3_SECRET_ACCESS_KEY } }
        : {}),
    });
  const internal = client(config.S3_ENDPOINT);
  return new S3Storage(internal, config.S3_BUCKET!, config.S3_PUBLIC_ENDPOINT ? client(config.S3_PUBLIC_ENDPOINT) : internal);
}

/** Process-wide infrastructure available to every module. */
@Global()
@Module({})
export class CoreModule {
  static forRoot(config: AppConfig, database: Database, redis: Redis | null): DynamicModule {
    const crypto = new CryptoService(config.DATA_ENCRYPTION_KEY);
    const provider = config.SMS_PROVIDER ?? (config.NODE_ENV === 'production' ? 'none' : 'console');
    const sms = provider === 'console' ? new ConsoleSmsSender()
      : provider === 'esms' ? new EsmsSmsSender({ apiKey: config.ESMS_API_KEY!, senderId: config.ESMS_SENDER_ID, baseUrl: config.ESMS_BASE_URL })
      : provider === 'africala' ? new AfricalaSmsSender({ apiToken: config.AFRICALA_API_TOKEN!, senderId: config.AFRICALA_SENDER_ID!, baseUrl: config.AFRICALA_BASE_URL })
      : new UnavailableSmsSender();
    return {
      module: CoreModule,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: DB, useValue: database.db },
        { provide: DATABASE, useValue: database },
        { provide: REDIS, useValue: redis },
        { provide: CryptoService, useValue: crypto },
        { provide: RateLimiter, useValue: redis ? new RedisRateLimiter(redis) : new MemoryRateLimiter() },
        { provide: OBJECT_STORAGE, useValue: storageFor(config, crypto) },
        { provide: VIRUS_SCANNER, useValue: config.CLAMAV_HOST ? new ClamdScanner(config.CLAMAV_HOST, config.CLAMAV_PORT) : new NoopScanner() },
        { provide: SMS_SENDER, useValue: sms },
        {
          provide: PAYOUT_PROVIDER,
          useValue: ((mode) => (mode === 'simulator' ? new SimulatedPayoutProvider() : mode === 'ecopay_batch' ? new EcoPayBatchProvider() : new UnavailablePayoutProvider()))(
            config.PAYOUT_PROVIDER ?? (config.NODE_ENV === 'production' ? 'none' : 'simulator'),
          ),
        },
        {
          provide: STATEMENT_EXTRACTOR,
          useValue: config.SCORING_URL ? new HttpStatementExtractor(config.SCORING_URL, config.SCORING_TOKEN!) : new UnconfiguredExtractor(),
        },
        {
          provide: DOCUMENT_READER,
          useValue: config.SCORING_URL && config.DOCUMENT_READER !== 'none' ? new HttpDocumentReader(config.SCORING_URL, config.SCORING_TOKEN!) : new UnconfiguredReader(),
        },
      ],
      exports: [APP_CONFIG, DB, DATABASE, REDIS, CryptoService, RateLimiter, OBJECT_STORAGE, VIRUS_SCANNER, SMS_SENDER, STATEMENT_EXTRACTOR, DOCUMENT_READER, PAYOUT_PROVIDER],
    };
  }
}
