-- Auth support + audit log. Expand-only (docs/03-ARCHITECTURE.md §10): new nullable/defaulted columns and tables.

-- Login resolves the organisation from a short slug typed on the login page. Tenant rows are
-- RLS-protected, so login cannot look them up before it knows the tenant. This directory maps
-- slug -> tenant_id and is the ONLY table readable without a tenant context. It holds no PII and
-- is deliberately excluded from tenant RLS (see PLATFORM_TABLES in test/rls.spec.ts).
CREATE TABLE tenant_directory (
  slug citext PRIMARY KEY CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  tenant_id uuid NOT NULL UNIQUE REFERENCES tenants(id)
);
REVOKE ALL ON tenant_directory FROM lendgrid_app;
GRANT SELECT ON tenant_directory TO lendgrid_app;

ALTER TABLE users
  ADD COLUMN failed_login_count int NOT NULL DEFAULT 0,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN totp_enabled_at timestamptz,          -- secret is only trusted once a code has been verified
  ADD COLUMN totp_last_step bigint;                -- last accepted TOTP time step (blocks code replay)

-- Authentication methods proven for this session ({pwd} or {pwd,otp}); carried into refreshed tokens.
ALTER TABLE sessions
  ADD COLUMN amr text[] NOT NULL DEFAULT '{pwd}',
  ADD COLUMN rotated_at timestamptz,
  -- Hash of the refresh token replaced at rotated_at. Presenting it within a short grace window is a
  -- benign race (two tabs refreshing at once); presenting it later is reuse and revokes the session.
  ADD COLUMN previous_refresh_hash text;

-- docs/05-DATA-MODEL.md §8. Append-only: the app role may INSERT and SELECT, never UPDATE/DELETE.
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  tenant_id uuid REFERENCES tenants(id),
  actor_type text NOT NULL CHECK (actor_type IN ('user','system','api_client','platform_admin')),
  actor_id uuid,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid,
  before jsonb,
  after jsonb,
  ip inet,
  user_agent text,
  device_id uuid,
  at timestamptz NOT NULL DEFAULT now(),
  prev_hash bytea,
  hash bytea
);
CREATE INDEX audit_log_entity_idx ON audit_log (tenant_id, entity_type, entity_id);
SELECT lendgrid_enable_tenant_rls('audit_log');
REVOKE ALL ON audit_log FROM lendgrid_app;
GRANT SELECT, INSERT ON audit_log TO lendgrid_app;
GRANT USAGE ON SEQUENCE audit_log_id_seq TO lendgrid_app;
