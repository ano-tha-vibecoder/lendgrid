/**
 * Database-level guarantees for products and the ledger: these hold even if app code is wrong.
 * Runs as lendgrid_app against PGlite, like the RLS suite.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import * as schema from '../src/schema/index.js';
import { journalEntries, journalLines, ledgerAccounts, loanProducts } from '../src/schema/index.js';
import { runMigrations } from '../src/migrate.js';
import { pgliteMigrationTarget } from '../src/drivers.js';
import { DEMO_TENANTS, seedDemoTenants } from '../src/seed.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db, type Tx } from '../src/tenant.js';

const [A] = DEMO_TENANTS.map((t) => t.id) as [string, string];
let pg: PGlite;
let db: Db;

beforeAll(async () => {
  pg = new PGlite({ extensions: { citext } });
  await runMigrations(pgliteMigrationTarget(pg));
  db = drizzle(pg, { schema }) as unknown as Db;
  await seedDemoTenants(db, 'test-password');
  await pg.exec('SET ROLE lendgrid_app');
}, 60_000);

afterAll(async () => {
  await pg?.close();
});

async function expectPgError(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e as Error & { cause?: Error },
  );
  expect(err, 'expected the statement to fail').toBeDefined();
  expect(err!.cause?.message ?? err!.message).toMatch(pattern);
}

const accountId = async (tx: Tx, code: string, currency = 'USD') =>
  (await tx.select({ id: ledgerAccounts.id }).from(ledgerAccounts).where(and(eq(ledgerAccounts.code, code), eq(ledgerAccounts.currency, currency))))[0]!.id;

/** Inserts an entry with the given lines (in minor units) inside one transaction. */
function post(lines: { code: string; currency?: string; lineCurrency?: string; debit?: bigint; credit?: bigint }[]) {
  return withTenant(db, A, async (tx) => {
    const id = newId();
    await tx.insert(journalEntries).values({
      id, tenantId: A, entryType: 'ADJUSTMENT', effectiveOn: '2026-10-01', idempotencyKey: `t:${id}`, fingerprint: 'test',
    });
    for (const l of lines) {
      await tx.insert(journalLines).values({
        tenantId: A, entryId: id, accountId: await accountId(tx, l.code, l.currency), currency: l.lineCurrency ?? l.currency ?? 'USD',
        debitMinor: l.debit ?? 0n, creditMinor: l.credit ?? 0n,
      });
    }
    return id;
  });
}

describe('journal invariants', () => {
  it('accepts a balanced entry', async () => {
    await expect(post([{ code: 'LOAN_PRINCIPAL_RECEIVABLE', debit: 50_000n }, { code: 'DISBURSEMENT_CLEARING:CASH', credit: 50_000n }])).resolves.toBeTruthy();
  });

  it('rejects an unbalanced entry at commit, leaving nothing behind', async () => {
    const before = await withTenant(db, A, async (tx) => (await tx.select().from(journalEntries)).length);
    await expectPgError(
      post([{ code: 'LOAN_PRINCIPAL_RECEIVABLE', debit: 50_000n }, { code: 'DISBURSEMENT_CLEARING:CASH', credit: 49_999n }]),
      /journal_unbalanced/,
    );
    expect(await withTenant(db, A, async (tx) => (await tx.select().from(journalEntries)).length)).toBe(before);
  });

  it('rejects an entry with fewer than two lines, including none', async () => {
    await expectPgError(post([{ code: 'LOAN_PRINCIPAL_RECEIVABLE', debit: 1n }]), /journal_unbalanced/);
    await expectPgError(post([]), /journal_unbalanced/);
  });

  it('balances per currency: USD debits cannot be offset by ZiG credits', async () => {
    await expectPgError(
      post([{ code: 'LOAN_PRINCIPAL_RECEIVABLE', debit: 10_000n }, { code: 'DISBURSEMENT_CLEARING:CASH', currency: 'ZWG', credit: 10_000n }]),
      /journal_unbalanced/,
    );
  });

  it("pins a line's currency to its account's currency", async () => {
    await expectPgError(
      post([{ code: 'LOAN_PRINCIPAL_RECEIVABLE', lineCurrency: 'ZWG', debit: 10_000n }, { code: 'DISBURSEMENT_CLEARING:CASH', lineCurrency: 'ZWG', credit: 10_000n }]),
      /foreign key/,
    );
  });

  it('rejects a line that is both or neither debit and credit, and negative amounts', async () => {
    await expectPgError(post([{ code: 'LOAN_PRINCIPAL_RECEIVABLE', debit: 5n, credit: 5n }, { code: 'SUSPENSE', debit: 0n }]), /check constraint/);
    await expectPgError(post([{ code: 'LOAN_PRINCIPAL_RECEIVABLE', debit: -5n }, { code: 'SUSPENSE', credit: -5n }]), /check constraint/);
  });

  it('journal rows and accounts are append-only for the application role', async () => {
    for (const table of ['journal_entries', 'journal_lines', 'ledger_accounts']) {
      const { rows } = await pg.query<{ ins: boolean; upd: boolean; del: boolean }>(
        `SELECT has_table_privilege(current_user, $1, 'INSERT') AS ins,
                has_table_privilege(current_user, $1, 'UPDATE') AS upd,
                has_table_privilege(current_user, $1, 'DELETE') AS del`,
        [table],
      );
      expect(rows[0], table).toEqual({ ins: true, upd: false, del: false });
    }
  });

  it('an entry can be reversed only once, and only by a REVERSAL', async () => {
    const original = await post([{ code: 'FEE_RECEIVABLE', debit: 300n }, { code: 'FEE_INCOME', credit: 300n }]);
    const reverse = (entryType: 'REVERSAL' | 'ADJUSTMENT') =>
      withTenant(db, A, async (tx) => {
        const id = newId();
        await tx.insert(journalEntries).values({
          id, tenantId: A, entryType, effectiveOn: '2026-10-02', reversesEntryId: original, idempotencyKey: `rev:${id}`, fingerprint: 'test',
        });
        await tx.insert(journalLines).values([
          { tenantId: A, entryId: id, accountId: await accountId(tx, 'FEE_RECEIVABLE'), currency: 'USD', creditMinor: 300n },
          { tenantId: A, entryId: id, accountId: await accountId(tx, 'FEE_INCOME'), currency: 'USD', debitMinor: 300n },
        ]);
      });
    await expectPgError(reverse('ADJUSTMENT'), /check constraint/);
    await reverse('REVERSAL');
    await expectPgError(reverse('REVERSAL'), /duplicate key/);
  });

  it('idempotency keys are unique per tenant', async () => {
    await expectPgError(
      withTenant(db, A, (tx) =>
        tx.insert(journalEntries).values({ id: newId(), tenantId: A, entryType: 'ADJUSTMENT', effectiveOn: '2026-10-01', idempotencyKey: 'seed:opening', fingerprint: 'x' }),
      ),
      /duplicate key/,
    );
  });
});

