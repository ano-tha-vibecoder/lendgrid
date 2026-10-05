/** Database-level guarantees for loans and disbursements, as lendgrid_app (PGlite). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../src/schema/index.js';
import { disbursements, journalEntries, loans, users } from '../src/schema/index.js';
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

const userId = (prefix: string) =>
  withTenant(db, A, async (tx) => (await tx.select({ id: users.id }).from(users).where(sql`email LIKE ${prefix + '@%'}`))[0]!.id);

/** A fresh OFFERED loan copied from the seed loan's references. */
async function offer(): Promise<string> {
  return withTenant(db, A, async (tx) => {
    const [seed] = await tx.select().from(loans).limit(1);
    const id = newId();
    await tx.insert(loans).values({
      id, tenantId: A, branchId: seed!.branchId, loanNumber: `T-${id.slice(-8)}`, borrowerId: seed!.borrowerId, productId: seed!.productId,
      officerId: seed!.officerId, currency: 'USD', principalMinor: 30_000n, term: 8, termUnit: 'week', termsSnapshot: { rate: 1000 }, offer: { apr_bps: 1 },
      aprBps: 1, offeredBy: seed!.offeredBy, offerExpiresAt: new Date(Date.now() + 86_400_000),
    });
    return id;
  });
}

const setLoan = (id: string, set: Partial<typeof loans.$inferInsert>) => withTenant(db, A, (tx) => tx.update(loans).set(set).where(eq(loans.id, id)));

describe('loan guard', () => {
  it('terms are frozen from the offer onwards', async () => {
    const id = await offer();
    await expectPgError(setLoan(id, { principalMinor: 40_000n }), /loan_frozen/);
    await expectPgError(setLoan(id, { termsSnapshot: { rate: 1 } }), /loan_frozen/);
  });

  it('moves offer → accepted → active only, and needs acceptance and disbursement facts', async () => {
    const id = await offer();
    await expectPgError(setLoan(id, { state: 'ACTIVE' }), /loan_transition: OFFERED → ACTIVE/);
    await expectPgError(setLoan(id, { state: 'PENDING_DISBURSEMENT' }), /check/i); // no accepted_at
    await setLoan(id, { state: 'PENDING_DISBURSEMENT', acceptedAt: new Date() });
    await expectPgError(setLoan(id, { acceptedAt: new Date(Date.now() + 1000) }), /acceptance is recorded once/);
    await expectPgError(setLoan(id, { state: 'ACTIVE' }), /check/i); // no disbursement date
    await setLoan(id, { state: 'ACTIVE', disbursedOn: '2026-10-05', maturityOn: '2026-11-30' });
    await expectPgError(setLoan(id, { disbursedOn: '2026-10-06' }), /disbursement date is recorded once/);
    await expectPgError(setLoan(id, { state: 'CANCELLED' }), /loan_transition: ACTIVE → CANCELLED/);
  });
});

describe('disbursement guard', () => {
  async function request(loanId: string, key = newId()) {
    const maker = await userId('manager');
    const id = newId();
    await withTenant(db, A, (tx) =>
      tx.insert(disbursements).values({ id, tenantId: A, loanId, channel: 'cash', amountMinor: 29_100n, currency: 'USD', idempotencyKey: `key:${key}`, makerId: maker }),
    );
    return { id, maker };
  }
  const setD = (id: string, set: Partial<typeof disbursements.$inferInsert>) =>
    withTenant(db, A, (tx) => tx.update(disbursements).set(set).where(eq(disbursements.id, id)));

  it('the maker cannot approve their own disbursement', async () => {
    const { id, maker } = await request(await offer());
    await expectPgError(setD(id, { status: 'approved', checkerId: maker, approvedAt: new Date() }), /check/i);
    await setD(id, { status: 'approved', checkerId: await userId('admin'), approvedAt: new Date() });
  });

  it('only one live disbursement per loan; a cancelled one can be replaced', async () => {
    const loan = await offer();
    const first = await request(loan);
    await expectPgError(request(loan), /disbursements_live_idx|duplicate key/);
    await setD(first.id, { status: 'cancelled', cancelReason: 'Wrong channel' });
    await request(loan);
  });

  it('confirmed needs a journal entry, and is final', async () => {
    const loan = await offer();
    const { id } = await request(loan);
    await setD(id, { status: 'approved', checkerId: await userId('admin'), approvedAt: new Date() });
    await expectPgError(setD(id, { status: 'confirmed', confirmedAt: new Date() }), /check/i);
    const [entry] = await withTenant(db, A, (tx) => tx.select({ id: journalEntries.id }).from(journalEntries).where(eq(journalEntries.entryType, 'DISBURSEMENT')));
    await setD(id, { status: 'confirmed', confirmedAt: new Date(), journalEntryId: entry!.id });
    await expectPgError(setD(id, { status: 'failed' }), /disbursement_transition: confirmed → failed/);
    await expectPgError(setD(id, { amountMinor: 1n }), /disbursement_frozen/);
  });
});
