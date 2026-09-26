import { connect, postgresMigrationTarget } from '../drivers.js';
import { runMigrations } from '../migrate.js';

/** Runs as the migration owner (MIGRATION_DATABASE_URL, falling back to DATABASE_URL), never as lendgrid_app. */
const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error('Set MIGRATION_DATABASE_URL or DATABASE_URL');

const { sql } = connect(url, { max: 1 });
try {
  const applied = await runMigrations(postgresMigrationTarget(sql));
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Up to date');
} finally {
  await sql.end();
}
