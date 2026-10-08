import { Inject, Injectable } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import { loanImports, newId, withTenant, type Db, type LoanImportTotals, type Tx } from '@lendgrid/db';
import { money, parse, toDecimalString } from '@lendgrid/money';
import {
  LOAN_IMPORT_COLUMNS, NationalId, ZimMobile,
  type LoanImportCurrencyTotals, type LoanImportRequest, type LoanImportResultDto, type LoanImportRowDto, type LoanImportSummaryDto, type ProductDto, type SimulationDto,
} from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { todayInHarare } from '../../common/business-date.js';
import { csvKey, parseCsvRecords } from '../../common/csv.js';
import { DB } from '../../common/database.js';
import { AuditService, type RequestMeta } from '../audit/index.js';
import { BorrowersService, maskNationalId } from '../borrowers/index.js';
import { activeUserIdsByEmail, userNames, type Principal } from '../identity/index.js';
import { LoansService, type MigrationPlan } from '../loans/index.js';
import { ProductsService } from '../products/index.js';
import { TenancyService } from '../tenancy/index.js';

const MAX_ROWS = 2_000;
const LEGACY = /^[A-Z0-9][A-Z0-9/._-]{0,39}$/;
const DECIMAL = /^\d{1,12}(\.\d{1,2})?$/;
const YES = new Set(['yes', 'y', 'true', '1']);
const NO = new Set(['no', 'n', 'false', '0', '']);
const GENDERS: Record<string, 'female' | 'male' | 'other' | 'undisclosed'> = { f: 'female', female: 'female', m: 'male', male: 'male', other: 'other' };
const LANGUAGES: Record<string, 'en' | 'sn' | 'nd'> = { en: 'en', english: 'en', sn: 'sn', shona: 'sn', nd: 'nd', ndebele: 'nd' };

/** One CSV row, cleaned and checked on its own (no database). */
interface ParsedRow {
  line: number;
  legacyNumber: string | null;
  error: string | null;
  warnings: string[];
  nationalId?: string;
  firstName?: string;
  lastName?: string;
  dateOfBirth?: string | null;
  gender?: 'female' | 'male' | 'other' | 'undisclosed';
  phone?: string | null;
  phoneVerified?: boolean;
  language?: 'en' | 'sn' | 'nd';
  branchCode?: string | null;
  officerEmail?: string | null;
  consent?: boolean;
  productCode?: string;
  principal?: string;
  term?: number;
  disbursedOn?: string;
  repaid?: string;
  statedPrincipal?: string | null;
  statedTotal?: string | null;
}

/** A row that can become a loan, with everything looked up and computed. */
interface Planned {
  row: ParsedRow;
  dto: LoanImportRowDto;
  product: ProductDto;
  plan: MigrationPlan;
  branchId: string | null;
  officerId: string;
  /** Already a borrower in LendGrid (national-ID blind index). */
  inDb: boolean;
}

const fmt = (minor: bigint, currency: string) => toDecimalString(money(minor, currency));
const cleanAmount = (s: string) => s.replace(/[,\s]/g, '').replace(/^(US\$|\$|USD|ZWG|ZiG)/i, '');
const toIsoDate = (s: string) => (/^\d{2}\/\d{2}\/\d{4}$/.test(s) ? `${s.slice(6)}-${s.slice(3, 5)}-${s.slice(0, 2)}` : s);
const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

/**
 * Loan-book migration (docs/runbooks/go-live.md §Migration). A lender's live loans come over as one CSV per cutover.
 * Each row is checked, its schedule rebuilt by loan-engine from the live product version (ProductsService.simulate),
 * the repaid-to-date amount allocated over it (LoansService.planMigration) and the computed balances compared with the
 * lender's stated ones. A dry run stops there and shows the report; the real run creates borrowers (deduplicated by
 * national-ID blind index), loans and one OPENING_BALANCE entry per loan, all in ONE transaction: a file goes in whole
 * or not at all. Re-running the same file skips loans already migrated (legacy numbers are unique per tenant).
 */
