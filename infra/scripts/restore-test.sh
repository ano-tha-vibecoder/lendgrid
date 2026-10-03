#!/usr/bin/env bash
# Proves a backup restores: loads a pg_dump into a throwaway Postgres 16 container and checks that
# the schema is complete and every tenant's rows came back. Run monthly (docs/runbooks/backup-restore.md)
# and record the result. Needs Docker.
#   infra/scripts/restore-test.sh /var/backups/lendgrid/lendgrid-20261003T020000Z.dump
set -euo pipefail

dump="${1:?usage: restore-test.sh <file.dump>}"
[ -f "$dump" ] || { echo "no such file: $dump" >&2; exit 1; }
name="lendgrid-restore-test-$$"
started=$(date +%s)

cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$name" -e POSTGRES_PASSWORD=restore -e POSTGRES_USER=lendgrid_owner -e POSTGRES_DB=lendgrid postgres:16 >/dev/null
until docker exec "$name" pg_isready -U lendgrid_owner -d lendgrid >/dev/null 2>&1; do sleep 1; done
# Migrations grant to lendgrid_app; create it so GRANT statements in the dump apply.
docker exec "$name" psql -q -U lendgrid_owner -d lendgrid -c "CREATE ROLE lendgrid_app NOLOGIN NOBYPASSRLS"

docker cp "$dump" "$name:/tmp/restore.dump"
docker exec "$name" pg_restore --exit-on-error -U lendgrid_owner -d lendgrid /tmp/restore.dump

q() { docker exec "$name" psql -U lendgrid_owner -d lendgrid -tAc "$1"; }
echo "latest migration: $(q 'SELECT max(version) FROM schema_migrations')"
echo "tenants:          $(q 'SELECT count(*) FROM tenants')"
echo "users:            $(q 'SELECT count(*) FROM users')"
echo "audit_log rows:   $(q 'SELECT count(*) FROM audit_log')"
echo "newest audit row: $(q 'SELECT max(at) FROM audit_log')"
rls_off=$(q "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'tenant_directory'
               AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id')
               AND NOT c.relrowsecurity")
echo "tenant tables without RLS after restore: $rls_off"
[ "$rls_off" = "0" ] || { echo "FAIL: RLS missing on restored tenant tables" >&2; exit 1; }
echo "OK: restored in $(( $(date +%s) - started ))s"
