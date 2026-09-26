-- Platform foundations: extensions, application role, tenant-context and RLS helpers.
-- See docs/05-DATA-MODEL.md §9 and docs/03-ARCHITECTURE.md §4.

CREATE EXTENSION IF NOT EXISTS citext;

-- Application role: never bypasses RLS. LOGIN and password are set by infra, not in migrations.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lendgrid_app') THEN
    CREATE ROLE lendgrid_app NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO lendgrid_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO lendgrid_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO lendgrid_app;

-- The tenant of the current transaction, set by withTenant() via set_config('app.tenant_id', id, true).
-- NULLIF: once set in a session the setting reverts to '' (not NULL) after the transaction ends.
-- With no tenant set, this returns NULL and every tenant policy matches zero rows (fail closed).
CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

-- Migration helper: every tenant-owned table must call this right after CREATE TABLE.
-- test/rls.spec.ts fails if any table with a tenant_id column is not covered.
CREATE OR REPLACE FUNCTION lendgrid_enable_tenant_rls(tbl regclass, tenant_column name DEFAULT 'tenant_id')
  RETURNS void
  LANGUAGE plpgsql
  AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s USING (%I = app_current_tenant()) WITH CHECK (%I = app_current_tenant())',
    tbl, tenant_column, tenant_column
  );
END
$$;
