import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, max } from 'drizzle-orm';
import { loanProducts, newId, withTenant, type Db, type StoredFeeRule, type StoredPenalty, type Tx } from '@lendgrid/db';
import {
  addDays, AprError, computeAPR, generateSchedule, ScheduleInputError, scheduleCashflows, type FeeRule as EngineFeeRule, type ScheduleInput,
} from '@lendgrid/loan-engine';
import { add, money, parse, toDecimalString, type Money } from '@lendgrid/money';
import {
  ProductCreateRequest, type FeeRule, type PenaltyRule, type ProductDto, type ProductPatchRequest, type ProductStatus, type SimulateRequest,
  type SimulationDto,
} from '@lendgrid/schemas';
import { parsePolicyExpression, PolicyExpressionError } from '@lendgrid/scoring';
import { AppError } from '../../common/app-error.js';
import { DB } from '../../common/database.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import type { Principal } from '../identity/index.js';
import { LedgerService } from '../ledger/index.js';

type Row = typeof loanProducts.$inferSelect;

const notFound = () => new AppError(404, 'NOT_FOUND', 'Product not found');
const dec = (minor: bigint, currency: string) => toDecimalString(money(minor, currency));

/** Weak ETag over the draft revision: `W/"<id>:<revision>"`. */
export const productEtag = (p: Pick<ProductDto, 'id' | 'revision'>) => `W/"${p.id}:${p.revision}"`;

function toDto(r: Row): ProductDto {
  const c = r.currency;
  return {
    id: r.id,
    code: r.code,
    version: r.version,
    status: r.status,
    revision: r.revision,
    name: r.name,
    segment: r.segment,
    currency: c as 'USD' | 'ZWG',
    borrower_types: r.borrowerTypes as ProductDto['borrower_types'],
    min_amount: dec(r.minAmountMinor, c),
    max_amount: dec(r.maxAmountMinor, c),
    min_term: r.minTerm,
    max_term: r.maxTerm,
    term_unit: r.termUnit,
    repayment_frequency: r.repaymentFrequency,
    interest_method: r.interestMethod,
    interest_rate_bps: r.interestRateBps,
    interest_rate_period: r.interestRatePeriod,
    grace_periods: r.gracePeriods,
    fees: r.fees.map((f): FeeRule => (f.type === 'percent' ? f : { code: f.code, type: 'fixed', amount: dec(BigInt(f.amount_minor), c), timing: f.timing })),
    penalty: r.penalty ? toPenaltyDto(r.penalty, c) : null,
    allocation_order: r.allocationOrder as ProductDto['allocation_order'],
    scorecard_version: r.scorecardVersion,
    policy: r.policy as ProductDto['policy'],
    created_at: r.createdAt.toISOString(),
    activated_at: r.activatedAt?.toISOString() ?? null,
    retired_at: r.retiredAt?.toISOString() ?? null,
  };
}

function toPenaltyDto(p: StoredPenalty, currency: string): PenaltyRule {
  const common = { per: p.per, grace_days: p.grace_days, cap_bps_of_principal: p.cap_bps_of_principal };
  return p.type === 'percent_of_arrears'
    ? { type: 'percent_of_arrears', value_bps: p.value_bps, ...common }
    : { type: 'fixed', amount: dec(BigInt(p.amount_minor), currency), ...common };
}

/** Rule expressions are checked against the fact list on save, so a typo fails here and not at scoring time. */
function assertRules(t: ProductCreateRequest): void {
  const errors = (t.policy.rules ?? []).flatMap((r, i) => {
    try {
      parsePolicyExpression(r.when);
      return [];
    } catch (err) {
      return [{ path: `policy.rules.${i}.when`, message: err instanceof PolicyExpressionError ? `${err.message} (at character ${err.position + 1})` : 'Invalid rule' }];
    }
  });
  const ids = (t.policy.rules ?? []).map((r) => r.id);
  if (new Set(ids).size !== ids.length) errors.push({ path: 'policy.rules', message: 'Rule ids must be unique' });
  // Instant approval (docs/11 §1): the ceiling is in the product's currency and inside its amount range.
  const instant = t.policy.instant_decision?.approve;
  if (instant) {
    const ceiling = parse(instant.max_amount, t.currency).amountMinor;
    if (ceiling < parse(t.min_amount, t.currency).amountMinor || ceiling > parse(t.max_amount, t.currency).amountMinor) {
      errors.push({ path: 'policy.instant_decision.approve.max_amount', message: `Between ${t.min_amount} and ${t.max_amount} ${t.currency}` });
    }
  }
  if (errors.length) throw new AppError(422, 'VALIDATION_FAILED', 'Invalid policy rule', undefined, errors);
}

