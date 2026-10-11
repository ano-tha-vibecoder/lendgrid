-- User management (S14): single-use invite and password-reset links. Expand-only.
--
-- A link carries `<tenant>.<token id>.<secret>`; only the SHA-256 of the secret is stored, so a database leak does not
-- hand out working links. Issuing a new link for a user revokes the older unused ones (service rule).
CREATE TABLE user_tokens (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('invite','reset')),
  token_hash text NOT NULL CHECK (length(token_hash) = 64),
  created_by uuid,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (used_at IS NULL OR revoked_at IS NULL),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX user_tokens_open_idx ON user_tokens (tenant_id, user_id) WHERE used_at IS NULL AND revoked_at IS NULL;
SELECT lendgrid_enable_tenant_rls('user_tokens');

-- Who last changed a password, and when (shown to admins; sessions before it are revoked by the service).
ALTER TABLE users ADD COLUMN password_changed_at timestamptz;
