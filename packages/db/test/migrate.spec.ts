import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { MigrationChecksumError, runMigrations } from '../src/migrate.js';
import { pgliteMigrationTarget } from '../src/drivers.js';

describe('runMigrations', () => {
  it('applies each migration once', async () => {
    const pg = new PGlite({ extensions: { citext } });
    const target = pgliteMigrationTarget(pg);
    expect(await runMigrations(target)).toEqual(['0000_platform.sql', '0001_tenancy_identity.sql', '0002_auth_audit.sql', '0003_decisioning.sql', '0004_products_ledger.sql', '0005_borrowers_kyc.sql', '0006_field_sync.sql', '0007_applications.sql', '0008_statements.sql', '0009_loans.sql', '0010_payments.sql', '0011_collections.sql', '0012_reporting.sql', '0013_loan_imports.sql', '0014_sms_delivery.sql', '0015_sms_africala.sql', '0016_user_tokens.sql', '0017_payout_batches.sql', '0018_fraud_checks.sql', '0019_privacy.sql', '0020_instant_decisions_document_reading.sql']);
    expect(await runMigrations(target)).toEqual([]);
    await pg.close();
  });

  it('rolls back a failing migration and refuses edited ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lendgrid-mig-'));
    const pg = new PGlite();
    const target = pgliteMigrationTarget(pg);

    writeFileSync(join(dir, '0001_a.sql'), 'CREATE TABLE a (id int);');
    writeFileSync(join(dir, '0002_b.sql'), 'CREATE TABLE b (id int); SELECT 1/0;');
    await expect(runMigrations(target, dir)).rejects.toThrow(/division by zero/);
    expect((await pg.query(`SELECT to_regclass('b') AS t`)).rows).toEqual([{ t: null }]);

    writeFileSync(join(dir, '0002_b.sql'), 'CREATE TABLE b (id int);');
    expect(await runMigrations(target, dir)).toEqual(['0002_b.sql']);

    writeFileSync(join(dir, '0001_a.sql'), 'CREATE TABLE a (id bigint);');
    await expect(runMigrations(target, dir)).rejects.toThrow(MigrationChecksumError);
    await pg.close();
  });
});
