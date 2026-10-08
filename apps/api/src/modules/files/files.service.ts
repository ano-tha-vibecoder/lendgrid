import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { files, newId, withTenant, type Db, type Tx } from '@lendgrid/db';
import type { FileDto, FileUrlResponse, PresignRequest, PresignResponse } from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { DB } from '../../common/database.js';
import { OBJECT_STORAGE, type ObjectStorage } from '../../common/storage.js';
import { sniffMatches, VIRUS_SCANNER, type VirusScanner } from '../../common/virus-scan.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import type { Principal } from '../identity/index.js';

const UPLOAD_TTL_S = 300;
const DOWNLOAD_TTL_S = 300;

type Row = typeof files.$inferSelect;

export function fileDto(r: Row): FileDto {
  return {
    id: r.id, owner_type: r.ownerType, owner_id: r.ownerId, kind: r.kind, mime: r.mime, size_bytes: r.sizeBytes, status: r.status,
    scan_status: r.scanStatus, reject_reason: r.rejectReason, created_at: r.createdAt.toISOString(), uploaded_at: r.uploadedAt?.toISOString() ?? null,
  };
}

/** A file can be served or used as evidence once it is uploaded and not flagged by the scanner. */
export const fileUsable = (r: Pick<Row, 'status' | 'scanStatus'>) => r.status === 'uploaded' && (r.scanStatus === 'clean' || r.scanStatus === 'not_scanned');

/**
 * Uploads (docs/07-API-SPEC.md §2.3): presign → client PUTs bytes straight to storage → complete, where the
 * server re-checks size, SHA-256 and magic bytes and runs the virus scan before the file can be used.
 */
