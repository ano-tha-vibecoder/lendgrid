import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gte, lte } from 'drizzle-orm';
import { exports as exportsTable, newId, portfolioSnapshots, withTenant, type Db, type ExportType, type Tx } from '@lendgrid/db';
import { money, toDecimalString } from '@lendgrid/money';
import {
  PAR_DEFINITION, type BookDto, type ExportDto, type FlowsDto, type OfficerReportDto, type ParDto, type ParTrendDto, type PortfolioReportDto, type ReportSummaryDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { todayInHarare } from '../../common/business-date.js';
import { DB } from '../../common/database.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService } from '../borrowers/index.js';
import { FilesService } from '../files/index.js';
import { userNames, type Principal } from '../identity/index.js';
import { LoansService, type PortfolioRow } from '../loans/index.js';
import { PaymentsService } from '../payments/index.js';
import { TenancyService } from '../tenancy/index.js';

type Snap = typeof portfolioSnapshots.$inferSelect;
type Currency = 'USD' | 'ZWG';
const fmt = (minor: bigint, currency: string) => toDecimalString(money(minor, currency));
/** Basis points, rounded half up; 0 when there is no book. */
export const bps = (part: bigint, whole: bigint) => (whole <= 0n ? 0 : Number((part * 20_000n + whole) / (2n * whole)));
const firstOfMonth = (d: string) => `${d.slice(0, 8)}01`;

/** A spreadsheet-safe CSV cell: quoted when needed, and never read as a formula (CSV injection). */
export function csvCell(v: string | number | bigint | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csv = (rows: (string | number | bigint | null | undefined)[][]) => `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

interface BookAcc { active: number; outstanding: bigint; arrears: bigint; par1: bigint; par30: bigint; par90: bigint; par1n: number; par30n: number; par90n: number; female: number }
interface FlowAcc { disbursedCount: number; disbursed: bigint; due: bigint; collected: bigint; closed: number }
const emptyBook = (): BookAcc => ({ active: 0, outstanding: 0n, arrears: 0n, par1: 0n, par30: 0n, par90: 0n, par1n: 0, par30n: 0, par90n: 0, female: 0 });
const emptyFlows = (): FlowAcc => ({ disbursedCount: 0, disbursed: 0n, due: 0n, collected: 0n, closed: 0 });

/**
 * Reporting (docs/02-PRODUCT.md §6.1 I). The daily job writes one snapshot per business date from LoansService
 * .portfolioRows; dashboards read snapshots only. Exports are built from the same loan rows, so the PAR reconciliation
 * export adds up, loan by loan, to exactly what the dashboard shows for that date.
 */
@Injectable()
export class ReportsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly loans: LoansService,
    private readonly payments: PaymentsService,
    private readonly borrowers: BorrowersService,
    private readonly files: FilesService,
    private readonly tenancy: TenancyService,
  ) {
    // Export rows and their CSV file are written in the same transaction (the file first: exports.file_id references it).
    this.files.registerOwner('export', async () => true);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Snapshots

  /**
   * Rebuilds the snapshot for a business date (delete + insert in one transaction) and finalises the previous date's
   * flows. The daily job runs early in the morning, so date D's book is measured at the start of D but D's flows
   * (payments, payouts) only complete when D ends: the next morning's run recomputes them, keeping D's book as it was.
   * Returns the number of rows written for `asOf`.
   */
  async snapshot(tenantId: string, asOf: string): Promise<number> {
    await withTenant(this.db, tenantId, (tx) => this.finaliseFlows(tx, tenantId, addDaysIso(asOf, -1)));
    return withTenant(this.db, tenantId, async (tx) => {
      const rows = await this.loans.portfolioRows(tx, asOf);
      const collected = await this.payments.collectedOn(tx, asOf);
      const genders = await this.borrowers.gendersIn(tx, rows.filter((r) => r.live).map((r) => r.borrowerId));
      const groups = new Map<string, { branchId: string | null; productCode: string; officerId: string; currency: string; book: BookAcc; flows: FlowAcc }>();
      for (const r of rows) {
        const key = `${r.branchId}|${r.productCode}|${r.officerId}|${r.currency}`;
        const g = groups.get(key) ?? { branchId: r.branchId, productCode: r.productCode, officerId: r.officerId, currency: r.currency, book: emptyBook(), flows: emptyFlows() };
        groups.set(key, g);
        if (r.live) addToBook(g.book, r, genders.get(r.borrowerId) === 'female');
        if (r.disbursedOn === asOf) { g.flows.disbursedCount += 1; g.flows.disbursed += r.principalMinor; }
        g.flows.due += r.dueOnDateMinor;
        g.flows.collected += collected.get(r.loanId) ?? 0n;
        if (r.closedOnDate) g.flows.closed += 1;
      }
      await tx.delete(portfolioSnapshots).where(eq(portfolioSnapshots.asOf, asOf));
      const values = [...groups.values()]
        .filter((g) => g.book.active || g.flows.disbursedCount || g.flows.due || g.flows.collected || g.flows.closed)
        .map((g) => ({
          id: newId(), tenantId, asOf, branchId: g.branchId, productCode: g.productCode, officerId: g.officerId, currency: g.currency,
          activeLoans: g.book.active, outstandingPrincipalMinor: g.book.outstanding, arrearsMinor: g.book.arrears, par1Minor: g.book.par1, par30Minor: g.book.par30,
          par90Minor: g.book.par90, par1Loans: g.book.par1n, par30Loans: g.book.par30n, par90Loans: g.book.par90n, femaleActiveLoans: g.book.female,
          disbursedCount: g.flows.disbursedCount, disbursedMinor: g.flows.disbursed, dueMinor: g.flows.due, collectedMinor: g.flows.collected, closedLoans: g.flows.closed,
        }));
      if (values.length) await tx.insert(portfolioSnapshots).values(values);
      return values.length;
    });
  }

  /** Rewrites a past date's flow columns from the completed day, keeping its book columns. No-op without a snapshot. */
  private async finaliseFlows(tx: Tx, tenantId: string, day: string): Promise<void> {
    const prior = await tx.select().from(portfolioSnapshots).where(eq(portfolioSnapshots.asOf, day));
    if (!prior.length) return;
    const rows = await this.loans.portfolioRows(tx, day);
    const collected = await this.payments.collectedOn(tx, day);
    const key = (b: string | null, pc: string, o: string | null, c: string) => `${b}|${pc}|${o}|${c}`;
    const merged = new Map<string, Omit<typeof portfolioSnapshots.$inferInsert, 'id' | 'tenantId' | 'asOf'>>();
    for (const s of prior) {
      const { id: _i, tenantId: _t, asOf: _a, createdAt: _c, ...rest } = s;
      merged.set(key(s.branchId, s.productCode, s.officerId, s.currency), { ...rest, disbursedCount: 0, disbursedMinor: 0n, dueMinor: 0n, collectedMinor: 0n, closedLoans: 0 });
    }
    for (const r of rows) {
      const k = key(r.branchId, r.productCode, r.officerId, r.currency);
      const g = merged.get(k) ?? {
        branchId: r.branchId, productCode: r.productCode, officerId: r.officerId, currency: r.currency, activeLoans: 0, outstandingPrincipalMinor: 0n, arrearsMinor: 0n,
        par1Minor: 0n, par30Minor: 0n, par90Minor: 0n, par1Loans: 0, par30Loans: 0, par90Loans: 0, femaleActiveLoans: 0,
        disbursedCount: 0, disbursedMinor: 0n, dueMinor: 0n, collectedMinor: 0n, closedLoans: 0,
      };
      if (r.disbursedOn === day) { g.disbursedCount! += 1; g.disbursedMinor = (g.disbursedMinor ?? 0n) + r.principalMinor; }
      g.dueMinor = (g.dueMinor ?? 0n) + r.dueOnDateMinor;
      g.collectedMinor = (g.collectedMinor ?? 0n) + (collected.get(r.loanId) ?? 0n);
      if (r.closedOnDate) g.closedLoans! += 1;
      merged.set(k, g);
    }
    await tx.delete(portfolioSnapshots).where(eq(portfolioSnapshots.asOf, day));
    const values = [...merged.values()]
      .filter((g) => g.activeLoans || g.disbursedCount || g.dueMinor || g.collectedMinor || g.closedLoans)
      .map((g) => ({ ...g, id: newId(), tenantId, asOf: day } as typeof portfolioSnapshots.$inferInsert));
    if (values.length) await tx.insert(portfolioSnapshots).values(values);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Reports

  async summary(p: Principal, q: { from?: string | undefined; to?: string | undefined; currency: Currency }): Promise<ReportSummaryDto> {
    const to = q.to ?? todayInHarare();
    const from = q.from ?? firstOfMonth(to);
    if (from > to) throw new AppError(422, 'VALIDATION_FAILED', '`from` is after `to`');
    return withTenant(this.db, p.tenantId, async (tx) => {
      const asOf = await this.latestOn(tx, to, q.currency);
      const book = asOf ? await this.snaps(tx, q.currency, asOf, asOf) : [];
      const period = await this.snaps(tx, q.currency, from, to);
      return {
        currency: q.currency, as_of: asOf, from, to, book: asOf ? bookDto(sumBook(book), q.currency) : null, flows: flowsDto(sumFlows(period), q.currency),
        par_definition: PAR_DEFINITION,
      };
    });
  }

  async portfolio(p: Principal, q: { as_of?: string | undefined; group_by: 'branch' | 'product' | 'officer' | 'none'; currency: Currency }): Promise<PortfolioReportDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const asOf = await this.latestOn(tx, q.as_of ?? todayInHarare(), q.currency);
      if (!asOf) return { currency: q.currency, as_of: null, group_by: q.group_by, groups: [], total: null, par_definition: PAR_DEFINITION };
      const rows = await this.snaps(tx, q.currency, asOf, asOf);
      const labels = await this.labels(tx, q.group_by, rows);
      const keyOf = (s: Snap) => (q.group_by === 'branch' ? s.branchId : q.group_by === 'product' ? s.productCode : q.group_by === 'officer' ? s.officerId : 'all');
      const byKey = new Map<string | null, Snap[]>();
      for (const s of rows) byKey.set(keyOf(s), [...(byKey.get(keyOf(s)) ?? []), s]);
      const groups = [...byKey.entries()]
        .map(([key, list]) => ({ key, label: labels.get(key ?? '') ?? (q.group_by === 'none' ? 'All loans' : 'Unassigned'), ...bookDto(sumBook(list), q.currency) }))
        .filter((g) => g.active_loans > 0)
        .sort((a, b) => Number(BigInt(b.outstanding_principal.replace('.', '')) - BigInt(a.outstanding_principal.replace('.', ''))));
      return { currency: q.currency, as_of: asOf, group_by: q.group_by, groups, total: bookDto(sumBook(rows), q.currency), par_definition: PAR_DEFINITION };
    });
  }

  async parTrend(p: Principal, q: { from?: string | undefined; to?: string | undefined; currency: Currency }): Promise<ParTrendDto> {
    const to = q.to ?? todayInHarare();
    const from = q.from ?? addDaysIso(to, -89);
    return withTenant(this.db, p.tenantId, async (tx) => {
      const rows = await this.snaps(tx, q.currency, from, to);
      const days = [...new Set(rows.map((r) => r.asOf))].sort();
      return {
        currency: q.currency, par_definition: PAR_DEFINITION,
        points: days.map((d) => {
          const day = rows.filter((r) => r.asOf === d);
          const b = sumBook(day);
          const f = sumFlows(day);
          return {
            as_of: d, outstanding_principal: fmt(b.outstanding, q.currency), par1_bps: bps(b.par1, b.outstanding), par30_bps: bps(b.par30, b.outstanding), par90_bps: bps(b.par90, b.outstanding),
            disbursed: fmt(f.disbursed, q.currency), collected: fmt(f.collected, q.currency), due: fmt(f.due, q.currency),
          };
        }),
      };
    });
  }

  async officers(p: Principal, q: { from?: string | undefined; to?: string | undefined; currency: Currency }): Promise<OfficerReportDto> {
    const to = q.to ?? todayInHarare();
    const from = q.from ?? firstOfMonth(to);
    return withTenant(this.db, p.tenantId, async (tx) => {
      const asOf = await this.latestOn(tx, to, q.currency);
      const book = asOf ? await this.snaps(tx, q.currency, asOf, asOf) : [];
      const period = await this.snaps(tx, q.currency, from, to);
      const ids = [...new Set([...book, ...period].map((s) => s.officerId))];
      const names = await userNames(tx, ids);
      const rows = ids.map((id) => ({
        officer: { id, name: (id && names.get(id)) || 'Unassigned' },
        book: bookDto(sumBook(book.filter((s) => s.officerId === id)), q.currency),
        flows: flowsDto(sumFlows(period.filter((s) => s.officerId === id)), q.currency),
      })).sort((a, b) => b.book.active_loans - a.book.active_loans);
      return { currency: q.currency, as_of: asOf, from, to, rows };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Exports

  async createExport(p: Principal, body: { type: ExportType; currency: Currency; as_of?: string | undefined }, meta: RequestMeta): Promise<ExportDto> {
    const id = newId();
    await withTenant(this.db, p.tenantId, async (tx) => {
      // Default: the latest daily run, so the export matches what the dashboard shows now.
      const asOf = body.as_of ?? (await this.latestOn(tx, '9999-12-31', body.currency)) ?? todayInHarare();
      const rows = (await this.loans.portfolioRows(tx, asOf)).filter((r) => r.currency === body.currency);
      const built = await this.build(tx, body.type, rows, asOf, body.currency);
      const fileId = await this.files.storeGenerated(tx, p, { ownerType: 'export', ownerId: id, kind: 'export', mime: 'text/csv', data: Buffer.from(`﻿${built.csv}`, 'utf8') });
      await tx.insert(exportsTable).values({
        id, tenantId: p.tenantId, type: body.type, params: { as_of: asOf, currency: body.currency }, status: 'ready', fileId, rowCount: built.rowCount, totals: built.totals, createdBy: p.userId,
      });
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'export.create', entityType: 'export', entityId: id, after: { type: body.type, as_of: asOf, rows: built.rowCount }, meta });
      // Loan-level exports carry borrower names.
      if (body.type !== 'rbz_return') await this.audit.logPiiAccess(tx, { tenantId: p.tenantId, actorId: p.userId, entityType: 'export', entityId: id, fields: ['borrower_name'], meta });
    });
    return (await this.listExports(p)).find((e) => e.id === id)!;
  }

  async listExports(p: Principal): Promise<ExportDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const rows = await tx.select().from(exportsTable).orderBy(desc(exportsTable.createdAt)).limit(50);
      const names = await userNames(tx, rows.map((r) => r.createdBy));
      return rows.map((r) => ({
        id: r.id, type: r.type, params: r.params, status: r.status, row_count: r.rowCount, totals: r.totals, error: r.error,
        created_by: { id: r.createdBy, name: names.get(r.createdBy) ?? null }, created_at: r.createdAt.toISOString(),
      }));
    });
  }

  async exportLink(p: Principal, id: string, meta: RequestMeta): Promise<{ url: string; expires_at: string }> {
    const row = await withTenant(this.db, p.tenantId, async (tx) => {
      const [r] = await tx.select().from(exportsTable).where(eq(exportsTable.id, id));
      if (!r || !r.fileId) throw new AppError(404, 'NOT_FOUND', 'Export not found');
      await this.audit.record(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'export.download', entityType: 'export', entityId: id, meta });
      return r;
    });
    return this.files.linkFor(p.tenantId, row.fileId!, { type: 'export', id });
  }

  private async build(tx: Tx, type: ExportType, rows: PortfolioRow[], asOf: string, currency: Currency): Promise<{ csv: string; rowCount: number; totals: Record<string, string | number> }> {
    const names = await this.borrowers.namesIn(tx, rows.map((r) => r.borrowerId));
    const officers = await userNames(tx, rows.map((r) => r.officerId));
    const branches = await this.tenancy.branchesIn(tx);
    const m = (v: bigint) => fmt(v, currency);
    const live = rows.filter((r) => r.live);
    if (type === 'loan_tape') {
      const header = ['loan_number', 'legacy_loan_number', 'borrower', 'branch', 'product_code', 'product', 'officer', 'currency', 'state', 'principal', 'disbursed_on', 'maturity_on', 'term', 'term_unit', 'apr_bps',
        'days_past_due', 'arrears_bucket', 'principal_outstanding', 'interest_outstanding', 'fees_outstanding', 'penalties_outstanding', 'arrears', 'paid_to_date', 'next_due_on', 'next_due_amount'];
      const body = rows.map((r) => [r.loanNumber, r.legacyNumber ?? '', names.get(r.borrowerId) ?? '', r.branchId ? branches.get(r.branchId)?.code ?? '' : '', r.productCode, r.productName, officers.get(r.officerId) ?? '',
        r.currency, r.state, m(r.principalMinor), r.disbursedOn, r.maturityOn, r.term, r.termUnit, r.aprBps, r.daysPastDue, r.bucket, m(r.principalOutstandingMinor),
        m(r.outstanding.interest), m(r.outstanding.fee), m(r.outstanding.penalty), m(r.arrearsMinor), m(r.paidToDateMinor), r.nextDue?.dueOn ?? '', r.nextDue ? m(r.nextDue.amountMinor) : '']);
      const outstanding = rows.reduce((s, r) => s + r.principalOutstandingMinor, 0n);
      return { csv: csv([header, ...body]), rowCount: body.length, totals: { as_of: asOf, loans: body.length, principal_outstanding: m(outstanding) } };
    }
    if (type === 'arrears') {
      const late = live.filter((r) => r.daysPastDue > 0).sort((a, b) => b.daysPastDue - a.daysPastDue);
      const lastPaid = await this.payments.lastPaidOn(tx, late.map((r) => r.loanId));
      const header = ['loan_number', 'borrower', 'branch', 'officer', 'currency', 'days_past_due', 'arrears_bucket', 'arrears', 'principal_outstanding', 'last_payment_on', 'next_due_on'];
      const body = late.map((r) => [r.loanNumber, names.get(r.borrowerId) ?? '', r.branchId ? branches.get(r.branchId)?.code ?? '' : '', officers.get(r.officerId) ?? '', r.currency,
        r.daysPastDue, r.bucket, m(r.arrearsMinor), m(r.principalOutstandingMinor), lastPaid.get(r.loanId) ?? '', r.nextDue?.dueOn ?? '']);
      return { csv: csv([header, ...body]), rowCount: body.length, totals: { as_of: asOf, loans: body.length, arrears: m(late.reduce((s, r) => s + r.arrearsMinor, 0n)) } };
    }
    if (type === 'par_reconciliation') {
      // Loan by loan, then the totals and the dashboard's figures for the same date with the difference.
      const b = emptyBook();
      for (const r of live) addToBook(b, r, false);
      const snap = sumBook(await this.snaps(tx, currency, asOf, asOf));
      const header = ['loan_number', 'borrower', 'currency', 'days_past_due', 'principal_outstanding', 'in_par1', 'in_par30', 'in_par90'];
      const body = live.map((r) => [r.loanNumber, names.get(r.borrowerId) ?? '', r.currency, r.daysPastDue, m(r.principalOutstandingMinor), r.daysPastDue > 0 ? 1 : 0, r.daysPastDue > 30 ? 1 : 0, r.daysPastDue > 90 ? 1 : 0]);
      const line = (label: string, a: bigint, ratio: number, s: bigint) => [label, '', currency, '', m(a), `${(ratio / 100).toFixed(2)}%`, `dashboard ${m(s)}`, `difference ${m(a - s)}`];
      const totals = [
        [], ['# totals as of', asOf, PAR_DEFINITION],
        line('outstanding_principal', b.outstanding, 10_000, snap.outstanding),
        line('par1', b.par1, bps(b.par1, b.outstanding), snap.par1), line('par30', b.par30, bps(b.par30, b.outstanding), snap.par30), line('par90', b.par90, bps(b.par90, b.outstanding), snap.par90),
      ];
      return {
        csv: csv([header, ...body, ...totals]), rowCount: body.length,
        totals: { as_of: asOf, loans: body.length, outstanding_principal: m(b.outstanding), par1: m(b.par1), par30: m(b.par30), par90: m(b.par90), par30_bps: bps(b.par30, b.outstanding) },
      };
    }
    // rbz_return: aggregates only (no names). DRAFT layout until partners share the RBZ return templates.
    const genders = await this.borrowers.gendersIn(tx, live.map((r) => r.borrowerId));
    const band = (minor: bigint) => (minor < 10_000n ? 'under 100' : minor < 50_000n ? '100-499' : minor < 100_000n ? '500-999' : '1000 and over');
    const agg = new Map<string, { n: number; value: bigint; par30: bigint }>();
    const add = (k: string, r: PortfolioRow) => {
      const a = agg.get(k) ?? { n: 0, value: 0n, par30: 0n };
      a.n += 1;
      a.value += r.principalOutstandingMinor;
      if (r.daysPastDue > 30) a.par30 += r.principalOutstandingMinor;
      agg.set(k, a);
    };
    for (const r of live) {
      add(`segment|${r.segment}`, r);
      add(`gender|${genders.get(r.borrowerId) ?? 'undisclosed'}`, r);
      add(`size (${currency} principal)|${band(r.principalMinor)}`, r);
      add(`bucket|${r.bucket}`, r);
    }
    const header = ['# DRAFT RBZ return extract: layout to be replaced with the partner/RBZ template', `as_of ${asOf}`, currency];
    const cols = ['dimension', 'value', 'loans', 'outstanding_principal', 'par30_principal'];
    const body = [...agg.entries()].sort().map(([k, a]) => { const [dim, val] = k.split('|'); return [dim, val, a.n, m(a.value), m(a.par30)]; });
    return { csv: csv([header, cols, ...body]), rowCount: body.length, totals: { as_of: asOf, live_loans: live.length } };
  }

  // ---------------------------------------------------------------------------------------------------------------

  private async latestOn(tx: Tx, on: string, currency: Currency): Promise<string | null> {
    const [r] = await tx.select({ asOf: portfolioSnapshots.asOf }).from(portfolioSnapshots)
      .where(and(lte(portfolioSnapshots.asOf, on), eq(portfolioSnapshots.currency, currency))).orderBy(desc(portfolioSnapshots.asOf)).limit(1);
    return r?.asOf ?? null;
  }

  private snaps(tx: Tx, currency: Currency, from: string, to: string): Promise<Snap[]> {
    return tx.select().from(portfolioSnapshots).where(and(eq(portfolioSnapshots.currency, currency), gte(portfolioSnapshots.asOf, from), lte(portfolioSnapshots.asOf, to)));
  }

  private async labels(tx: Tx, by: string, rows: Snap[]): Promise<Map<string, string>> {
    if (by === 'branch') return new Map([...(await this.tenancy.branchesIn(tx)).entries()].map(([id, b]) => [id, `${b.name} (${b.code})`]));
    if (by === 'officer') return new Map([...(await userNames(tx, rows.map((r) => r.officerId))).entries()]);
    if (by === 'product') return new Map(rows.map((r) => [r.productCode, r.productCode]));
    return new Map([['all', 'All loans']]);
  }
}

function addToBook(b: BookAcc, r: PortfolioRow, female: boolean): void {
  b.active += 1;
  b.outstanding += r.principalOutstandingMinor;
  b.arrears += r.arrearsMinor;
  if (female) b.female += 1;
  if (r.daysPastDue > 0) { b.par1 += r.principalOutstandingMinor; b.par1n += 1; }
  if (r.daysPastDue > 30) { b.par30 += r.principalOutstandingMinor; b.par30n += 1; }
  if (r.daysPastDue > 90) { b.par90 += r.principalOutstandingMinor; b.par90n += 1; }
}

function sumBook(rows: Snap[]): BookAcc {
  const b = emptyBook();
  for (const s of rows) {
    b.active += s.activeLoans; b.outstanding += s.outstandingPrincipalMinor; b.arrears += s.arrearsMinor; b.par1 += s.par1Minor; b.par30 += s.par30Minor; b.par90 += s.par90Minor;
    b.par1n += s.par1Loans; b.par30n += s.par30Loans; b.par90n += s.par90Loans; b.female += s.femaleActiveLoans;
  }
  return b;
}

function sumFlows(rows: Snap[]): FlowAcc {
  const f = emptyFlows();
  for (const s of rows) { f.disbursedCount += s.disbursedCount; f.disbursed += s.disbursedMinor; f.due += s.dueMinor; f.collected += s.collectedMinor; f.closed += s.closedLoans; }
  return f;
}

function bookDto(b: BookAcc, currency: string): BookDto {
  const par = (amount: bigint, loans: number): ParDto => ({ amount: fmt(amount, currency), loans, ratio_bps: bps(amount, b.outstanding) });
  return {
    active_loans: b.active, outstanding_principal: fmt(b.outstanding, currency), arrears: fmt(b.arrears, currency),
    par1: par(b.par1, b.par1n), par30: par(b.par30, b.par30n), par90: par(b.par90, b.par90n), female_active_loans: b.female,
  };
}

function flowsDto(f: FlowAcc, currency: string): FlowsDto {
  return {
    disbursed_count: f.disbursedCount, disbursed: fmt(f.disbursed, currency), due: fmt(f.due, currency), collected: fmt(f.collected, currency),
    collection_rate_bps: f.due > 0n ? bps(f.collected, f.due) : null, closed_loans: f.closed,
  };
}

function addDaysIso(d: string, n: number): string {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
