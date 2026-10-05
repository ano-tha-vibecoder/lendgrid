/** Database-level guarantees for applications, as lendgrid_app (PGlite). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../src/schema/index.js';
import { applications, users } from '../src/schema/index.js';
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

/** A fresh copy of the seed draft, so each test starts from DRAFT. */
async function draft(): Promise<string> {
  return withTenant(db, A, async (tx) => {
    const [seed] = await tx.select().from(applications).limit(1);
    const { id: _id, changeSeq: _c, createdAt: _ca, updatedAt: _ua, stateChangedAt: _s, ...rest } = seed!;
    const id = newId();
    await tx.insert(applications).values({ ...rest, id });
    return id;
  });
}

const move = (id: string, set: Partial<typeof applications.$inferInsert>) =>
  withTenant(db, A, (tx) => tx.update(applications).set(set).where(eq(applications.id, id)));

const userByEmail = (prefix: string) =>
  withTenant(db, A, async (tx) => (await tx.select({ id: users.id }).from(users).where(sql`email LIKE ${prefix + '@%'}`))[0]!.id);

describe('application state guard', () => {
  it('follows the pipeline and refuses skipped steps', async () => {
    const id = await draft();
    await expectPgError(move(id, { state: 'IN_REVIEW' }), /application_transition: DRAFT → IN_REVIEW/);
    await move(id, { state: 'SUBMITTED' });
    await move(id, { state: 'IN_VERIFICATION' });
    await move(id, { state: 'IN_REVIEW' });
    await expectPgError(move(id, { state: 'DRAFT' }), /application_transition/);
  });

  it('terms are frozen after submission', async () => {
    const id = await draft();
    await move(id, { requestedAmountMinor: 40_000n });
    await move(id, { state: 'SUBMITTED' });
    await expectPgError(move(id, { requestedAmountMinor: 50_000n }), /application_frozen/);
  });

  it('a decline needs at least one reason code', async () => {
    const id = await draft();
    for (const state of ['SUBMITTED', 'IN_VERIFICATION', 'IN_REVIEW'] as const) await move(id, { state });
    const manager = await userByEmail('manager');
    await expectPgError(move(id, { state: 'DECLINED', decision: 'declined', decidedBy: manager, declineReasons: [] }), /check constraint/);
    await move(id, { state: 'DECLINED', decision: 'declined', decidedBy: manager, declineReasons: ['LOW_AFFORDABILITY'] });
    await expectPgError(move(id, { state: 'APPROVED' }), /application_transition/);
  });

  it('the officer who captured an application cannot approve it', async () => {
    const id = await draft();
    for (const state of ['SUBMITTED', 'IN_VERIFICATION', 'IN_REVIEW'] as const) await move(id, { state });
    const officer = await userByEmail('officer');
    await expectPgError(
      move(id, { state: 'APPROVED', decision: 'approved', decidedBy: officer, approvedAmountMinor: 30_000n, approvedTerm: 8 }),
      /check constraint/,
    );
    const manager = await userByEmail('manager');
    await move(id, { state: 'APPROVED', decision: 'approved', decidedBy: manager, approvedAmountMinor: 30_000n, approvedTerm: 8 });
  });

  it('every update bumps change_seq for the field pull', async () => {
    const id = await draft();
    const seq = async () => (await withTenant(db, A, (tx) => tx.select({ s: applications.changeSeq }).from(applications).where(eq(applications.id, id))))[0]!.s!;
    const before = await seq();
    await move(id, { purpose: 'New purpose' });
    expect((await seq()) > before).toBe(true);
  });
});
