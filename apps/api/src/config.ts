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
});

export type AppConfig = z.infer<typeof Env> & { cookieSecure: boolean };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const config = parsed.data;
  if (config.NODE_ENV === 'production' && config.DATABASE_URL.startsWith('pglite://')) {
    throw new Error('pglite:// databases are for local development only');
  }
  return { ...config, cookieSecure: config.NODE_ENV === 'production' };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
