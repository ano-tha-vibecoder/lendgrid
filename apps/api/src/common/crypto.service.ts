import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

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

  decrypt(payload: Uint8Array, aad: string): Buffer {
    const buf = Buffer.from(payload);
    if (buf[0] !== VERSION) throw new Error('Unsupported ciphertext version');
    const decipher = createDecipheriv('aes-256-gcm', this.key, buf.subarray(1, 13));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(buf.subarray(13, 29));
    return Buffer.concat([decipher.update(buf.subarray(29)), decipher.final()]);
  }
}
