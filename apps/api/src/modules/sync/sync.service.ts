import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { syncMutations, withTenant, type Db } from '@lendgrid/db';
import {
  MutationPayloads, type MutationType, type SyncPullQuery, type SyncPullResponse, type SyncPushRequest, type SyncPushResponse, type SyncResult,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { DB } from '../../common/database.js';
import type { RequestMeta } from '../audit/index.js';
import { ApplicationsService } from '../applications/index.js';
import { BorrowersService } from '../borrowers/index.js';
import { CollectionsService } from '../collections/index.js';
import { DevicesService, type Principal } from '../identity/index.js';
import { ProductsService } from '../products/index.js';

const can = (p: Principal, permission: string) => p.permissions.includes('*') || p.permissions.includes(permission);

/** Problems that may clear up on their own: the client keeps the mutation and pushes it again later. */
const RETRYABLE = new Set(['FILE_NOT_READY', 'RATE_LIMITED', 'INTERNAL', 'SMS_UNAVAILABLE']);

interface Cursor {
  /** Last borrower change_seq delivered. */
  b: string;
  /** Fingerprint of the live product set delivered. */
  p: string;
}

const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(raw: string | undefined): Cursor {
  if (!raw) return { b: '0', p: '' };
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (typeof c.b === 'string' && /^\d{1,20}$/.test(c.b) && typeof c.p === 'string') return c;
  } catch {
    // fall through
  }
  throw new AppError(422, 'VALIDATION_FAILED', 'Invalid sync cursor', 'Pull again without a cursor.');
}

/**
 * Field-app sync (docs/03-ARCHITECTURE.md §7). Push applies mutations in order through the owning module's
 * public service; pull returns what changed since the cursor. Money operations are never accepted offline.
 */
