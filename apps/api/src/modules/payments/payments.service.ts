import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import {
  newId, paymentCheckouts, paymentImports, payments, webhookEvents, withTenant, type Db, type PaymentProvider, type StoredAllocation, type Tx,
} from '@lendgrid/db';
import { money, parse, toDecimalString, type Money } from '@lendgrid/money';
import type {
  PaymentCaptureRequest, PaymentDto, PaymentImportRequest, PaymentImportResultDto, PaymentImportRowDto, PaymentStatusDto, ReconciliationDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { todayInHarare } from '../../common/business-date.js';
import { DB } from '../../common/database.js';
import { SMS_SENDER, type SmsSender } from '../../common/sms.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService } from '../borrowers/index.js';
import { userNames, type Principal } from '../identity/index.js';
import { LedgerService, type PostingLine } from '../ledger/index.js';
import { LoansService, type AppliedRepayment, type RepaymentTarget } from '../loans/index.js';

type Payment = typeof payments.$inferSelect;

/** Where money that came in sits until it is cleared against the provider's statement. */
export const COLLECTION_CLEARING: Record<PaymentProvider, string> = {
  cash: 'COLLECTION_CLEARING:CASH', bank: 'COLLECTION_CLEARING:BANK', ecocash: 'COLLECTION_CLEARING:ECOCASH', paynow: 'COLLECTION_CLEARING:PAYNOW',
};
const RECEIVABLE = { interest: 'INTEREST_RECEIVABLE', fee: 'FEE_RECEIVABLE', penalty: 'PENALTY_RECEIVABLE' } as const;

/** One incoming payment, however it arrived. */
export interface Incoming {
  tenantId: string;
  provider: PaymentProvider;
  /** Gateway or bank transaction id: the dedupe key. Null only for cash. */
  providerRef: string | null;
  source: 'gateway' | 'manual' | 'import';
  amount: Money;
  receivedAt: Date;
  receivedOn: string;
  referenceText?: string | null;
  payerMasked?: string | null;
  /** Manual capture: the caller's Idempotency-Key, namespaced per user. */
  idempotencyKey?: string | null;
  channelId?: string | null;
  checkoutId?: string | null;
  importId?: string | null;
  /** The loan the payer meant, when known (manual entry, pay-link checkout). Otherwise matched by reference. */
  loanId?: string | null;
  /** Manual entry: refuse instead of parking in suspense when the loan cannot take the payment. */
  strict?: boolean;
  capturedBy: string | null;
}

export interface Received {
  payment: Payment;
  /** False when this provider reference (or idempotency key) was already recorded: nothing new was posted. */
  created: boolean;
  /** Send after commit. */
  receipt: { borrowerId: string; text: string } | null;
}

const fmt = (minor: bigint, currency: string) => toDecimalString(money(minor, currency));
const toStored = (a: AppliedRepayment): StoredAllocation => ({
  lines: a.lines.map((l) => ({ seq: l.seq, component: l.component, amount: toDecimalString(l.amount) })),
  by_component: {
    penalty: toDecimalString(a.byComponent.penalty), fee: toDecimalString(a.byComponent.fee), interest: toDecimalString(a.byComponent.interest),
    principal: toDecimalString(a.byComponent.principal),
  },
  overpayment: toDecimalString(a.overpayment),
});
const notFound = () => new AppError(404, 'NOT_FOUND', 'Payment not found');

/**
 * Repayments (docs/03-ARCHITECTURE.md §6.3). Every payment, whatever its source, goes through `receive`: dedupe on the
 * provider reference, allocate with loan-engine through LoansService, and post one balanced REPAYMENT entry in the same
 * transaction (CLAUDE.md rules 2, 3 and 6). Money nobody can place goes to SUSPENSE until it is matched.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger('Payments');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    private readonly audit: AuditService,
    private readonly ledger: LedgerService,
    private readonly loans: LoansService,
    private readonly borrowers: BorrowersService,
  ) {}

  // ---------------------------------------------------------------------------------------------------------------
  // Receiving money

  /** Records one payment inside the caller's transaction. Safe to call twice with the same provider reference. */
  async receive(tx: Tx, inc: Incoming): Promise<Received> {
    const prior = await this.findPrior(tx, inc);
    if (prior) return { payment: prior, created: false, receipt: null };

    const id = newId();
    const target = inc.loanId ? await this.loans.repaymentTarget(tx, inc.loanId) : await this.loans.findByReference(tx, inc.referenceText);
    const problem = this.unrepayable(target, inc.amount.currency, inc.loanId ? null : inc.referenceText);
    if (problem && inc.strict) throw new AppError(409, problem.code, problem.message);
    const key = inc.providerRef ? `payment:${inc.provider}:${inc.providerRef}` : `payment:key:${inc.idempotencyKey ?? id}`;
    const clearing = { account: COLLECTION_CLEARING[inc.provider], debit: inc.amount, loanId: target && !problem ? target.id : null };

    if (!target || problem) {
      const entry = await this.ledger.post(tx, {
        tenantId: inc.tenantId, entryType: 'REPAYMENT', effectiveOn: inc.receivedOn, loanId: null, source: { type: 'payment', id },
        memo: `Unmatched ${inc.provider} receipt held in suspense`, postedBy: inc.capturedBy, idempotencyKey: key,
        lines: [{ ...clearing, loanId: null }, { account: 'SUSPENSE', credit: inc.amount, loanId: null }],
      });
      const [row] = await tx.insert(payments).values({
        ...this.columns(inc, id), status: 'unmatched', unmatchedReason: problem?.message ?? 'No loan number in the reference', journalEntryId: entry.id,
      }).returning();
      await this.audit.record(tx, {
        tenantId: inc.tenantId, actorType: inc.capturedBy ? 'user' : 'system', actorId: inc.capturedBy, action: 'payment.unmatched', entityType: 'payment', entityId: id,
        after: { provider: inc.provider, amount: toDecimalString(inc.amount), reason: row!.unmatchedReason },
      });
      return { payment: row!, created: true, receipt: null };
    }

    const applied = await this.loans.applyRepayment(tx, target.id, inc.amount, inc.receivedOn);
    const entry = await this.ledger.post(tx, {
      tenantId: inc.tenantId, entryType: 'REPAYMENT', effectiveOn: inc.receivedOn, loanId: target.id, source: { type: 'payment', id },
      memo: `${target.loanNumber} repayment (${inc.provider})`, postedBy: inc.capturedBy, idempotencyKey: key,
      lines: [clearing, ...this.allocationCredits(applied)],
    });
    const receiptNumber = await this.nextReceipt(tx, inc.receivedOn);
    const [row] = await tx.insert(payments).values({
      ...this.columns(inc, id), loanId: target.id, status: 'allocated', allocation: toStored(applied), receiptNumber, journalEntryId: entry.id,
    }).returning();
    await this.audit.record(tx, {
      tenantId: inc.tenantId, actorType: inc.capturedBy ? 'user' : 'system', actorId: inc.capturedBy, action: 'payment.allocate', entityType: 'payment', entityId: id,
      after: { loan_id: target.id, provider: inc.provider, amount: toDecimalString(inc.amount), receipt_number: receiptNumber, closed: applied.closed },
    });
    return { payment: row!, created: true, receipt: { borrowerId: target.borrowerId, text: await this.receiptText(tx, target, row!, applied) } };
  }

  /** Staff-entered cash or bank money for a named loan. Requires Idempotency-Key; refuses a loan that cannot take it. */
  async capture(p: Principal, body: PaymentCaptureRequest, idempotencyKey: string, meta: RequestMeta): Promise<PaymentDto> {
    const today = todayInHarare();
    const receivedOn = body.received_on ?? today;
    if (receivedOn > today) throw new AppError(422, 'VALIDATION_FAILED', 'The payment date is in the future');
    const key = `${p.userId}:${idempotencyKey}`;
    const result = await withTenant(this.db, p.tenantId, async (tx) => {
      const target = await this.loans.repaymentTarget(tx, body.loan_id);
      const r = await this.receive(tx, {
        tenantId: p.tenantId, provider: body.method, providerRef: body.method === 'bank' ? body.reference!.toUpperCase() : null, source: 'manual',
        amount: parse(body.amount, target.currency), receivedAt: new Date(), receivedOn, referenceText: body.reference ?? null, idempotencyKey: key,
        loanId: body.loan_id, strict: true, capturedBy: p.userId,
      });
      if (!r.created && r.payment.idempotencyKey !== key) {
        // Not a retry of this request: the same bank transaction was entered before (manually or by import).
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This bank reference has already been recorded', `Payment ${r.payment.id}`);
      }
      if (!r.created && (r.payment.loanId !== body.loan_id || r.payment.amountMinor !== parse(body.amount, target.currency).amountMinor)) {
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different payment', `Payment ${r.payment.id}`);
      }
      if (r.created) await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payment.capture', entityType: 'payment', entityId: r.payment.id, meta });
      return r;
    });
    await this.sendReceipt(p.tenantId, result);
    return this.get(p, result.payment.id);
  }

  /** Gateway path (webhook or poll): a separate transaction per payment; a lost race finds the winner's row. */
  async receiveFromGateway(inc: Incoming, afterInsert: (tx: Tx, payment: Payment) => Promise<void>): Promise<Received> {
    let result: Received;
    try {
      result = await withTenant(this.db, inc.tenantId, async (tx) => {
        const r = await this.receive(tx, inc);
        await afterInsert(tx, r.payment);
        return r;
      });
    } catch (err) {
      // A concurrent delivery of the same notification committed first: same provider reference, so it is that row.
      const existing = await withTenant(this.db, inc.tenantId, (tx) => this.findPrior(tx, inc));
      if (!existing) throw err;
      return withTenant(this.db, inc.tenantId, async (tx) => {
        await afterInsert(tx, existing);
        return { payment: existing, created: false, receipt: null };
      });
    }
    await this.sendReceipt(inc.tenantId, result);
    return result;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Suspense and reversals

  /** Places an unmatched payment on a loan: Dr SUSPENSE / Cr the loan's components, allocated as of the day received. */
  async allocate(p: Principal, id: string, loanId: string, meta: RequestMeta): Promise<PaymentDto> {
    const result = await withTenant(this.db, p.tenantId, async (tx) => {
      const pay = await this.load(tx, id, true);
      if (pay.status !== 'unmatched') throw new AppError(409, 'PAYMENT_ALREADY_ALLOCATED', `This payment is ${pay.status}`);
      if (pay.reversalRequestedAt) throw new AppError(409, 'INVALID_STATE', 'A reversal of this payment is waiting for approval');
      const target = await this.loans.repaymentTarget(tx, loanId);
      const problem = this.unrepayable(target, pay.currency, null);
      if (problem) throw new AppError(409, problem.code, problem.message);
      const amount = money(pay.amountMinor, pay.currency);
      const applied = await this.loans.applyRepayment(tx, loanId, amount, pay.receivedOn);
      const today = todayInHarare();
      const entry = await this.ledger.post(tx, {
        tenantId: p.tenantId, entryType: 'REPAYMENT', effectiveOn: today, loanId, source: { type: 'payment', id },
        memo: `${target.loanNumber} repayment matched from suspense`, postedBy: p.userId, idempotencyKey: `payment-allocate:${id}`,
        lines: [{ account: 'SUSPENSE', debit: amount, loanId: null }, ...this.allocationCredits(applied)],
      });
      const receiptNumber = await this.nextReceipt(tx, today);
      const [row] = await tx.update(payments).set({
        loanId, status: 'allocated', allocation: toStored(applied), receiptNumber, allocationEntryId: entry.id, matchedBy: p.userId, matchedAt: new Date(),
      }).where(eq(payments.id, id)).returning();
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payment.match', entityType: 'payment', entityId: id,
        after: { loan_id: loanId, receipt_number: receiptNumber, closed: applied.closed }, meta,
      });
      return { payment: row!, created: true, receipt: { borrowerId: target.borrowerId, text: await this.receiptText(tx, target, row!, applied) } } satisfies Received;
    });
    await this.sendReceipt(p.tenantId, result);
    return this.get(p, id);
  }

  /** Maker: asks for a payment to be reversed (it bounced, or was entered against the wrong loan). */
  async requestReversal(p: Principal, id: string, reason: string, meta: RequestMeta): Promise<PaymentDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const pay = await this.load(tx, id, true);
      if (pay.status === 'reversed') throw new AppError(409, 'INVALID_STATE', 'This payment is already reversed');
      if (pay.reversalRequestedAt) throw new AppError(409, 'INVALID_STATE', 'A reversal is already waiting for approval');
      await tx.update(payments).set({ reversalRequestedBy: p.userId, reversalRequestedAt: new Date(), reversalReason: reason }).where(eq(payments.id, id));
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payment.reverse_request', entityType: 'payment', entityId: id, after: { reason }, meta });
    });
    return this.get(p, id);
  }

  /** Checker (≠ maker): reverses every journal entry of the payment and takes its allocation off the schedule. */
  async approveReversal(p: Principal, id: string, meta: RequestMeta): Promise<PaymentDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const pay = await this.load(tx, id, true);
      if (!pay.reversalRequestedAt || pay.status === 'reversed') throw new AppError(409, 'INVALID_STATE', 'No reversal is waiting for approval');
      if (pay.reversalRequestedBy === p.userId) throw new AppError(403, 'MAKER_CHECKER', 'You asked for this reversal, so someone else must approve it');
      const today = todayInHarare();
      for (const entryId of [pay.allocationEntryId, pay.journalEntryId].filter((x): x is string => !!x)) {
        await this.ledger.reverse(tx, {
          tenantId: p.tenantId, entryId, effectiveOn: today, postedBy: p.userId, memo: `Payment reversed: ${pay.reversalReason ?? ''}`.slice(0, 200),
          idempotencyKey: `payment-reverse:${id}:${entryId}`, meta,
        });
      }
      if (pay.status === 'allocated' && pay.loanId && pay.allocation) await this.loans.undoRepayment(tx, pay.loanId, pay.allocation);
      await tx.update(payments).set({ status: 'reversed', reversedBy: p.userId, reversedAt: new Date() }).where(eq(payments.id, id));
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payment.reverse', entityType: 'payment', entityId: id, after: { loan_id: pay.loanId }, meta });
    });
    return this.get(p, id);
  }

  async rejectReversal(p: Principal, id: string, meta: RequestMeta): Promise<PaymentDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const pay = await this.load(tx, id, true);
      if (!pay.reversalRequestedAt || pay.status === 'reversed') throw new AppError(409, 'INVALID_STATE', 'No reversal is waiting for approval');
      await tx.update(payments).set({ reversalRequestedBy: null, reversalRequestedAt: null, reversalReason: null }).where(eq(payments.id, id));
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payment.reverse_reject', entityType: 'payment', entityId: id, meta });
    });
    return this.get(p, id);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // CSV import

  /**
   * A bank (or cash book) export, one row per receipt: `date,amount,reference,transaction_id`. Rows naming exactly one
   * live loan are allocated, others go to suspense, transaction ids already seen are skipped. The whole file is one
   * transaction; a dry run shows the outcome without posting.
   */
  async import(p: Principal, body: PaymentImportRequest, idempotencyKey: string, meta: RequestMeta): Promise<PaymentImportResultDto> {
    const key = `${p.userId}:${idempotencyKey}`;
    const parsed = parseCsv(body.csv);
    const today = todayInHarare();
    const result = await withTenant(this.db, p.tenantId, async (tx) => {
      if (!body.dry_run) {
        const [prior] = await tx.select().from(paymentImports).where(eq(paymentImports.idempotencyKey, key));
        if (prior) return { id: prior.id, created: false, rows: [] as PaymentImportRowDto[], receipts: [] as Received[], summary: prior };
      }
      const rows: PaymentImportRowDto[] = [];
      const seen = new Set<string>();
      const plan: { line: number; inc: Omit<Incoming, 'importId'> }[] = [];
      for (const r of parsed) {
        const row: PaymentImportRowDto = { line: r.line, outcome: 'rejected', amount: null, reference: r.reference ?? null, transaction_id: r.transactionId ?? null, loan_number: null, message: null, payment_id: null };
        rows.push(row);
        if (r.error) { row.message = r.error; continue; }
        let amount: Money;
        try {
          amount = parse(r.amount!, body.currency);
        } catch {
          row.message = 'Amount is not a valid number'; continue;
        }
        if (amount.amountMinor <= 0n) { row.message = 'Amount must be positive'; continue; }
        if (r.date! > today) { row.message = 'Date is in the future'; continue; }
        row.amount = toDecimalString(amount);
        const ref = r.transactionId!.toUpperCase();
        const existing = await tx.select({ id: payments.id }).from(payments).where(and(eq(payments.provider, body.provider), eq(payments.providerRef, ref)));
        if (existing.length || seen.has(ref)) { row.outcome = 'duplicate'; row.payment_id = existing[0]?.id ?? null; row.message = 'Already recorded'; continue; }
        seen.add(ref);
        const target = await this.loans.findByReference(tx, r.reference);
        const problem = this.unrepayable(target, body.currency, r.reference ?? null);
        row.loan_number = target?.loanNumber ?? null;
        row.outcome = target && !problem ? 'allocated' : 'unmatched';
        row.message = problem?.message ?? null;
        plan.push({
          line: r.line,
          inc: {
            tenantId: p.tenantId, provider: body.provider, providerRef: ref, source: 'import', amount, receivedAt: new Date(`${r.date}T12:00:00+02:00`), receivedOn: r.date!,
            referenceText: r.reference ?? null, capturedBy: p.userId,
          },
        });
      }
      const count = (o: PaymentImportRowDto['outcome']) => rows.filter((x) => x.outcome === o).length;
      const total = plan.reduce((s, x) => s + x.inc.amount.amountMinor, 0n);
      if (body.dry_run) return { id: null, created: false, rows, receipts: [] as Received[], summary: null, total };

      const importId = newId();
      await tx.insert(paymentImports).values({
        id: importId, tenantId: p.tenantId, provider: body.provider, currency: body.currency, filename: body.filename ?? null, idempotencyKey: key,
        rowsTotal: rows.length, rowsAllocated: count('allocated'), rowsUnmatched: count('unmatched'), rowsDuplicate: count('duplicate'), rowsRejected: count('rejected'),
        amountMinor: total, createdBy: p.userId,
      });
      const receipts: Received[] = [];
      for (const { line, inc } of plan) {
        const r = await this.receive(tx, { ...inc, importId });
        const row = rows.find((x) => x.line === line)!;
        row.payment_id = r.payment.id;
        row.outcome = r.payment.status === 'allocated' ? 'allocated' : 'unmatched';
        receipts.push(r);
      }
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'payment.import', entityType: 'payment_import', entityId: importId,
        after: { rows: rows.length, allocated: count('allocated'), unmatched: count('unmatched'), duplicate: count('duplicate'), rejected: count('rejected') }, meta,
      });
      return { id: importId, created: true, rows, receipts, summary: null, total };
    });
    for (const r of result.receipts) await this.sendReceipt(p.tenantId, r);
    if (result.summary) {
      const s = result.summary;
      return {
        id: s.id, dry_run: false, rows: [],
        totals: { rows: s.rowsTotal, allocated: s.rowsAllocated, unmatched: s.rowsUnmatched, duplicate: s.rowsDuplicate, rejected: s.rowsRejected, amount: fmt(s.amountMinor, s.currency) },
      };
    }
    const count = (o: PaymentImportRowDto['outcome']) => result.rows.filter((x) => x.outcome === o).length;
    return {
      id: result.id, dry_run: body.dry_run, rows: result.rows,
      totals: { rows: result.rows.length, allocated: count('allocated'), unmatched: count('unmatched'), duplicate: count('duplicate'), rejected: count('rejected'), amount: fmt(result.total ?? 0n, body.currency) },
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Reads

  async list(p: Principal, q: { status?: PaymentStatusDto; loan_id?: string; reversal_pending?: 'true' }): Promise<PaymentDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const rows = await tx.select().from(payments).where(and(
        q.status ? eq(payments.status, q.status) : undefined,
        q.loan_id ? eq(payments.loanId, q.loan_id) : undefined,
        q.reversal_pending ? and(isNotNull(payments.reversalRequestedAt), isNull(payments.reversedAt)) : undefined,
      )).orderBy(desc(payments.receivedAt)).limit(200);
      return this.dtos(tx, rows);
    });
  }

  async get(p: Principal, id: string): Promise<PaymentDto> {
    return withTenant(this.db, p.tenantId, async (tx) => (await this.dtos(tx, [await this.load(tx, id)]))[0]!);
  }

  async reconciliation(p: Principal, date: string, currency: 'USD' | 'ZWG'): Promise<ReconciliationDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const received = await tx
        .select({ provider: payments.provider, n: sql<number>`count(*)::int`, total: sql<string>`coalesce(sum(${payments.amountMinor}), 0)::text` })
        .from(payments)
        .where(and(eq(payments.receivedOn, date), eq(payments.currency, currency), sql`${payments.status} <> 'reversed'`))
        .groupBy(payments.provider);
      const channels = await Promise.all((['CASH', 'BANK', 'ECOCASH', 'PAYNOW'] as const).map(async (ch) => {
        const r = received.find((x) => x.provider.toUpperCase() === ch);
        return {
          channel: ch, received_count: r?.n ?? 0, received: fmt(BigInt(r?.total ?? '0'), currency),
          clearing_balance: fmt(await this.ledger.accountBalance(tx, `COLLECTION_CLEARING:${ch}`, currency, date), currency),
          disbursement_clearing_balance: fmt(await this.ledger.accountBalance(tx, `DISBURSEMENT_CLEARING:${ch}`, currency, date), currency),
        };
      }));
      const [suspense] = await tx
        .select({ n: sql<number>`count(*)::int`, total: sql<string>`coalesce(sum(${payments.amountMinor}), 0)::text` })
        .from(payments).where(and(eq(payments.status, 'unmatched'), eq(payments.currency, currency)));
      const [pending] = await tx.select({ n: sql<number>`count(*)::int` }).from(payments).where(and(isNotNull(payments.reversalRequestedAt), isNull(payments.reversedAt)));
      const stale = await tx.select().from(paymentCheckouts)
        .where(and(inArray(paymentCheckouts.status, ['created', 'sent', 'unknown']), eq(paymentCheckouts.currency, currency), lt(paymentCheckouts.createdAt, new Date(Date.now() - 30 * 60_000))))
        .orderBy(paymentCheckouts.createdAt).limit(100);
      const errors = await tx.select().from(webhookEvents).where(eq(webhookEvents.outcome, 'error')).orderBy(desc(webhookEvents.receivedAt)).limit(50);
      return {
        date, currency, channels,
        suspense: { count: suspense?.n ?? 0, total: fmt(BigInt(suspense?.total ?? '0'), currency), ledger_balance: fmt(-(await this.ledger.accountBalance(tx, 'SUSPENSE', currency, date)), currency) },
        overpayments: fmt(-(await this.ledger.accountBalance(tx, 'LOAN_OVERPAYMENT', currency, date)), currency),
        reversals_pending: pending?.n ?? 0,
        payouts_unresolved: await this.loans.unresolvedPayouts(tx, currency),
        checkouts_stale: stale.map((c) => ({ id: c.id, loan_id: c.loanId, amount: fmt(c.amountMinor, c.currency), status: c.status, created_at: c.createdAt.toISOString() })),
        webhook_errors: errors.map((e) => ({ id: e.id, received_at: e.receivedAt.toISOString(), provider_status: e.providerStatus, error: e.error })),
      };
    });
  }

  /** Repayments received on a business date (allocated, not reversed), per loan: reporting's "collected". */
  async collectedOn(tx: Tx, on: string): Promise<Map<string, bigint>> {
    const rows = await tx
      .select({ loanId: payments.loanId, total: sql<string>`coalesce(sum(${payments.amountMinor}), 0)::text` })
      .from(payments)
      .where(and(eq(payments.receivedOn, on), eq(payments.status, 'allocated')))
      .groupBy(payments.loanId);
    return new Map(rows.filter((r) => r.loanId).map((r) => [r.loanId!, BigInt(r.total)]));
  }

  /** Last repayment date per loan (not reversed), for the arrears list. */
  async lastPaidOn(tx: Tx, loanIds: readonly string[]): Promise<Map<string, string>> {
    if (!loanIds.length) return new Map();
    const rows = await tx
      .select({ loanId: payments.loanId, last: sql<string>`max(${payments.receivedOn})::text` })
      .from(payments)
      .where(and(inArray(payments.loanId, [...loanIds]), eq(payments.status, 'allocated')))
      .groupBy(payments.loanId);
    return new Map(rows.map((r) => [r.loanId!, r.last]));
  }

  /** Money received for a loan between two business dates (inclusive), not reversed: promise-to-pay checks. */
  async paidBetween(tx: Tx, loanId: string, from: string, to: string): Promise<bigint> {
    const [row] = await tx
      .select({ total: sql<string>`coalesce(sum(${payments.amountMinor}), 0)::text` })
      .from(payments)
      .where(and(eq(payments.loanId, loanId), sql`${payments.status} <> 'reversed'`, sql`${payments.receivedOn} BETWEEN ${from} AND ${to}`));
    return BigInt(row?.total ?? '0');
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals

  /**
   * Credit lines for an allocation. Every component settles its receivable. Interest and fees become income once, in
   * full, when the instalment falls due (the daily job's INTEREST_DUE entry), so a payment made before then leaves a
   * credit on the receivable (received in advance) that the due-date entry clears. Any excess is held for the borrower.
   */
  private allocationCredits(a: AppliedRepayment): PostingLine[] {
    const lines: PostingLine[] = [];
    if (a.byComponent.principal.amountMinor > 0n) lines.push({ account: 'LOAN_PRINCIPAL_RECEIVABLE', credit: a.byComponent.principal });
    for (const c of ['penalty', 'fee', 'interest'] as const) {
      if (a.byComponent[c].amountMinor > 0n) lines.push({ account: RECEIVABLE[c], credit: a.byComponent[c] });
    }
    if (a.overpayment.amountMinor > 0n) lines.push({ account: 'LOAN_OVERPAYMENT', credit: a.overpayment });
    return lines;
  }

  private unrepayable(target: RepaymentTarget | null, currency: string, reference: string | null | undefined): { code: 'LOAN_NOT_FOUND' | 'CURRENCY_MISMATCH' | 'LOAN_NOT_REPAYABLE'; message: string } | null {
    if (!target) return { code: 'LOAN_NOT_FOUND', message: reference ? 'No live loan number in the reference' : 'No loan number in the reference' };
    if (target.currency !== currency) return { code: 'CURRENCY_MISMATCH', message: `${target.loanNumber} is in ${target.currency}, the payment in ${currency}` };
    if (target.state !== 'ACTIVE' && target.state !== 'IN_ARREARS') return { code: 'LOAN_NOT_REPAYABLE', message: `${target.loanNumber} is ${target.state}` };
    return null;
  }

  private async findPrior(tx: Tx, inc: Incoming): Promise<Payment | null> {
    if (inc.providerRef) {
      const [row] = await tx.select().from(payments).where(and(eq(payments.provider, inc.provider), eq(payments.providerRef, inc.providerRef)));
      if (row) return row;
    }
    if (inc.idempotencyKey) {
      const [row] = await tx.select().from(payments).where(eq(payments.idempotencyKey, inc.idempotencyKey));
      if (row) return row;
    }
    return null;
  }

  private columns(inc: Incoming, id: string) {
    return {
      id, tenantId: inc.tenantId, provider: inc.provider, providerRef: inc.providerRef, channelId: inc.channelId ?? null, checkoutId: inc.checkoutId ?? null,
      importId: inc.importId ?? null, source: inc.source, amountMinor: inc.amount.amountMinor, currency: inc.amount.currency, receivedAt: inc.receivedAt,
      receivedOn: inc.receivedOn, referenceText: inc.referenceText?.slice(0, 200) ?? null, payerMasked: inc.payerMasked ?? null,
      idempotencyKey: inc.idempotencyKey ?? null, capturedBy: inc.capturedBy,
    };
  }

  private async nextReceipt(tx: Tx, on: string): Promise<string> {
    // Works on both drivers (node-postgres and PGlite return rows differently from execute()).
    const [{ seq }] = (await tx.select({ seq: sql<string>`nextval('receipt_number_seq')::text` }).from(sql`(select 1) as one`)) as [{ seq: string }];
    return `RCT-${on.slice(0, 4)}-${seq.padStart(6, '0')}`;
  }

  private async receiptText(tx: Tx, target: RepaymentTarget, pay: Payment, a: AppliedRepayment): Promise<string> {
    const c = pay.currency === 'USD' ? 'US$' : 'ZWG ';
    const b = await this.loans.balances(tx, target.id, pay.receivedOn);
    const tail = a.closed
      ? ' Your loan is fully repaid. Thank you.'
      : `${b.next_due ? ` Next payment ${c}${b.next_due.amount} due ${b.next_due.due_on}.` : ''} Balance ${c}${b.outstanding.total}.`;
    const over = a.overpayment.amountMinor > 0n ? ` ${c}${toDecimalString(a.overpayment)} was more than owed and is held for you.` : '';
    return `Payment received: ${c}${toDecimalString(money(pay.amountMinor, pay.currency))} for loan ${target.loanNumber}. Receipt ${pay.receiptNumber}.${tail}${over}`;
  }

  /** Receipts go to the borrower's verified number only. A failed SMS never undoes a payment. */
  private async sendReceipt(tenantId: string, r: Received): Promise<void> {
    if (!r.created || !r.receipt) return;
    try {
      const contact = await withTenant(this.db, tenantId, (tx) => this.borrowers.smsContact(tx, r.receipt!.borrowerId));
      if (contact.phoneE164 && contact.verified) await this.sms.send(contact.phoneE164, r.receipt.text);
    } catch (err) {
      this.logger.warn(`Receipt SMS for payment ${r.payment.id} not sent: ${(err as Error).name}`);
    }
  }

  private async load(tx: Tx, id: string, forUpdate = false): Promise<Payment> {
    const q = tx.select().from(payments).where(eq(payments.id, id));
    const [row] = forUpdate ? await q.for('update') : await q;
    if (!row) throw notFound();
    return row;
  }

  private async dtos(tx: Tx, rows: Payment[]): Promise<PaymentDto[]> {
    const names = await userNames(tx, rows.flatMap((r) => [r.capturedBy, r.matchedBy, r.reversalRequestedBy, r.reversedBy]));
    const numbers = await this.loans.loanNumbers(tx, rows.map((r) => r.loanId));
    const who = (id: string | null) => (id ? { id, name: names.get(id) ?? null } : null);
    return rows.map((r) => ({
      id: r.id, loan: r.loanId ? { id: r.loanId, loan_number: numbers.get(r.loanId) ?? '' } : null, provider: r.provider, provider_ref: r.providerRef, source: r.source,
      amount: fmt(r.amountMinor, r.currency), currency: r.currency as 'USD' | 'ZWG', received_at: r.receivedAt.toISOString(), received_on: r.receivedOn,
      reference_text: r.referenceText, payer: r.payerMasked, status: r.status, unmatched_reason: r.status === 'unmatched' ? r.unmatchedReason : null,
      allocation: r.allocation, receipt_number: r.receiptNumber, captured_by: who(r.capturedBy), matched_by: who(r.matchedBy),
      reversal: r.reversalRequestedBy && r.reversalRequestedAt
        ? { requested_by: who(r.reversalRequestedBy)!, requested_at: r.reversalRequestedAt.toISOString(), reason: r.reversalReason ?? '', reversed_by: who(r.reversedBy), reversed_at: r.reversedAt?.toISOString() ?? null }
        : null,
      created_at: r.createdAt.toISOString(),
    }));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// CSV

interface CsvRow { line: number; date?: string; amount?: string; reference?: string; transactionId?: string; error?: string }

const MAX_ROWS = 2_000;
const HEADERS: Record<string, keyof Omit<CsvRow, 'line' | 'error'>> = {
  date: 'date', value_date: 'date', amount: 'amount', credit: 'amount', reference: 'reference', description: 'reference', narration: 'reference',
  transaction_id: 'transactionId', txn_id: 'transactionId', transaction_ref: 'transactionId', bank_reference: 'transactionId',
};

/** RFC 4180-ish: commas, double-quoted fields with "" escapes, CRLF or LF. The first row names the columns. */
export function parseCsv(text: string): CsvRow[] {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { record.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      record.push(field); field = '';
      if (record.some((f) => f.trim())) records.push(record);
      record = [];
    } else field += ch;
  }
  record.push(field);
  if (record.some((f) => f.trim())) records.push(record);

  const [header, ...body] = records;
  if (!header) throw new AppError(422, 'VALIDATION_FAILED', 'The file is empty');
  const cols = header.map((h) => HEADERS[h.trim().toLowerCase().replace(/[\s-]+/g, '_')]);
  for (const need of ['date', 'amount', 'transactionId'] as const) {
    if (!cols.includes(need)) throw new AppError(422, 'VALIDATION_FAILED', `The file needs a ${need === 'transactionId' ? 'transaction_id' : need} column`, 'Expected columns: date, amount, reference, transaction_id.');
  }
  if (body.length > MAX_ROWS) throw new AppError(422, 'VALIDATION_FAILED', `At most ${MAX_ROWS} rows per file`);
  return body.map((rec, i) => {
    const row: CsvRow = { line: i + 2 };
    cols.forEach((c, j) => { if (c && rec[j] !== undefined && rec[j]!.trim() !== '') row[c] = rec[j]!.trim(); });
    if (row.amount) row.amount = row.amount.replace(/[,\s]/g, '').replace(/^(US\$|\$|USD|ZWG|ZiG)/i, '');
    if (row.date && /^\d{2}\/\d{2}\/\d{4}$/.test(row.date)) { const [d, m, y] = row.date.split('/'); row.date = `${y}-${m}-${d}`; }
    if (!row.date || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) row.error = 'Date must be YYYY-MM-DD or DD/MM/YYYY';
    else if (!row.amount || !/^\d{1,12}(\.\d{1,2})?$/.test(row.amount)) row.error = 'Amount must be a number like 55.00';
    else if (!row.transactionId) row.error = 'A transaction id is required (it stops the same receipt being posted twice)';
    else if (row.transactionId.length > 100) row.error = 'Transaction id is too long';
    return row;
  });
}
