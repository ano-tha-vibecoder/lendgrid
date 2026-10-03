/**
 * LedgerService against a real Postgres (PGlite) as lendgrid_app: the service checks and the database's
 * deferred balance trigger together. Property tests generate arbitrary postings.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_TENANTS, journalEntries, withTenant, type Db } from '@lendgrid/db';
import { money } from '@lendgrid/money';
import { loadConfig } from '../src/config.js';
import { openDatabase, type Database } from '../src/common/database.js';
import { AppError } from '../src/common/app-error.js';
import { AuditService } from '../src/modules/audit/index.js';
import { LedgerService, type PostingLine } from '../src/modules/ledger/index.js';

const [A, B] = DEMO_TENANTS.map((t) => t.id) as [string, string];
let database: Database;
let db: Db;
const ledger = new LedgerService(new AuditService());

beforeAll(async () => {
  database = await openDatabase(
    loadConfig({
      NODE_ENV: 'test', DATABASE_URL: 'pglite://memory', JWT_SECRET: randomBytes(32).toString('hex'),
      DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    }),
  );
  db = database.db;
});

afterAll(() => database?.close());

const ACCOUNTS = ['LOAN_PRINCIPAL_RECEIVABLE', 'INTEREST_RECEIVABLE', 'FEE_INCOME', 'INTEREST_INCOME', 'SUSPENSE', 'COLLECTION_CLEARING:ECOCASH', 'DISBURSEMENT_CLEARING:CASH'];
const usd = (minor: bigint) => money(minor, 'USD');

const post = (tenantId: string, lines: PostingLine[], key: string = randomUUID()) =>
  withTenant(db, tenantId, (tx) =>
    ledger.post(tx, { tenantId, entryType: 'ADJUSTMENT', effectiveOn: '2026-10-01', postedBy: null, idempotencyKey: key, lines }),
  );

const trialBalanced = async (tenantId: string, currency: 'USD' | 'ZWG') =>
  withTenant(db, tenantId, (tx) => ledger.trialBalance(tx, currency, '2099-12-31'));

/** A balanced entry: random debits, then credits that split the same total across random accounts. */
const balancedLines = fc
  .record({
    debits: fc.array(fc.record({ account: fc.constantFrom(...ACCOUNTS), amount: fc.bigInt({ min: 1n, max: 10_000_000n }) }), { minLength: 1, maxLength: 4 }),
    creditAccounts: fc.array(fc.constantFrom(...ACCOUNTS), { minLength: 1, maxLength: 4 }),
    weights: fc.array(fc.integer({ min: 1, max: 100 }), { minLength: 4, maxLength: 4 }),
  })
  .map(({ debits, creditAccounts, weights }) => {
    const total = debits.reduce((s, d) => s + d.amount, 0n);
    const n = creditAccounts.length;
    const w = weights.slice(0, n).map(BigInt);
    const wsum = w.reduce((s, x) => s + x, 0n);
    const parts = w.map((x) => (total * x) / wsum);
    parts[n - 1]! += total - parts.reduce((s, x) => s + x, 0n);
    const lines: PostingLine[] = [
      ...debits.map((d) => ({ account: d.account, debit: usd(d.amount) })),
      ...creditAccounts.map((a, i) => ({ account: a, credit: usd(parts[i]!) })).filter((l) => l.credit.amountMinor > 0n),
    ];
    return lines;
  })
  .filter((lines) => lines.length >= 2);

