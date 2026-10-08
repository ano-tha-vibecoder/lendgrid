import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import {
  CHART_OF_ACCOUNTS, journalEntries, journalLines, ledgerAccounts, newId, users, type JournalEntryType, type Tx,
} from '@lendgrid/db';
import { money, toDecimalString, type Money } from '@lendgrid/money';
import type { JournalEntryDto, LedgerAccountDto, TrialBalanceDto } from '@lendgrid/schemas';
import { AppError } from '../../common/app-error.js';
import { AuditService, type RequestMeta } from '../audit/index.js';

export interface PostingLine {
  /** Chart code, e.g. LOAN_PRINCIPAL_RECEIVABLE or DISBURSEMENT_CLEARING:ECOCASH. The currency comes from the amount. */
  account: string;
  debit?: Money;
  credit?: Money;
  /** Loan sub-ledger key; defaults to the entry's loanId. */
  loanId?: string | null;
}

export interface PostingRequest {
  tenantId: string;
  entryType: Exclude<JournalEntryType, 'REVERSAL'>;
  /** Business date (Africa/Harare), YYYY-MM-DD. */
  effectiveOn: string;
  loanId?: string | null;
  source?: { type: string; id: string | null } | null;
  memo?: string;
  /** null for system postings (jobs, webhooks). */
  postedBy: string | null;
  /** Unique per tenant. Re-posting the same request with the same key returns the original entry. */
  idempotencyKey: string;
  lines: PostingLine[];
}

export interface ReversalRequest {
  tenantId: string;
  entryId: string;
  effectiveOn: string;
  postedBy: string | null;
  memo: string;
  idempotencyKey: string;
  meta?: RequestMeta;
}

export interface PostedEntry {
  id: string;
  /** True when the idempotency key matched an earlier identical posting and nothing new was written. */
  replayed: boolean;
}

interface NormalisedLine {
  account: string;
  currency: string;
  debitMinor: bigint;
  creditMinor: bigint;
  loanId: string | null;
}

const TEMPLATE = new Map(CHART_OF_ACCOUNTS.map((a) => [a.code, a]));
const unbalanced = (detail: string) => new AppError(422, 'JOURNAL_UNBALANCED', 'Journal entry does not balance', detail);

/**
 * The only writer of journal rows (CLAUDE.md rule 3). Every method takes the caller's transaction, so the
 * posting commits or rolls back together with the state change it records. The database re-checks the
 * balance at commit (deferred trigger) and refuses UPDATE/DELETE, so this class is not the last line of defence.
 */
@Injectable()
export class LedgerService {
  constructor(private readonly audit: AuditService) {}

  async post(tx: Tx, req: PostingRequest): Promise<PostedEntry> {
    const lines = this.normalise(req.lines, req.loanId ?? null);
    const fingerprint = this.fingerprint({
      entryType: req.entryType, effectiveOn: req.effectiveOn, loanId: req.loanId ?? null, source: req.source ?? null,
      memo: req.memo ?? '', lines,
    });
    const replay = await this.findByKey(tx, req.idempotencyKey, fingerprint);
    if (replay) return replay;
    const id = await this.insert(tx, {
      tenantId: req.tenantId, entryType: req.entryType, effectiveOn: req.effectiveOn, loanId: req.loanId ?? null,
      sourceType: req.source?.type ?? null, sourceId: req.source?.id ?? null, reversesEntryId: null, memo: req.memo ?? '',
      postedBy: req.postedBy, idempotencyKey: req.idempotencyKey, fingerprint,
    }, lines);
    return { id, replayed: false };
  }

