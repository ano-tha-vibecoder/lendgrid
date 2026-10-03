import { z } from 'zod';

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
});

export type AppConfig = z.infer<typeof Env> & { cookieSecure: boolean; logFormat: 'json' | 'pretty' };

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
    ].filter(Boolean);
    if (problems.length) throw new Error(`Invalid configuration:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  }
  return { ...config, cookieSecure: production, logFormat: config.LOG_FORMAT ?? (production ? 'json' : 'pretty') };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
