-- Reporting (docs/05-DATA-MODEL.md §8 portfolio_snapshots, docs/02-PRODUCT.md §6.1 I). Expand-only.
--
-- The daily job ends by writing one snapshot per business date: a row per branch × product × officer × currency
-- with the live book, PAR and the day's flows. Dashboards and reports read snapshots, never the journal
-- (docs/03-ARCHITECTURE.md §9). Exports are CSV files generated on request and kept as files of their export row.
--
-- PAR definition (stated on every report): PAR_n = principal still owed (ledger) on loans more than n days past due,
-- divided by the principal still owed on all live loans. PAR1 counts loans 1+ days late, PAR30 31+, PAR90 91+.

-- Generated CSV exports are files too (widening the CHECKs is expand-only).
ALTER TABLE files DROP CONSTRAINT files_owner_type_check;
ALTER TABLE files ADD CONSTRAINT files_owner_type_check CHECK (owner_type IN ('borrower','application','loan','kyc','statement','consent','export'));
ALTER TABLE files DROP CONSTRAINT files_kind_check;
ALTER TABLE files ADD CONSTRAINT files_kind_check CHECK (kind IN (
  'id_front','id_back','selfie','proof_of_residence','stall_photo','farm_photo','statement','contract','signature','consent_recording','other','export'));
ALTER TABLE files DROP CONSTRAINT files_mime_check;
ALTER TABLE files ADD CONSTRAINT files_mime_check CHECK (mime IN ('image/jpeg','image/png','image/webp','application/pdf','audio/mpeg','audio/mp4','text/csv'));

CREATE TABLE portfolio_snapshots (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  as_of date NOT NULL,
  branch_id uuid,
  product_code text NOT NULL,
  officer_id uuid,
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  -- The live book at the end of the day (ACTIVE and IN_ARREARS loans).
  active_loans int NOT NULL CHECK (active_loans >= 0),
  outstanding_principal_minor bigint NOT NULL,
  arrears_minor bigint NOT NULL CHECK (arrears_minor >= 0),          -- everything due and unpaid, penalties included
  par1_minor bigint NOT NULL CHECK (par1_minor >= 0),
  par30_minor bigint NOT NULL CHECK (par30_minor >= 0),
  par90_minor bigint NOT NULL CHECK (par90_minor >= 0),
  par1_loans int NOT NULL CHECK (par1_loans >= 0),
  par30_loans int NOT NULL CHECK (par30_loans >= 0),
  par90_loans int NOT NULL CHECK (par90_loans >= 0),
  female_active_loans int NOT NULL CHECK (female_active_loans >= 0),  -- monitoring only; never a scoring input
  -- The day's flows.
  disbursed_count int NOT NULL CHECK (disbursed_count >= 0),
  disbursed_minor bigint NOT NULL CHECK (disbursed_minor >= 0),
  due_minor bigint NOT NULL CHECK (due_minor >= 0),                   -- scheduled instalments falling due that day
  collected_minor bigint NOT NULL CHECK (collected_minor >= 0),       -- repayments received that day, not reversed
  closed_loans int NOT NULL CHECK (closed_loans >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (par90_minor <= par30_minor AND par30_minor <= par1_minor),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  FOREIGN KEY (tenant_id, officer_id) REFERENCES users (tenant_id, id)
);
CREATE INDEX portfolio_snapshots_day_idx ON portfolio_snapshots (tenant_id, as_of, currency);
SELECT lendgrid_enable_tenant_rls('portfolio_snapshots');

CREATE TABLE exports (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  type text NOT NULL CHECK (type IN ('loan_tape','arrears','par_reconciliation','rbz_return')),
  params jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(params) = 'object'),
  status text NOT NULL CHECK (status IN ('ready','failed')),
  file_id uuid,
  row_count int NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  -- Control totals printed with the file, so it can be checked against the dashboard.
  totals jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(totals) = 'object'),
  error text CHECK (length(error) <= 300),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'ready') = (file_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, file_id) REFERENCES files (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX exports_created_idx ON exports (tenant_id, created_at);
SELECT lendgrid_enable_tenant_rls('exports');

REVOKE ALL ON portfolio_snapshots, exports FROM lendgrid_app;
-- A day's snapshot is rebuilt as a whole (delete + insert in one transaction): it is derived data.
GRANT SELECT, INSERT, DELETE ON portfolio_snapshots TO lendgrid_app;
GRANT SELECT, INSERT ON exports TO lendgrid_app;
