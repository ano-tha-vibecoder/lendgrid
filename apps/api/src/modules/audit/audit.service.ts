import { Injectable } from '@nestjs/common';
import { auditLog, type Tx } from '@lendgrid/db';

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface AuditEntry {
  tenantId: string;
  actorType: 'user' | 'system' | 'api_client' | 'platform_admin';
  actorId: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  /** Never put PII (emails, ID numbers, phone numbers) in before/after. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  meta?: RequestMeta;
}

@Injectable()
export class AuditService {
  /**
   * Records that a user saw unmasked personal data (CLAUDE.md rule 7). Names the fields, never their values.
   * Call it in the same transaction as the read so the record exists whenever the data was served.
   */
  async logPiiAccess(
    tx: Tx,
    entry: { tenantId: string; actorId: string; entityType: string; entityId: string; fields: string[]; meta?: RequestMeta },
  ): Promise<void> {
    await this.record(tx, {
      tenantId: entry.tenantId, actorType: 'user', actorId: entry.actorId, action: 'pii.read', entityType: entry.entityType,
      entityId: entry.entityId, after: { fields: entry.fields }, ...(entry.meta ? { meta: entry.meta } : {}),
    });
  }

  /** Writes in the caller's transaction so the audit row commits or rolls back with the change it records. */
  async record(tx: Tx, entry: AuditEntry): Promise<void> {
    await tx.insert(auditLog).values({
      tenantId: entry.tenantId,
      actorType: entry.actorType,
      actorId: entry.actorId,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      before: entry.before ?? null,
      after: entry.after ?? null,
      ip: entry.meta?.ip ?? null,
      userAgent: entry.meta?.userAgent?.slice(0, 512) ?? null,
    });
  }
}
