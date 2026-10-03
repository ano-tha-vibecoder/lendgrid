-- Field app offline sync (docs/03-ARCHITECTURE.md §7, docs/07-API-SPEC.md §2.10). Expand-only.

-- A device is bound to one user. Revoking it (lost phone, staff exit) stops sync and refresh at once;
-- wipe_requested tells the app to erase its local database on the next pull.
ALTER TABLE devices ADD COLUMN name text CHECK (length(name) <= 80);
ALTER TABLE devices ADD COLUMN revoked_at timestamptz;
ALTER TABLE devices ADD COLUMN wipe_confirmed_at timestamptz;

-- Idempotency ledger: every pushed mutation is applied at most once, and a retried push gets the
-- original result back. mutation_id is client-generated (UUIDv7).
CREATE TABLE sync_mutations (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  mutation_id uuid NOT NULL,
  device_id uuid NOT NULL,
  user_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  type text NOT NULL CHECK (length(type) <= 60),
  status text NOT NULL CHECK (status IN ('applied','rejected')),
  -- {server_ids} on success, {code, message} on rejection. Never the payload: it may hold PII.
  result jsonb NOT NULL,
  client_ts timestamptz,
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, mutation_id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
CREATE INDEX sync_mutations_device_idx ON sync_mutations (tenant_id, device_id, applied_at DESC);
SELECT lendgrid_enable_tenant_rls('sync_mutations');

REVOKE ALL ON sync_mutations FROM lendgrid_app;
GRANT SELECT, INSERT ON sync_mutations TO lendgrid_app;