  /** Posts the mirror image of an entry. Each entry can be reversed once; a reversal cannot itself be reversed. */
  async reverse(tx: Tx, req: ReversalRequest): Promise<PostedEntry> {
    // No row lock: the app role has no UPDATE on journal tables (which FOR UPDATE needs). Two concurrent
    // reversals are stopped by UNIQUE (tenant_id, reverses_entry_id) instead; the loser's transaction fails.
    const [entry] = await tx.select().from(journalEntries).where(eq(journalEntries.id, req.entryId));
    if (!entry) throw new AppError(404, 'NOT_FOUND', 'Journal entry not found');
    const fingerprint = this.fingerprint({ reverses: entry.id, effectiveOn: req.effectiveOn, memo: req.memo });
    const replay = await this.findByKey(tx, req.idempotencyKey, fingerprint);
    if (replay) return replay;
    if (entry.entryType === 'REVERSAL') {
      throw new AppError(422, 'VALIDATION_FAILED', 'A reversal cannot be reversed', 'Post the original transaction again instead.');
    }
    const [already] = await tx.select({ id: journalEntries.id }).from(journalEntries).where(eq(journalEntries.reversesEntryId, entry.id));
    if (already) throw new AppError(409, 'ALREADY_REVERSED', 'This entry has already been reversed', `Reversal ${already.id}`);

    const original = await tx
      .select({ code: ledgerAccounts.code, currency: journalLines.currency, debit: journalLines.debitMinor, credit: journalLines.creditMinor, loanId: journalLines.loanId })
      .from(journalLines)
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, journalLines.accountId))
      .where(eq(journalLines.entryId, entry.id))
      .orderBy(asc(journalLines.id));
    const lines: NormalisedLine[] = original.map((l) => ({
      account: l.code, currency: l.currency, debitMinor: l.credit, creditMinor: l.debit, loanId: l.loanId,
    }));
    const id = await this.insert(tx, {
      tenantId: req.tenantId, entryType: 'REVERSAL', effectiveOn: req.effectiveOn, loanId: entry.loanId, sourceType: 'journal_entry',
      sourceId: entry.id, reversesEntryId: entry.id, memo: req.memo, postedBy: req.postedBy, idempotencyKey: req.idempotencyKey, fingerprint,
    }, lines);
    await this.audit.record(tx, {
      tenantId: req.tenantId, actorType: req.postedBy ? 'user' : 'system', actorId: req.postedBy, action: 'journal.reverse',
      entityType: 'journal_entry', entityId: entry.id, after: { reversal_entry_id: id, effective_on: req.effectiveOn }, ...(req.meta ? { meta: req.meta } : {}),
    });
    return { id, replayed: false };
  }

  /** Creates any template accounts missing for `currency`. Called when a product in that currency goes live. */
  async ensureChart(tx: Tx, tenantId: string, currency: string): Promise<void> {
    await tx
      .insert(ledgerAccounts)
      .values(CHART_OF_ACCOUNTS.map((a) => ({ id: newId(), tenantId, code: a.code, currency, type: a.type, name: a.name })))
      .onConflictDoNothing({ target: [ledgerAccounts.tenantId, ledgerAccounts.code, ledgerAccounts.currency] });
  }

  async accounts(tx: Tx, currency?: string): Promise<LedgerAccountDto[]> {
    const rows = await tx
      .select()
      .from(ledgerAccounts)
      .where(currency ? eq(ledgerAccounts.currency, currency) : undefined)
      .orderBy(asc(ledgerAccounts.currency), asc(ledgerAccounts.code));
    return rows.map((a) => ({ id: a.id, code: a.code, currency: a.currency as 'USD' | 'ZWG', type: a.type, name: a.name }));
  }

  async trialBalance(tx: Tx, currency: 'USD' | 'ZWG', asOf: string): Promise<TrialBalanceDto> {
    const sums = await tx
      .select({
        accountId: journalLines.accountId,
        debits: sql<string>`coalesce(sum(${journalLines.debitMinor}), 0)::text`,
        credits: sql<string>`coalesce(sum(${journalLines.creditMinor}), 0)::text`,
      })
      .from(journalLines)
      .innerJoin(journalEntries, eq(journalEntries.id, journalLines.entryId))
      .where(and(eq(journalLines.currency, currency), lte(journalEntries.effectiveOn, asOf)))
      .groupBy(journalLines.accountId);
    const byAccount = new Map(sums.map((s) => [s.accountId, { debits: BigInt(s.debits), credits: BigInt(s.credits) }]));
    const dec = (minor: bigint) => toDecimalString(money(minor, currency));
    let totalDebits = 0n;
    let totalCredits = 0n;
    const rows = (await this.accounts(tx, currency)).map((a) => {
      const s = byAccount.get(a.id) ?? { debits: 0n, credits: 0n };
      totalDebits += s.debits;
      totalCredits += s.credits;
      return { ...a, debits: dec(s.debits), credits: dec(s.credits), balance: dec(s.debits - s.credits) };
    });
    return { currency, as_of: asOf, rows, totals: { debits: dec(totalDebits), credits: dec(totalCredits) }, balanced: totalDebits === totalCredits };
  }

  /** Debits minus credits on one chart account for one loan's sub-ledger (e.g. principal still owed). */
  async loanBalance(tx: Tx, loanId: string, code: string): Promise<bigint> {
    const [row] = await tx
      .select({ balance: sql<string>`coalesce(sum(${journalLines.debitMinor} - ${journalLines.creditMinor}), 0)::text` })
      .from(journalLines)
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, journalLines.accountId))
      .where(and(eq(journalLines.loanId, loanId), eq(ledgerAccounts.code, code)));
    return BigInt(row?.balance ?? '0');
  }

  /** Debits minus credits on one chart account per loan, for entries effective on or before `asOf` (reporting). */
  async loanBalances(tx: Tx, loanIds: readonly string[], code: string, asOf: string): Promise<Map<string, bigint>> {
    if (!loanIds.length) return new Map();
    const rows = await tx
      .select({ loanId: journalLines.loanId, balance: sql<string>`coalesce(sum(${journalLines.debitMinor} - ${journalLines.creditMinor}), 0)::text` })
      .from(journalLines)
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, journalLines.accountId))
      .innerJoin(journalEntries, eq(journalEntries.id, journalLines.entryId))
      .where(and(inArray(journalLines.loanId, [...loanIds]), eq(ledgerAccounts.code, code), lte(journalEntries.effectiveOn, asOf)))
      .groupBy(journalLines.loanId);
    return new Map(rows.map((r) => [r.loanId!, BigInt(r.balance)]));
  }

  /** Debits minus credits on one chart account in one currency, for entries effective on or before `asOf`. */
  async accountBalance(tx: Tx, code: string, currency: string, asOf: string): Promise<bigint> {
    const [row] = await tx
      .select({ balance: sql<string>`coalesce(sum(${journalLines.debitMinor} - ${journalLines.creditMinor}), 0)::text` })
      .from(journalLines)
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, journalLines.accountId))
      .innerJoin(journalEntries, eq(journalEntries.id, journalLines.entryId))
      .where(and(eq(ledgerAccounts.code, code), eq(journalLines.currency, currency), lte(journalEntries.effectiveOn, asOf)));
    return BigInt(row?.balance ?? '0');
  }

  async entries(tx: Tx, filter: { loanId?: string; limit: number }): Promise<JournalEntryDto[]> {
    const rows = await tx
      .select()
      .from(journalEntries)
      .where(filter.loanId ? eq(journalEntries.loanId, filter.loanId) : undefined)
      .orderBy(desc(journalEntries.effectiveOn), desc(journalEntries.postedAt))
      .limit(filter.limit);
    return this.decorate(tx, rows);
  }

  async entry(tx: Tx, id: string): Promise<JournalEntryDto> {
    const rows = await tx.select().from(journalEntries).where(eq(journalEntries.id, id));
    if (!rows.length) throw new AppError(404, 'NOT_FOUND', 'Journal entry not found');
    return (await this.decorate(tx, rows))[0]!;
  }

  private normalise(lines: PostingLine[], entryLoanId: string | null): NormalisedLine[] {
    if (lines.length < 2) throw unbalanced('An entry needs at least two lines.');
    const totals = new Map<string, bigint>();
    const out = lines.map((l, i) => {
      const amount = l.debit ?? l.credit;
      if (!amount || (l.debit && l.credit)) throw unbalanced(`Line ${i + 1} must have exactly one of debit or credit.`);
      if (amount.amountMinor <= 0n) throw unbalanced(`Line ${i + 1} must be a positive amount.`);
      if (!TEMPLATE.has(l.account)) throw new AppError(422, 'LEDGER_ACCOUNT_UNKNOWN', `Unknown ledger account ${l.account}`);
      const signed = l.debit ? amount.amountMinor : -amount.amountMinor;
      totals.set(amount.currency, (totals.get(amount.currency) ?? 0n) + signed);
      return {
        account: l.account, currency: amount.currency, debitMinor: l.debit ? amount.amountMinor : 0n,
        creditMinor: l.credit ? amount.amountMinor : 0n, loanId: l.loanId === undefined ? entryLoanId : l.loanId,
      };
    });
    for (const [currency, net] of totals) {
      if (net !== 0n) throw unbalanced(`${currency} debits and credits differ by ${toDecimalString(money(net < 0n ? -net : net, currency))}.`);
    }
    return out;
  }

  private fingerprint(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).digest('hex');
  }

  private async findByKey(tx: Tx, key: string, fingerprint: string): Promise<PostedEntry | null> {
    const [existing] = await tx
      .select({ id: journalEntries.id, fingerprint: journalEntries.fingerprint })
      .from(journalEntries)
      .where(eq(journalEntries.idempotencyKey, key));
    if (!existing) return null;
    if (existing.fingerprint !== fingerprint) {
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key already used', 'This key was used for a different posting.');
    }
    return { id: existing.id, replayed: true };
  }

  private async insert(tx: Tx, entry: Omit<typeof journalEntries.$inferInsert, 'id'>, lines: NormalisedLine[]): Promise<string> {
    const currencies = [...new Set(lines.map((l) => l.currency))];
    const lookup = () =>
      tx
        .select({ id: ledgerAccounts.id, code: ledgerAccounts.code, currency: ledgerAccounts.currency })
        .from(ledgerAccounts)
        .where(and(inArray(ledgerAccounts.code, [...new Set(lines.map((l) => l.account))]), inArray(ledgerAccounts.currency, currencies)));
    const find = (rows: Awaited<ReturnType<typeof lookup>>, l: NormalisedLine) => rows.find((a) => a.code === l.account && a.currency === l.currency);
    let accounts = await lookup();
    if (lines.some((l) => !find(accounts, l))) {
      // First posting in a currency: create its chart from the template, then look again.
      for (const c of currencies) await this.ensureChart(tx, entry.tenantId, c);
      accounts = await lookup();
    }
    const accountId = (l: NormalisedLine) => find(accounts, l)!.id;

    const id = newId();
    await tx.insert(journalEntries).values({ ...entry, id });
    await tx.insert(journalLines).values(
      lines.map((l) => ({
        tenantId: entry.tenantId, entryId: id, accountId: accountId(l), loanId: l.loanId, currency: l.currency,
        debitMinor: l.debitMinor, creditMinor: l.creditMinor,
      })),
    );
    return id;
  }

  private async decorate(tx: Tx, rows: (typeof journalEntries.$inferSelect)[]): Promise<JournalEntryDto[]> {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const lines = await tx
      .select({ entryId: journalLines.entryId, code: ledgerAccounts.code, loanId: journalLines.loanId, currency: journalLines.currency, debit: journalLines.debitMinor, credit: journalLines.creditMinor })
      .from(journalLines)
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, journalLines.accountId))
      .where(inArray(journalLines.entryId, ids))
      .orderBy(asc(journalLines.id));
    const reversals = await tx
      .select({ id: journalEntries.id, reverses: journalEntries.reversesEntryId })
      .from(journalEntries)
      .where(inArray(journalEntries.reversesEntryId, ids));
    const posters = rows.map((r) => r.postedBy).filter((x): x is string => x !== null);
    const people = posters.length ? await tx.select({ id: users.id, name: users.fullName }).from(users).where(inArray(users.id, posters)) : [];
    return rows.map((r) => ({
      id: r.id,
      entry_type: r.entryType,
      effective_on: r.effectiveOn,
      posted_at: r.postedAt.toISOString(),
      loan_id: r.loanId,
      source: r.sourceType ? { type: r.sourceType, id: r.sourceId } : null,
      reverses_entry_id: r.reversesEntryId,
      reversed_by_entry_id: reversals.find((x) => x.reverses === r.id)?.id ?? null,
      memo: r.memo,
      posted_by: r.postedBy ? (people.find((p) => p.id === r.postedBy)?.name ?? r.postedBy) : null,
      lines: lines
        .filter((l) => l.entryId === r.id)
        .map((l) => ({
          account_code: l.code, loan_id: l.loanId, currency: l.currency,
          debit: toDecimalString(money(l.debit, l.currency)), credit: toDecimalString(money(l.credit, l.currency)),
        })),
    }));
  }
}
