import { z } from 'zod';

/** docker compose passes `${X:-}` as an empty string: treat that as not set. */
const blankAsUnset = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema);

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  /** postgres://… in staging/prod; `pglite://<dir>` or `pglite://memory` runs an in-process Postgres for local dev. */
  DATABASE_URL: z.string().min(1),
  /** HS256 signing key for access and MFA tokens. */
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  /** base64 of 32 random bytes; encrypts field-level secrets (TOTP seeds). KMS envelope keys later. */
  DATA_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'DATA_ENCRYPTION_KEY must be base64 of 32 bytes'),
  /** One origin, or several separated by commas (e.g. the back office and the prototype). */
  WEB_ORIGIN: z
    .string()
    .default('http://localhost:3000')
    .refine((v) => v.split(',').every((o) => URL.canParse(o.trim())), 'WEB_ORIGIN must be one or more URLs separated by commas'),
  SEED_PASSWORD: z.string().default('lendgrid-dev-only'),
  /** redis://… for rate limits shared across API instances (and BullMQ later). Required in production. */
  REDIS_URL: z.url().optional(),
  /** Reverse-proxy hops in front of the API, so req.ip is the client (Caddy → API is 1). */
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(1),
  /** `json` writes one redacted JSON object per line (default in production); `pretty` is Nest's console format. */
  LOG_FORMAT: z.enum(['json', 'pretty']).optional(),
  /** `s3` for any S3-compatible store (required in production); `local` writes under LOCAL_STORAGE_DIR for dev. */
  FILE_STORAGE: z.enum(['local', 's3']).default('local'),
  LOCAL_STORAGE_DIR: z.string().default('../../.data/uploads'),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default('af-south-1'),
  /** Set for MinIO or another S3-compatible endpoint; leave unset for AWS. */
  S3_ENDPOINT: z.url().optional(),
  /** Endpoint browsers reach for signed URLs, when it differs from S3_ENDPOINT (e.g. MinIO behind Caddy). */
  S3_PUBLIC_ENDPOINT: z.url().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  /** clamd host for upload scanning. Required in production. */
  CLAMAV_HOST: z.string().optional(),
  CLAMAV_PORT: z.coerce.number().int().positive().default(3310),
  /** `console` logs messages (dev); `esms` (eSMS Africa) or `africala` (Africala) send for real; `none` refuses to send (production default). */
  SMS_PROVIDER: blankAsUnset(z.enum(['console', 'none', 'esms', 'africala']).optional()),
  /** eSMS Africa API key (esms_live_… or esms_test_…). A secret: environment or secrets manager only, never the repo. */
  ESMS_API_KEY: blankAsUnset(z.string().regex(/^esms_(live|test)_[\w-]+$/, 'ESMS_API_KEY must look like esms_live_… or esms_test_…').optional()),
  /** Sender id approved by eSMS Africa (what borrowers see). Unset: the route's default sender. */
  ESMS_SENDER_ID: blankAsUnset(z.string().regex(/^[A-Za-z0-9 ]{1,11}$/, 'ESMS_SENDER_ID: up to 11 letters, digits or spaces').optional()),
  /** Override for tests; defaults to https://sms.esmsafrica.io/api. */
  ESMS_BASE_URL: blankAsUnset(z.url().optional()),
  /** Africala API token (dashboard → API). A secret: environment or secrets manager only, never the repo. */
  AFRICALA_API_TOKEN: blankAsUnset(z.string().regex(/^\S{8,200}$/, 'AFRICALA_API_TOKEN: 8 to 200 characters, no spaces').optional()),
  /** Sender id approved on the Africala account (what borrowers see). Required: Africala has no default sender. */
  AFRICALA_SENDER_ID: blankAsUnset(z.string().regex(/^[A-Za-z0-9 ]{1,11}$/, 'AFRICALA_SENDER_ID: up to 11 letters, digits or spaces').optional()),
  /** Override for tests; defaults to https://api2.smsala.com. */
  AFRICALA_BASE_URL: blankAsUnset(z.url().optional()),
  // Statement extraction service (services/scoring). Unset: statement analysis returns 503; everything else works.
  // Wallet payouts. simulator: deterministic sandbox (dev/demo only); none: cash and bank only;
  // ecopay_batch: EcoCash wallet payouts by EcoPay upload file and imported results (docs/runbooks/payouts.md).
  PAYOUT_PROVIDER: blankAsUnset(z.enum(['simulator', 'none', 'ecopay_batch']).optional()),
  SCORING_URL: z.url().optional(),
  /** The API as the outside world reaches it: gateways post payment notifications to <this>/v1/webhooks/… */
  PUBLIC_API_URL: z.url().default('http://localhost:4000'),
  /** Where borrowers open pay links (<this>/p/<org>/<token>). Defaults to the first WEB_ORIGIN. */
  PAY_PAGE_URL: z.url().optional(),
  SCORING_TOKEN: z.string().min(32, 'SCORING_TOKEN must be at least 32 characters').optional(),
  /**
   * Document reading (docs/11 §3). scoring_service (default when SCORING_URL is set): LendGrid's own Python service reads
   * IDs and payslips locally. none: switched off. A hosted provider would add its own value and read its key from the environment.
   */
  DOCUMENT_READER: blankAsUnset(z.enum(['scoring_service', 'none']).optional()),
});

