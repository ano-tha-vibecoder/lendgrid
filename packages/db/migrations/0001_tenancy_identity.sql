-- Tenancy and identity (docs/05-DATA-MODEL.md §1).
--
-- Differences from the doc, on purpose:
-- * branches.location geography(Point) -> location_lat/location_lng numeric (no PostGIS dependency yet).
-- * Every tenant_id references tenants(id).
-- * References between tenant tables are composite (tenant_id, x_id). Postgres FK checks bypass RLS,
--   so a single-column FK would let tenant A's row point at tenant B's user or role.

CREATE TABLE tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  legal_name text,
  rbz_licence_no text,
  country char(2) NOT NULL DEFAULT 'ZW',
  timezone text NOT NULL DEFAULT 'Africa/Harare',
  base_reporting_currency char(3) NOT NULL DEFAULT 'USD',
  status text NOT NULL CHECK (status IN ('trial','active','suspended','closed')),
  settings jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT lendgrid_enable_tenant_rls('tenants', 'id');

CREATE TABLE branches (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  code text NOT NULL,
  location_lat numeric(9,6),
  location_lng numeric(9,6),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code),
  UNIQUE (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('branches');

CREATE TABLE users (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  email citext NOT NULL,
  phone text,
  full_name text NOT NULL,
  password_hash text NOT NULL,             -- argon2id
  totp_secret_enc bytea,                   -- encrypted via CryptoService
  status text NOT NULL CHECK (status IN ('invited','active','locked','disabled')),
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email),
  UNIQUE (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('users');

CREATE TABLE roles (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  permissions text[] NOT NULL,
  is_system boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('roles');

CREATE TABLE user_roles (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,
  role_id uuid NOT NULL,
  branch_id uuid,                          -- null = all branches
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles (tenant_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id)
);
CREATE UNIQUE INDEX user_roles_unique ON user_roles (user_id, role_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'));
SELECT lendgrid_enable_tenant_rls('user_roles');

CREATE TABLE approval_limits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  role_id uuid,
  user_id uuid,
  action text NOT NULL CHECK (action IN ('application.approve','disbursement.approve','writeoff.approve','restructure.approve')),
  currency char(3) NOT NULL,
  max_amount_minor bigint NOT NULL CHECK (max_amount_minor >= 0),
  CHECK ((role_id IS NULL) <> (user_id IS NULL)),
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('approval_limits');

CREATE TABLE devices (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,
  platform text,
  app_version text,
  last_sync_at timestamptz,
  wipe_requested boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('devices');

CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,
  refresh_token_hash text NOT NULL,
  device_id uuid,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices (tenant_id, id)
);
CREATE INDEX sessions_user_idx ON sessions (tenant_id, user_id);
SELECT lendgrid_enable_tenant_rls('sessions');

-- Default privileges cover tables created after 0000 by the same owner; grant explicitly as well
-- in case migrations run under a different role.
GRANT SELECT, INSERT, UPDATE, DELETE ON tenants, branches, users, roles, user_roles, approval_limits, devices, sessions TO lendgrid_app;
