/**
 * Database-level guarantees for borrowers, consent, files and KYC, as lendgrid_app (PGlite).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../src/schema/index.js';
import { borrowers, consents, users } from '../src/schema/index.js';
import { runMigrations } from '../src/migrate.js';
import { pgliteMigrationTarget } from '../src/drivers.js';
import { DEMO_TENANTS, seedDemoTenants } from '../src/seed.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';

const [A, B] = DEMO_TENANTS.map((t) => t.id) as [string, string];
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

const privileges = async (table: string) =>
  (
    await pg.query<{ ins: boolean; upd: boolean; del: boolean }>(
      `SELECT has_table_privilege(current_user, $1, 'INSERT') AS ins,
              has_table_privilege(current_user, $1, 'UPDATE') AS upd,
              has_table_privilege(current_user, $1, 'DELETE') AS del`,
      [table],
    )
  ).rows[0];

const officerOf = (tenant: string) => withTenant(db, tenant, async (tx) => (await tx.select({ id: users.id }).from(users).where(sql`email LIKE 'officer@%'`))[0]!.id);

describe('consent and KYC evidence', () => {
  it('KYC checks are append-only; nothing in this sprint can be deleted', async () => {
    expect(await privileges('kyc_checks')).toEqual({ ins: true, upd: false, del: false });
    for (const t of ['borrowers', 'businesses', 'farms', 'consents', 'files', 'phone_verifications', 'group_members']) {
      expect((await privileges(t))!.del, t).toBe(false);
    }
  });

  it('a consent can gain a revocation but its terms can never change', async () => {
    const [c] = await withTenant(db, A, (tx) => tx.select().from(consents).limit(1));
    const officer = await officerOf(A);
    await withTenant(db, A, (tx) => tx.update(consents).set({ revokedAt: new Date(), revokedBy: officer }).where(eq(consents.id, c!.id)));
    await expectPgError(
      withTenant(db, A, (tx) => tx.update(consents).set({ granted: false }).where(eq(consents.id, c!.id))),
      /permission denied/,
    );
    await expectPgError(
      withTenant(db, A, (tx) => tx.update(consents).set({ textVersion: 'edited' }).where(eq(consents.id, c!.id))),
      /permission denied/,
    );
  });
});

describe('borrowers', () => {
  const base = (tenant: string, officer: string, extra: Partial<typeof borrowers.$inferInsert> = {}) => ({
    id: newId(), tenantId: tenant, type: 'individual' as const, displayName: 'Test Person', firstName: 'Test', lastName: 'Person', createdBy: officer, ...extra,
  });

  it('the same national-ID blind index cannot appear twice in one tenant, but can in another', async () => {
    const bidx = new Uint8Array(32).fill(7);
    const enc = new Uint8Array([1, 2, 3]);
    const officerA = await officerOf(A);
    const officerB = await officerOf(B);
    await withTenant(db, A, (tx) => tx.insert(borrowers).values(base(A, officerA, { nationalIdBidx: bidx, nationalIdEnc: enc })));
    await expectPgError(
      withTenant(db, A, (tx) => tx.insert(borrowers).values(base(A, officerA, { nationalIdBidx: bidx, nationalIdEnc: enc }))),
      /duplicate key/,
    );
    await withTenant(db, B, (tx) => tx.insert(borrowers).values(base(B, officerB, { nationalIdBidx: bidx, nationalIdEnc: enc })));
  });

  it('person fields belong to individuals only, and phones must be E.164 with a blind index', async () => {
    const officer = await officerOf(A);
    await expectPgError(
      withTenant(db, A, (tx) => tx.insert(borrowers).values({ ...base(A, officer), type: 'group', displayName: 'G' })),
      /check constraint/,
    );
    await expectPgError(
      withTenant(db, A, (tx) => tx.insert(borrowers).values(base(A, officer, { phoneE164: '0771234567', phoneBidx: new Uint8Array(32) }))),
      /check constraint/,
    );
    await expectPgError(
      withTenant(db, A, (tx) => tx.insert(borrowers).values(base(A, officer, { phoneE164: '+263771234567' }))),
      /check constraint/,
    );
  });

  it('every update bumps change_seq (field-app pull cursor) and updated_at', async () => {
    const [before] = await withTenant(db, A, (tx) => tx.select().from(borrowers).limit(1));
    await withTenant(db, A, (tx) => tx.update(borrowers).set({ district: 'Chitungwiza' }).where(eq(borrowers.id, before!.id)));
    const [after] = await withTenant(db, A, (tx) => tx.select().from(borrowers).where(eq(borrowers.id, before!.id)));
    expect(after!.changeSeq! > before!.changeSeq!).toBe(true);
    expect(after!.updatedAt.getTime()).toBeGreaterThanOrEqual(before!.updatedAt.getTime());
  });
});
