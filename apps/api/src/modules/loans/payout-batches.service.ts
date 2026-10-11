import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { disbursements, loans, newId, payoutBatches, withTenant, type Db, type Tx } from '@lendgrid/db';
import { money, parse, toDecimalString } from '@lendgrid/money';
import type {
  PayoutBatchDetailDto, PayoutBatchDto, PayoutBatchItemDto, PayoutQueueDto, PayoutResultOutcome, PayoutResultRowDto, PayoutResultsDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { CryptoService } from '../../common/crypto.service.js';
import { csvCell, csvKey, parseCsvRecords } from '../../common/csv.js';
import { DB } from '../../common/database.js';
import { PAYOUT_PROVIDER, type PayoutProvider } from '../../common/payout-provider.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { userNames, type Principal } from '../identity/index.js';
import { destAad, LoansService } from './loans.service.js';

type Currency = 'USD' | 'ZWG';
type Batch = typeof payoutBatches.$inferSelect;
const fmt = (minor: bigint, currency: string) => toDecimalString(money(minor, currency));
const notFound = () => new AppError(404, 'NOT_FOUND', 'Payout batch not found');

/** What EcoPay results rows say, mapped to what we do. Anything else (pending, queued…) leaves the payout `sent`. */
const SUCCESS = /^(success(ful)?|succeeded|completed?|paid|processed|approved|ok|done)$/i;
const FAILURE = /(fail|reject|declin|invalid|error|cancel|revers|insufficient|unregistered|not\s*found)/i;

/** EcoPay results columns, found by name (exports vary): reference, status, transaction id, amount, reason. */
function findColumns(headers: string[]) {
  const keys = headers.map(csvKey);
  const pick = (re: RegExp, except: number[] = []) => keys.findIndex((k, i) => re.test(k) && !except.includes(i));
  const reference = pick(/^(reference|ref|client_?ref(erence)?|your_?ref(erence)?|customer_?ref(erence)?|batch_?reference|narration)$/);
  const status = pick(/(^|_)(status|result|outcome)($|_)/);
  const txn = pick(/(transaction|txn|receipt|ecocash)_?(id|ref(erence)?|no|number)$|^transaction$/, [reference]);
  const amount = pick(/(^|_)amount($|_)/);
  const reason = pick(/(reason|description|message|remarks?|comment|narrative)/, [reference, status]);
  return { reference, status, txn, amount, reason };
}

/**
 * EcoCash wallet payouts by EcoPay batch file (PAYOUT_PROVIDER=ecopay_batch). EcoCash publishes no B2C payout API, so:
 * 1. `create` takes every approved, unbatched wallet payout in one currency and marks each `sent` in the same
 *    transaction (from then on money may move: it is never batched, cancelled or sent again, CLAUDE.md rule 6);
 * 2. `file` builds the EcoPay upload CSV (wallet numbers decrypted for it: logged as PII access);
 * 3. `importResults` reads EcoPay's results report: success confirms the payout (ledger entry + loan ACTIVE via
 *    LoansService), failure marks it failed so the loan can be paid out again; anything else stays `sent`.
 * The reference in the file and results is the loan number (one live disbursement per loan, so unique in a batch).
 */
@Injectable()
export class PayoutBatchesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PAYOUT_PROVIDER) private readonly payouts: PayoutProvider,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly loans: LoansService,
  ) {}

  async queue(p: Principal): Promise<PayoutQueueDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const waiting = await tx
        .select({ currency: disbursements.currency, count: sql<number>`count(*)::int`, total: sql<string>`coalesce(sum(${disbursements.amountMinor}), 0)::text` })
        .from(disbursements)
        .where(and(eq(disbursements.channel, 'ecocash'), eq(disbursements.status, 'approved'), isNull(disbursements.batchId)))
        .groupBy(disbursements.currency)
        .orderBy(asc(disbursements.currency));
      const batches = await tx.select().from(payoutBatches).where(sql`${payoutBatches.itemCount} > 0`).orderBy(desc(payoutBatches.createdAt)).limit(50);
      return {
        mode: this.payouts.mode, provider: this.payouts.name,
        waiting: waiting.map((w) => ({ currency: w.currency as Currency, count: w.count, total: fmt(BigInt(w.total), w.currency) })),
        batches: await this.dtos(tx, batches),
      };
    });
  }

  async create(p: Principal, currency: Currency, meta: RequestMeta): Promise<PayoutBatchDetailDto> {
    if (this.payouts.mode !== 'batch') {
      throw new AppError(409, 'INVALID_STATE', 'Wallet payouts are not in batch mode', 'Set PAYOUT_PROVIDER=ecopay_batch to pay EcoCash wallets through EcoPay batch files.');
    }
    const id = newId();
    await withTenant(this.db, p.tenantId, async (tx) => {
      const items = await tx.select().from(disbursements)
        .where(and(eq(disbursements.channel, 'ecocash'), eq(disbursements.status, 'approved'), isNull(disbursements.batchId), eq(disbursements.currency, currency)))
        .orderBy(asc(disbursements.approvedAt))
        .for('update');
      if (items.length === 0) throw new AppError(409, 'INVALID_STATE', `No approved ${currency} EcoCash payouts are waiting`);
      const total = items.reduce((s, d) => s + d.amountMinor, 0n);
      await tx.insert(payoutBatches).values({ id, tenantId: p.tenantId, channel: 'ecocash', currency, itemCount: items.length, totalMinor: total, createdBy: p.userId });
      const now = new Date();
      await tx.update(disbursements)
        .set({ status: 'sent', batchId: id, sentAt: now, attempts: sql`${disbursements.attempts} + 1` })
        .where(inArray(disbursements.id, items.map((d) => d.id)));
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payout_batch.create', entityType: 'payout_batch', entityId: id,
        after: { currency, items: items.length, total: fmt(total, currency), disbursement_ids: items.map((d) => d.id) }, meta,
      });
    });
    return this.detail(p, id);
  }

  async detail(p: Principal, id: string): Promise<PayoutBatchDetailDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const batch = await this.load(tx, id);
      const [dto] = await this.dtos(tx, [batch]);
      return { ...dto!, items: await this.items(tx, id) };
    });
  }

  /** The EcoPay upload file. Wallet numbers are decrypted only here; each download is logged as PII access. */
  async file(p: Principal, id: string, meta: RequestMeta): Promise<{ filename: string; csv: string }> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const batch = await this.load(tx, id);
      const rows = await tx.select({ d: disbursements, loanNumber: loans.loanNumber }).from(disbursements)
        .innerJoin(loans, and(eq(loans.id, disbursements.loanId), eq(loans.tenantId, disbursements.tenantId)))
        .where(eq(disbursements.batchId, id))
        .orderBy(asc(loans.loanNumber));
      const lines = [['Reference', 'Mobile Number', 'Amount', 'Currency', 'Narration']];
      for (const { d, loanNumber } of rows) {
        const wallet = this.crypto.decrypt(d.destinationEnc!, destAad(p.tenantId, d.id)).toString('utf8').replace(/^\+/, '');
        lines.push([loanNumber, wallet, fmt(d.amountMinor, d.currency), d.currency, `Loan ${loanNumber}`]);
      }
      await this.audit.logPiiAccess(tx, { tenantId: p.tenantId, actorId: p.userId, entityType: 'payout_batch', entityId: id, fields: ['wallet_number'], meta });
      if (!batch.downloadedAt) await tx.update(payoutBatches).set({ downloadedAt: new Date() }).where(eq(payoutBatches.id, id));
      const csv = `${lines.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
      return { filename: `ecopay-${batch.currency}-${batch.createdAt.toISOString().slice(0, 10)}-${id.slice(-6)}.csv`, csv };
    });
  }

  /** EcoPay's results report for this batch. Dry run (default) reports what would happen and changes nothing. */
  async importResults(p: Principal, id: string, csvText: string, dryRun: boolean, meta: RequestMeta): Promise<PayoutResultsDto> {
    const records = parseCsvRecords(csvText);
    if (records.length < 2) throw new AppError(422, 'VALIDATION_FAILED', 'The file has no rows', "Upload EcoPay's results report for this batch, with its header row.");
    const headers = records[0]!.fields;
    const col = findColumns(headers);
    if (col.reference < 0 || col.status < 0) {
      throw new AppError(422, 'VALIDATION_FAILED', 'Cannot find the reference and status columns',
        `Columns found: ${headers.map((h) => h.trim()).filter(Boolean).join(', ').slice(0, 200)}. Expected a "Reference" and a "Status" column.`);
    }

    const plan = await withTenant(this.db, p.tenantId, async (tx) => {
      const batch = await this.load(tx, id);
      const items = await this.items(tx, id);
      const byRef = new Map(items.map((i) => [i.reference.toUpperCase(), i]));
      const seen = new Set<string>();
      const rows: (PayoutResultRowDto & { disbursementId: string | null })[] = [];
      for (const r of records.slice(1)) {
        const cell = (i: number) => (i >= 0 ? (r.fields[i] ?? '').trim() : '');
        const reference = cell(col.reference);
        const status = cell(col.status);
        const base = { line: r.line, reference, loan_number: null, amount: null, provider_ref: null, reason: null, disbursementId: null };
        const item = byRef.get(reference.toUpperCase());
        if (!item) { rows.push({ ...base, outcome: 'rejected', reason: 'Not a payout in this batch' }); continue; }
        const known = { ...base, loan_number: item.loan_number, amount: item.amount, disbursementId: item.disbursement_id };
        if (seen.has(item.disbursement_id)) { rows.push({ ...known, outcome: 'rejected', reason: 'This payout appears twice in the file' }); continue; }
        const amountText = cell(col.amount).replace(/[^\d.]/g, '');
        if (amountText) {
          let same = false;
          try {
            same = parse(amountText, batch.currency).amountMinor === parse(item.amount, batch.currency).amountMinor;
          } catch {
            same = false;
          }
          if (!same) { rows.push({ ...known, outcome: 'rejected', reason: `Amount ${cell(col.amount)} does not match ${item.amount}` }); continue; }
        }
        // Counted only once the row is otherwise valid, so a refused row never blocks a correct one below it.
        seen.add(item.disbursement_id);
        const providerRef = (cell(col.txn) || `ECOPAY-${id.slice(-8)}-${item.reference}`).slice(0, 100);
        const outcome: PayoutResultOutcome = SUCCESS.test(status) ? 'confirm' : FAILURE.test(status) ? 'fail' : 'unresolved';
        const reason = outcome === 'fail' ? (cell(col.reason) || status).slice(0, 200) : outcome === 'unresolved' ? `EcoPay status "${status || 'blank'}": still waiting` : null;
        if (item.status === 'confirmed' || item.status === 'failed') {
          const agrees = (item.status === 'confirmed' && outcome === 'confirm') || (item.status === 'failed' && outcome === 'fail');
          rows.push({ ...known, provider_ref: providerRef, outcome: agrees || outcome === 'unresolved' ? 'already_done' : 'rejected',
            reason: agrees || outcome === 'unresolved' ? `Already ${item.status}` : `Already ${item.status}; the file says ${status}. Check with EcoCash before doing anything.` });
          continue;
        }
        rows.push({ ...known, provider_ref: outcome === 'confirm' ? providerRef : null, outcome, reason });
      }
      const mentioned = new Set(rows.map((r) => r.disbursementId).filter(Boolean));
      const missing = items.filter((i) => i.status === 'sent' && !mentioned.has(i.disbursement_id)).map((i) => i.reference);
      return { rows, missing };
    });

    if (!dryRun) {
      for (const row of plan.rows) {
        if (row.outcome === 'confirm') {
          try {
            await this.loans.confirmBatchedPayout(p, row.disbursementId!, row.provider_ref!, meta);
          } catch (err) {
            // e.g. the loan's terms changed: leave it `sent` and say why (docs/runbooks/payouts.md, stuck payouts).
            row.outcome = 'rejected';
            row.reason = `Paid by EcoPay but not recorded: ${err instanceof AppError ? err.message : 'unexpected error'}. Escalate; do not pay again.`;
          }
        } else if (row.outcome === 'fail') {
          await withTenant(this.db, p.tenantId, async (tx) => {
            const updated = await tx.update(disbursements).set({ status: 'failed', lastError: `EcoPay: ${row.reason ?? 'failed'}`.slice(0, 300) })
              .where(and(eq(disbursements.id, row.disbursementId!), eq(disbursements.status, 'sent'))).returning({ id: disbursements.id });
            if (updated.length) {
              await this.audit.record(tx, {
                tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'disbursement.failed', entityType: 'disbursement', entityId: row.disbursementId!,
                after: { provider: 'ecopay_batch', batch_id: id, error: row.reason }, meta,
              });
            }
          });
        }
      }
      await withTenant(this.db, p.tenantId, async (tx) => {
        const [open] = await tx.select({ n: sql<number>`count(*)::int` }).from(disbursements).where(and(eq(disbursements.batchId, id), eq(disbursements.status, 'sent')));
        const now = new Date();
        await tx.update(payoutBatches)
          .set({ resultsImportedAt: now, ...(open!.n === 0 ? { status: 'closed' as const, closedAt: now } : {}) })
          .where(and(eq(payoutBatches.id, id), eq(payoutBatches.status, 'open')));
        await this.audit.record(tx, {
          tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payout_batch.results_imported', entityType: 'payout_batch', entityId: id,
          after: { summary: summarize(plan.rows), still_waiting: open!.n }, meta,
        });
      });
    }

    const batch = await withTenant(this.db, p.tenantId, async (tx) => (await this.dtos(tx, [await this.load(tx, id)]))[0]!);
    return {
      dry_run: dryRun, batch,
      rows: plan.rows.map(({ disbursementId: _drop, ...r }) => r),
      summary: summarize(plan.rows), missing: plan.missing,
    };
  }

  private async load(tx: Tx, id: string): Promise<Batch> {
    const [b] = await tx.select().from(payoutBatches).where(eq(payoutBatches.id, id));
    if (!b) throw notFound();
    return b;
  }

  private async items(tx: Tx, batchId: string): Promise<PayoutBatchItemDto[]> {
    const rows = await tx.select({ d: disbursements, loanNumber: loans.loanNumber }).from(disbursements)
      .innerJoin(loans, and(eq(loans.id, disbursements.loanId), eq(loans.tenantId, disbursements.tenantId)))
      .where(eq(disbursements.batchId, batchId))
      .orderBy(asc(loans.loanNumber));
    return rows.map(({ d, loanNumber }) => ({
      disbursement_id: d.id, loan_id: d.loanId, loan_number: loanNumber, reference: loanNumber, amount: fmt(d.amountMinor, d.currency),
      wallet: d.destinationMasked, status: d.status, provider_ref: d.providerRef, last_error: d.lastError,
    }));
  }

  private async dtos(tx: Tx, batches: Batch[]): Promise<PayoutBatchDto[]> {
    if (!batches.length) return [];
    const ids = batches.map((b) => b.id);
    const counts = await tx.select({ batchId: disbursements.batchId, status: disbursements.status, n: sql<number>`count(*)::int` })
      .from(disbursements).where(inArray(disbursements.batchId, ids)).groupBy(disbursements.batchId, disbursements.status);
    const names = await userNames(tx, batches.map((b) => b.createdBy));
    return batches.map((b) => {
      const c = (s: string) => counts.filter((r) => r.batchId === b.id && r.status === s).reduce((t, r) => t + r.n, 0);
      return {
        id: b.id, channel: 'ecocash', currency: b.currency as Currency, item_count: b.itemCount, total: fmt(b.totalMinor, b.currency), status: b.status,
        created_by: { id: b.createdBy, name: names.get(b.createdBy) ?? null }, created_at: b.createdAt.toISOString(),
        downloaded_at: b.downloadedAt?.toISOString() ?? null, results_imported_at: b.resultsImportedAt?.toISOString() ?? null, closed_at: b.closedAt?.toISOString() ?? null,
        counts: { sent: c('sent') + c('unknown'), confirmed: c('confirmed'), failed: c('failed') },
      };
    });
  }
}

function summarize(rows: { outcome: PayoutResultOutcome }[]): Record<PayoutResultOutcome, number> {
  const s: Record<PayoutResultOutcome, number> = { confirm: 0, fail: 0, unresolved: 0, rejected: 0, already_done: 0 };
  for (const r of rows) s[r.outcome]++;
  return s;
}
