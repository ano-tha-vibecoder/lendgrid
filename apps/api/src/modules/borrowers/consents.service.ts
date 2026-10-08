import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { consents, newId, withTenant, type ConsentChannel, type ConsentPurpose, type Db, type Tx } from '@lendgrid/db';
import type { ConsentCaptureRequest, ConsentDto } from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { DB } from '../../common/database.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { FilesService } from '../files/index.js';
import { userNames, type Principal } from '../identity/index.js';

type Row = typeof consents.$inferSelect;

/**
 * Consent records (CLAUDE.md rule 8). Each capture is a new row; the latest row for a purpose decides.
 * Rows are never edited except to add a revocation.
 */
@Injectable()
export class ConsentsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly files: FilesService,
  ) {}

  /** The gate scoring, bureau pulls and statement analysis must pass. Runs in the caller's transaction. */
  async hasActiveConsent(tx: Tx, borrowerId: string, purpose: ConsentPurpose): Promise<boolean> {
    const [latest] = await tx
      .select({ granted: consents.granted, revokedAt: consents.revokedAt })
      .from(consents)
      .where(and(eq(consents.borrowerId, borrowerId), eq(consents.purpose, purpose)))
      .orderBy(desc(consents.capturedAt))
      .limit(1);
    return !!latest && latest.granted && latest.revokedAt === null;
  }

  /** `clientId` (field app): re-sending the same capture is a no-op that returns the original record. */
  /** The active consent record for a purpose (latest record, granted, not revoked), or null. */
  async activeConsent(tx: Tx, borrowerId: string, purpose: ConsentPurpose): Promise<{ id: string; textVersion: string } | null> {
    const [latest] = await tx
      .select({ id: consents.id, granted: consents.granted, revokedAt: consents.revokedAt, textVersion: consents.textVersion })
      .from(consents)
      .where(and(eq(consents.borrowerId, borrowerId), eq(consents.purpose, purpose)))
      .orderBy(desc(consents.capturedAt))
      .limit(1);
    return latest && latest.granted && latest.revokedAt === null ? { id: latest.id, textVersion: latest.textVersion } : null;
  }

  /** `body.channel` may also be `legacy_import` (loan-book import only; the API request schema does not accept it). */
  async capture(tx: Tx, p: Principal, borrowerId: string, body: Omit<ConsentCaptureRequest, 'channel'> & { channel: ConsentChannel }, meta: RequestMeta, clientId?: string): Promise<string> {
    if (clientId) {
      const [existing] = await tx.select({ borrowerId: consents.borrowerId }).from(consents).where(eq(consents.id, clientId));
      if (existing?.borrowerId === borrowerId) return clientId;
      if (existing) throw new AppError(409, 'VALIDATION_FAILED', 'This id is already used by another record');
    }
    if (body.evidence_file_id) await this.files.assertUsableFor(tx, body.evidence_file_id, 'borrower', borrowerId);
    const id = clientId ?? newId();
    await tx.insert(consents).values({
      id, tenantId: p.tenantId, borrowerId, purpose: body.purpose, granted: body.granted, textVersion: body.text_version, language: body.language,
      channel: body.channel, evidenceFileId: body.evidence_file_id, capturedBy: p.userId,
    });
    await this.audit.record(tx, {
      tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: body.granted ? 'consent.grant' : 'consent.refuse', entityType: 'borrower',
      entityId: borrowerId, after: { consent_id: id, purpose: body.purpose, text_version: body.text_version, channel: body.channel }, meta,
    });
    return id;
  }

  async revoke(p: Principal, borrowerId: string, consentId: string, meta: RequestMeta): Promise<void> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const [c] = await tx.select().from(consents).where(and(eq(consents.id, consentId), eq(consents.borrowerId, borrowerId)));
      if (!c) throw new AppError(404, 'NOT_FOUND', 'Consent not found');
      if (!c.granted || c.revokedAt) throw new AppError(409, 'CONSENT_NOT_ACTIVE', 'This consent is not active');
      await tx.update(consents).set({ revokedAt: new Date(), revokedBy: p.userId }).where(eq(consents.id, consentId));
      // TODO(outbox): emit ConsentRevoked so in-flight scoring/bureau work for this borrower stops (docs/03 §5.5).
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'consent.revoke', entityType: 'borrower', entityId: borrowerId,
        after: { consent_id: consentId, purpose: c.purpose }, meta,
      });
    });
  }

  async list(tx: Tx, borrowerId: string): Promise<ConsentDto[]> {
    const rows = await tx.select().from(consents).where(eq(consents.borrowerId, borrowerId)).orderBy(desc(consents.capturedAt));
    const names = await userNames(tx, rows.map((c) => c.capturedBy));
    const latest = new Set<string>();
    return rows.map((c) => {
      const isLatest = !latest.has(c.purpose);
      latest.add(c.purpose);
      return toDto(c, names.get(c.capturedBy) ?? c.capturedBy, isLatest && c.granted && c.revokedAt === null);
    });
  }
}

function toDto(c: Row, capturedBy: string, active: boolean): ConsentDto {
  return {
    id: c.id, purpose: c.purpose, granted: c.granted, text_version: c.textVersion, language: c.language, channel: c.channel,
    evidence_file_id: c.evidenceFileId, captured_by: capturedBy, captured_at: c.capturedAt.toISOString(), revoked_at: c.revokedAt?.toISOString() ?? null, active,
  };
}