/** Validated API terms → column values. Amounts are parsed with the product's currency (packages/money). */
function toColumns(t: ProductCreateRequest) {
  assertRules(t);
  const minor = (d: string) => parse(d, t.currency).amountMinor;
  return {
    name: t.name,
    segment: t.segment,
    currency: t.currency,
    borrowerTypes: t.borrower_types,
    minAmountMinor: minor(t.min_amount),
    maxAmountMinor: minor(t.max_amount),
    minTerm: t.min_term,
    maxTerm: t.max_term,
    termUnit: t.term_unit,
    repaymentFrequency: t.repayment_frequency,
    interestMethod: t.interest_method,
    interestRateBps: t.interest_rate_bps,
    interestRatePeriod: t.interest_rate_period,
    gracePeriods: t.grace_periods,
    fees: t.fees.map((f): StoredFeeRule =>
      f.type === 'percent'
        ? { code: f.code, type: 'percent', value_bps: f.value_bps, timing: f.timing }
        : { code: f.code, type: 'fixed', amount_minor: minor(f.amount).toString(), timing: f.timing },
    ),
    penalty: t.penalty
      ? ((): StoredPenalty => {
          const p = t.penalty;
          const common = { per: p.per, grace_days: p.grace_days, cap_bps_of_principal: p.cap_bps_of_principal };
          return p.type === 'percent_of_arrears'
            ? { type: 'percent_of_arrears', value_bps: p.value_bps, ...common }
            : { type: 'fixed', amount_minor: minor(p.amount).toString(), ...common };
        })()
      : null,
    allocationOrder: t.allocation_order,
    scorecardVersion: t.scorecard_version,
    policy: t.policy,
  };
}

/** The terms of a row, in request shape, so a patch can be merged and re-validated as a whole. */
function termsOf(dto: ProductDto): ProductCreateRequest {
  const { id: _i, version: _v, status: _s, revision: _r, created_at: _c, activated_at: _a, retired_at: _t, ...terms } = dto;
  return terms;
}

/** Product row → loan-engine input for one simulated loan. */
export function scheduleInput(r: Row, principal: Money, term: number, disbursementDate: string): ScheduleInput {
  const fees: EngineFeeRule[] = r.fees.map((f) =>
    f.type === 'percent'
      ? { code: f.code, type: 'percent', valueBps: f.value_bps, timing: f.timing }
      : { code: f.code, type: 'fixed', amountMinor: BigInt(f.amount_minor), timing: f.timing },
  );
  const base = {
    principal, interestMethod: r.interestMethod, interestRateBps: r.interestRateBps, interestRatePeriod: r.interestRatePeriod,
    disbursementDate, fees,
  };
  if (r.repaymentFrequency === 'bullet') return { ...base, repaymentFrequency: 'bullet', term: { count: term, unit: r.termUnit } };
  return {
    ...base,
    repaymentFrequency: r.repaymentFrequency,
    numberOfInstallments: r.repaymentFrequency === 'fortnightly' ? term / 2 : term,
    gracePeriods: r.gracePeriods,
  };
}

