import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

const VERSION = 1;

/**
 * Field-level encryption (AES-256-GCM) for secrets stored in the database, e.g. TOTP seeds.
 * The AAD binds a ciphertext to its tenant, purpose and row, so a value copied to another row
 * or tenant fails to decrypt. Layout: version(1) | iv(12) | tag(16) | ciphertext.
 * TODO(M1 hardening): per-tenant data keys wrapped by KMS (docs/03-ARCHITECTURE.md §8).
 */
export class CryptoService {
  private readonly key: Buffer;

  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('Encryption key must be 32 bytes');
  }

  encrypt(plaintext: Uint8Array, aad: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), ct]);
  }

  /**
   * Blind index: HMAC-SHA256 of a normalised value under a per-tenant key, so equal values can be found
   * without decrypting, and the same ID number in two tenants gives unrelated indexes.
   * The key is an HKDF subkey of the data key (info `lendgrid:bidx:v1`), never the encryption key itself.
   */
  blindIndex(tenantId: string, purpose: 'national_id' | 'phone' | 'otp' | 'paylink', value: string): Buffer {
    return createHmac('sha256', this.tenantSubkey(tenantId, 'lendgrid:bidx:v1')).update(`${purpose}\0${value}`).digest();
  }

  /** Constant-time comparison for MACs and hashes. */
  static equal(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** HMAC for short-lived signed tokens (local upload/download URLs). */
  sign(purpose: string, payload: string): string {
    return createHmac('sha256', this.tenantSubkey('platform', `lendgrid:token:v1:${purpose}`)).update(payload).digest('base64url');
  }

  private tenantSubkey(salt: string, info: string): Buffer {
    const cached = this.subkeys.get(`${salt}|${info}`);
    if (cached) return cached;
    const key = Buffer.from(hkdfSync('sha256', this.key, salt, info, 32));
    this.subkeys.set(`${salt}|${info}`, key);
    return key;
  }

  private readonly subkeys = new Map<string, Buffer>();

  decrypt(payload: Uint8Array, aad: string): Buffer {
    const buf = Buffer.from(payload);
    if (buf[0] !== VERSION) throw new Error('Unsupported ciphertext version');
    // Pin the tag length: without it Node accepts a truncated tag (4+ bytes) from a cut-short payload, which makes
    // forgery far cheaper. A 16-byte tag is all encrypt() ever writes.
    const decipher = createDecipheriv('aes-256-gcm', this.key, buf.subarray(1, 13), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(buf.subarray(13, 29));
    return Buffer.concat([decipher.update(buf.subarray(29)), decipher.final()]);
  }
}
