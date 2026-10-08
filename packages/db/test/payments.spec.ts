/** Database-level guarantees for payments (0010), as lendgrid_app (PGlite). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../src/schema/index.js';
import { loans, payments, users } from '../src/schema/index.js';
import { runMigrations } from '../src/migrate.js';
import { pgliteMigrationTarget } from '../src/drivers.js';
import { DEMO_TENANTS, seedDemoTenants } from '../src/seed.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';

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

class Rollback extends Error {}
/** Runs `fn` in a transaction that is always rolled back, so tests do not disturb the seed. */
const scratch = (fn: Parameters<typeof withTenant>[2]) => withTenant(db, A, async (tx) => { await fn(tx); throw new Rollback(); }).catch((e: unknown) => { if (!(e instanceof Rollback)) throw e; });

const userId = (prefix: string) =>
  withTenant(db, A, async (tx) => (await tx.select({ id: users.id }).from(users).where(sql`email LIKE ${prefix + '@%'}`))[0]!.id);
const seeded = (status: 'allocated' | 'unmatched') => withTenant(db, A, async (tx) => (await tx.select().from(payments).where(eq(payments.status, status)))[0]!);

describe('payment guard', () => {
  it('what was received never changes', async () => {
    const p = await seeded('allocated');
    await expectPgError(withTenant(db, A, (tx) => tx.update(payments).set({ amountMinor: 1n }).where(eq(payments.id, p.id))), /payment_frozen/);
    await expectPgError(withTenant(db, A, (tx) => tx.update(payments).set({ receivedOn: '2026-01-01' }).where(eq(payments.id, p.id))), /payment_frozen/);
  });

  it('an allocated payment stays on its loan and cannot go back to suspense', async () => {
    const p = await seeded('allocated');
    await expectPgError(withTenant(db, A, (tx) => tx.update(payments).set({ status: 'unmatched', loanId: null, allocation: null }).where(eq(payments.id, p.id))), /payment_frozen|payment_transition|violates check/);
  });

  it('a reversal needs a second person', async () => {
    const p = await seeded('unmatched');
    const manager = await userId('manager');
    const admin = await userId('admin');
    const reverse = (by: string) => ({ status: 'reversed' as const, reversalRequestedBy: manager, reversalRequestedAt: new Date(), reversalReason: 'test', reversedBy: by, reversedAt: new Date() });
    await expectPgError(withTenant(db, A, (tx) => tx.update(payments).set(reverse(manager)).where(eq(payments.id, p.id))), /check constraint/);
    await scratch(async (tx) => {
      await tx.update(payments).set(reverse(admin)).where(eq(payments.id, p.id));
      // …and a reversed payment is final.
      await expectPgError(tx.update(payments).set({ unmatchedReason: 'x' }).where(eq(payments.id, p.id)), /payment_frozen/);
    });
  });

  it('a provider reference is posted once', async () => {
    const p = await seeded('unmatched');
    await expectPgError(
      withTenant(db, A, (tx) =>
        tx.insert(payments).values({
          id: newId(), tenantId: A, provider: p.provider, providerRef: p.providerRef, source: 'import', amountMinor: 100n, currency: 'USD', receivedAt: new Date(),
          receivedOn: '2026-10-01', status: 'unmatched', journalEntryId: p.journalEntryId,
        })),
      /duplicate key|unique/,
    );
  });
});

describe('loan reopening', () => {
  it('a loan closed by repayment can reopen; one closed otherwise cannot', async () => {
    const [loan] = await withTenant(db, A, (tx) => tx.select().from(loans).where(eq(loans.state, 'ACTIVE')).limit(1));
    await scratch(async (tx) => {
      await tx.update(loans).set({ state: 'CLOSED', closeReason: 'repaid' }).where(eq(loans.id, loan!.id));
      await tx.update(loans).set({ state: 'ACTIVE', closeReason: null }).where(eq(loans.id, loan!.id));
    });
    await expectPgError(
      withTenant(db, A, async (tx) => {
        await tx.update(loans).set({ state: 'CLOSED', closeReason: 'settled by restructure' }).where(eq(loans.id, loan!.id));
        await tx.update(loans).set({ state: 'ACTIVE' }).where(eq(loans.id, loan!.id));
      }),
      /loan_transition/,
    );
  });
});
