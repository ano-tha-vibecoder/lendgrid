import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { CryptoService } from './crypto.service.js';

export const OBJECT_STORAGE = Symbol('OBJECT_STORAGE');

export interface PutSpec {
  mime: string;
  size: number;
  sha256Hex: string;
}

/** Private object storage. Browsers and the field app upload and download with short-lived signed URLs. */
export interface ObjectStorage {
  presignPut(key: string, spec: PutSpec, expiresInS: number): Promise<{ url: string; headers: Record<string, string> }>;
  presignGet(key: string, expiresInS: number): Promise<string>;
  /** Size in bytes, or null if the object does not exist. */
  size(key: string): Promise<number | null>;
  read(key: string): Promise<Buffer>;
  /** Server-side write, for documents the platform generates (contracts). */
  write(key: string, data: Buffer, mime: string): Promise<void>;
}

/** S3 or any S3-compatible store (MinIO locally). The SHA-256 is signed into the upload, so S3 itself refuses other bytes. */
export class S3Storage implements ObjectStorage {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    /** Signs browser-facing URLs; same as `client` unless browsers reach storage at a different address. */
    private readonly signer: S3Client = client,
  ) {}

  async presignPut(key: string, spec: PutSpec, expiresInS: number) {
    const checksum = Buffer.from(spec.sha256Hex, 'hex').toString('base64');
    const url = await getSignedUrl(
      this.signer,
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: spec.mime, ContentLength: spec.size, ChecksumSHA256: checksum }),
      { expiresIn: expiresInS, signableHeaders: new Set(['content-type', 'x-amz-checksum-sha256']) },
    );
    return { url, headers: { 'Content-Type': spec.mime, 'x-amz-checksum-sha256': checksum } };
  }

  presignGet(key: string, expiresInS: number): Promise<string> {
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: expiresInS });
  }

  async size(key: string): Promise<number | null> {
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return head.ContentLength ?? null;
    } catch (err) {
      if ((err as { name?: string }).name === 'NotFound') return null;
      throw err;
    }
  }

  async read(key: string): Promise<Buffer> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  async write(key: string, data: Buffer, mime: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: mime }));
  }
}

export interface LocalUploadToken {
  key: string;
  mime: string;
  size: number;
  sha256Hex: string;
  exp: number;
}

/**
 * Local-disk storage for development without Docker. Signed URLs point back at the API
 * (`/v1/files/blob/<token>`), which checks the HMAC, expiry, size and SHA-256 itself.
 */
export class LocalDiskStorage implements ObjectStorage {
  private readonly root: string;

  constructor(
    dir: string,
    private readonly crypto: CryptoService,
  ) {
    this.root = resolve(dir);
  }

  async presignPut(key: string, spec: PutSpec, expiresInS: number) {
    const token = this.issue('put', { key, ...spec, exp: Date.now() + expiresInS * 1000 });
    return { url: `/v1/files/blob/${token}`, headers: { 'Content-Type': spec.mime } };
  }

  async presignGet(key: string, expiresInS: number): Promise<string> {
    return `/v1/files/blob/${this.issue('get', { key, mime: '', size: 0, sha256Hex: '', exp: Date.now() + expiresInS * 1000 })}`;
  }

  async size(key: string): Promise<number | null> {
    try {
      return (await stat(this.path(key))).size;
    } catch {
      return null;
    }
  }

  read(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }

  async write(key: string, data: Buffer, _mime?: string): Promise<void> {
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.partial`, data);
    await rename(`${path}.partial`, path);
  }

  /** Returns the token's claims if the signature is valid and it has not expired, else null. */
  verify(token: string, op: 'put' | 'get'): LocalUploadToken | null {
    const [body, sig] = token.split('.');
    if (!body || !sig || this.crypto.sign(`local-${op}`, body) !== sig) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as LocalUploadToken;
      return claims.exp > Date.now() ? claims : null;
    } catch {
      return null;
    }
  }

  private issue(op: 'put' | 'get', claims: LocalUploadToken): string {
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${body}.${this.crypto.sign(`local-${op}`, body)}`;
  }

  /** Keys are generated server-side, but refuse anything that would escape the root anyway. */
  private path(key: string): string {
    const p = resolve(join(this.root, key));
    if (!p.startsWith(this.root + sep)) throw new Error('Invalid storage key');
    return p;
  }
}