@Injectable()
export class MigrationService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
    private readonly borrowers: BorrowersService,
    private readonly loans: LoansService,
    private readonly products: ProductsService,
    private readonly tenancy: TenancyService,
  ) {}

  async import(p: Principal, body: LoanImportRequest, idempotencyKey: string, meta: RequestMeta): Promise<LoanImportResultDto> {
    if (body.cutover_on > todayInHarare()) throw new AppError(422, 'VALIDATION_FAILED', 'The cutover date is in the future', 'Balances must be as at the close of a business day that has ended.');
    const parsed = parseLoanBook(body.csv, body.cutover_on);
    const key = `${p.userId}:${idempotencyKey}`;
    try {
      return await withTenant(this.db, p.tenantId, async (tx) => {
        if (!body.dry_run) {
          const [prior] = await tx.select().from(loanImports).where(eq(loanImports.idempotencyKey, key));
          if (prior) return this.replayed(prior);
        }
        const { rows, planned } = await this.plan(tx, p, body, parsed);
        const importing = planned.filter((x) => x.dto.outcome === 'ready' || (x.dto.outcome === 'mismatch' && body.accept_mismatches));
        const borrowersToCreate = resolveBorrowers(importing);
        const byCurrency = totals(importing);
        const count = (o: LoanImportRowDto['outcome']) => rows.filter((r) => r.outcome === o).length;
        if (body.dry_run) {
          return {
            id: null, dry_run: true, cutover_on: body.cutover_on, by_currency: byCurrency, rows,
            totals: { rows: rows.length, ready: count('ready'), imported: 0, mismatch: count('mismatch'), duplicate: count('duplicate'), rejected: count('rejected'), borrowers_created: borrowersToCreate },
          };
        }

        const importId = newId();
        const notImported = rows.length - importing.length - count('duplicate');
        await tx.insert(loanImports).values({
          id: importId, tenantId: p.tenantId, cutoverOn: body.cutover_on, filename: body.filename ?? null, idempotencyKey: key, rowsTotal: rows.length,
          rowsImported: importing.length, rowsDuplicate: count('duplicate'), rowsRejected: notImported, borrowersCreated: borrowersToCreate, totals: byCurrency, createdBy: p.userId,
        });
        for (const x of importing) {
          const r = x.row;
          const borrower = await this.borrowers.importIndividualIn(tx, p, {
            nationalId: r.nationalId!, firstName: r.firstName!, lastName: r.lastName!, dateOfBirth: r.dateOfBirth ?? null, gender: r.gender!, phone: r.phone ?? null,
            phoneVerifiedOn: r.phoneVerified ? body.cutover_on : null, language: r.language!, branchId: x.branchId, officerId: x.officerId, consent: r.consent!,
          }, meta);
          const loan = await this.loans.createMigrated(tx, {
            tenantId: p.tenantId, userId: p.userId, importId, legacyNumber: r.legacyNumber!, loanNumber: null, borrowerId: borrower.id, branchId: x.branchId,
            officerId: x.officerId, product: x.product, term: r.term!, disbursedOn: r.disbursedOn!, plan: x.plan,
          });
          await this.audit.record(tx, {
            tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'loan.migrate', entityType: 'loan', entityId: loan.id,
            after: {
              import_id: importId, legacy_number: r.legacyNumber, cutover_on: body.cutover_on, principal_outstanding: x.dto.computed!.principal_outstanding,
              ...(x.dto.outcome === 'mismatch' ? { accepted_difference: x.dto.difference } : {}),
            },
            meta,
          });
          x.dto.outcome = 'imported';
          x.dto.loan_id = loan.id;
          x.dto.loan_number = loan.loanNumber;
        }
        await this.audit.record(tx, {
          tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'loan_import.create', entityType: 'loan_import', entityId: importId,
          after: { cutover_on: body.cutover_on, rows: rows.length, imported: importing.length, duplicate: count('duplicate'), rejected: notImported, borrowers_created: borrowersToCreate, by_currency: byCurrency },
          meta,
        });
        return {
          id: importId, dry_run: false, cutover_on: body.cutover_on, by_currency: byCurrency, rows,
          totals: { rows: rows.length, ready: 0, imported: importing.length, mismatch: count('mismatch'), duplicate: count('duplicate'), rejected: count('rejected'), borrowers_created: borrowersToCreate },
        };
      });
    } catch (err) {
      // Two imports of overlapping files at once: the unique legacy number (or borrower ID) stops the second whole.
      if ((err as { cause?: { code?: string } }).cause?.code === '23505' || (err as { code?: string }).code === '23505') {
        throw new AppError(409, 'IMPORT_CONFLICT', 'Another import created some of these loans or borrowers at the same time', 'Run the dry run again; rows already migrated show as duplicates.');
      }
      throw err;
    }
  }

  async list(p: Principal): Promise<LoanImportSummaryDto[]> {
    return withTenant(this.db, p.tenantId, async (tx) => {
      const rows = await tx.select().from(loanImports).orderBy(desc(loanImports.createdAt)).limit(100);
      const names = await userNames(tx, rows.map((r) => r.createdBy));
      return rows.map((r) => ({
        id: r.id, cutover_on: r.cutoverOn, filename: r.filename, rows: { total: r.rowsTotal, imported: r.rowsImported, duplicate: r.rowsDuplicate, rejected: r.rowsRejected },
        borrowers_created: r.borrowersCreated, by_currency: r.totals, created_by: names.get(r.createdBy) ?? r.createdBy, created_at: r.createdAt.toISOString(),
      }));
    });
  }

  /** Looks up and computes every row (reads only). */
  private async plan(tx: Tx, p: Principal, body: LoanImportRequest, parsed: ParsedRow[]): Promise<{ rows: LoanImportRowDto[]; planned: Planned[] }> {
    const ok = parsed.filter((r) => !r.error);
    const products = await this.products.liveByCodeIn(tx, ok.map((r) => r.productCode!));
    const branches = new Map([...(await this.tenancy.branchesIn(tx))].map(([id, b]) => [b.code.toUpperCase(), id]));
    const officers = await activeUserIdsByEmail(tx, ok.map((r) => r.officerEmail).filter((e): e is string => !!e));
    const taken = await this.loans.legacyNumbersTaken(tx, ok.map((r) => r.legacyNumber!));
    const firstLine = new Map<string, number>();
    const rows: LoanImportRowDto[] = [];
    const planned: Planned[] = [];

    for (const r of parsed) {
      const dto: LoanImportRowDto = {
        line: r.line, legacy_number: r.legacyNumber, outcome: 'rejected', message: r.error, borrower: null, product_code: r.productCode ?? null, currency: null,
        principal: null, repaid_to_date: null, computed: null, stated: { principal_outstanding: null, total_outstanding: null },
        difference: { principal_outstanding: null, total_outstanding: null }, loan_id: null, loan_number: null,
      };
      rows.push(dto);
      if (r.error) continue;
      const reject = (message: string) => { dto.message = message; };

      const prior = taken.get(r.legacyNumber!);
      if (prior) { dto.outcome = 'duplicate'; dto.loan_id = prior.id; dto.loan_number = prior.loanNumber; dto.message = 'Already migrated'; continue; }
      const seenAt = firstLine.get(r.legacyNumber!);
      if (seenAt) { reject(`Same legacy loan number as line ${seenAt}`); continue; }
      firstLine.set(r.legacyNumber!, r.line);

      const product = products.get(r.productCode!);
      if (!product) { reject(`No live product with code ${r.productCode}`); continue; }
      const cur = product.currency;
      dto.currency = cur;
      let branchId: string | null = null;
      if (r.branchCode) {
        branchId = branches.get(r.branchCode.toUpperCase()) ?? null;
        if (!branchId) { reject(`No branch with code ${r.branchCode}`); continue; }
      }
      let officerId = p.userId;
      if (r.officerEmail) {
        const id = officers.get(r.officerEmail.toLowerCase());
        if (!id) { reject(`No active user with email ${r.officerEmail}`); continue; }
        officerId = id;
      }

      const principal = parse(r.principal!, cur);
      const repaid = parse(r.repaid!, cur);
      dto.principal = toDecimalString(principal);
      dto.repaid_to_date = toDecimalString(repaid);
      let sim: SimulationDto;
      let plan: MigrationPlan;
      try {
        sim = await this.products.simulateIn(tx, product.id, { amount: dto.principal, term: r.term!, disbursement_date: r.disbursedOn! });
        plan = this.loans.planMigration(product, sim, repaid, body.cutover_on);
      } catch (err) {
        if (err instanceof AppError) { reject([err.title, ...(err.errors ?? []).map((e) => `${e.path}: ${e.message}`), err.detail].filter(Boolean).join('. ')); continue; }
        throw err;
      }

      // The borrower already in LendGrid, if any (repeats within the file are resolved over the rows being imported).
      const existing = await this.borrowers.byNationalIdIn(tx, p, r.nationalId!);
      if (existing && r.consent) r.warnings.push('Existing borrower: their consent records in LendGrid apply, not the file');
      dto.borrower = { name: existing?.displayName ?? `${r.firstName} ${r.lastName}`, national_id_masked: maskNationalId(r.nationalId!)!, existing: !!existing };

      dto.computed = {
        principal_outstanding: fmt(plan.principalOutstandingMinor, cur), interest_fees_due: fmt(plan.interestFeesDueMinor, cur),
        total_outstanding: fmt(plan.totalOutstandingMinor, cur), days_past_due: plan.daysPastDue, next_due_on: plan.nextDueOn, maturity_on: plan.maturityOn,
      };
      const tolerance = parse(body.tolerance, cur).amountMinor;
      const differences: string[] = [];
      const compare = (stated: string | null | undefined, computed: bigint, label: string): string | null => {
        if (!stated) return null;
        const diff = computed - parse(stated, cur).amountMinor;
        if ((diff < 0n ? -diff : diff) > tolerance) differences.push(`${label} differs by ${fmt(diff, cur)}`);
        return fmt(diff, cur);
      };
      dto.stated = { principal_outstanding: r.statedPrincipal ? toDecimalString(parse(r.statedPrincipal, cur)) : null, total_outstanding: r.statedTotal ? toDecimalString(parse(r.statedTotal, cur)) : null };
      dto.difference = {
        principal_outstanding: compare(r.statedPrincipal, plan.principalOutstandingMinor, 'Principal outstanding'),
        total_outstanding: compare(r.statedTotal, plan.totalOutstandingMinor, 'Total outstanding'),
      };
      dto.outcome = differences.length ? 'mismatch' : 'ready';
      dto.message = [...differences, ...r.warnings].join('. ') || null;
      planned.push({ row: r, dto, product, plan, branchId, officerId, inDb: !!existing });
    }
    return { rows, planned };
  }

  private replayed(prior: typeof loanImports.$inferSelect): LoanImportResultDto {
    return {
      id: prior.id, dry_run: false, cutover_on: prior.cutoverOn, by_currency: prior.totals, rows: [],
      totals: { rows: prior.rowsTotal, ready: 0, imported: prior.rowsImported, mismatch: 0, duplicate: prior.rowsDuplicate, rejected: prior.rowsRejected, borrowers_created: prior.borrowersCreated },
    };
  }
}

