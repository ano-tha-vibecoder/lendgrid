import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CryptoService } from './crypto.service.js';

const crypto = new CryptoService(randomBytes(32).toString('base64'));
const AAD = 'tenant-a|borrowers.national_id|row-1';

describe('CryptoService encrypt/decrypt', () => {
  it('round-trips under the same AAD', () => {
    const ct = crypto.encrypt(Buffer.from('63-123456A78'), AAD);
    expect(crypto.decrypt(ct, AAD).toString()).toBe('63-123456A78');
  });

  it('refuses a ciphertext moved to another row or tenant', () => {
    const ct = crypto.encrypt(Buffer.from('secret'), AAD);
    expect(() => crypto.decrypt(ct, 'tenant-b|borrowers.national_id|row-1')).toThrow();
  });

  it('refuses a truncated auth tag instead of checking fewer bytes (Semgrep gcm-no-tag-length)', () => {
    const ct = crypto.encrypt(Buffer.from('secret'), AAD);
    // version(1) | iv(12) | first 4 tag bytes: GCM would otherwise verify a 4-byte tag.
    expect(() => crypto.decrypt(ct.subarray(0, 17), AAD)).toThrow(/tag length/i);
  });
});
