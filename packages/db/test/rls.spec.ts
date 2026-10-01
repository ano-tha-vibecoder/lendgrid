/**
 * Tenant isolation suite (`pnpm test:rls`). Runs against PGlite (Postgres 17 in WASM, in-process),
 * so it needs no Docker. Tables are discovered from the catalogue: any new table with a tenant_id
 * column is covered automatically, and fails the suite until it has RLS and seed rows for both tenants.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../src/schema/index.js';
import { branches, userRoles, users } from '../src/schema/index.js';
import { runMigrations } from '../src/migrate.js';
import { pgliteMigrationTarget } from '../src/drivers.js';
import { DEMO_TENANTS, seedDemoTenants } from '../src/seed.js';
import { newId } from '../src/ids.js';
import { TenantContextError, withTenant, type Db } from '../src/tenant.js';

const [A, B] = DEMO_TENANTS.map((t) => t.id) as [string, string];

let pg: PGlite;
let db: Db;
let tenantTables: { table: string; column: string }[];

/**
 * Tables with a tenant_id that are intentionally NOT tenant-RLS protected. Keep this list tiny and
 * justify every entry; each must also be read-only for the app role.
 */
const PLATFORM_TABLES = ['tenant_directory'];

beforeAll(async () => {
  pg = new PGlite({ extensions: { citext } });
  await runMigrations(pgliteMigrationTarget(pg));
  db = drizzle(pg, { schema }) as unknown as Db;
  await seedDemoTenants(db, 'test-password');

  tenantTables = (
    await pg.query<{ table: string; column: string }>(`
      SELECT c.relname AS table, CASE WHEN c.relname = 'tenants' THEN 'id' ELSE 'tenant_id' END AS column
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> ALL($1)
        AND (c.relname = 'tenants' OR EXISTS (
          SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped))
      ORDER BY 1`, [PLATFORM_TABLES])
  ).rows;

  // Everything below runs as the application role, exactly like production.
  await pg.exec('SET ROLE lendgrid_app');
}, 60_000);

afterAll(async () => {
  await pg?.close();
});

const count = async (table: string, where = 'true') =>
  Number(((await db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`))) as unknown as { rows: { n: number }[] }).rows[0]!.n);

/** Drizzle wraps driver errors ("Failed query: ..."); assert on the underlying Postgres error. */
async function expectPgError(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e as Error & { cause?: Error },
  );
  expect(err, 'expected the query to fail').toBeDefined();
  expect(err!.cause?.message ?? err!.message).toMatch(pattern);
}

const countIn = (tenantId: string, table: string, where?: string) =>
  withTenant(db, tenantId, async (tx) =>
    Number(((await tx.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table} WHERE ${where ?? 'true'}`))) as unknown as { rows: { n: number }[] }).rows[0]!.n),
  );