/**
 * Over the rows being imported, in file order: a national ID not yet in LendGrid creates its borrower at its first row;
 * later rows reuse it. Returns how many borrowers will be created.
 */
function resolveBorrowers(importing: Planned[]): number {
  const first = new Map<string, Planned>();
  let created = 0;
  for (const x of importing) {
    const nid = x.row.nationalId!;
    const earlier = first.get(nid);
    if (earlier) {
      x.dto.borrower = { ...x.dto.borrower!, name: earlier.dto.borrower!.name, existing: true };
      x.dto.message = [x.dto.message, `Same borrower as line ${earlier.row.line}`].filter(Boolean).join('. ');
      continue;
    }
    first.set(nid, x);
    if (!x.inDb) created++;
  }
  return created;
}

function totals(rows: Planned[]): LoanImportTotals {
  const acc = new Map<string, { loans: number; principal: bigint; outstanding: bigint; due: bigint; repaid: bigint }>();
  for (const x of rows) {
    const cur = x.plan.currency;
    const t = acc.get(cur) ?? { loans: 0, principal: 0n, outstanding: 0n, due: 0n, repaid: 0n };
    t.loans++;
    t.principal += x.plan.principalMinor;
    t.outstanding += x.plan.principalOutstandingMinor;
    t.due += x.plan.interestFeesDueMinor;
    t.repaid += parse(x.dto.repaid_to_date!, cur).amountMinor;
    acc.set(cur, t);
  }
  return Object.fromEntries([...acc].map(([cur, t]): [string, LoanImportCurrencyTotals] => [cur, {
    loans: t.loans, principal: fmt(t.principal, cur), principal_outstanding: fmt(t.outstanding, cur), interest_fees_due: fmt(t.due, cur), repaid_to_date: fmt(t.repaid, cur),
  }]));
}