@Injectable()
export class ProductsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly ledger: LedgerService,
  ) {}

  async list(p: Principal, status?: ProductStatus): Promise<ProductDto[]> {
    const rows = await withTenant(this.db, p.tenantId, (tx) =>
      tx
        .select()
        .from(loanProducts)
        .where(status ? eq(loanProducts.status, status) : undefined)
        .orderBy(asc(loanProducts.code), desc(loanProducts.version)),
    );
    return rows.map(toDto);
  }

  async get(p: Principal, id: string): Promise<ProductDto> {
    return withTenant(this.db, p.tenantId, async (tx) => toDto(await this.load(tx, id)));
  }

  async create(p: Principal, body: ProductCreateRequest, meta: RequestMeta): Promise<ProductDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const [taken] = await tx.select({ id: loanProducts.id }).from(loanProducts).where(eq(loanProducts.code, body.code)).limit(1);
      if (taken) throw new AppError(409, 'PRODUCT_CODE_TAKEN', `Product code ${body.code} is already in use`, 'Open that product and create a new version instead.');
      const [row] = await tx
        .insert(loanProducts)
        .values({ id: newId(), tenantId: p.tenantId, code: body.code, version: 1, status: 'draft', createdBy: p.userId, ...toColumns(body) })
        .returning();
      await this.record(tx, p, 'product.create', row!, meta, { code: row!.code, version: 1 });
      return toDto(row!);
    });
  }

  async patch(p: Principal, id: string, body: ProductPatchRequest, ifMatch: string | undefined, meta: RequestMeta): Promise<ProductDto> {
    if (!ifMatch) throw new AppError(428, 'PRECONDITION_REQUIRED', 'If-Match header required', 'Send the ETag from your last read of this product.');
    return withTenant(this.db, p.tenantId, async (tx) => {
      const current = await this.load(tx, id, true);
      if (current.status !== 'draft') throw new AppError(409, 'PRODUCT_NOT_DRAFT', 'Only drafts can be edited', 'Create a new version to change a live product.');
      const dto = toDto(current);
      if (ifMatch !== productEtag(dto)) {
        throw new AppError(412, 'PRECONDITION_FAILED', 'This product changed since you loaded it', 'Reload it, then make your change again.');
      }
      const merged = ProductCreateRequest.safeParse({ ...termsOf(dto), ...body });
      if (!merged.success) {
        throw new AppError(422, 'VALIDATION_FAILED', 'Validation failed', undefined, merged.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
      }
      const [row] = await tx
        .update(loanProducts)
        .set({ ...toColumns(merged.data), revision: current.revision + 1 })
        .where(and(eq(loanProducts.id, id), eq(loanProducts.revision, current.revision)))
        .returning();
      await this.record(tx, p, 'product.update', row!, meta, { fields: Object.keys(body), revision: row!.revision });
      return toDto(row!);
    });
  }

  /** Makes a draft the live version of its code; the previous live version (if any) is retired in the same transaction. */
  async activate(p: Principal, id: string, meta: RequestMeta): Promise<ProductDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const draft = await this.load(tx, id, true);
      if (draft.status !== 'draft') throw new AppError(409, 'PRODUCT_NOT_DRAFT', `This version is already ${draft.status}`);
      const now = new Date();
      const retired = await tx
        .update(loanProducts)
        .set({ status: 'retired', retiredBy: p.userId, retiredAt: now })
        .where(and(eq(loanProducts.code, draft.code), eq(loanProducts.status, 'active')))
        .returning({ id: loanProducts.id, version: loanProducts.version });
      const [row] = await tx
        .update(loanProducts)
        .set({ status: 'active', activatedBy: p.userId, activatedAt: now })
        .where(eq(loanProducts.id, id))
        .returning();
      // A product in a new currency needs that currency's chart before its first disbursement posts.
      await this.ledger.ensureChart(tx, p.tenantId, row!.currency);
      await this.record(tx, p, 'product.activate', row!, meta, { code: row!.code, version: row!.version, retired_version: retired[0]?.version ?? null });
      return toDto(row!);
    });
  }

  /** Starts a new draft version from the latest version of a product. */
  async revise(p: Principal, id: string, meta: RequestMeta): Promise<ProductDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const source = await this.load(tx, id);
      const [draft] = await tx
        .select({ id: loanProducts.id, version: loanProducts.version })
        .from(loanProducts)
        .where(and(eq(loanProducts.code, source.code), eq(loanProducts.status, 'draft')));
      if (draft) throw new AppError(409, 'PRODUCT_DRAFT_EXISTS', `Version ${draft.version} of ${source.code} is already a draft`, `Edit draft ${draft.id} instead.`);
      const [{ latest }] = (await tx.select({ latest: max(loanProducts.version) }).from(loanProducts).where(eq(loanProducts.code, source.code))) as [{ latest: number }];
      const { id: _id, version: _v, status: _s, revision: _r, createdBy: _c, createdAt: _ca, activatedBy: _ab, activatedAt: _aa, retiredBy: _rb, retiredAt: _ra, ...terms } = source;
      const [row] = await tx
        .insert(loanProducts)
        .values({ ...terms, id: newId(), version: latest + 1, status: 'draft', createdBy: p.userId })
        .returning();
      await this.record(tx, p, 'product.revise', row!, meta, { code: row!.code, version: row!.version, from_version: source.version });
      return toDto(row!);
    });
  }

  async retire(p: Principal, id: string, meta: RequestMeta): Promise<ProductDto> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const current = await this.load(tx, id, true);
      if (current.status !== 'active') throw new AppError(409, 'PRODUCT_NOT_ACTIVE', 'Only the live version can be retired');
      const [row] = await tx
        .update(loanProducts)
        .set({ status: 'retired', retiredBy: p.userId, retiredAt: new Date() })
        .where(eq(loanProducts.id, id))
        .returning();
      await this.record(tx, p, 'product.retire', row!, meta, { code: row!.code, version: row!.version });
      return toDto(row!);
    });
  }

  /** Schedule, total cost and APR for one loan under this product version. Pure: nothing is stored. */
  async simulate(p: Principal, id: string, body: SimulateRequest): Promise<SimulationDto> {
    return withTenant(this.db, p.tenantId, (tx) => this.simulateIn(tx, id, body));
  }

  /** `simulate` inside the caller's transaction (loan-book import). */
  async simulateIn(tx: Tx, id: string, body: SimulateRequest): Promise<SimulationDto> {
    const row = await this.load(tx, id);
    const principal = parse(body.amount, row.currency);
    const errors: { path: string; message: string }[] = [];
    if (principal.amountMinor < row.minAmountMinor || principal.amountMinor > row.maxAmountMinor) {
      errors.push({ path: 'amount', message: `Between ${dec(row.minAmountMinor, row.currency)} and ${dec(row.maxAmountMinor, row.currency)} ${row.currency}` });
    }
    if (body.term < row.minTerm || body.term > row.maxTerm) {
      errors.push({ path: 'term', message: `Between ${row.minTerm} and ${row.maxTerm} ${row.termUnit}s` });
    }
    if (row.repaymentFrequency === 'fortnightly' && body.term % 2 !== 0) {
      errors.push({ path: 'term', message: 'Fortnightly loans run for an even number of weeks' });
    }
    if (errors.length) throw new AppError(422, 'OUTSIDE_PRODUCT_LIMITS', 'Outside this product’s limits', undefined, errors);

    try {
      const s = generateSchedule(scheduleInput(row, principal, body.term, body.disbursement_date));
      const d = (m: Money) => toDecimalString(m);
      return {
        product_id: row.id,
        product_version: row.version,
        currency: row.currency as 'USD' | 'ZWG',
        principal: d(s.principal),
        net_disbursed: d(s.netDisbursed),
        fees: s.fees.map((f) => ({ code: f.code, timing: f.timing, amount: d(f.amount) })),
        installments: s.installments.map((i) => ({
          seq: i.seq, due_on: i.dueOn, principal: d(i.principalDue), interest: d(i.interestDue), fee: d(i.feeDue), total: d(i.totalDue),
          closing_principal: d(i.closingPrincipal),
        })),
        totals: { principal: d(s.totals.principal), interest: d(s.totals.interest), fees: d(s.totals.fees), repayable: d(s.totals.repayable) },
        total_cost: d(add(s.totals.interest, s.totals.fees)),
        apr_bps: computeAPR(scheduleCashflows(s)),
        maturity_on: s.installments.at(-1)?.dueOn ?? addDays(body.disbursement_date, 0),
      };
    } catch (err) {
      if (err instanceof ScheduleInputError || err instanceof AprError) throw new AppError(422, 'VALIDATION_FAILED', 'Cannot build a schedule', err.message);
      throw err;
    }
  }

  /** The live version of each product code, inside the caller's transaction (loan-book import). */
  async liveByCodeIn(tx: Tx, codes: readonly string[]): Promise<Map<string, ProductDto>> {
    if (!codes.length) return new Map();
    const rows = await tx.select().from(loanProducts).where(and(inArray(loanProducts.code, [...new Set(codes)]), eq(loanProducts.status, 'active')));
    return new Map(rows.map((r) => [r.code, toDto(r)]));
  }

  private async load(tx: Tx, id: string, forUpdate = false): Promise<Row> {
    const q = tx.select().from(loanProducts).where(eq(loanProducts.id, id));
    const [row] = forUpdate ? await q.for('update') : await q;
    if (!row) throw notFound();
    return row;
  }

  private record(tx: Tx, p: Principal, action: string, row: Row, meta: RequestMeta, after: Record<string, unknown>) {
    return this.audit.record(tx, {
      tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action, entityType: 'loan_product', entityId: row.id, after, meta,
    });
  }
}