describe('RLS coverage', () => {
  it('discovers the tenancy/identity tables', () => {
    expect(tenantTables.map((t) => t.table)).toEqual(
      expect.arrayContaining(['tenants', 'branches', 'users', 'roles', 'user_roles', 'approval_limits', 'devices', 'sessions', 'audit_log']),
    );
  });

  it('every tenant table has RLS enabled, forced, and a tenant_isolation policy', async () => {
    const rows = (
      await pg.query<{ table: string; enabled: boolean; forced: boolean; policies: number }>(`
        SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
               (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname AND p.policyname = 'tenant_isolation') AS policies
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = ANY($1)`, [tenantTables.map((t) => t.table)])
    ).rows;
    const missing = rows.filter((r) => !r.enabled || !r.forced || r.policies !== 1).map((r) => r.table);
    expect(missing).toEqual([]);
  });

  it('platform tables are read-only for the application role', async () => {
    for (const table of PLATFORM_TABLES) {
      const { rows } = await pg.query<{ w: boolean }>(
        `SELECT has_table_privilege(current_user, $1, 'INSERT,UPDATE,DELETE') AS w`,
        [table],
      );
      expect(rows[0]!.w, table).toBe(false);
    }
  });

  it('the audit log is append-only for the application role', async () => {
    const { rows } = await pg.query<{ ins: boolean; upd: boolean; del: boolean }>(
      `SELECT has_table_privilege(current_user, 'audit_log', 'INSERT') AS ins,
              has_table_privilege(current_user, 'audit_log', 'UPDATE') AS upd,
              has_table_privilege(current_user, 'audit_log', 'DELETE') AS del`,
    );
    expect(rows[0]).toEqual({ ins: true, upd: false, del: false });
  });

  it('score runs, decisions and sign-offs are append-only for the application role', async () => {
    for (const table of ['score_runs', 'credit_decisions', 'decision_signoffs']) {
      const { rows } = await pg.query<{ ins: boolean; upd: boolean; del: boolean }>(
        `SELECT has_table_privilege(current_user, $1, 'INSERT') AS ins,
                has_table_privilege(current_user, $1, 'UPDATE') AS upd,
                has_table_privilege(current_user, $1, 'DELETE') AS del`,
        [table],
      );
      expect(rows[0], table).toEqual({ ins: true, upd: false, del: false });
    }
  });

  it('the database refuses a sign-off by the person who made the decision', async () => {
    // A fresh decision that needs a sign-off, then a sign-off attempt by its own decider.
    const [run] = await withTenant(db, A, (tx) => tx.select().from(schema.scoreRuns).limit(1));
    const decisionId = newId();
    const runId = newId();
    await withTenant(db, A, async (tx) => {
      await tx.insert(schema.scoreRuns).values({ ...run!, id: runId, createdAt: new Date() });
      await tx.insert(schema.creditDecisions).values({
        id: decisionId, tenantId: A, scoreRunId: runId, decidedBy: run!.createdBy, decision: 'approve', amountMinor: 10_000n,
        isOverride: true, reasonCategory: 'Other', reason: 'Test: approving a decline needs sign-off', aboveCap: false, needsSignoff: true,
      });
    });
    await expectPgError(
      withTenant(db, A, (tx) =>
        tx.insert(schema.decisionSignoffs).values({ id: newId(), tenantId: A, decisionId, signedBy: run!.createdBy, approved: true }),
      ),
      /maker_checker/,
    );
  });

  it('the application role cannot bypass RLS', async () => {
    const { rows } = await pg.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
      `SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });
});

describe('cross-tenant reads', () => {
  it('each tenant sees its own rows in every table and none of the other tenant', async () => {
    for (const { table, column } of tenantTables) {
      for (const [self, other] of [[A, B], [B, A]] as const) {
        expect(await countIn(self, table), `${table}: seed rows for ${self}`).toBeGreaterThan(0);
        expect(await countIn(self, table, `${column} <> '${self}'`), `${table}: leak into ${self}`).toBe(0);
        expect(await countIn(self, table, `${column} = '${other}'`), `${table}: explicit filter for ${other}`).toBe(0);
      }
    }
  });

  it('no tenant context means no rows', async () => {
    for (const { table } of tenantTables) {
      expect(await count(table), table).toBe(0);
    }
  });

  it('the tenant setting does not outlive its transaction', async () => {
    await countIn(A, 'users');
    expect(await count('users')).toBe(0);
  });

  it('rejects malformed tenant ids before touching the database', async () => {
    await expect(withTenant(db, "x' OR true --", async () => 1)).rejects.toThrow(TenantContextError);
  });
});

describe('cross-tenant writes', () => {
  it('cannot insert a row for another tenant', async () => {
    await expectPgError(
      withTenant(db, A, (tx) => tx.insert(branches).values({ id: newId(), tenantId: B, code: 'EVIL', name: 'x' })),
      /row-level security/,
    );
  });

  it('cannot move a row to another tenant', async () => {
    await expectPgError(
      withTenant(db, A, (tx) => tx.update(branches).set({ tenantId: B }).where(eq(branches.tenantId, A))),
      /row-level security/,
    );
  });

  it("updates and deletes of another tenant's rows affect nothing", async () => {
    await withTenant(db, A, async (tx) => {
      await tx.update(users).set({ fullName: 'pwned' }).where(eq(users.tenantId, B));
      await tx.delete(userRoles).where(eq(userRoles.tenantId, B));
    });
    expect(await countIn(B, 'users', `full_name = 'pwned'`)).toBe(0);
    expect(await countIn(B, 'user_roles')).toBeGreaterThan(0);
  });

  it("cannot reference another tenant's user through a foreign key", async () => {
    const [bUser] = await withTenant(db, B, (tx) => tx.select({ id: users.id }).from(users).limit(1));
    const [aRole] = await withTenant(db, A, (tx) => tx.select({ id: schema.roles.id }).from(schema.roles).limit(1));
    await expectPgError(
      withTenant(db, A, (tx) =>
        tx.insert(userRoles).values({ id: newId(), tenantId: A, userId: bUser!.id, roleId: aRole!.id }),
      ),
      /foreign key/,
    );
  });
});
