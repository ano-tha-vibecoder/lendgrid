import { randomInt, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { disbursements, installments, loans, newId, withTenant, type Db, type DisbursementChannel, type StoredAllocation, type Tx } from '@lendgrid/db';
import { ageArrears, allocatePayment, DEFAULT_ALLOCATION_ORDER, penaltyDue, type ArrearsBucket, type Component, type PenaltyRuleMinor } from '@lendgrid/loan-engine';
import { money, parse, toDecimalString, type Money } from '@lendgrid/money';
import type {
  DisbursementCreateRequest, DisbursementDto, InstallmentDto, LoanBalancesDto, LoanDto, LoanStateDto, LoanSummaryDto, OfferKeyFacts, ProductDto, SimulationDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { todayInHarare } from '../../common/business-date.js';
import { CryptoService } from '../../common/crypto.service.js';
import { DB } from '../../common/database.js';
import { PAYOUT_PROVIDER, PayoutUnavailable, type PayoutProvider, type PayoutResult } from '../../common/payout-provider.js';
import { RateLimiter } from '../../common/rate-limiter.js';
import { SMS_SENDER, type SmsSender } from '../../common/sms.js';
import { ApplicationsService } from '../applications/index.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService } from '../borrowers/index.js';
import { FilesService } from '../files/index.js';
import { userNames, type Principal } from '../identity/index.js';
import { LedgerService } from '../ledger/index.js';
import { ProductsService } from '../products/index.js';
import { TenancyService } from '../tenancy/index.js';
import { renderContract } from './contract.js';

type Loan = typeof loans.$inferSelect;
type Disbursement = typeof disbursements.$inferSelect;
type Installment = typeof installments.$inferSelect;

/** What the payments module needs to know about the loan a payment is for. */
export interface RepaymentTarget {
  id: string;
  loanNumber: string;
  borrowerId: string;
  currency: string;
  state: Loan['state'];
}

/** One loan as reporting sees it on a business date (snapshot, PAR reconciliation, loan tape). */
export interface PortfolioRow {
  loanId: string;
  loanNumber: string;
  /** Migrated loans: the old system's number. */
  legacyNumber: string | null;
  borrowerId: string;
  branchId: string | null;
  productCode: string;
  productName: string;
  segment: string;
  officerId: string;
  currency: string;
  state: Loan['state'];
  /** In the live book: ACTIVE or IN_ARREARS. */
  live: boolean;
  daysPastDue: number;
  bucket: Loan['arrearsBucket'];
  principalMinor: bigint;
  /** From the ledger: principal still owed (the PAR numerator and denominator). */
  principalOutstandingMinor: bigint;
  /** Everything due and unpaid on `asOf` (from the schedule), penalties included. */
  arrearsMinor: bigint;
  outstanding: Record<Component, bigint>;
  paidToDateMinor: bigint;
  dueOnDateMinor: bigint;
  nextDue: { dueOn: string; amountMinor: bigint } | null;
  disbursedOn: string | null;
  maturityOn: string | null;
  term: number;
  termUnit: string;
  aprBps: number;
  closedOnDate: boolean;
}

/** One live loan after the daily job's step for a business date. */
export interface DailyLoanResult {
  loanId: string;
  loanNumber: string;
  borrowerId: string;
  officerId: string;
  currency: string;
  state: Loan['state'];
  enteredArrears: boolean;
  cured: boolean;
  daysPastDue: number;
  bucket: ArrearsBucket;
  overdueMinor: bigint;
  outstandingMinor: bigint;
  recognisedMinor: bigint;
  penaltyMinor: bigint;
  /** Unpaid instalments, for reminders. */
  unpaid: { seq: number; dueOn: string; outstandingMinor: bigint }[];
}

/** The result of applying a repayment to a loan's schedule (amounts in the loan's currency). */
export interface AppliedRepayment {
  lines: { seq: number; component: Component; amount: Money }[];
  byComponent: Record<Component, Money>;
  overpayment: Money;
  /** The payment cleared the schedule and the loan is now CLOSED. */
  closed: boolean;
}

/**
 * A loan from the lender's previous system as it stands at the cutover: its schedule rebuilt by loan-engine from the
 * product (ProductsService.simulate) with the repaid-to-date amount allocated over it. Pure figures; nothing stored.
 */
export interface MigrationPlan {
  currency: 'USD' | 'ZWG';
  principalMinor: bigint;
  cutoverOn: string;
  maturityOn: string;
  aprBps: number;
  installments: { seq: number; dueOn: string; due: Record<Component, bigint>; paid: Record<Component, bigint> }[];
  principalOutstandingMinor: bigint;
  /** Interest and fees due on or before the cutover and still unpaid. */
  interestFeesDueMinor: bigint;
  /** Everything left to pay on the schedule. */
  totalOutstandingMinor: bigint;
  daysPastDue: number;
  nextDueOn: string | null;
}

/** Loan numbers as staff and borrowers write them: LN-2026-000123, or a migrated HRE-2026-SEED01. */
const LOAN_NUMBER = /\b[A-Z]{2,4}-\d{4}-[A-Z0-9]{6}\b/gi;
const LEGACY_WORD = /^[A-Z0-9][A-Z0-9/._-]{2,39}$/;
const COMPONENTS: Component[] = ['penalty', 'fee', 'interest', 'principal'];
const due = (i: Installment): Record<Component, bigint> => ({ penalty: i.penaltyDueMinor, fee: i.feeDueMinor, interest: i.interestDueMinor, principal: i.principalDueMinor });
const paidOf = (i: Installment): Record<Component, bigint> => ({ penalty: i.penaltyPaidMinor, fee: i.feePaidMinor, interest: i.interestPaidMinor, principal: i.principalPaidMinor });

const OFFER_TTL_DAYS = 7;
const CODE_TTL_MS = 30 * 60_000;
const MAX_CODE_ATTEMPTS = 5;
const CLEARING: Record<DisbursementChannel, string> = { cash: 'DISBURSEMENT_CLEARING:CASH', bank: 'DISBURSEMENT_CLEARING:BANK', ecocash: 'DISBURSEMENT_CLEARING:ECOCASH' };

const notFound = () => new AppError(404, 'NOT_FOUND', 'Loan not found');
export const destAad = (tenantId: string, id: string) => `${tenantId}|disbursements.destination|${id}`;
const fmt = (minor: bigint, currency: string) => toDecimalString(money(minor, currency));
const maskTail = (s: string) => `****${s.slice(-4)}`;

/**
 * Offer → acceptance → disbursement → active loan (docs/03-ARCHITECTURE.md §5, docs/07-API-SPEC.md §2.6–2.7).
 * Schedules come from the product's loan-engine path (ProductsService.simulate); the disbursement posts one balanced
 * journal entry in the same transaction that activates the loan (CLAUDE.md rules 2 and 3).
 */
@Injectable()
export class LoansService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    @Inject(PAYOUT_PROVIDER) private readonly payouts: PayoutProvider,
    private readonly crypto: CryptoService,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    private readonly applications: ApplicationsService,
    private readonly borrowers: BorrowersService,
    private readonly products: ProductsService,
    private readonly ledger: LedgerService,
    private readonly files: FilesService,
    private readonly tenancy: TenancyService,
  ) {
    this.files.registerOwner('loan', async (tx, id) => (await tx.select({ id: loans.id }).from(loans).where(eq(loans.id, id))).length === 1);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Offer and acceptance

  /** Makes the offer from an approved application and sends the key facts with a one-time acceptance code. */
  async createOffer(p: Principal, applicationId: string, meta: RequestMeta): Promise<LoanDto> {
    const app = await this.applications.approvedForLoan(p, applicationId);
    const live = await withTenant(this.db, p.tenantId, async (tx) => {
      const [row] = await tx.select().from(loans).where(and(eq(loans.applicationId, applicationId), sql`${loans.state} <> 'CANCELLED'`));
      return row;
    });
    if (live) return this.get(p, live.id);

    const target = await this.borrowers.smsTarget(p, app.borrowerId);
    if (!target.phoneE164 || !target.verified) {
      throw new AppError(409, 'PHONE_NOT_VERIFIED', 'The borrower’s mobile number must be verified first', 'The offer and its acceptance code go to that number. Verify it on the borrower page.');
    }
    const product = await this.products.get(p, app.productId);
    const today = todayInHarare();
    const sim = await this.products.simulate(p, app.productId, { amount: fmt(app.amountMinor, app.currency), term: app.term, disbursement_date: today });
    const facts: OfferKeyFacts = { ...sim, expected_disbursement_date: today };
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const id = newId();

    const loan = await withTenant(this.db, p.tenantId, async (tx) => {
      // Works on both drivers (node-postgres and PGlite return rows differently from execute()).
      const [{ seq }] = (await tx.select({ seq: sql<string>`nextval('loan_number_seq')::text` }).from(sql`(select 1) as one`)) as [{ seq: string }];
      const [row] = await tx
        .insert(loans)
        .values({
          id, tenantId: p.tenantId, branchId: app.branchId, loanNumber: `LN-${today.slice(0, 4)}-${seq.padStart(6, '0')}`, applicationId,
          borrowerId: app.borrowerId, productId: app.productId, officerId: app.officerId, currency: app.currency, principalMinor: app.amountMinor,
          term: app.term, termUnit: product.term_unit, termsSnapshot: product as unknown as Record<string, unknown>,
          offer: facts as unknown as Record<string, unknown>, aprBps: sim.apr_bps, offeredBy: p.userId,
          offerExpiresAt: new Date(Date.now() + OFFER_TTL_DAYS * 86_400_000), offerCodeHash: this.codeHash(p.tenantId, id, code),
          offerCodeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
        })
        .returning();
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'loan.offer', entityType: 'loan', entityId: id,
        after: { application_id: applicationId, principal: sim.principal, term: app.term, apr_bps: sim.apr_bps, total_cost: sim.total_cost }, meta,
      });
      return row!;
    });
    await this.sendOfferSms(target.phoneE164, loan, facts, code);
    return this.get(p, loan.id);
  }

  /** A new code (the old one expired, or the borrower lost it). Rate-limited per loan. */
  async resendCode(p: Principal, id: string, meta: RequestMeta): Promise<LoanDto> {
    const wait = await this.limiter.hit(`offer-code:${p.tenantId}:${id}`, 3, 15 * 60_000);
    if (wait > 0) throw new AppError(429, 'RATE_LIMITED', 'Too many codes sent for this offer', `Try again in ${Math.ceil(wait / 60)} minute(s).`, undefined, { 'Retry-After': String(wait) });
    const loan = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, id));
    this.assertOfferOpen(loan);
    const target = await this.borrowers.smsTarget(p, loan.borrowerId);
    if (!target.phoneE164 || !target.verified) throw new AppError(409, 'PHONE_NOT_VERIFIED', 'The borrower’s mobile number must be verified first');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await withTenant(this.db, p.tenantId, async (tx) => {
      await tx.update(loans).set({ offerCodeHash: this.codeHash(p.tenantId, id, code), offerCodeExpiresAt: new Date(Date.now() + CODE_TTL_MS), offerCodeAttempts: 0 }).where(eq(loans.id, id));
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'loan.offer_code', entityType: 'loan', entityId: id, meta });
    });
    await this.sendOfferSms(target.phoneE164, loan, loan.offer as unknown as OfferKeyFacts, code);
    return this.get(p, id);
  }

  /**
   * The officer enters the code the borrower received: proof the borrower saw the key facts and agreed. Generates
   * and stores the contract in the same transaction.
   */
  async accept(p: Principal, id: string, code: string, meta: RequestMeta): Promise<LoanDto> {
    const outcome = await withTenant(this.db, p.tenantId, async (tx) => {
      const [loan] = await tx.select().from(loans).where(eq(loans.id, id)).for('update');
      if (!loan) throw notFound();
      this.assertOfferOpen(loan);
      if (!loan.offerCodeHash || !loan.offerCodeExpiresAt || loan.offerCodeExpiresAt < new Date() || loan.offerCodeAttempts >= MAX_CODE_ATTEMPTS) {
        return 'expired' as const;
      }
      if (!timingSafeEqual(Buffer.from(loan.offerCodeHash), this.codeHash(p.tenantId, id, code))) {
        await tx.update(loans).set({ offerCodeAttempts: loan.offerCodeAttempts + 1 }).where(eq(loans.id, id));
        return 'wrong' as const;
      }
      const acceptedAt = new Date();
      const [tenant, party] = [await this.tenancy.getTenant(tx, p.tenantId), await this.borrowers.contractParty(tx, p, loan.borrowerId, meta)];
      const snapshot = loan.termsSnapshot as unknown as ProductDto;
      const pdf = await renderContract({
        lender: tenant?.name ?? 'The lender', loanNumber: loan.loanNumber, borrower: party, product: `${snapshot.name} (v${snapshot.version})`,
        currency: loan.currency as 'USD' | 'ZWG', term: loan.term, termUnit: loan.termUnit, facts: loan.offer as unknown as OfferKeyFacts, acceptedAt,
        acceptedVia: 'code entered by the loan officer',
      });
      const fileId = await this.files.storeGenerated(tx, p, { ownerType: 'loan', ownerId: id, kind: 'contract', mime: 'application/pdf', data: pdf });
      await tx
        .update(loans)
        .set({ state: 'PENDING_DISBURSEMENT', acceptedAt, acceptedRecordedBy: p.userId, offerCodeHash: null, offerCodeExpiresAt: null, contractFileId: fileId })
        .where(eq(loans.id, id));
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'loan.accept', entityType: 'loan', entityId: id,
        after: { contract_file_id: fileId, channel: 'otp_officer' }, meta,
      });
      return 'accepted' as const;
    });
    if (outcome === 'expired') throw new AppError(409, 'OFFER_CODE_INVALID', 'The code has expired or was entered wrongly too many times', 'Send a new code.');
    if (outcome === 'wrong') throw new AppError(422, 'OFFER_CODE_INVALID', 'That code is not right', 'Check the SMS with the borrower and try again.');
    return this.get(p, id);
  }

  async cancelOffer(p: Principal, id: string, reason: string, meta: RequestMeta): Promise<LoanDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const loan = await this.load(tx, id, true);
      if (loan.state !== 'OFFERED' && loan.state !== 'PENDING_DISBURSEMENT') throw new AppError(409, 'INVALID_STATE', `A loan that is ${loan.state} cannot be cancelled`);
      const [live] = await tx.select({ id: disbursements.id }).from(disbursements).where(and(eq(disbursements.loanId, id), inArray(disbursements.status, ['approved', 'sent', 'unknown', 'confirmed'])));
      if (live) throw new AppError(409, 'INVALID_STATE', 'A disbursement for this loan is already approved', 'Cancel or resolve the disbursement first.');
      await tx.update(disbursements).set({ status: 'cancelled', cancelReason: 'Loan cancelled' }).where(and(eq(disbursements.loanId, id), eq(disbursements.status, 'pending_approval')));
      await tx.update(loans).set({ state: 'CANCELLED', closeReason: reason, offerCodeHash: null }).where(eq(loans.id, id));
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'loan.cancel', entityType: 'loan', entityId: id, after: { reason }, meta });
    });
    return this.get(p, id);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Disbursement (maker → checker → paid)

  async requestDisbursement(p: Principal, loanId: string, body: DisbursementCreateRequest, idempotencyKey: string, meta: RequestMeta): Promise<DisbursementDto> {
    const key = `${p.userId}:${idempotencyKey}`;
    const id = newId();
    const row = await withTenant(this.db, p.tenantId, async (tx) => {
      const [prior] = await tx.select().from(disbursements).where(eq(disbursements.idempotencyKey, key));
      if (prior) {
        if (prior.loanId !== loanId || prior.channel !== body.channel) throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different request');
        return prior;
      }
      const loan = await this.load(tx, loanId, true);
      if (loan.state !== 'PENDING_DISBURSEMENT') {
        throw new AppError(409, 'INVALID_STATE', loan.state === 'OFFERED' ? 'The borrower has not accepted the offer yet' : `A loan that is ${loan.state} cannot be disbursed`);
      }
      const [live] = await tx.select({ id: disbursements.id }).from(disbursements).where(and(eq(disbursements.loanId, loanId), sql`${disbursements.status} NOT IN ('failed','cancelled')`));
      if (live) throw new AppError(409, 'INVALID_STATE', 'This loan already has a disbursement in progress', `Disbursement ${live.id}`);
      const facts = loan.offer as unknown as OfferKeyFacts;
      const destination = body.channel === 'ecocash' ? body.wallet : body.channel === 'bank' ? `${body.bank}|${body.account_number}|${body.account_name}` : null;
      const masked = body.channel === 'ecocash' ? maskTail(body.wallet) : body.channel === 'bank' ? `${body.bank} ${maskTail(body.account_number)}` : null;
      const [out] = await tx
        .insert(disbursements)
        .values({
          id, tenantId: p.tenantId, loanId, channel: body.channel, amountMinor: parse(facts.net_disbursed, loan.currency).amountMinor, currency: loan.currency,
          destinationEnc: destination ? this.crypto.encrypt(new TextEncoder().encode(destination), destAad(p.tenantId, id)) : null,
          destinationMasked: masked, idempotencyKey: key, makerId: p.userId,
        })
        .returning();
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'disbursement.request', entityType: 'disbursement', entityId: id,
        after: { loan_id: loanId, channel: body.channel, amount: facts.net_disbursed, destination: masked }, meta,
      });
      return out!;
    });
    return (await this.disbursementDtos(p, [row]))[0]!;
  }

  /**
   * The checker approves. A wallet payout is sent at once: the row is marked `sent` before calling the provider, so a
   * crash or timeout leaves a record that must be looked up, never re-sent (CLAUDE.md rule 6).
   */
  async approveDisbursement(p: Principal, id: string, meta: RequestMeta): Promise<DisbursementDto> {
    const d = await withTenant(this.db, p.tenantId, async (tx) => {
      const row = await this.loadDisbursement(tx, id, true);
      if (row.status !== 'pending_approval') throw new AppError(409, 'INVALID_STATE', `This disbursement is ${row.status}`);
      if (row.makerId === p.userId) throw new AppError(403, 'MAKER_CHECKER', 'You requested this disbursement, so someone else must approve it');
      // Batch mode (EcoPay): the approved wallet payout waits for a payout batch instead of going out now.
      const wallet = row.channel === 'ecocash' && this.payouts.mode === 'instant';
      const [out] = await tx
        .update(disbursements)
        .set({ status: wallet ? 'sent' : 'approved', checkerId: p.userId, approvedAt: new Date(), ...(wallet ? { attempts: 1, sentAt: new Date() } : {}) })
        .where(eq(disbursements.id, id))
        .returning();
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'disbursement.approve', entityType: 'disbursement', entityId: id, meta });
      return out!;
    });
    if (d.status === 'sent') {
      const msisdn = this.crypto.decrypt(d.destinationEnc!, destAad(p.tenantId, id)).toString('utf8');
      let result: PayoutResult;
      try {
        result = await this.payouts.send({ reference: d.id, amountMinor: d.amountMinor, currency: d.currency as 'USD' | 'ZWG', msisdn });
      } catch (err) {
        result = err instanceof PayoutUnavailable ? { status: 'unknown', error: 'Wallet payouts are not configured' } : { status: 'unknown', error: 'Provider error' };
      }
      await this.applyResult(p, id, result, meta);
    }
    return this.disbursement(p, id);
  }

  /** Cash handed over or bank transfer made: record the reference. Activates the loan and posts the journal entry. */
  async confirmManual(p: Principal, id: string, reference: string, meta: RequestMeta): Promise<DisbursementDto> {
    const d = await withTenant(this.db, p.tenantId, (tx) => this.loadDisbursement(tx, id));
    if (d.channel === 'ecocash') throw new AppError(409, 'INVALID_STATE', 'Wallet payouts are confirmed by the provider', 'Use “Check with provider” instead.');
    if (d.status !== 'approved') throw new AppError(409, 'INVALID_STATE', d.status === 'pending_approval' ? 'Waiting for approval' : `This disbursement is ${d.status}`);
    await this.finalize(p, id, { providerRef: reference, confirmedBy: p.userId }, meta);
    return this.disbursement(p, id);
  }

  /** Resolves a `sent`/`unknown` wallet payout by asking the provider. Never re-sends. */
  async checkWithProvider(p: Principal, id: string, meta: RequestMeta): Promise<DisbursementDto> {
    const d = await withTenant(this.db, p.tenantId, (tx) => this.loadDisbursement(tx, id));
    if (d.channel !== 'ecocash' || (d.status !== 'sent' && d.status !== 'unknown')) throw new AppError(409, 'INVALID_STATE', `Nothing to check: this disbursement is ${d.status}`);
    if (d.batchId) {
      throw new AppError(409, 'INVALID_STATE', 'This payout went out in an EcoPay batch', "It is confirmed or failed by importing EcoPay's results file for the batch (Payouts page).");
    }
    let result: PayoutResult;
    try {
      result = await this.payouts.lookup(d.id);
    } catch (err) {
      if (err instanceof PayoutUnavailable) throw new AppError(503, 'PAYOUT_UNAVAILABLE', 'Wallet payouts are not configured');
      result = { status: 'unknown', error: 'Provider error' };
    }
    await this.applyResult(p, id, result, meta);
    return this.disbursement(p, id);
  }

  async cancelDisbursement(p: Principal, id: string, reason: string, meta: RequestMeta): Promise<DisbursementDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const d = await this.loadDisbursement(tx, id, true);
      // A wallet payout that was sent may have moved money: it can only be resolved, not cancelled.
      // An approved wallet payout not yet in a batch (EcoPay batch mode) has not left either.
      if (d.status !== 'pending_approval' && !(d.status === 'approved' && d.batchId === null)) {
        throw new AppError(409, 'INVALID_STATE', `A disbursement that is ${d.status} cannot be cancelled`);
      }
      await tx.update(disbursements).set({ status: 'cancelled', cancelReason: reason }).where(eq(disbursements.id, id));
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'disbursement.cancel', entityType: 'disbursement', entityId: id, after: { reason }, meta });
    });
    return this.disbursement(p, id);
  }

  private async applyResult(p: Principal, id: string, result: PayoutResult, meta: RequestMeta): Promise<void> {
    if (result.status === 'confirmed') {
      await this.finalize(p, id, { providerRef: result.providerRef, confirmedBy: null }, meta);
      return;
    }
    await withTenant(this.db, p.tenantId, async (tx) => {
      const d = await this.loadDisbursement(tx, id, true);
      if (d.status === 'confirmed' || d.status === 'failed') return;
      const set =
        result.status === 'failed'
          ? { status: 'failed' as const, lastError: result.error.slice(0, 300) }
          : result.status === 'pending'
            ? { status: 'sent' as const, providerRef: result.providerRef, lastError: null }
            : { status: 'unknown' as const, lastError: result.error.slice(0, 300) };
      await tx.update(disbursements).set(set).where(eq(disbursements.id, id));
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: `disbursement.${set.status}`, entityType: 'disbursement', entityId: id,
        after: { provider: this.payouts.name, ...(set.lastError ? { error: set.lastError } : {}) }, meta,
      });
    });
  }

  /**
   * Money confirmed out: in ONE transaction the disbursement is confirmed, the DISBURSEMENT entry posted, the schedule
   * fixed from today's business date and the loan activated. Replays find the entry by its idempotency key.
   */
  /** EcoPay results import (PayoutBatchesService): the provider paid this batched payout. Idempotent. */
  async confirmBatchedPayout(p: Principal, id: string, providerRef: string, meta: RequestMeta): Promise<void> {
    await this.finalize(p, id, { providerRef, confirmedBy: p.userId }, meta);
  }

  private async finalize(p: Principal, id: string, how: { providerRef: string; confirmedBy: string | null }, meta: RequestMeta): Promise<void> {
    const first = await withTenant(this.db, p.tenantId, (tx) => this.loadDisbursement(tx, id));
    const loanRow = await withTenant(this.db, p.tenantId, (tx) => this.load(tx, first.loanId));
    const today = todayInHarare();
    const sim: SimulationDto = await this.products.simulate(p, loanRow.productId, { amount: fmt(loanRow.principalMinor, loanRow.currency), term: loanRow.term, disbursement_date: today });

    await withTenant(this.db, p.tenantId, async (tx) => {
      const d = await this.loadDisbursement(tx, id, true);
      if (d.status === 'confirmed') return;
      const loan = await this.load(tx, d.loanId, true);
      if (loan.state !== 'PENDING_DISBURSEMENT') throw new AppError(409, 'INVALID_STATE', `The loan is ${loan.state}`);
      const cur = loan.currency;
      const principal = money(loan.principalMinor, cur);
      const net = money(d.amountMinor, cur);
      const deducted = money(sim.fees.filter((f) => f.timing === 'upfront_deducted').reduce((s, f) => s + parse(f.amount, cur).amountMinor, 0n), cur);
      if (net.amountMinor + deducted.amountMinor !== principal.amountMinor || parse(sim.net_disbursed, cur).amountMinor !== net.amountMinor) {
        throw new AppError(409, 'INVALID_STATE', 'The amount to pay out no longer matches the loan terms', 'Cancel this disbursement and request it again.');
      }
      await this.ledger.ensureChart(tx, p.tenantId, cur);
      const entry = await this.ledger.post(tx, {
        tenantId: p.tenantId, entryType: 'DISBURSEMENT', effectiveOn: today, loanId: loan.id, source: { type: 'disbursement', id: d.id },
        memo: `${loan.loanNumber} paid out (${d.channel})`, postedBy: p.userId, idempotencyKey: `disbursement:${d.id}`,
        lines: [
          { account: 'LOAN_PRINCIPAL_RECEIVABLE', debit: principal },
          { account: CLEARING[d.channel], credit: net },
          ...(deducted.amountMinor > 0n ? [{ account: 'FEE_INCOME', credit: deducted }] : []),
        ],
      });
      await tx.insert(installments).values(
        sim.installments.map((i) => ({
          id: newId(), tenantId: p.tenantId, loanId: loan.id, seq: i.seq, dueOn: i.due_on, principalDueMinor: parse(i.principal, cur).amountMinor,
          interestDueMinor: parse(i.interest, cur).amountMinor, feeDueMinor: parse(i.fee, cur).amountMinor,
        })),
      );
      await tx
        .update(disbursements)
        .set({ status: 'confirmed', providerRef: how.providerRef, confirmedAt: new Date(), confirmedBy: how.confirmedBy, journalEntryId: entry.id, lastError: null })
        .where(eq(disbursements.id, d.id));
      await tx.update(loans).set({ state: 'ACTIVE', disbursedOn: today, maturityOn: sim.maturity_on }).where(eq(loans.id, loan.id));
      await this.audit.record(tx, {
        tenantId: p.tenantId, actorType: how.confirmedBy ? 'user' : 'system', actorId: p.userId, action: 'disbursement.confirm', entityType: 'disbursement', entityId: d.id,
        after: { loan_id: loan.id, journal_entry_id: entry.id, provider_ref: how.providerRef, disbursed_on: today }, meta,
      });
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Repayments. The payments module calls these inside its own transaction (one transaction per money movement),
  // then posts the ledger entry for the same allocation (CLAUDE.md rules 2, 3 and 5).

  async repaymentTarget(tx: Tx, loanId: string): Promise<RepaymentTarget> {
    const l = await this.load(tx, loanId);
    return { id: l.id, loanNumber: l.loanNumber, borrowerId: l.borrowerId, currency: l.currency, state: l.state };
  }

  /** The one loan whose number appears in a payer's reference, or null (none, several, or unknown). */
  async findByReference(tx: Tx, text: string | null | undefined): Promise<RepaymentTarget | null> {
    const numbers = [...new Set((text ?? '').match(LOAN_NUMBER)?.map((n) => n.toUpperCase()) ?? [])];
    // Borrowers of migrated loans may still quote their old number: whole words with a digit, matched exactly.
    const legacy = numbers.length ? [] : [...new Set((text ?? '').toUpperCase().split(/[\s,;:()]+/).filter((w) => LEGACY_WORD.test(w) && /\d/.test(w)))].slice(0, 20);
    if (!numbers.length && !legacy.length) return null;
    const rows = await tx.select().from(loans).where(numbers.length ? inArray(loans.loanNumber, numbers) : inArray(loans.legacyNumber, legacy));
    if (rows.length !== 1) return null;
    const l = rows[0]!;
    return { id: l.id, loanNumber: l.loanNumber, borrowerId: l.borrowerId, currency: l.currency, state: l.state };
  }

  /**
   * Allocates a repayment over the schedule with loan-engine (the product's allocation order, oldest due first, then
   * prepaying future instalments; what is left over is an overpayment) and records it on the instalments. Closes the
   * loan when nothing is left to pay. Only ACTIVE and IN_ARREARS loans take repayments.
   */
  async applyRepayment(tx: Tx, loanId: string, amount: Money, asOf: string): Promise<AppliedRepayment> {
    const loan = await this.load(tx, loanId, true);
    if (loan.state !== 'ACTIVE' && loan.state !== 'IN_ARREARS') throw new AppError(409, 'LOAN_NOT_REPAYABLE', `A loan that is ${loan.state} does not take repayments`);
    if (amount.currency !== loan.currency) throw new AppError(422, 'CURRENCY_MISMATCH', `The payment is in ${amount.currency}; the loan is in ${loan.currency}`);
    const schedule = await tx.select().from(installments).where(eq(installments.loanId, loanId)).orderBy(installments.seq).for('update');
    const snapshot = loan.termsSnapshot as Partial<ProductDto>;
    const order = Array.isArray(snapshot.allocation_order) && snapshot.allocation_order.length === 4 ? snapshot.allocation_order : DEFAULT_ALLOCATION_ORDER;
    const allocation = allocatePayment(
      {
        currency: loan.currency as 'USD' | 'ZWG',
        installments: schedule.map((i) => {
          const d = due(i);
          const p = paidOf(i);
          return { seq: i.seq, dueOn: i.dueOn, outstanding: { penalty: d.penalty - p.penalty, fee: d.fee - p.fee, interest: d.interest - p.interest, principal: d.principal - p.principal } };
        }),
      },
      amount,
      { order, asOf, excess: 'prepay_future' },
    );
    await this.writePaid(tx, schedule, allocation.lines.map((l) => ({ seq: l.seq, component: l.component, minor: l.amount.amountMinor })), asOf);
    const closed = await this.closeIfRepaid(tx, loan);
    // Re-age as of the last aging date so a payment that clears the arrears takes the loan out of them at once.
    if (!closed) await this.reage(tx, loanId, loan.agedOn ?? asOf);
    return { lines: allocation.lines, byComponent: allocation.byComponent, overpayment: allocation.overpayment, closed };
  }

  /** Takes a reversed payment's allocation back off the schedule; a loan it had closed becomes ACTIVE again. */
  async undoRepayment(tx: Tx, loanId: string, allocation: StoredAllocation): Promise<void> {
    const loan = await this.load(tx, loanId, true);
    const schedule = await tx.select().from(installments).where(eq(installments.loanId, loanId)).orderBy(installments.seq).for('update');
    await this.writePaid(tx, schedule, allocation.lines.map((l) => ({ seq: l.seq, component: l.component, minor: -parse(l.amount, loan.currency).amountMinor })), null);
    if (loan.state === 'CLOSED' && loan.closeReason === 'repaid') {
      await tx.update(loans).set({ state: 'ACTIVE', closeReason: null }).where(eq(loans.id, loanId));
    }
  }

  /** Owed, overdue (due on or before `asOf`) and next due, from the schedule; overpayment held, from the ledger. */
  async balances(tx: Tx, loanId: string, asOf: string): Promise<LoanBalancesDto> {
    const loan = await this.load(tx, loanId);
    const schedule = await tx.select().from(installments).where(eq(installments.loanId, loanId)).orderBy(installments.seq);
    const cur = loan.currency;
    const owed: Record<Component, bigint> = { penalty: 0n, fee: 0n, interest: 0n, principal: 0n };
    let overdue = 0n;
    let next: { due_on: string; amount: string } | null = null;
    for (const i of schedule) {
      const d = due(i);
      const p = paidOf(i);
      let left = 0n;
      for (const c of COMPONENTS) {
        owed[c] += d[c] - p[c];
        left += d[c] - p[c];
      }
      if (left > 0n && i.dueOn <= asOf) overdue += left;
      if (left > 0n && i.dueOn > asOf && !next) next = { due_on: i.dueOn, amount: fmt(left, cur) };
    }
    const held = -(await this.ledger.loanBalance(tx, loanId, 'LOAN_OVERPAYMENT'));
    return {
      as_of: asOf,
      outstanding: {
        principal: fmt(owed.principal, cur), interest: fmt(owed.interest, cur), fee: fmt(owed.fee, cur), penalty: fmt(owed.penalty, cur),
        total: fmt(owed.principal + owed.interest + owed.fee + owed.penalty, cur),
      },
      overdue: fmt(overdue, cur), next_due: next, overpayment: fmt(held > 0n ? held : 0n, cur),
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Loan-book migration (the migration module calls these inside its import transaction)

  /**
   * Rebuilds a migrated loan as at the close of `cutoverOn`: the simulated schedule (from the disbursement date) with
   * `repaid` allocated by loan-engine in the product's order, oldest due first, then prepaying later instalments.
   * Throws LOAN_REPAID when nothing would be left to pay: only live loans are migrated.
   */
  planMigration(product: ProductDto, sim: SimulationDto, repaid: Money, cutoverOn: string): MigrationPlan {
    const cur = sim.currency;
    const installmentsPlan = sim.installments.map((i) => ({
      seq: i.seq, dueOn: i.due_on, due: { penalty: 0n, fee: parse(i.fee, cur).amountMinor, interest: parse(i.interest, cur).amountMinor, principal: parse(i.principal, cur).amountMinor },
      paid: { penalty: 0n, fee: 0n, interest: 0n, principal: 0n } as Record<Component, bigint>,
    }));
    if (repaid.amountMinor > 0n) {
      const order = Array.isArray(product.allocation_order) && product.allocation_order.length === 4 ? product.allocation_order : DEFAULT_ALLOCATION_ORDER;
      const a = allocatePayment({ currency: cur, installments: installmentsPlan.map((i) => ({ seq: i.seq, dueOn: i.dueOn, outstanding: { ...i.due } })) }, repaid, { order, asOf: cutoverOn, excess: 'prepay_future' });
      if (a.overpayment.amountMinor > 0n) throw new AppError(422, 'LOAN_REPAID', `Repaid to date is ${toDecimalString(a.overpayment)} more than the whole schedule`, 'Closed loans are not migrated; check the amount.');
      for (const l of a.lines) installmentsPlan.find((i) => i.seq === l.seq)!.paid[l.component] += l.amount.amountMinor;
    }
    const left = (i: (typeof installmentsPlan)[number]) => COMPONENTS.reduce((s, c) => s + i.due[c] - i.paid[c], 0n);
    const total = installmentsPlan.reduce((s, i) => s + left(i), 0n);
    if (total === 0n) throw new AppError(422, 'LOAN_REPAID', 'Repaid in full by the cutover', 'Closed loans are not migrated.');
    const aged = ageArrears(installmentsPlan.map((i) => ({ seq: i.seq, dueOn: i.dueOn, outstandingMinor: left(i) })), cutoverOn);
    return {
      currency: cur, principalMinor: parse(sim.principal, cur).amountMinor, cutoverOn, maturityOn: sim.maturity_on, aprBps: sim.apr_bps, installments: installmentsPlan,
      principalOutstandingMinor: installmentsPlan.reduce((s, i) => s + i.due.principal - i.paid.principal, 0n),
      interestFeesDueMinor: installmentsPlan.filter((i) => i.dueOn <= cutoverOn).reduce((s, i) => s + i.due.interest - i.paid.interest + i.due.fee - i.paid.fee, 0n),
      totalOutstandingMinor: total, daysPastDue: aged.daysPastDue, nextDueOn: installmentsPlan.find((i) => i.dueOn > cutoverOn && left(i) > 0n)?.dueOn ?? null,
    };
  }

  /**
   * Creates a migrated loan from its plan, in the caller's transaction: the loan (ACTIVE, no application), its schedule
   * with the repaid amounts, instalments due by the cutover marked recognised (their income was booked in the old
   * system), ONE OPENING_BALANCE entry keyed `migration:<legacy number>` (Dr receivables still owed / Cr
   * MIGRATION_OPENING), and its arrears as at the cutover. `loanNumber` null: the next LN number.
   */
  async createMigrated(tx: Tx, m: {
    tenantId: string; userId: string; importId: string; legacyNumber: string; loanNumber: string | null; borrowerId: string; branchId: string | null;
    officerId: string; product: ProductDto; term: number; disbursedOn: string; plan: MigrationPlan;
  }): Promise<{ id: string; loanNumber: string }> {
    const { plan } = m;
    const cur = plan.currency;
    const id = newId();
    let loanNumber = m.loanNumber;
    if (!loanNumber) {
      const [{ seq }] = (await tx.select({ seq: sql<string>`nextval('loan_number_seq')::text` }).from(sql`(select 1) as one`)) as [{ seq: string }];
      loanNumber = `LN-${plan.cutoverOn.slice(0, 4)}-${seq.padStart(6, '0')}`;
    }
    const acceptedAt = new Date(`${m.disbursedOn}T12:00:00+02:00`);
    await tx.insert(loans).values({
      id, tenantId: m.tenantId, branchId: m.branchId, loanNumber, legacyNumber: m.legacyNumber, importId: m.importId, borrowerId: m.borrowerId,
      productId: m.product.id, officerId: m.officerId, currency: cur, principalMinor: plan.principalMinor, term: m.term, termUnit: m.product.term_unit,
      termsSnapshot: m.product as unknown as Record<string, unknown>,
      offer: { migrated: true, legacy_number: m.legacyNumber, cutover_on: plan.cutoverOn },
      aprBps: plan.aprBps, state: 'ACTIVE', offeredBy: m.userId, offeredAt: acceptedAt, offerExpiresAt: acceptedAt, acceptedAt, disbursedOn: m.disbursedOn, maturityOn: plan.maturityOn,
    });
    await tx.insert(installments).values(plan.installments.map((i) => {
      const full = COMPONENTS.every((c) => i.paid[c] === i.due[c]);
      const any = COMPONENTS.some((c) => i.paid[c] > 0n);
      return {
        id: newId(), tenantId: m.tenantId, loanId: id, seq: i.seq, dueOn: i.dueOn,
        principalDueMinor: i.due.principal, interestDueMinor: i.due.interest, feeDueMinor: i.due.fee,
        principalPaidMinor: i.paid.principal, interestPaidMinor: i.paid.interest, feePaidMinor: i.paid.fee,
        status: full ? 'paid' as const : i.dueOn < plan.cutoverOn ? 'overdue' as const : any ? 'partially_paid' as const : 'pending' as const,
        paidOn: full ? plan.cutoverOn : null,
        recognisedOn: i.dueOn <= plan.cutoverOn ? plan.cutoverOn : null,
      };
    }));

    // Receivables as the daily job and payments would have left them: all principal lent less repaid; interest and fees
    // recognised (due by the cutover) less everything paid against them (a prepaid later instalment nets off).
    const sum = (f: (i: MigrationPlan['installments'][number]) => bigint) => plan.installments.reduce((s, i) => s + f(i), 0n);
    const recognised = (i: MigrationPlan['installments'][number]) => i.dueOn <= plan.cutoverOn;
    const balances: [string, bigint][] = [
      ['LOAN_PRINCIPAL_RECEIVABLE', plan.principalMinor - sum((i) => i.paid.principal)],
      ['INTEREST_RECEIVABLE', sum((i) => (recognised(i) ? i.due.interest : 0n) - i.paid.interest)],
      ['FEE_RECEIVABLE', sum((i) => (recognised(i) ? i.due.fee : 0n) - i.paid.fee)],
    ];
    const net = balances.reduce((s, [, v]) => s + v, 0n);
    const lines = [
      ...balances.filter(([, v]) => v !== 0n).map(([account, v]) => (v > 0n ? { account, debit: money(v, cur) } : { account, credit: money(-v, cur) })),
      ...(net !== 0n ? [net > 0n ? { account: 'MIGRATION_OPENING', credit: money(net, cur) } : { account: 'MIGRATION_OPENING', debit: money(-net, cur) }] : []),
    ];
    if (lines.length) {
      await this.ledger.post(tx, {
        tenantId: m.tenantId, entryType: 'OPENING_BALANCE', effectiveOn: plan.cutoverOn, loanId: id, source: { type: 'loan_import', id: m.importId },
        memo: `${loanNumber} migrated (was ${m.legacyNumber})`, postedBy: m.userId, idempotencyKey: `migration:${m.legacyNumber}`, lines,
      });
    }
    await this.reage(tx, id, plan.cutoverOn);
    return { id, loanNumber };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Daily job (called by the collections module, one transaction per loan and business date)

  /** Live loans in id order after `afterId` (keyset pages for the daily job). */
  async liveLoanIds(tx: Tx, afterId: string | null, limit: number): Promise<string[]> {
    const rows = await tx.select({ id: loans.id }).from(loans)
      .where(and(inArray(loans.state, ['ACTIVE', 'IN_ARREARS']), afterId ? sql`${loans.id} > ${afterId}` : undefined))
      .orderBy(loans.id).limit(limit);
    return rows.map((r) => r.id);
  }

  /** States of loans by id (collections resolves cases of loans that closed or were written off). */
  async states(tx: Tx, ids: readonly string[]): Promise<Map<string, Loan['state']>> {
    if (!ids.length) return new Map();
    const rows = await tx.select({ id: loans.id, state: loans.state }).from(loans).where(inArray(loans.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, r.state]));
  }

  /**
   * The daily step for one loan and business date, idempotent per date: recognise interest and fees falling due
   * (INTEREST_DUE, keyed per instalment), mark missed instalments overdue, age the loan (loan-engine ageArrears;
   * ACTIVE ⇄ IN_ARREARS), and charge the product's penalty when the date is a penalty date (PENALTY_CHARGE, keyed per
   * loan and date; loan-engine penaltyDue, capped). Run dates in order: the job catches up missed days one by one.
   */
  async runDaily(tx: Tx, loanId: string, asOf: string): Promise<DailyLoanResult | null> {
    const loan = await this.load(tx, loanId, true);
    if (loan.state !== 'ACTIVE' && loan.state !== 'IN_ARREARS') return null;
    // A migrated loan's days up to its cutover belong to the old system (income, penalties, aging): a catch-up that
    // reaches back past the cutover leaves them alone.
    const cutover = (loan.offer as { cutover_on?: string }).cutover_on;
    if (loan.importId && cutover && asOf <= cutover) return null;
    const cur = loan.currency;
    const schedule = await tx.select().from(installments).where(eq(installments.loanId, loanId)).orderBy(installments.seq).for('update');
    await this.ledger.ensureChart(tx, loan.tenantId, cur);

    // 1. Income when due: the full scheduled interest and fees of each instalment, once.
    let recognised = 0n;
    for (const i of schedule) {
      if (i.recognisedOn || i.dueOn > asOf) continue;
      const lines = [
        ...(i.interestDueMinor > 0n ? [{ account: 'INTEREST_RECEIVABLE', debit: money(i.interestDueMinor, cur) }, { account: 'INTEREST_INCOME', credit: money(i.interestDueMinor, cur) }] : []),
        ...(i.feeDueMinor > 0n ? [{ account: 'FEE_RECEIVABLE', debit: money(i.feeDueMinor, cur) }, { account: 'FEE_INCOME', credit: money(i.feeDueMinor, cur) }] : []),
      ];
      if (lines.length) {
        await this.ledger.post(tx, {
          tenantId: loan.tenantId, entryType: 'INTEREST_DUE', effectiveOn: i.dueOn, loanId, source: { type: 'installment', id: i.id },
          memo: `${loan.loanNumber} instalment ${i.seq} due`, postedBy: null, idempotencyKey: `interest-due:${i.id}`, lines,
        });
      }
      recognised += i.interestDueMinor + i.feeDueMinor;
      await tx.update(installments).set({ recognisedOn: asOf }).where(eq(installments.id, i.id));
      i.recognisedOn = asOf;
    }

    // 2. Missed instalments are overdue from the day after they fall due.
    for (const i of schedule) {
      if (i.status !== 'paid' && i.status !== 'waived' && i.status !== 'overdue' && i.dueOn < asOf) {
        await tx.update(installments).set({ status: 'overdue' }).where(eq(installments.id, i.id));
        i.status = 'overdue';
      }
    }

    // 3. Penalty for this date, on the overdue principal, interest and fees (never on penalties), within the cap.
    const left = (i: Installment) => { const d = due(i); const p = paidOf(i); return { penalty: d.penalty - p.penalty, base: d.fee - p.fee + d.interest - p.interest + d.principal - p.principal }; };
    const aged = ageArrears(schedule.map((i) => ({ seq: i.seq, dueOn: i.dueOn, outstandingMinor: left(i).base + left(i).penalty })), asOf);
    const rule = this.penaltyRule(loan);
    const overdueBase = schedule.filter((i) => i.dueOn < asOf).reduce((s, i) => s + left(i).base, 0n);
    const charged = schedule.reduce((s, i) => s + i.penaltyDueMinor, 0n);
    const penalty = penaltyDue(rule, { currency: cur as 'USD' | 'ZWG', principalMinor: loan.principalMinor, oldestDueOn: aged.oldestDueOn, overdueBaseMinor: overdueBase, chargedMinor: charged }, asOf);
    if (penalty.amountMinor > 0n) {
      const target = schedule.find((i) => i.dueOn === aged.oldestDueOn && left(i).base > 0n) ?? schedule.find((i) => i.dueOn === aged.oldestDueOn)!;
      const entry = await this.ledger.post(tx, {
        tenantId: loan.tenantId, entryType: 'PENALTY_CHARGE', effectiveOn: asOf, loanId, source: { type: 'installment', id: target.id },
        memo: `${loan.loanNumber} late-payment penalty`, postedBy: null, idempotencyKey: `penalty:${loanId}:${asOf}`,
        lines: [{ account: 'PENALTY_RECEIVABLE', debit: penalty }, { account: 'PENALTY_INCOME', credit: penalty }],
      });
      if (!entry.replayed) {
        await tx.update(installments).set({ penaltyDueMinor: target.penaltyDueMinor + penalty.amountMinor, status: 'overdue', paidOn: null }).where(eq(installments.id, target.id));
        target.penaltyDueMinor += penalty.amountMinor;
      }
    }

    // 4. Age (penalties count towards what is overdue, not towards the date).
    const before = loan.state;
    const after = await this.reage(tx, loanId, asOf, schedule);
    const unpaid = schedule.map((i) => ({ seq: i.seq, dueOn: i.dueOn, outstandingMinor: left(i).base + left(i).penalty })).filter((i) => i.outstandingMinor > 0n);
    return {
      loanId, loanNumber: loan.loanNumber, borrowerId: loan.borrowerId, officerId: loan.officerId, currency: cur, state: after.state,
      enteredArrears: before === 'ACTIVE' && after.state === 'IN_ARREARS', cured: before === 'IN_ARREARS' && after.state === 'ACTIVE',
      daysPastDue: after.daysPastDue, bucket: after.bucket, overdueMinor: after.overdueMinor, outstandingMinor: unpaid.reduce((s, i) => s + i.outstandingMinor, 0n),
      recognisedMinor: recognised, penaltyMinor: penalty.amountMinor, unpaid,
    };
  }

  /** Recomputes days past due, bucket and ACTIVE/IN_ARREARS as of a date. */
  private async reage(tx: Tx, loanId: string, asOf: string, schedule?: Installment[]): Promise<{ state: Loan['state']; daysPastDue: number; bucket: ArrearsBucket; overdueMinor: bigint }> {
    const [loan] = await tx.select().from(loans).where(eq(loans.id, loanId));
    const rows = schedule ?? (await tx.select().from(installments).where(eq(installments.loanId, loanId)));
    const a = ageArrears(rows.map((i) => {
      const d = due(i);
      const p = paidOf(i);
      return { seq: i.seq, dueOn: i.dueOn, outstandingMinor: COMPONENTS.reduce((s, c) => s + d[c] - p[c], 0n) };
    }), asOf);
    let state = loan!.state;
    if (state === 'ACTIVE' && a.daysPastDue > 0) state = 'IN_ARREARS';
    else if (state === 'IN_ARREARS' && a.daysPastDue === 0) state = 'ACTIVE';
    await tx.update(loans).set({ daysPastDue: a.daysPastDue, arrearsBucket: a.bucket, agedOn: asOf, ...(state !== loan!.state ? { state } : {}) }).where(eq(loans.id, loanId));
    return { state, daysPastDue: a.daysPastDue, bucket: a.bucket, overdueMinor: a.overdueMinor };
  }

  private penaltyRule(loan: Loan): PenaltyRuleMinor | null {
    const p = (loan.termsSnapshot as Partial<ProductDto>).penalty;
    if (!p) return null;
    const common = { per: p.per, graceDays: p.grace_days, capBpsOfPrincipal: p.cap_bps_of_principal };
    return p.type === 'fixed' ? { type: 'fixed', amountMinor: parse(p.amount, loan.currency).amountMinor, ...common } : { type: 'percent_of_arrears', valueBps: p.value_bps, ...common };
  }

  /**
   * Every paid-out loan (live, closed or written off) as reporting sees it on `asOf`. One query each for loans,
   * instalments and ledger balances, so a snapshot of thousands of loans stays cheap.
   */
  async portfolioRows(tx: Tx, asOf: string): Promise<PortfolioRow[]> {
    const rows = await tx.select().from(loans).where(inArray(loans.state, ['ACTIVE', 'IN_ARREARS', 'CLOSED', 'WRITTEN_OFF'])).orderBy(loans.loanNumber);
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const schedule = await tx.select().from(installments).where(inArray(installments.loanId, ids)).orderBy(installments.seq);
    const principal = await this.ledger.loanBalances(tx, ids, 'LOAN_PRINCIPAL_RECEIVABLE', asOf);
    const harareDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare' }).format(d);
    return rows.map((l) => {
      const mine = schedule.filter((i) => i.loanId === l.id);
      const owed: Record<Component, bigint> = { penalty: 0n, fee: 0n, interest: 0n, principal: 0n };
      let arrears = 0n;
      let paid = 0n;
      let dueOnDate = 0n;
      let next: PortfolioRow['nextDue'] = null;
      for (const i of mine) {
        const d = due(i);
        const p = paidOf(i);
        let left = 0n;
        for (const c of COMPONENTS) {
          owed[c] += d[c] - p[c];
          left += d[c] - p[c];
          paid += p[c];
        }
        if (left > 0n && i.dueOn < asOf) arrears += left;
        if (i.dueOn === asOf) dueOnDate += COMPONENTS.reduce((s, c) => s + d[c], 0n);
        if (left > 0n && i.dueOn >= asOf && !next) next = { dueOn: i.dueOn, amountMinor: left };
      }
      const snap = l.termsSnapshot as Partial<ProductDto>;
      return {
        loanId: l.id, loanNumber: l.loanNumber, legacyNumber: l.legacyNumber, borrowerId: l.borrowerId, branchId: l.branchId, productCode: snap.code ?? 'MIGRATED', productName: snap.name ?? 'Migrated loan',
        segment: snap.segment ?? 'other', officerId: l.officerId, currency: l.currency, state: l.state, live: l.state === 'ACTIVE' || l.state === 'IN_ARREARS',
        daysPastDue: l.daysPastDue, bucket: l.arrearsBucket, principalMinor: l.principalMinor, principalOutstandingMinor: principal.get(l.id) ?? 0n,
        arrearsMinor: arrears, outstanding: owed, paidToDateMinor: paid, dueOnDateMinor: dueOnDate, nextDue: next, disbursedOn: l.disbursedOn, maturityOn: l.maturityOn,
        term: l.term, termUnit: l.termUnit, aprBps: l.aprBps, closedOnDate: (l.state === 'CLOSED' || l.state === 'WRITTEN_OFF') && harareDay(l.stateChangedAt) === asOf,
      };
    });
  }

  /** What is still owed on one instalment (all components); 0 when paid or unknown. */
  async installmentOutstanding(tx: Tx, loanId: string, seq: number): Promise<bigint> {
    const [i] = await tx.select().from(installments).where(and(eq(installments.loanId, loanId), eq(installments.seq, seq)));
    if (!i) return 0n;
    const d = due(i);
    const p = paidOf(i);
    return COMPONENTS.reduce((s, c) => s + d[c] - p[c], 0n);
  }

  /** Loan numbers, currencies and arrears for ids (collections read models). */
  async arrearsOf(tx: Tx, ids: readonly string[]): Promise<Map<string, { loanNumber: string; currency: string; state: Loan['state']; daysPastDue: number; bucket: Loan['arrearsBucket']; officerId: string; agedOn: string | null }>> {
    if (!ids.length) return new Map();
    const rows = await tx.select().from(loans).where(inArray(loans.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, { loanNumber: r.loanNumber, currency: r.currency, state: r.state, daysPastDue: r.daysPastDue, bucket: r.arrearsBucket, officerId: r.officerId, agedOn: r.agedOn }]));
  }

  /** Which of these legacy numbers already belong to a migrated loan (re-running an import skips them). */
  async legacyNumbersTaken(tx: Tx, numbers: readonly string[]): Promise<Map<string, { id: string; loanNumber: string }>> {
    if (!numbers.length) return new Map();
    const rows = await tx.select({ id: loans.id, n: loans.loanNumber, legacy: loans.legacyNumber }).from(loans).where(inArray(loans.legacyNumber, [...new Set(numbers)]));
    return new Map(rows.map((r) => [r.legacy!, { id: r.id, loanNumber: r.n }]));
  }

  /** Loan numbers for ids (read models in other modules). */
  async loanNumbers(tx: Tx, ids: readonly (string | null)[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter((x): x is string => !!x))];
    if (!wanted.length) return new Map();
    const rows = await tx.select({ id: loans.id, n: loans.loanNumber }).from(loans).where(inArray(loans.id, wanted));
    return new Map(rows.map((r) => [r.id, r.n]));
  }

  /** Wallet payouts whose outcome is not known yet (reconciliation: look them up, never re-send). */
  async unresolvedPayouts(tx: Tx, currency: string): Promise<{ id: string; loan_id: string; amount: string; status: string; created_at: string }[]> {
    const rows = await tx.select().from(disbursements)
      .where(and(inArray(disbursements.status, ['sent', 'unknown']), eq(disbursements.currency, currency))).orderBy(disbursements.createdAt).limit(100);
    return rows.map((r) => ({ id: r.id, loan_id: r.loanId, amount: fmt(r.amountMinor, r.currency), status: r.status, created_at: r.createdAt.toISOString() }));
  }

  private async writePaid(tx: Tx, schedule: Installment[], deltas: { seq: number; component: Component; minor: bigint }[], paidOn: string | null): Promise<void> {
    const bySeq = new Map<number, Record<Component, bigint>>();
    for (const d of deltas) {
      const acc = bySeq.get(d.seq) ?? { penalty: 0n, fee: 0n, interest: 0n, principal: 0n };
      acc[d.component] += d.minor;
      bySeq.set(d.seq, acc);
    }
    for (const [seq, delta] of bySeq) {
      const inst = schedule.find((i) => i.seq === seq);
      if (!inst) throw new AppError(409, 'INVALID_STATE', `Instalment ${seq} does not exist on this loan`);
      const p = paidOf(inst);
      const d = due(inst);
      const next = { penalty: p.penalty + delta.penalty, fee: p.fee + delta.fee, interest: p.interest + delta.interest, principal: p.principal + delta.principal };
      if (COMPONENTS.some((c) => next[c] < 0n || next[c] > d[c])) throw new AppError(409, 'INVALID_STATE', `Instalment ${seq} would be over- or under-paid`);
      const full = COMPONENTS.every((c) => next[c] === d[c]);
      const any = COMPONENTS.some((c) => next[c] > 0n);
      const status: Installment['status'] = full ? 'paid' : inst.status === 'overdue' ? 'overdue' : any ? 'partially_paid' : 'pending';
      await tx
        .update(installments)
        .set({
          penaltyPaidMinor: next.penalty, feePaidMinor: next.fee, interestPaidMinor: next.interest, principalPaidMinor: next.principal,
          status, paidOn: full ? (inst.paidOn ?? paidOn) : null,
        })
        .where(eq(installments.id, inst.id));
    }
  }

  private async closeIfRepaid(tx: Tx, loan: Loan): Promise<boolean> {
    const open = await tx.select({ id: installments.id }).from(installments).where(and(eq(installments.loanId, loan.id), sql`${installments.status} <> 'paid'`)).limit(1);
    if (open.length) return false;
    await tx.update(loans).set({ state: 'CLOSED', closeReason: 'repaid' }).where(eq(loans.id, loan.id));
    return true;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Reads

  async list(p: Principal, q: { state?: LoanStateDto; borrower_id?: string; application_id?: string; loan_number?: string }): Promise<LoanSummaryDto[]> {
    const rows = await withTenant(this.db, p.tenantId, (tx) =>
      tx
        .select()
        .from(loans)
        .where(and(
          q.state ? eq(loans.state, q.state) : undefined,
          q.borrower_id ? eq(loans.borrowerId, q.borrower_id) : undefined,
          q.application_id ? eq(loans.applicationId, q.application_id) : undefined,
          q.loan_number ? or(eq(loans.loanNumber, q.loan_number), eq(loans.legacyNumber, q.loan_number)) : undefined,
        ))
        .orderBy(desc(loans.createdAt))
        .limit(200),
    );
    const names = await this.borrowers.names(p, rows.map((r) => r.borrowerId));
    return rows.map((r) => ({
      id: r.id, loan_number: r.loanNumber, legacy_number: r.legacyNumber, state: r.state, borrower: { id: r.borrowerId, name: names.get(r.borrowerId) ?? '' },
      product_name: (r.termsSnapshot as { name?: string }).name ?? '', currency: r.currency as 'USD' | 'ZWG', principal: fmt(r.principalMinor, r.currency),
      disbursed_on: r.disbursedOn, maturity_on: r.maturityOn,
    }));
  }

  async get(p: Principal, id: string): Promise<LoanDto> {
    const { loan, schedule, ds, outstanding, officer, balances } = await withTenant(this.db, p.tenantId, async (tx) => {
      const l = await this.load(tx, id);
      return {
        loan: l,
        // As of the later of today and the last aging, so the amounts match the days late shown with them.
        balances: l.disbursedOn ? await this.balances(tx, id, l.agedOn && l.agedOn > todayInHarare() ? l.agedOn : todayInHarare()) : null,
        schedule: await tx.select().from(installments).where(eq(installments.loanId, id)).orderBy(installments.seq),
        ds: await tx.select().from(disbursements).where(eq(disbursements.loanId, id)).orderBy(desc(disbursements.createdAt)),
        outstanding: await this.ledger.loanBalance(tx, id, 'LOAN_PRINCIPAL_RECEIVABLE'),
        officer: (await userNames(tx, [l.officerId])).get(l.officerId) ?? null,
      };
    });
    const names = await this.borrowers.names(p, [loan.borrowerId]);
    const snapshot = loan.termsSnapshot as unknown as ProductDto;
    const cur = loan.currency;
    const total = (i: typeof schedule[number]) => i.principalDueMinor + i.interestDueMinor + i.feeDueMinor + i.penaltyDueMinor;
    const paid = (i: typeof schedule[number]) => i.principalPaidMinor + i.interestPaidMinor + i.feePaidMinor + i.penaltyPaidMinor;
    const disbursementsDto = await this.disbursementDtos(p, ds);
    return {
      id: loan.id, loan_number: loan.loanNumber, legacy_number: loan.legacyNumber, import_id: loan.importId, state: loan.state, application_id: loan.applicationId,
      borrower: { id: loan.borrowerId, name: names.get(loan.borrowerId) ?? '' },
      product: { id: loan.productId, name: snapshot.name ?? '', version: snapshot.version ?? 0 },
      officer: { id: loan.officerId, name: officer }, currency: cur as 'USD' | 'ZWG', principal: fmt(loan.principalMinor, cur), term: loan.term,
      term_unit: loan.termUnit, apr_bps: loan.aprBps, offer: loan.offer as unknown as OfferKeyFacts, offered_at: loan.offeredAt.toISOString(),
      offer_expires_at: loan.offerExpiresAt.toISOString(), accepted_at: loan.acceptedAt?.toISOString() ?? null, contract_file_id: loan.contractFileId,
      disbursed_on: loan.disbursedOn, maturity_on: loan.maturityOn,
      schedule: schedule.map((i): InstallmentDto => ({
        seq: i.seq, due_on: i.dueOn, principal: fmt(i.principalDueMinor, cur), interest: fmt(i.interestDueMinor, cur), fee: fmt(i.feeDueMinor, cur),
        penalty: fmt(i.penaltyDueMinor, cur), total: fmt(total(i), cur), paid: fmt(paid(i), cur), status: i.status,
      })),
      principal_outstanding: fmt(outstanding, cur), balances, days_past_due: loan.daysPastDue, arrears_bucket: loan.arrearsBucket, aged_on: loan.agedOn,
      disbursements: disbursementsDto, blockers: this.blockers(loan, ds), created_at: loan.createdAt.toISOString(),
    };
  }

  async disbursement(p: Principal, id: string): Promise<DisbursementDto> {
    const row = await withTenant(this.db, p.tenantId, (tx) => this.loadDisbursement(tx, id));
    return (await this.disbursementDtos(p, [row]))[0]!;
  }

  async disbursementQueue(p: Principal, status?: Disbursement['status']): Promise<DisbursementDto[]> {
    const rows = await withTenant(this.db, p.tenantId, (tx) =>
      tx.select().from(disbursements).where(status ? eq(disbursements.status, status) : undefined).orderBy(desc(disbursements.createdAt)).limit(200),
    );
    return this.disbursementDtos(p, rows);
  }

  private blockers(loan: Loan, ds: Disbursement[]): string[] {
    const live = ds.find((d) => d.status !== 'failed' && d.status !== 'cancelled');
    switch (loan.state) {
      case 'OFFERED':
        return loan.offerExpiresAt < new Date()
          ? ['The offer has expired. Cancel it and make a new one.']
          : ['Waiting for the borrower to accept: enter the 6-digit code they received by SMS.'];
      case 'PENDING_DISBURSEMENT':
        if (!live) return ['Request the disbursement (cash, bank or EcoCash).'];
        if (live.status === 'pending_approval') return ['A second person with disbursement approval rights must approve it.'];
        if (live.status === 'approved' && live.channel === 'ecocash') return ['Approved: waiting to go out in the next EcoPay payout batch (Payouts page).'];
        if (live.status === 'approved') return ['Record the cash receipt or bank transfer reference once the money is paid.'];
        if (live.batchId) return ["Sent in an EcoPay batch: import EcoPay's results file on the Payouts page. Do not send it again."];
        return ['The wallet payout is waiting for the provider. Check with the provider; do not send it again.'];
      default:
        return [];
    }
  }

  private async disbursementDtos(p: Principal, rows: Disbursement[]): Promise<DisbursementDto[]> {
    const names = await withTenant(this.db, p.tenantId, (tx) => userNames(tx, rows.flatMap((r) => [r.makerId, r.checkerId])));
    return rows.map((r) => ({
      id: r.id, loan_id: r.loanId, channel: r.channel, amount: fmt(r.amountMinor, r.currency), currency: r.currency as 'USD' | 'ZWG', destination: r.destinationMasked,
      status: r.status, maker: { id: r.makerId, name: names.get(r.makerId) ?? null }, checker: r.checkerId ? { id: r.checkerId, name: names.get(r.checkerId) ?? null } : null,
      approved_at: r.approvedAt?.toISOString() ?? null, provider_ref: r.providerRef, last_error: r.lastError, attempts: r.attempts,
      confirmed_at: r.confirmedAt?.toISOString() ?? null, created_at: r.createdAt.toISOString(), batch_id: r.batchId,
    }));
  }

  private assertOfferOpen(loan: Loan): void {
    if (loan.state !== 'OFFERED') throw new AppError(409, 'INVALID_STATE', `This offer is ${loan.state}`);
    if (loan.offerExpiresAt < new Date()) throw new AppError(409, 'INVALID_STATE', 'The offer has expired', 'Cancel it and make a new offer.');
  }

  private codeHash(tenantId: string, loanId: string, code: string): Buffer {
    return this.crypto.blindIndex(tenantId, 'otp', `offer:${loanId}:${code}`);
  }

  private async sendOfferSms(to: string, loan: Loan, f: OfferKeyFacts, code: string): Promise<void> {
    const c = loan.currency === 'USD' ? 'US$' : 'ZWG ';
    const n = f.installments.length;
    const each = f.installments[0]?.total ?? '0.00';
    await this.sms.send(
      to,
      `Loan offer ${loan.loanNumber}: borrow ${c}${f.principal}, you receive ${c}${f.net_disbursed}. ${n} payment${n === 1 ? '' : 's'} from ${c}${each}, ` +
        `total ${c}${f.totals.repayable}, cost ${c}${f.total_cost}, APR ${(f.apr_bps / 100).toFixed(1)}%. ` +
        `To accept, give code ${code} to your loan officer (valid 30 min). Never share it with anyone else.`,
    );
  }

  private async load(tx: Tx, id: string, forUpdate = false): Promise<Loan> {
    const q = tx.select().from(loans).where(eq(loans.id, id));
    const [row] = forUpdate ? await q.for('update') : await q;
    if (!row) throw notFound();
    return row;
  }

  private async loadDisbursement(tx: Tx, id: string, forUpdate = false): Promise<Disbursement> {
    const q = tx.select().from(disbursements).where(eq(disbursements.id, id));
    const [row] = forUpdate ? await q.for('update') : await q;
    if (!row) throw new AppError(404, 'NOT_FOUND', 'Disbursement not found');
    return row;
  }
}
