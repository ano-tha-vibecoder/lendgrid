import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, hotp, otpauthUrl, timeStep, verifyTotp } from './totp.js';

// RFC 6238 Appendix B test vectors (SHA1 seed), truncated to 6 digits.
const RFC_SECRET = Buffer.from('12345678901234567890');

describe('totp', () => {
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('matches RFC 6238 at t=%s', (t, code) => {
    expect(hotp(RFC_SECRET, timeStep(t * 1000))).toBe(code);
  });

  it('round-trips base32 (RFC 4648 vectors)', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI').toString()).toBe('foobar');
    expect(base32Decode('mzxw 6ytb oi====').toString()).toBe('foobar');
  });

  it('accepts one step of clock drift and returns the matched step', () => {
    const now = 1_700_000_000_000;
    const step = timeStep(now);
    expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step), now)).toBe(step);
    expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step - 1), now)).toBe(step - 1);
    expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step + 1), now)).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step - 2), now)).toBeNull();
  });

  it('rejects replayed codes and malformed input', () => {
    const now = 1_700_000_000_000;
    const step = timeStep(now);
    const code = hotp(RFC_SECRET, step);
    expect(verifyTotp(RFC_SECRET, code, now, { lastStep: step })).toBeNull();
    expect(verifyTotp(RFC_SECRET, '12345', now)).toBeNull();
    expect(verifyTotp(RFC_SECRET, 'abcdef', now)).toBeNull();
  });

  it('builds an otpauth URL authenticator apps can scan', () => {
    const url = otpauthUrl(Buffer.from('foobar'), 'admin@harare.demo', 'LendGrid');
    expect(url).toBe(
      'otpauth://totp/LendGrid%3Aadmin%40harare.demo?secret=MZXW6YTBOI&issuer=LendGrid&algorithm=SHA1&digits=6&period=30',
    );
  });
});
