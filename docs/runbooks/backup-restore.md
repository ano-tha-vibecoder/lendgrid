# Runbook: backup and restore

Targets (docs/08 §D): RPO ≤ 15 min, RTO ≤ 4 h, restore tested monthly.

## What the single-host stack gives you, and what it doesn't

The `backup` service takes one `pg_dump` a day. That is an RPO of up to **24 hours**, which misses the 15-minute target. It's acceptable for staging and a pilot branch that keeps paper records, but not for a full tenant. Before go-live, do one of:

- **Managed Postgres (preferred):** RDS with automated backups and point-in-time recovery (7–35 days). That meets RPO ≤ 15 min without extra work.
- **Self-hosted:** add WAL archiving (e.g. pgBackRest or WAL-G to object storage) on top of the daily dumps.

Dumps on the same disk as the database are not a backup. Sync `BACKUP_DIR` off the host every night to encrypted object storage in another region, and declare that location in the POTRAZ cross-border notification if it is outside Zimbabwe.

## Monthly restore test

1. Pick the newest dump: `ls -t /var/backups/lendgrid/*.dump | head -1`
2. `infra/scripts/restore-test.sh <file>`: restores into a throwaway Postgres 16 container and checks the migration version, row counts, newest audit row and that every tenant table still has RLS.
3. Record the date, dump name, duration and output in the ops log. A failed restore is an incident.

CI runs the same script on every build against a dump of the seeded database (`integration` job), with `EXPECT_MIGRATION` set to the latest migration; it also fails if any tenant's ledger does not balance after the restore.

## Restoring production

1. Declare an incident (incident-response.md). Stop writes: `docker compose stop api`.
2. Keep the damaged data: `docker compose exec postgres pg_dump ... > pre-restore.dump`.
3. Restore into a new database, then switch to it:
   ```sh
   docker compose exec postgres createdb -U lendgrid_owner lendgrid_restored
   docker compose exec -T postgres pg_restore -U lendgrid_owner -d lendgrid_restored < lendgrid-<stamp>.dump
   docker compose exec postgres psql -U lendgrid_owner -d postgres \
     -c "ALTER DATABASE lendgrid RENAME TO lendgrid_broken" -c "ALTER DATABASE lendgrid_restored RENAME TO lendgrid"
   ```
4. `docker compose up -d migrate api` (migrate is a no-op unless the dump predates a migration).
5. Money movements after the dump's timestamp are missing from the ledger. Reconcile them from provider statements (EcoCash, Paynow, bank) before reopening, and tell affected tenants what window was restored.