@Injectable()
export class SyncService {
  private readonly logger = new Logger('Sync');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly devices: DevicesService,
    private readonly borrowers: BorrowersService,
    private readonly products: ProductsService,
    private readonly applications: ApplicationsService,
    private readonly collections: CollectionsService,
  ) {}

  async push(p: Principal, body: SyncPushRequest, meta: RequestMeta): Promise<SyncPushResponse> {
    await withTenant(this.db, p.tenantId, (tx) => this.devices.assertUsable(tx, p, body.device_id, true));
    const results: SyncResult[] = [];
    for (const m of body.mutations) {
      const previous = await withTenant(this.db, p.tenantId, async (tx) => {
        const [row] = await tx.select().from(syncMutations).where(eq(syncMutations.mutationId, m.mutation_id));
        return row;
      });
      if (previous) {
        if (previous.userId !== p.userId) {
          results.push({ mutation_id: m.mutation_id, status: 'rejected', error: { code: 'VALIDATION_FAILED', message: 'mutation_id already used' } });
          continue;
        }
        const r = previous.result as Omit<SyncResult, 'mutation_id' | 'status'>;
        results.push({ mutation_id: m.mutation_id, status: previous.status === 'applied' ? 'duplicate' : 'rejected', ...r });
        continue;
      }

      const outcome = await this.apply(p, m.type, m.payload, meta);
      const result: SyncResult = { mutation_id: m.mutation_id, ...outcome };
      results.push(result);
      if (result.status === 'retry') continue;
      await withTenant(this.db, p.tenantId, (tx) =>
        tx
          .insert(syncMutations)
          .values({
            tenantId: p.tenantId, mutationId: m.mutation_id, deviceId: body.device_id, userId: p.userId, batchId: body.batch_id, type: m.type.slice(0, 60),
            status: result.status === 'rejected' ? 'rejected' : 'applied', clientTs: new Date(m.client_ts),
            result: result.status === 'rejected' ? { error: result.error } : { server_ids: result.server_ids ?? {} },
          })
          // Two concurrent pushes of the same batch: the first record wins; both applied idempotently.
          .onConflictDoNothing(),
      );
    }
    await withTenant(this.db, p.tenantId, (tx) => this.devices.touch(tx, body.device_id));
    return { results };
  }

  async pull(p: Principal, q: SyncPullQuery): Promise<SyncPullResponse> {
    const cursor = decodeCursor(q.cursor);
    const { wipeRequested } = await withTenant(this.db, p.tenantId, (tx) => this.devices.assertUsable(tx, p, q.device_id, false));
    if (wipeRequested) return { changes: { products: null, borrowers: [], worklist: [] }, next_cursor: q.cursor ?? encodeCursor(cursor), has_more: false, wipe: true };

    const live = await this.products.list(p, 'active');
    const fingerprint = createHash('sha256').update(live.map((x) => x.id).sort().join(',')).digest('base64url').slice(0, 16);
    const borrowers = await this.borrowers.pullAssigned(p, BigInt(cursor.b), q.limit + 1);
    const hasMore = borrowers.length > q.limit;
    const page = borrowers.slice(0, q.limit);
    const next: Cursor = { b: page.at(-1)?.change_seq ?? cursor.b, p: fingerprint };
    const worklist = can(p, 'collection.write') ? await withTenant(this.db, p.tenantId, (tx) => this.collections.assignedTo(tx, p)) : [];
    await withTenant(this.db, p.tenantId, (tx) => this.devices.touch(tx, q.device_id));
    return { changes: { products: fingerprint === cursor.p ? null : live, borrowers: page, worklist }, next_cursor: encodeCursor(next), has_more: hasMore, wipe: false };
  }

  private async apply(p: Principal, type: string, payload: unknown, meta: RequestMeta): Promise<Omit<SyncResult, 'mutation_id'>> {
    const schema = MutationPayloads[type as MutationType];
    if (!schema) return { status: 'rejected', error: { code: 'UNSUPPORTED_MUTATION', message: `Mutation type ${type} is not supported` } };
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      return {
        status: 'rejected',
        error: { code: 'VALIDATION_FAILED', message: 'Validation failed', errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      };
    }
    try {
      const fieldMeta = { ...meta };
      switch (type as MutationType) {
        case 'borrower.create': {
          const { id, ...body } = parsed.data as { id: string } & Parameters<BorrowersService['create']>[1];
          const r = await this.borrowers.create(p, { ...body, source: 'field' }, fieldMeta, { id });
          return { status: r.replayed ? 'duplicate' : 'applied', server_ids: { borrower_id: r.borrower.id } };
        }
        case 'business.upsert': {
          const d = parsed.data as { borrower_id: string; business: Parameters<BorrowersService['setBusiness']>[2] };
          await this.borrowers.setBusiness(p, d.borrower_id, d.business, fieldMeta);
          return { status: 'applied', server_ids: { borrower_id: d.borrower_id } };
        }
        case 'farm.upsert': {
          const d = parsed.data as { borrower_id: string; farm: Parameters<BorrowersService['setFarm']>[2] };
          await this.borrowers.setFarm(p, d.borrower_id, d.farm, fieldMeta);
          return { status: 'applied', server_ids: { borrower_id: d.borrower_id } };
        }
        case 'consent.capture': {
          const d = parsed.data as { id: string; borrower_id: string; consent: Parameters<BorrowersService['captureConsent']>[2] };
          await this.borrowers.captureConsent(p, d.borrower_id, d.consent, fieldMeta, d.id);
          return { status: 'applied', server_ids: { consent_id: d.id } };
        }
        case 'application.create': {
          const { id, ...body } = parsed.data as { id: string } & Parameters<ApplicationsService['create']>[1];
          const r = await this.applications.create(p, body, fieldMeta, { id, source: 'field' });
          return { status: r.replayed ? 'duplicate' : 'applied', server_ids: { application_id: r.id } };
        }
        case 'application.submit': {
          const d = parsed.data as { application_id: string };
          const current = await this.applications.get(p, d.application_id);
          // Already submitted by an earlier push: same result, nothing to do.
          if (current.state !== 'DRAFT') return { status: 'duplicate', server_ids: { application_id: d.application_id } };
          await this.applications.submit(p, d.application_id, fieldMeta);
          return { status: 'applied', server_ids: { application_id: d.application_id } };
        }
        case 'collection_action.create': {
          if (!can(p, 'collection.write')) return { status: 'rejected', error: { code: 'PERMISSION_DENIED', message: 'You cannot log collection contacts' } };
          const d = parsed.data as { id: string; case_id: string; action: Parameters<CollectionsService['addAction']>[2] };
          await this.collections.addAction(p, d.case_id, d.action, fieldMeta, d.id);
          return { status: 'applied', server_ids: { action_id: d.id } };
        }
        case 'ptp.create': {
          if (!can(p, 'collection.write')) return { status: 'rejected', error: { code: 'PERMISSION_DENIED', message: 'You cannot record promises to pay' } };
          const d = parsed.data as { id: string; case_id: string; promise: Parameters<CollectionsService['promise']>[2] };
          await this.collections.promise(p, d.case_id, d.promise, fieldMeta, d.id);
          return { status: 'applied', server_ids: { promise_id: d.id } };
        }
      }
    } catch (err) {
      if (err instanceof AppError) {
        return {
          status: RETRYABLE.has(err.code) ? 'retry' : 'rejected',
          error: { code: err.code, message: err.detail ? `${err.title}. ${err.detail}` : err.title, ...(err.errors ? { errors: err.errors } : {}) },
        };
      }
      // Class only: driver messages can carry PII.
      this.logger.error(`Sync mutation ${type} failed: ${err instanceof Error ? err.name : 'unknown'}`);
      return { status: 'retry', error: { code: 'INTERNAL', message: 'Server error; will retry' } };
    }
  }
}

