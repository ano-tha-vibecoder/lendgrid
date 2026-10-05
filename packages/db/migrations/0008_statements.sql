-- Statement analysis (docs/06-SCORING.md §6, docs/05-DATA-MODEL.md §3). The Python service extracts rows from the
-- PDF; the core API categorises them and computes features (packages/scoring statement.ts). Expand-only.
--
-- Deviation from docs/05 §3: extracted rows are stored as one AES-GCM blob (rows_enc) instead of a
-- statement_transactions table. Descriptions and counterparties are PII, every use reads the whole statement, and
-- nothing queries single rows yet. Add the per-row table (expand) when reporting needs it.

CREATE TABLE statements (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  borrower_id uuid NOT NULL,
  file_id uuid NOT NULL,
  source_hint text CHECK (length(source_hint) <= 40),
  source text,                                 -- what the parser recognised: 'ecocash', 'bank:cbz', 'generic', ...
  parser text,
  parser_version text,
  service_version text,
  parse_status text NOT NULL CHECK (parse_status IN ('parsed','failed','unsupported')),
  currency char(3) CHECK (currency IN ('USD','ZWG')),
  period_start date,
  period_end date,
  pages int NOT NULL DEFAULT 0 CHECK (pages >= 0),
  row_count int NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  skipped_rows int NOT NULL DEFAULT 0 CHECK (skipped_rows >= 0),
  -- Codes ('editing_software','incremental_update','edited_metadata','pdf_producer_mismatch','font_anomaly',
  -- 'balance_discontinuity') and their plain-language details. Never statement contents.
  tamper_flags text[] NOT NULL DEFAULT '{}',
  tamper_details jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(tamper_details) = 'array'),
  rows_enc bytea,                              -- AES-GCM, AAD '<tenant>|statements.rows|<id>': extracted rows
  features jsonb,                              -- derived figures only: no descriptions, no counterparties
  error text CHECK (length(error) <= 300),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, file_id),                 -- one analysis per uploaded file (retries return it)
  CHECK (parse_status <> 'parsed' OR (rows_enc IS NOT NULL AND features IS NOT NULL AND row_count > 0)),
  CHECK (period_start IS NULL OR period_end IS NULL OR period_start <= period_end),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id),
  FOREIGN KEY (tenant_id, file_id) REFERENCES files (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX statements_borrower_idx ON statements (tenant_id, borrower_id, created_at DESC);
SELECT lendgrid_enable_tenant_rls('statements');

-- Which statement a score run used (expand; the rows themselves are in the run's encrypted inputs for replay).
ALTER TABLE score_runs ADD COLUMN statement_id uuid;
ALTER TABLE score_runs ADD FOREIGN KEY (tenant_id, statement_id) REFERENCES statements (tenant_id, id);

-- An analysis is a record of what the file said: append-only for the app role.
REVOKE ALL ON statements FROM lendgrid_app;
GRANT SELECT, INSERT ON statements TO lendgrid_app;
