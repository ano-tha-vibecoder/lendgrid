import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  JWT_SECRET: 'x'.repeat(32),
  DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
};

const production = {
  ...base,
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://lendgrid_app:secret@db:5432/lendgrid',
  REDIS_URL: 'redis://redis:6379',
  WEB_ORIGIN: 'https://app.lendgrid.co.zw',
  FILE_STORAGE: 's3',
  S3_BUCKET: 'lendgrid-files',
  CLAMAV_HOST: 'clamav',
  PUBLIC_API_URL: 'https://api.lendgrid.co.zw',
};

describe('loadConfig', () => {
  it('accepts a complete production config, secure cookies and JSON logs', () => {
    const config = loadConfig(production);
    expect(config.cookieSecure).toBe(true);
    expect(config.logFormat).toBe('json');
    expect(config.TRUST_PROXY).toBe(1);
    expect(config.payPageUrl).toBe('https://app.lendgrid.co.zw');
  });

  it.each([
    ['an in-process database', { DATABASE_URL: 'pglite://memory' }, /pglite/],
    ['no Redis', { REDIS_URL: undefined }, /REDIS_URL/],
    ['a plain-http origin', { WEB_ORIGIN: 'https://app.lendgrid.co.zw,http://evil.example' }, /https/],
    ['local-disk file storage', { FILE_STORAGE: 'local' }, /FILE_STORAGE/],
    ['no virus scanner', { CLAMAV_HOST: undefined }, /CLAMAV_HOST/],
    ['the console SMS sender (it logs OTP codes)', { SMS_PROVIDER: 'console' }, /SMS_PROVIDER/],
    ['a plain-http API address for payment notifications', { PUBLIC_API_URL: 'http://api.lendgrid.co.zw' }, /PUBLIC_API_URL/],
  ])('refuses production with %s', (_, override, message) => {
    expect(() => loadConfig({ ...production, ...override })).toThrow(message);
  });

  it('defaults to pretty logs and insecure cookies in development', () => {
    const config = loadConfig({ ...base, DATABASE_URL: 'pglite://memory' });
    expect(config).toMatchObject({ cookieSecure: false, logFormat: 'pretty' });
  });
});
