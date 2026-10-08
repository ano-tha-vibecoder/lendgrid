import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, lt, ne } from 'drizzle-orm';
import { collectionActions, collectionCases, dailyRuns, newId, promisesToPay, users, withTenant, type Db, type Tx } from '@lendgrid/db';
import { addDays, daysBetween } from '@lendgrid/loan-engine';
import { money, parse, toDecimalString } from '@lendgrid/money';
import type {
  CaseDetailDto, CaseStatusDto, CaseSummaryDto, CollectionActionRequest, DailyRunDto, NotificationSettingsDto, PromiseToPayDto, PromiseToPayRequest, TemplateCode,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { todayInHarare } from '../../common/business-date.js';
import { DB } from '../../common/database.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService } from '../borrowers/index.js';
import { userNames, type Principal } from '../identity/index.js';
import { LoansService, type DailyLoanResult } from '../loans/index.js';
import { GatewayService, PaymentsService } from '../payments/index.js';
import { ReportsService } from '../reports/index.js';
import { TenancyService } from '../tenancy/index.js';
import { NotificationsService } from './notifications.service.js';

type Case = typeof collectionCases.$inferSelect;
const MAX_CATCH_UP_DAYS = 62;
const PAGE = 100;
const fmt = (minor: bigint, currency: string) => toDecimalString(money(minor, currency));
const sym = (currency: string) => (currency === 'USD' ? 'US$' : 'ZWG ');
/** Recovery likelihood by bucket (rule-based v1, docs/02-PRODUCT.md §6.1 H): early arrears are worth more effort. */
const WEIGHT: Record<string, number> = { '0': 0, '1-7': 100, '8-30': 80, '31-60': 50, '61-90': 30, '90+': 10 };

/**
 * The daily job and the collections worklist. One business date at a time, per tenant, catching up missed days in
 * order; each loan in its own transaction, so one bad loan does not stop the rest, and every step is keyed so a rerun
 * of the same date changes nothing (docs/03-ARCHITECTURE.md §9: chunked, idempotent, resumable).
 */
@Injectable()
export class CollectionsService {
  private readonly logger = new Logger('Collections');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly loans: LoansService,
    private readonly payments: PaymentsService,
    private readonly gateways: GatewayService,
    private readonly borrowers: BorrowersService,
    private readonly notifications: NotificationsService,
    private readonly tenancy: TenancyService,
    private readonly reports: ReportsService,
  ) {}

  // ---------------------------------------------------------------------------------------------------------------
  // Daily job

  /** Runs every business date from the day after the last completed run up to `asOf`. */
  async runUpTo(tenantId: string, asOf: string): Promise<DailyRunDto[]> {
    const last = await withTenant(this.db, tenantId, async (tx) => {
      const [r] = await tx.select({ asOf: dailyRuns.asOf }).from(dailyRuns).where(eq(dailyRuns.status, 'done')).orderBy(desc(dailyRuns.asOf)).limit(1);
      return r?.asOf ?? null;
    });
    let from = last && last < asOf ? addDays(last, 1) : asOf;
    if (daysBetween(from, asOf) >= MAX_CATCH_UP_DAYS) {
      this.logger.warn(`Tenant ${tenantId}: ${daysBetween(from, asOf)} days behind; catching up the last ${MAX_CATCH_UP_DAYS} only`);
      from = addDays(asOf, -(MAX_CATCH_UP_DAYS - 1));
    }
    const out: DailyRunDto[] = [];
    for (let d = from; d <= asOf; d = addDays(d, 1)) out.push(await this.runDay(tenantId, d));
    return out;
  }

  async runDay(tenantId: string, asOf: string): Promise<DailyRunDto> {
    const claimed = await withTenant(this.db, tenantId, async (tx) => {
      const [prior] = await tx.select().from(dailyRuns).where(eq(dailyRuns.asOf, asOf)).for('update');
      if (prior?.status === 'done') return prior;
      if (prior?.status === 'running' && Date.now() - prior.startedAt.getTime() < 30 * 60_000) return prior;
      if (prior) await tx.update(dailyRuns).set({ status: 'running', startedAt: new Date(), error: null }).where(eq(dailyRuns.asOf, asOf));
      else await tx.insert(dailyRuns).values({ tenantId, asOf, status: 'running' });
      return null;
    });
    if (claimed) return this.runDto(claimed);

    const stats = { snapshot_rows: 0, loans: 0, recognised_minor: 0, penalties: 0, entered_arrears: 0, cured: 0, cases_opened: 0, cases_resolved: 0, promises_settled: 0, reminders_queued: 0, errors: 0 };
    const { settings, lender } = await withTenant(this.db, tenantId, async (tx) => ({
      settings: await this.notifications.settingsIn(tx), lender: (await this.tenancy.getTenant(tx, tenantId))?.name ?? '',
    }));
    const slug = await this.gateways.slugOf(tenantId);
    let after: string | null = null;
    for (;;) {
      const ids: string[] = await withTenant(this.db, tenantId, (tx) => this.loans.liveLoanIds(tx, after, PAGE));
      if (!ids.length) break;
      for (const loanId of ids) {
        try {
          await withTenant(this.db, tenantId, async (tx) => {
            const r = await this.loans.runDaily(tx, loanId, asOf);
            if (!r) return;
            stats.loans += 1;
            stats.recognised_minor += Number(r.recognisedMinor);
            if (r.penaltyMinor > 0n) stats.penalties += 1;
            if (r.enteredArrears) stats.entered_arrears += 1;
            if (r.cured) stats.cured += 1;
            const c = await this.caseStep(tx, tenantId, r, asOf);
            if (c === 'opened') stats.cases_opened += 1;
            if (c === 'resolved') stats.cases_resolved += 1;
            stats.promises_settled += await this.promiseStep(tx, r, asOf);
            stats.reminders_queued += await this.reminderStep(tx, tenantId, slug, r, asOf, settings, lender);
          });
        } catch (err) {
          stats.errors += 1;
          this.logger.error(`Daily run ${asOf}: loan ${loanId} failed: ${(err as Error).message.slice(0, 200)}`);
        }
      }
      after = ids.at(-1)!;
    }
    // Cases whose loan left the live states (repaid, written off) by other means.
    stats.cases_resolved += await withTenant(this.db, tenantId, (tx) => this.resolveFinished(tx));
    // The day's portfolio snapshot, once every loan has been aged (dashboards and PAR read it).
    stats.snapshot_rows = await this.reports.snapshot(tenantId, asOf);

    const row = await withTenant(this.db, tenantId, async (tx) => {
      const [out] = await tx.update(dailyRuns).set({
        status: stats.errors ? 'failed' : 'done', finishedAt: new Date(), stats, error: stats.errors ? `${stats.errors} loan(s) failed; see the logs` : null,
      }).where(eq(dailyRuns.asOf, asOf)).returning();
      await this.audit.record(tx, { tenantId, actorType: 'system', actorId: null, action: 'collections.daily_run', entityType: 'tenant', entityId: tenantId, after: { as_of: asOf, ...stats } });
      return out!;
    });
    return this.runDto(row);
  }

  async runs(p: Principal): Promise<DailyRunDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => (await tx.select().from(dailyRuns).orderBy(desc(dailyRuns.asOf)).limit(30)).map((r) => this.runDto(r)));
  }

  private async caseStep(tx: Tx, tenantId: string, r: DailyLoanResult, asOf: string): Promise<'opened' | 'resolved' | null> {
    const [live] = await tx.select().from(collectionCases).where(and(eq(collectionCases.loanId, r.loanId), ne(collectionCases.status, 'resolved'))).for('update');
    if (r.daysPastDue === 0) {
      if (!live) return null;
      await tx.update(collectionCases).set({ status: 'resolved', resolution: 'cured', resolvedAt: new Date(), updatedAt: new Date() }).where(eq(collectionCases.id, live.id));
      return 'resolved';
    }
    const brokenBonus = live ? await this.hasBrokenPromise(tx, live.id) : false;
    const priority = Math.round((Number(r.overdueMinor / 100n) * (WEIGHT[r.bucket] ?? 0) * (brokenBonus ? 1.2 : 1)) / 100);
    if (!live) {
      await tx.insert(collectionCases).values({
        id: newId(), tenantId, loanId: r.loanId, borrowerId: r.borrowerId, assignedTo: r.officerId, priorityScore: priority, openedOn: asOf,
        status: r.daysPastDue > 7 ? 'escalated' : 'open',
      });
      return 'opened';
    }
    // Escalation to a field visit at bucket 8-30 (docs/02-PRODUCT.md §7). A live promise keeps the case on `ptp`.
    const status: CaseStatusDto = live.status === 'open' && r.daysPastDue > 7 ? 'escalated' : live.status;
    await tx.update(collectionCases).set({ priorityScore: priority, status, updatedAt: new Date() }).where(eq(collectionCases.id, live.id));
    return null;
  }

  /** Promises whose date has passed are kept, partly kept or broken by what was paid from the day made to the day promised. */
  private async promiseStep(tx: Tx, r: DailyLoanResult, asOf: string): Promise<number> {
    const due = await tx.select().from(promisesToPay).where(and(eq(promisesToPay.loanId, r.loanId), eq(promisesToPay.status, 'open'), lt(promisesToPay.promisedOn, asOf))).for('update');
    for (const ptp of due) {
      const paid = await this.payments.paidBetween(tx, r.loanId, ptp.madeOn, ptp.promisedOn);
      const status = paid >= ptp.amountMinor ? 'kept' : paid > 0n ? 'partially_kept' : 'broken';
      await tx.update(promisesToPay).set({ status, paidMinor: paid, settledOn: asOf }).where(eq(promisesToPay.id, ptp.id));
      await tx.update(collectionCases).set({ status: r.daysPastDue > 7 ? 'escalated' : 'open', updatedAt: new Date() })
        .where(and(eq(collectionCases.id, ptp.caseId), eq(collectionCases.status, 'ptp')));
    }
    return due.length;
  }

  /** T−3, due day, T+1 and T+7 (tenant-configurable) reminders, each with a fresh pay link. */
  private async reminderStep(tx: Tx, tenantId: string, slug: string, r: DailyLoanResult, asOf: string, s: NotificationSettingsDto, lender: string): Promise<number> {
    if (!s.reminders_enabled || !r.unpaid.length) return 0;
    // A case referred to legal is handled by people only: no automated chasers.
    const [legal] = await tx.select({ id: collectionCases.id }).from(collectionCases).where(and(eq(collectionCases.loanId, r.loanId), eq(collectionCases.status, 'legal')));
    if (legal) return 0;
    const [promise] = await tx.select({ id: promisesToPay.id }).from(promisesToPay).where(and(eq(promisesToPay.loanId, r.loanId), eq(promisesToPay.status, 'open')));
    let queued = 0;
    for (const i of r.unpaid) {
      const offset = daysBetween(i.dueOn, asOf);
      if (!s.reminder_offsets.includes(offset)) continue;
      const code: TemplateCode = offset < 0 ? 'REMINDER_BEFORE' : offset === 0 ? 'REMINDER_DUE' : offset < 7 ? 'REMINDER_LATE' : 'REMINDER_ARREARS';
      if (promise && offset > 0) continue; // the borrower has promised a date: no overdue chasers until it passes
      // "Due on <date>" wording quotes that instalment; the week-late wording quotes everything overdue.
      const amount = code === 'REMINDER_ARREARS' ? r.overdueMinor : i.outstandingMinor;
      const dedupeKey = `reminder:${offset}:${r.loanId}:${i.seq}`;
      const link = await this.gateways.issueSystemLink(tx, tenantId, slug, r.loanId, r.officerId);
      const fresh = await this.notifications.queue(tx, {
        tenantId, borrowerId: r.borrowerId, loanId: r.loanId, code, dedupeKey, on: asOf,
        vars: { amount: `${sym(r.currency)}${fmt(amount, r.currency)}`, due_on: i.dueOn, loan_number: r.loanNumber, pay_link: link, lender },
      }, s);
      if (fresh) queued += 1;
    }
    return queued;
  }

  private async resolveFinished(tx: Tx): Promise<number> {
    const open = await tx.select().from(collectionCases).where(ne(collectionCases.status, 'resolved'));
    const states = await this.loans.states(tx, open.map((c) => c.loanId));
    let n = 0;
    for (const c of open) {
      const st = states.get(c.loanId);
      if (st !== 'CLOSED' && st !== 'WRITTEN_OFF') continue;
      await tx.update(collectionCases).set({ status: 'resolved', resolution: st === 'CLOSED' ? 'closed' : 'written_off', resolvedAt: new Date(), updatedAt: new Date() }).where(eq(collectionCases.id, c.id));
      n += 1;
    }
    return n;
  }

  private async hasBrokenPromise(tx: Tx, caseId: string): Promise<boolean> {
    const [b] = await tx.select({ id: promisesToPay.id }).from(promisesToPay).where(and(eq(promisesToPay.caseId, caseId), eq(promisesToPay.status, 'broken'))).limit(1);
    return !!b;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Worklist and cases

  async worklist(p: Principal, q: { assigned_to: string; bucket?: string; status?: CaseStatusDto }): Promise<CaseSummaryDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const who = q.assigned_to === 'me' ? p.userId : q.assigned_to;
      const rows = await tx.select().from(collectionCases).where(and(
        q.status ? eq(collectionCases.status, q.status) : ne(collectionCases.status, 'resolved'),
        who === 'all' ? undefined : who === 'unassigned' ? isNull(collectionCases.assignedTo) : eq(collectionCases.assignedTo, who),
      )).orderBy(desc(collectionCases.priorityScore), collectionCases.openedOn).limit(300);
      const out = await this.summaries(tx, p, rows);
      return q.bucket ? out.filter((c) => c.bucket === q.bucket) : out;
    });
  }

  async getCase(p: Principal, id: string): Promise<CaseDetailDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const c = await this.loadCase(tx, id);
      const [summary] = await this.summaries(tx, p, [c]);
      const actions = await tx.select().from(collectionActions).where(eq(collectionActions.caseId, id)).orderBy(desc(collectionActions.performedAt));
      const promises = await tx.select().from(promisesToPay).where(eq(promisesToPay.caseId, id)).orderBy(desc(promisesToPay.createdAt));
      const names = await userNames(tx, [...actions.map((a) => a.userId), ...promises.map((x) => x.createdBy)]);
      return {
        ...summary!, resolved_at: c.resolvedAt?.toISOString() ?? null, resolution: c.resolution,
        actions: actions.map((a) => ({
          id: a.id, type: a.type, outcome: a.outcome, note: a.note, gps: a.gpsLat !== null && a.gpsLng !== null ? { lat: Number(a.gpsLat), lng: Number(a.gpsLng) } : null,
          user: { id: a.userId, name: names.get(a.userId) ?? null }, performed_at: a.performedAt.toISOString(),
        })),
        promises: promises.map((x) => this.promiseDto(x, names)),
        notifications: await this.notifications.listIn(tx, { loanId: c.loanId }),
      };
    });
  }

  /** A call, visit or message with its outcome. `id` lets the field app replay an offline entry safely. */
  async addAction(p: Principal, caseId: string, body: CollectionActionRequest, meta: RequestMeta, id: string = newId()): Promise<CaseDetailDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const [dup] = await tx.select({ id: collectionActions.id, userId: collectionActions.userId }).from(collectionActions).where(eq(collectionActions.id, id));
      if (dup) {
        if (dup.userId !== p.userId) throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This id is already used');
        return;
      }
      const c = await this.loadCase(tx, caseId, true);
      if (c.status === 'resolved') throw new AppError(409, 'INVALID_STATE', 'This case is resolved');
      const performedAt = body.performed_at ? new Date(body.performed_at) : new Date();
      if (performedAt.getTime() > Date.now() + 5 * 60_000) throw new AppError(422, 'VALIDATION_FAILED', 'The time is in the future');
      await tx.insert(collectionActions).values({
        id, tenantId: p.tenantId, caseId, type: body.type, outcome: body.outcome, note: body.note ?? null,
        gpsLat: body.gps ? body.gps.lat.toFixed(6) : null, gpsLng: body.gps ? body.gps.lng.toFixed(6) : null, userId: p.userId, performedAt,
      });
      await tx.update(collectionCases).set({ lastActionAt: performedAt, updatedAt: new Date() }).where(eq(collectionCases.id, caseId));
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'collection.action', entityType: 'collection_case', entityId: caseId, after: { type: body.type, outcome: body.outcome }, meta });
    });
    return this.getCase(p, caseId);
  }

  /** A promise to pay by a date (within 30 days). A new promise replaces an open one. */
  async promise(p: Principal, caseId: string, body: PromiseToPayRequest, meta: RequestMeta, id: string = newId()): Promise<CaseDetailDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const [dup] = await tx.select({ id: promisesToPay.id }).from(promisesToPay).where(eq(promisesToPay.id, id));
      if (dup) return;
      const c = await this.loadCase(tx, caseId, true);
      if (c.status === 'resolved') throw new AppError(409, 'INVALID_STATE', 'This case is resolved');
      const today = todayInHarare();
      if (body.promised_on < today || daysBetween(today, body.promised_on) > 30) throw new AppError(422, 'VALIDATION_FAILED', 'The promised date must be within the next 30 days');
      const loan = (await this.loans.arrearsOf(tx, [c.loanId])).get(c.loanId)!;
      const amount = parse(body.amount, loan.currency);
      if (amount.amountMinor <= 0n) throw new AppError(422, 'VALIDATION_FAILED', 'The amount must be positive');
      await tx.update(promisesToPay).set({ status: 'cancelled' }).where(and(eq(promisesToPay.caseId, caseId), eq(promisesToPay.status, 'open')));
      await tx.insert(promisesToPay).values({
        id, tenantId: p.tenantId, caseId, loanId: c.loanId, amountMinor: amount.amountMinor, currency: loan.currency, promisedOn: body.promised_on, madeOn: today, createdBy: p.userId,
      });
      await tx.update(collectionCases).set({ status: 'ptp', nextActionOn: addDays(body.promised_on, 1), updatedAt: new Date() }).where(eq(collectionCases.id, caseId));
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'collection.ptp', entityType: 'collection_case', entityId: caseId, after: { amount: body.amount, promised_on: body.promised_on }, meta });
    });
    return this.getCase(p, caseId);
  }

  async update(p: Principal, caseId: string, body: { assigned_to?: string | null | undefined; status?: 'open' | 'escalated' | 'legal' | undefined }, meta: RequestMeta): Promise<CaseDetailDto> {
    await withTenant(this.db, p.tenantId, async (tx) => {
      const c = await this.loadCase(tx, caseId, true);
      if (c.status === 'resolved') throw new AppError(409, 'INVALID_STATE', 'This case is resolved');
      if (body.assigned_to) {
        const [u] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, body.assigned_to), eq(users.status, 'active')));
        if (!u) throw new AppError(422, 'VALIDATION_FAILED', 'No active user with that id');
      }
      await tx.update(collectionCases).set({
        ...(body.assigned_to !== undefined ? { assignedTo: body.assigned_to } : {}), ...(body.status ? { status: body.status } : {}), updatedAt: new Date(),
      }).where(eq(collectionCases.id, caseId));
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'collection.update', entityType: 'collection_case', entityId: caseId, before: { assigned_to: c.assignedTo, status: c.status }, after: { ...body }, meta });
    });
    return this.getCase(p, caseId);
  }

  /** Field app pull: the officer's open cases (masked: names and amounts only). */
  async assignedTo(tx: Tx, p: Principal): Promise<CaseSummaryDto[]> {
    const rows = await tx.select().from(collectionCases).where(and(eq(collectionCases.assignedTo, p.userId), ne(collectionCases.status, 'resolved')))
      .orderBy(desc(collectionCases.priorityScore)).limit(200);
    return this.summaries(tx, p, rows);
  }

  private async summaries(tx: Tx, p: Principal, rows: Case[]): Promise<CaseSummaryDto[]> {
    if (!rows.length) return [];
    const arrears = await this.loans.arrearsOf(tx, rows.map((r) => r.loanId));
    const names = await this.borrowers.namesIn(tx, rows.map((r) => r.borrowerId));
    const staff = await userNames(tx, rows.map((r) => r.assignedTo));
    const today = todayInHarare();
    const promises = await tx.select().from(promisesToPay).where(and(inArray(promisesToPay.caseId, rows.map((r) => r.id)), eq(promisesToPay.status, 'open')));
    const out: CaseSummaryDto[] = [];
    for (const c of rows) {
      const a = arrears.get(c.loanId)!;
      const b = await this.loans.balances(tx, c.loanId, a.agedOn && a.agedOn > today ? a.agedOn : today);
      const ptp = promises.find((x) => x.caseId === c.id);
      out.push({
        id: c.id, loan: { id: c.loanId, loan_number: a.loanNumber, currency: a.currency as 'USD' | 'ZWG' }, borrower: { id: c.borrowerId, name: names.get(c.borrowerId) ?? '' },
        assigned_to: c.assignedTo ? { id: c.assignedTo, name: staff.get(c.assignedTo) ?? null } : null, status: c.status, priority_score: c.priorityScore,
        days_past_due: a.daysPastDue, bucket: a.bucket, overdue: b.overdue, opened_on: c.openedOn, last_action_at: c.lastActionAt?.toISOString() ?? null,
        open_promise: ptp ? { amount: fmt(ptp.amountMinor, ptp.currency), promised_on: ptp.promisedOn } : null,
      });
    }
    return out;
  }

  private promiseDto(x: typeof promisesToPay.$inferSelect, names: Map<string, string>): PromiseToPayDto {
    return {
      id: x.id, amount: fmt(x.amountMinor, x.currency), promised_on: x.promisedOn, made_on: x.madeOn, status: x.status, paid: fmt(x.paidMinor, x.currency),
      created_by: { id: x.createdBy, name: names.get(x.createdBy) ?? null },
    };
  }

  private async loadCase(tx: Tx, id: string, forUpdate = false): Promise<Case> {
    const q = tx.select().from(collectionCases).where(eq(collectionCases.id, id));
    const [row] = forUpdate ? await q.for('update') : await q;
    if (!row) throw new AppError(404, 'NOT_FOUND', 'Case not found');
    return row;
  }

  private runDto(r: typeof dailyRuns.$inferSelect): DailyRunDto {
    return { as_of: r.asOf, status: r.status, stats: r.stats, started_at: r.startedAt.toISOString(), finished_at: r.finishedAt?.toISOString() ?? null, error: r.error };
  }
}

