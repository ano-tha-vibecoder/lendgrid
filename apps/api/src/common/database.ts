import { mkdirSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { connect, pgliteMigrationTarget, runMigrations, schema, seedDemoTenants, type Db } from '@lendgrid/db';
import type { AppConfig } from '../config.js';

export const DB = Symbol('DB');
/** The Database handle itself, for readiness checks. App code uses DB + withTenant. */
export const DATABASE = Symbol('DATABASE');

export interface Database {
  db: Db;
  /** Readiness probe: one round trip, no tenant data touched. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

/**
 * postgres://… connects with postgres-js (connect as `lendgrid_app` so RLS applies).
 * pglite://memory or pglite://<dir> starts an in-process Postgres for local dev and tests:
 * it migrates, seeds the demo tenants, then switches to the lendgrid_app role for the rest of the session.
 */
export async function openDatabase(config: AppConfig): Promise<Database> {
  const url = config.DATABASE_URL;
  if (!url.startsWith('pglite://')) {
    const { db, sql } = connect(url);
    return {
      db,
      ping: async () => {
        await sql`select 1`;
      },
      close: () => sql.end(),
    };
  }

  const logger = new Logger('Database');
  const { PGlite } = await import('@electric-sql/pglite');
  const { citext } = await import('@electric-sql/pglite/contrib/citext');
  const { drizzle } = await import('drizzle-orm/pglite');
  const location = url.slice('pglite://'.length);
  if (location !== 'memory') mkdirSync(location, { recursive: true });
  // Single options object: PGlite ignores the second argument when the first is not a string.
  const pg = new PGlite({ ...(location === 'memory' ? {} : { dataDir: location }), extensions: { citext } });
  const applied = await runMigrations(pgliteMigrationTarget(pg));
  if (applied.length) logger.log(`Applied migrations: ${applied.join(', ')}`);
  const db = drizzle(pg, { schema }) as unknown as Db;
  await seedDemoTenants(db, config.SEED_PASSWORD);
  await pg.exec('SET ROLE lendgrid_app');
  logger.log(`In-process Postgres (PGlite) at ${location}; demo organisations "harare" and "byo"`);
  return {
    db,
    ping: async () => {
      await pg.query('select 1');
    },
    close: () => pg.close(),
  };
}