export type AppConfig = z.infer<typeof Env> & { cookieSecure: boolean; logFormat: 'json' | 'pretty'; payPageUrl: string };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const config = parsed.data;
  const production = config.NODE_ENV === 'production';
  if (production) {
    const problems = [
      config.DATABASE_URL.startsWith('pglite://') && 'DATABASE_URL: pglite:// databases are for local development only',
      !config.REDIS_URL && 'REDIS_URL: required in production (rate limits must be shared across instances)',
      config.WEB_ORIGIN.split(',').some((o) => !o.trim().startsWith('https://')) && 'WEB_ORIGIN: must use https:// in production',
      config.FILE_STORAGE !== 's3' && 'FILE_STORAGE: must be s3 in production (local disk is not durable or shared)',
      !config.CLAMAV_HOST && 'CLAMAV_HOST: required in production (uploads must be virus-scanned)',
      config.SMS_PROVIDER === 'console' && 'SMS_PROVIDER: console would log OTP codes; not allowed in production',
      config.SMS_PROVIDER === 'esms' && config.ESMS_API_KEY?.startsWith('esms_test_') && 'ESMS_API_KEY: a test key delivers nothing; use the live key in production',
      config.ESMS_BASE_URL && config.ESMS_BASE_URL !== 'https://sms.esmsafrica.io/api' && 'ESMS_BASE_URL: only the eSMS Africa API in production',
      config.AFRICALA_BASE_URL && config.AFRICALA_BASE_URL.replace(/\/+$/, '') !== 'https://api2.smsala.com' && 'AFRICALA_BASE_URL: only the Africala API in production',
      config.PAYOUT_PROVIDER === 'simulator' && 'PAYOUT_PROVIDER: the simulator moves no money; not allowed in production',
      !config.PUBLIC_API_URL.startsWith('https://') && 'PUBLIC_API_URL: must use https:// in production (payment gateways post to it)',
    ].filter(Boolean);
    if (problems.length) throw new Error(`Invalid configuration:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  }
  if (config.FILE_STORAGE === 's3' && !config.S3_BUCKET) throw new Error('Invalid configuration:\n  S3_BUCKET: required when FILE_STORAGE=s3');
  if (config.SMS_PROVIDER === 'esms' && !config.ESMS_API_KEY) throw new Error('Invalid configuration:\n  ESMS_API_KEY: required when SMS_PROVIDER=esms');
  if (config.SMS_PROVIDER === 'africala') {
    const missing = [!config.AFRICALA_API_TOKEN && 'AFRICALA_API_TOKEN', !config.AFRICALA_SENDER_ID && 'AFRICALA_SENDER_ID'].filter(Boolean);
    if (missing.length) throw new Error(`Invalid configuration:\n${missing.map((m) => `  ${m}: required when SMS_PROVIDER=africala`).join('\n')}`);
  }
  if (config.SCORING_URL && !config.SCORING_TOKEN) throw new Error('Invalid configuration:\n  SCORING_TOKEN: required when SCORING_URL is set');
  return {
    ...config, cookieSecure: production, logFormat: config.LOG_FORMAT ?? (production ? 'json' : 'pretty'),
    payPageUrl: (config.PAY_PAGE_URL ?? config.WEB_ORIGIN.split(',')[0]!.trim()).replace(/\/+$/, ''),
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