/** Reads the loan-book CSV and checks each row on its own. Throws only for a file that cannot be read at all. */
export function parseLoanBook(csv: string, cutoverOn: string): ParsedRow[] {
  const [header, ...body] = parseCsvRecords(csv);
  if (!header) throw new AppError(422, 'VALIDATION_FAILED', 'The file is empty');
  const cols = header.fields.map(csvKey);
  const missing = LOAN_IMPORT_COLUMNS.required.filter((c) => !cols.includes(c));
  if (missing.length) {
    throw new AppError(422, 'VALIDATION_FAILED', `The file is missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`, 'Start from the template on the migration page.');
  }
  const known = new Set<string>([...LOAN_IMPORT_COLUMNS.required, ...LOAN_IMPORT_COLUMNS.optional]);
  const unknown = cols.filter((c) => c && !known.has(c));
  if (unknown.length) throw new AppError(422, 'VALIDATION_FAILED', `Unknown column${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`, 'Rename or remove them; nothing in the file is ignored silently.');
  if (body.length > MAX_ROWS) throw new AppError(422, 'VALIDATION_FAILED', `At most ${MAX_ROWS} loans per file`, 'Split the book by branch.');

  return body.map((rec) => {
    const get = (c: string) => { const j = cols.indexOf(c); return j >= 0 ? (rec.fields[j] ?? '').trim() : ''; };
    const row: ParsedRow = { line: rec.line, legacyNumber: null, error: null, warnings: [] };
    const fail = (message: string) => { row.error = message; return row; };

    const legacy = get('legacy_loan_number').toUpperCase().replace(/\s+/g, '');
    if (!LEGACY.test(legacy)) return fail('Legacy loan number: 1–40 letters, digits, / . _ or -');
    row.legacyNumber = legacy;
    const nid = NationalId.safeParse(get('national_id'));
    if (!nid.success) return fail('National ID is missing or not in the Zimbabwe format (e.g. 63-123456 A 78)');
    row.nationalId = nid.data;
    row.firstName = get('first_name');
    row.lastName = get('last_name');
    if (!row.firstName || !row.lastName || row.firstName.length > 80 || row.lastName.length > 80) return fail('First name and surname are required (up to 80 characters)');

    const dob = toIsoDate(get('date_of_birth'));
    if (dob && !validDate(dob)) return fail('Date of birth must be YYYY-MM-DD or DD/MM/YYYY');
    row.dateOfBirth = dob || null;
    const gender = get('gender').toLowerCase();
    row.gender = GENDERS[gender] ?? 'undisclosed';
    const language = get('language').toLowerCase();
    if (language && !LANGUAGES[language]) return fail('Language must be en, sn or nd');
    row.language = LANGUAGES[language] ?? 'en';
    const flag = (c: string, label: string): boolean | null => {
      const v = get(c).toLowerCase();
      if (YES.has(v)) return true;
      if (NO.has(v)) return false;
      fail(`${label} must be yes or no`);
      return null;
    };
    const verified = flag('phone_verified', 'Phone verified');
    const consent = flag('consent_data_processing', 'Consent');
    if (verified === null || consent === null) return row;
    row.consent = consent;
    const rawPhone = get('phone');
    if (rawPhone) {
      const phone = ZimMobile.safeParse(rawPhone);
      if (phone.success) row.phone = phone.data;
      else row.warnings.push('Phone left out: not a Zimbabwe mobile number');
    }
    row.phoneVerified = !!row.phone && verified;
    row.branchCode = get('branch_code') || null;
    row.officerEmail = get('officer_email') || null;

    const code = get('product_code').toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{1,19}$/.test(code)) return fail('Product code is missing or invalid');
    row.productCode = code;
    const amount = (c: string, label: string, required: boolean): string | null | false => {
      const v = cleanAmount(get(c));
      if (!v) { if (required) fail(`${label} is required`); return required ? false : null; }
      if (!DECIMAL.test(v)) { fail(`${label} must be an amount like 500.00`); return false; }
      return v;
    };
    const principal = amount('principal', 'Principal', true);
    const repaid = amount('repaid_to_date', 'Repaid to date', true);
    const statedPrincipal = amount('stated_principal_outstanding', 'Stated principal outstanding', false);
    const statedTotal = amount('stated_total_outstanding', 'Stated total outstanding', false);
    if (principal === false || repaid === false || statedPrincipal === false || statedTotal === false) return row;
    row.principal = principal!;
    row.repaid = repaid!;
    row.statedPrincipal = statedPrincipal;
    row.statedTotal = statedTotal;

    const term = Number(get('term'));
    if (!Number.isInteger(term) || term < 1 || term > 600) return fail('Term must be a whole number of the product’s term units');
    row.term = term;
    const disbursed = toIsoDate(get('disbursed_on'));
    if (!validDate(disbursed)) return fail('Disbursed on must be YYYY-MM-DD or DD/MM/YYYY');
    if (disbursed > cutoverOn) return fail('Disbursed after the cutover date: capture it in LendGrid instead');
    row.disbursedOn = disbursed;
    return row;
  });
}