describe('product versions', () => {
  const find = (status: 'draft' | 'active', code = 'TRADER-WK') =>
    withTenant(db, A, async (tx) => (await tx.select().from(loanProducts).where(and(eq(loanProducts.code, code), eq(loanProducts.status, status))))[0]!);

  it('a draft can be edited', async () => {
    const draft = await find('draft');
    await withTenant(db, A, (tx) => tx.update(loanProducts).set({ name: 'Edited draft', revision: draft.revision + 1 }).where(eq(loanProducts.id, draft.id)));
    expect((await find('draft')).name).toBe('Edited draft');
  });

  it('an active version cannot change its terms', async () => {
    const active = await find('active');
    await expectPgError(
      withTenant(db, A, (tx) => tx.update(loanProducts).set({ interestRateBps: 1 }).where(eq(loanProducts.id, active.id))),
      /product_immutable/,
    );
  });

  it('lifecycle only moves forwards', async () => {
    const active = await find('active');
    await expectPgError(
      withTenant(db, A, (tx) => tx.update(loanProducts).set({ status: 'draft', activatedAt: null, activatedBy: null }).where(eq(loanProducts.id, active.id))),
      /product_lifecycle/,
    );
  });

  it('allows one active and one draft version per code', async () => {
    const active = await find('active');
    const { id: _id, ...rest } = active;
    await expectPgError(
      withTenant(db, A, (tx) => tx.insert(loanProducts).values({ ...rest, id: newId(), version: 99 })),
      /duplicate key/,
    );
    const draft = await find('draft');
    const { id: _d, ...draftRest } = draft;
    await expectPgError(
      withTenant(db, A, (tx) => tx.insert(loanProducts).values({ ...draftRest, id: newId(), version: 98 })),
      /duplicate key/,
    );
  });

  it('rejects inconsistent terms', async () => {
    const draft = await find('draft');
    const update = (set: Partial<typeof loanProducts.$inferInsert>) =>
      withTenant(db, A, (tx) => tx.update(loanProducts).set(set).where(eq(loanProducts.id, draft.id)));
    await expectPgError(update({ interestMethod: 'none' }), /check constraint/); // none with a non-zero rate
    await expectPgError(update({ termUnit: 'month' }), /check constraint/); // weekly instalments counted in months
    await expectPgError(update({ maxAmountMinor: 1n }), /check constraint/); // max below min
    await expectPgError(update({ allocationOrder: ['fee', 'fee', 'interest', 'principal'] }), /check constraint/);
  });
});
