import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PGlite } from '@electric-sql/pglite';
import * as schema from './schema/index.js';
import type { MigrationTarget } from './migrate.js';
import type { Db } from './tenant.js';

/** Production/dev connection (postgres-js). Connect as `lendgrid_app` for app code. */
export function connect(url: string, options: postgres.Options<{}> = {}): { db: Db; sql: postgres.Sql } {
  const sql = postgres(url, { max: 10, ...options });
  return { db: drizzle(sql, { schema }) as unknown as Db, sql };
}

export function postgresMigrationTarget(sql: postgres.Sql): MigrationTarget {
  return {
    execInTransaction: async (script) => {
      await sql.begin((tx) => tx.unsafe(script));
    },
    query: async <T>(text: string) => (await sql.unsafe(text)) as unknown as T[],
  };
}

/** In-process Postgres (WASM) used by tests; see test/rls.spec.ts. */
export function pgliteMigrationTarget(pg: PGlite): MigrationTarget {
  return {
    execInTransaction: async (script) => {
      await pg.transaction((tx) => tx.exec(script));
    },
    query: async <T>(text: string) => (await pg.query<T>(text)).rows,
  };
}