describe('LedgerService.post', () => {
  it('property: any balanced posting is accepted and the trial balance stays balanced', async () => {
    await fc.assert(
      fc.asyncProperty(balancedLines, async (lines) => {
        await post(A, lines);
        expect((await trialBalanced(A, 'USD')).balanced).toBe(true);
      }),
      { numRuns: 40 },
    );
  });

  it('property: any unbalanced posting is rejected and writes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(balancedLines, fc.bigInt({ min: 1n, max: 1_000n }), async (lines, skew) => {
        const before = await withTenant(db, A, async (tx) => (await tx.select({ id: journalEntries.id }).from(journalEntries)).length);
        const [first, ...rest] = lines;
        const skewed = { ...first!, debit: usd(first!.debit!.amountMinor + skew) };
        await expect(post(A, [skewed, ...rest])).rejects.toMatchObject({ code: 'JOURNAL_UNBALANCED' });
        expect(await withTenant(db, A, async (tx) => (await tx.select({ id: journalEntries.id }).from(journalEntries)).length)).toBe(before);
      }),
      { numRuns: 25 },
    );
  });

  it('balances each currency separately', async () => {
    await expect(
      post(A, [
        { account: 'LOAN_PRINCIPAL_RECEIVABLE', debit: usd(1_000n) },
        { account: 'DISBURSEMENT_CLEARING:CASH', credit: money(1_000n, 'ZWG') },
      ]),
    ).rejects.toMatchObject({ code: 'JOURNAL_UNBALANCED' });
    await post(A, [
      { account: 'LOAN_PRINCIPAL_RECEIVABLE', debit: usd(1_000n) },
      { account: 'DISBURSEMENT_CLEARING:CASH', credit: usd(1_000n) },
      { account: 'LOAN_PRINCIPAL_RECEIVABLE', debit: money(70_000n, 'ZWG') },
      { account: 'DISBURSEMENT_CLEARING:CASH', credit: money(70_000n, 'ZWG') },
    ]);
    expect((await trialBalanced(A, 'ZWG')).balanced).toBe(true);
  });

  it('rejects unknown accounts, one-line entries, zero and two-sided lines', async () => {
    await expect(post(A, [{ account: 'PETTY_CASH', debit: usd(1n) }, { account: 'SUSPENSE', credit: usd(1n) }])).rejects.toMatchObject({ code: 'LEDGER_ACCOUNT_UNKNOWN' });
    await expect(post(A, [{ account: 'SUSPENSE', debit: usd(1n) }])).rejects.toMatchObject({ code: 'JOURNAL_UNBALANCED' });
    await expect(post(A, [{ account: 'SUSPENSE', debit: usd(0n) }, { account: 'FEE_INCOME', credit: usd(0n) }])).rejects.toBeInstanceOf(AppError);
    await expect(
      post(A, [{ account: 'SUSPENSE', debit: usd(5n), credit: usd(5n) }, { account: 'FEE_INCOME', credit: usd(5n) }]),
    ).rejects.toMatchObject({ code: 'JOURNAL_UNBALANCED' });
  });

  it('is idempotent: the same key and body returns the first entry; the same key with a different body is refused', async () => {
    const key = `pay:${randomUUID()}`;
    const lines = [{ account: 'COLLECTION_CLEARING:ECOCASH', debit: usd(2_500n) }, { account: 'SUSPENSE', credit: usd(2_500n) }];
    const first = await post(A, lines, key);
    const again = await post(A, lines, key);
    expect(again).toEqual({ id: first.id, replayed: true });
    await expect(post(A, [{ ...lines[0]!, debit: usd(2_501n) }, { ...lines[1]!, credit: usd(2_501n) }], key)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });

  it('keeps tenants apart: the same idempotency key in another tenant is a different entry', async () => {
    const key = `shared:${randomUUID()}`;
    const lines = [{ account: 'FEE_RECEIVABLE', debit: usd(100n) }, { account: 'FEE_INCOME', credit: usd(100n) }];
    const a = await post(A, lines, key);
    const b = await post(B, lines, key);
    expect(b.id).not.toBe(a.id);
    await expect(withTenant(db, B, (tx) => ledger.entry(tx, a.id))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('LedgerService.reverse', () => {
  it('property: posting then reversing leaves every account where it was', async () => {
    await fc.assert(
      fc.asyncProperty(balancedLines, async (lines) => {
        const before = await trialBalanced(B, 'USD');
        const { id } = await post(B, lines);
        await withTenant(db, B, (tx) =>
          ledger.reverse(tx, { tenantId: B, entryId: id, effectiveOn: '2026-10-02', postedBy: null, memo: 'test', idempotencyKey: `rev:${id}` }),
        );
        const after = await trialBalanced(B, 'USD');
        expect(after.rows.map((r) => [r.code, r.balance])).toEqual(before.rows.map((r) => [r.code, r.balance]));
      }),
      { numRuns: 20 },
    );
  });

  it('reverses once, links both ways, and refuses to reverse a reversal', async () => {
    const { id } = await post(A, [{ account: 'INTEREST_RECEIVABLE', debit: usd(777n) }, { account: 'INTEREST_INCOME', credit: usd(777n) }]);
    const rev = (key: string, entryId = id) =>
      withTenant(db, A, (tx) => ledger.reverse(tx, { tenantId: A, entryId, effectiveOn: '2026-10-03', postedBy: null, memo: 'posted twice', idempotencyKey: key }));
    const r = await rev('rev-1');
    expect(await rev('rev-1')).toEqual({ id: r.id, replayed: true });
    await expect(rev('rev-2')).rejects.toMatchObject({ code: 'ALREADY_REVERSED' });
    await expect(rev('rev-3', r.id)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });

    const [original, reversal] = await withTenant(db, A, async (tx) => [await ledger.entry(tx, id), await ledger.entry(tx, r.id)]);
    expect(original!.reversed_by_entry_id).toBe(r.id);
    expect(reversal).toMatchObject({ entry_type: 'REVERSAL', reverses_entry_id: id });
    expect(reversal!.lines).toEqual([
      expect.objectContaining({ account_code: 'INTEREST_RECEIVABLE', debit: '0.00', credit: '7.77' }),
      expect.objectContaining({ account_code: 'INTEREST_INCOME', debit: '7.77', credit: '0.00' }),
    ]);
  });
});