@Injectable()
export class FilesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
    @Inject(VIRUS_SCANNER) private readonly scanner: VirusScanner,
    private readonly audit: AuditService,
  ) {}

  async presign(p: Principal, body: PresignRequest, meta: RequestMeta): Promise<PresignResponse> {
    const id = newId();
    // Tenant-prefixed keys; the original filename never reaches storage.
    const key = `${p.tenantId}/${body.owner_type}/${body.owner_id}/${id}`;
    await withTenant(this.db, p.tenantId, async (tx) => {
      await this.assertOwner(tx, body.owner_type, body.owner_id);
      await tx.insert(files).values({
        id, tenantId: p.tenantId, ownerType: body.owner_type, ownerId: body.owner_id, kind: body.kind, storageKey: key, mime: body.mime,
        sizeBytes: body.size, sha256: Buffer.from(body.sha256, 'hex'), gpsLat: body.gps ? String(body.gps.lat) : null,
        gpsLng: body.gps ? String(body.gps.lng) : null, capturedAt: body.captured_at ? new Date(body.captured_at) : null, createdBy: p.userId,
      });
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'file.presign', entityType: 'file', entityId: id,
        after: { owner_type: body.owner_type, owner_id: body.owner_id, kind: body.kind, mime: body.mime, size: body.size }, meta,
      });
    });
    const { url, headers } = await this.storage.presignPut(key, { mime: body.mime, size: body.size, sha256Hex: body.sha256 }, UPLOAD_TTL_S);
    return { file_id: id, upload_url: url, headers, expires_at: new Date(Date.now() + UPLOAD_TTL_S * 1000).toISOString() };
  }

  /** Verifies the uploaded object and scans it. Idempotent once the file is uploaded or rejected. */
  async complete(p: Principal, id: string, meta: RequestMeta): Promise<FileDto> {
    const row = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id));
    if (row.status !== 'pending_upload') return fileDto(row);

    const size = await this.storage.size(row.storageKey);
    if (size === null) {
      const expired = Date.now() - row.createdAt.getTime() > UPLOAD_TTL_S * 1000;
      throw new AppError(409, expired ? 'UPLOAD_EXPIRED' : 'FILE_NOT_READY', expired ? 'Upload window has closed' : 'The upload has not arrived yet', expired ? 'Request a new upload URL.' : 'Finish the upload, then try again.');
    }
    const data = await this.storage.read(row.storageKey);
    let reject: string | null = null;
    if (size !== row.sizeBytes || data.length !== row.sizeBytes) reject = 'size_mismatch';
    else if (!createHash('sha256').update(data).digest().equals(Buffer.from(row.sha256))) reject = 'checksum_mismatch';
    else if (!sniffMatches(row.mime, data.subarray(0, 16))) reject = 'content_type_mismatch';
    const scan = reject ? 'error' : await this.scanner.scan(data);
    if (!reject && scan === 'infected') reject = 'infected';

    const [updated] = await withTenant(this.db, p.tenantId, async (tx) => {
      const out = await tx
        .update(files)
        .set({ status: reject ? 'rejected' : 'uploaded', scanStatus: reject && reject !== 'infected' ? 'error' : scan, rejectReason: reject, uploadedAt: new Date() })
        .where(and(eq(files.id, id), eq(files.status, 'pending_upload')))
        .returning();
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: reject ? 'file.reject' : 'file.upload', entityType: 'file', entityId: id,
        after: { scan_status: scan, ...(reject ? { reason: reject } : {}) }, meta,
      });
      return out;
    });
    return fileDto(updated ?? (await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id))));
  }

  async get(p: Principal, id: string): Promise<FileDto> {
    return fileDto(await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id)));
  }

  /** Short-lived download link. Every issue is audit-logged: these are ID photos and statements. */
  async url(p: Principal, id: string, meta: RequestMeta): Promise<FileUrlResponse> {
    const row = await withTenant(this.db, p.tenantId, async (tx) => {
      const r = await this.load(tx, id);
      if (!fileUsable(r)) throw new AppError(409, r.status === 'rejected' ? 'FILE_REJECTED' : 'FILE_NOT_READY', r.status === 'rejected' ? 'This file was rejected' : 'This file is not available yet');
      await this.audit.logPiiAccess(tx, { tenantId: p.tenantId, actorId: p.userId, entityType: 'file', entityId: r.id, fields: [r.kind], meta });
      return r;
    });
    return { url: await this.storage.presignGet(row.storageKey, DOWNLOAD_TTL_S), expires_at: new Date(Date.now() + DOWNLOAD_TTL_S * 1000).toISOString() };
  }

  /** Short-lived link to a usable file of this owner, for the module that owns it (which records the access). */
  async linkFor(tenantId: string, fileId: string, owner: { type: Row['ownerType']; id: string }): Promise<FileUrlResponse> {
    const row = await withTenant(this.db, tenantId, async (tx) => (await tx.select().from(files).where(eq(files.id, fileId)))[0]);
    if (!row || row.ownerType !== owner.type || row.ownerId !== owner.id) throw new AppError(404, 'NOT_FOUND', 'File not found');
    if (!fileUsable(row)) throw new AppError(409, 'FILE_NOT_READY', 'This file is not available');
    return { url: await this.storage.presignGet(row.storageKey, DOWNLOAD_TTL_S), expires_at: new Date(Date.now() + DOWNLOAD_TTL_S * 1000).toISOString() };
  }

  /** Inside a caller's transaction: the file exists, belongs to this owner and is usable (e.g. consent evidence). */
  async assertUsableFor(tx: Tx, fileId: string, ownerType: Row['ownerType'], ownerId: string): Promise<void> {
    const [r] = await tx.select().from(files).where(eq(files.id, fileId));
    if (!r || r.ownerType !== ownerType || r.ownerId !== ownerId) {
      throw new AppError(422, 'VALIDATION_FAILED', 'Evidence file not found for this borrower');
    }
    if (!fileUsable(r)) throw new AppError(409, 'FILE_NOT_READY', 'The evidence file has not finished uploading');
  }

  /**
   * The bytes of a usable file of this owner and kind, for the module that owns it (e.g. statements). Re-checks the
   * SHA-256 recorded at upload, so what is analysed is exactly what was scanned.
   */
  async readUsable(tenantId: string, fileId: string, owner: { type: Row['ownerType']; id: string; kind: string; mime: string }): Promise<Buffer> {
    const row = await withTenant(this.db, tenantId, async (tx) => {
      const [r] = await tx.select().from(files).where(eq(files.id, fileId));
      return r;
    });
    if (!row || row.ownerType !== owner.type || row.ownerId !== owner.id) throw new AppError(422, 'VALIDATION_FAILED', 'File not found for this borrower');
    if (row.kind !== owner.kind || row.mime !== owner.mime) throw new AppError(422, 'VALIDATION_FAILED', `Expected a ${owner.kind} file (${owner.mime})`);
    if (!fileUsable(row)) throw new AppError(409, 'FILE_NOT_READY', 'The file has not finished uploading or failed its checks');
    const data = await this.storage.read(row.storageKey);
    if (!createHash('sha256').update(data).digest().equals(Buffer.from(row.sha256))) throw new AppError(409, 'FILE_CHANGED', 'The stored file no longer matches its upload checksum');
    return data;
  }

  /**
   * Stores a document the platform generated (e.g. a loan contract) as a usable file of its owner, inside the
   * caller's transaction. Scanned like an upload, for consistency.
   */
  async storeGenerated(tx: Tx, p: Principal, spec: { ownerType: Row['ownerType']; ownerId: string; kind: Row['kind']; mime: Row['mime']; data: Buffer }): Promise<string> {
    await this.assertOwner(tx, spec.ownerType, spec.ownerId);
    const id = newId();
    const key = `${p.tenantId}/${spec.ownerType}/${spec.ownerId}/${id}`;
    await this.storage.write(key, spec.data, spec.mime);
    const scan = await this.scanner.scan(spec.data);
    await tx.insert(files).values({
      id, tenantId: p.tenantId, ownerType: spec.ownerType, ownerId: spec.ownerId, kind: spec.kind, storageKey: key, mime: spec.mime,
      sizeBytes: spec.data.length, sha256: createHash('sha256').update(spec.data).digest(), createdBy: p.userId,
      status: scan === 'infected' ? ('rejected' as const) : ('uploaded' as const), scanStatus: scan, uploadedAt: new Date(),
    });
    return id;
  }

  async listFor(tx: Tx, ownerType: Row['ownerType'], ownerId: string): Promise<Row[]> {
    return tx.select().from(files).where(and(eq(files.ownerType, ownerType), eq(files.ownerId, ownerId)));
  }

  /**
   * Owning modules register an existence check for their owner type (e.g. borrowers on init), so this module
   * never reads their tables (CLAUDE.md rule 5).
   */
  registerOwner(ownerType: Row['ownerType'], exists: (tx: Tx, id: string) => Promise<boolean>): void {
    this.owners.set(ownerType, exists);
  }

  private readonly owners = new Map<string, (tx: Tx, id: string) => Promise<boolean>>();

  private async assertOwner(tx: Tx, ownerType: string, ownerId: string): Promise<void> {
    const exists = this.owners.get(ownerType);
    if (!exists || !(await exists(tx, ownerId))) throw new AppError(404, 'NOT_FOUND', 'Owner not found');
  }

  private async load(tx: Tx, id: string): Promise<Row> {
    const [r] = await tx.select().from(files).where(eq(files.id, id));
    if (!r) throw new AppError(404, 'NOT_FOUND', 'File not found');
    return r;
  }
}
