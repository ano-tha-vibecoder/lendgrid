import { describe, expect, it } from 'vitest';
import { JsonLogger, redact } from './logging.js';

describe('redact (no PII in logs)', () => {
  it.each([
    ['email', 'login failed for Officer.Moyo@harare-mfi.co.zw', '[email]'],
    ['national id with dashes', 'id 63-123456 A 78 rejected', '[national-id]'],
    ['national id compact', 'id 63123456A78', '[national-id]'],
    ['international mobile', 'sms to +263 77 123 4567', '[phone]'],
    ['local mobile', 'sms to 0771234567', '[phone]'],
    ['account number', 'acct 1234567890123', '[number]'],
    ['eSMS API key', 'sms provider rejected key esms_live_s3cr3tKeyAbC9', '[esms-key]'],
    ['Africala token in JSON', 'body {"apiToken":"notARealToken99","x":1}', '[api-token]'],
    ['Africala token in a URL', 'GET /sender/List?apiToken=fakeTokenForTests&x=1', '[api-token]'],
    // nosemgrep: generic.secrets.security.detected-jwt-token.detected-jwt-token -- fake token ({"sub":"x"}, signature "signature") testing redaction
    ['jwt', 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl', '[jwt]'],
    [
      'refresh token',
      'rt 0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c.s3cr3t_Value-x',
      '[refresh-token]',
    ],
  ])('masks %s', (_, input, mask) => {
    const out = redact(input);
    expect(out).toContain(mask);
    expect(out).not.toMatch(/Moyo|123456|4567|eyJ|s3cr3t/);
  });

  it('keeps UUIDs, timestamps and amounts that operators need', () => {
    const line = '{"tenantId":"0199a1b2-c3d4-7e5f-8a9b-123456789012","time":"2026-10-03T08:00:00.000Z","amount":"1500.00","durationMs":12.5}';
    expect(redact(line)).toBe(line);
  });
});

describe('JsonLogger', () => {
  const capture = () => {
    const lines: { line: string; level: string }[] = [];
    const logger = new JsonLogger(['log', 'warn', 'error'], (line, level) => lines.push({ line, level }));
    return { logger, lines, parsed: () => lines.map((l) => JSON.parse(l.line) as Record<string, unknown>) };
  };

  it('writes one JSON object per call with level and Nest context', () => {
    const { logger, parsed } = capture();
    logger.log('started', 'Bootstrap');
    expect(parsed()[0]).toMatchObject({ level: 'log', context: 'Bootstrap', msg: 'started' });
  });

  it('spreads structured entries and redacts every field', () => {
    const { logger, parsed } = capture();
    logger.log({ msg: 'request', route: '/v1/auth/login', note: 'officer@harare.demo' }, 'HTTP');
    const [entry] = parsed();
    expect(entry).toMatchObject({ msg: 'request', route: '/v1/auth/login', note: '[email]', context: 'HTTP' });
  });

  it('keeps the stack argument of error() and redacts it', () => {
    const { logger, parsed, lines } = capture();
    logger.error('Unhandled PostgresError', '    at query (0771234567)', 'ProblemFilter');
    expect(lines[0]!.level).toBe('error');
    expect(parsed()[0]).toMatchObject({ msg: 'Unhandled PostgresError', stack: '    at query ([phone])', context: 'ProblemFilter' });
  });

  it('drops disabled levels', () => {
    const { logger, lines } = capture();
    logger.debug('noise');
    expect(lines).toHaveLength(0);
  });
});
