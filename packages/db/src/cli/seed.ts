import { connect } from '../drivers.js';
import { seedDemoTenants } from '../seed.js';

// Seeding writes tenant_directory, which only the migration owner may do.
const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error('Set MIGRATION_DATABASE_URL or DATABASE_URL');
const password = process.env.SEED_PASSWORD ?? 'lendgrid-dev-only';

const { db, sql } = connect(url, { max: 1 });
try {
  await seedDemoTenants(db, password);
  console.log('Seeded demo tenants: organisations "harare" and "byo", users admin@<org>.demo and officer@<org>.demo');
} finally {
  await sql.end();
}
