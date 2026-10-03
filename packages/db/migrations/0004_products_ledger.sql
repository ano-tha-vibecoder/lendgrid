-- Loan products (versioned, immutable once active) and the double-entry ledger
-- (docs/05-DATA-MODEL.md §4, §6; docs/03-ARCHITECTURE.md §5.3).

------------------------------------------------------------------------------------------------
-- Products
------------------------------------------------------------------------------------------------
CREATE TABLE loan_products (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{1,19}$'),
  version int NOT NULL CHECK (version >= 1),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  segment text NOT NULL CHECK (segment IN ('informal_trader','sme','agri','salary','group','other')),
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  borrower_types text[] NOT NULL CHECK (cardinality(borrower_types) >= 1 AND borrower_types <@ ARRAY['individual','business','group']),
  min_amount_minor bigint NOT NULL CHECK (min_amount_minor > 0),
  max_amount_minor bigint NOT NULL,
  min_term int NOT NULL CHECK (min_term >= 1),
  max_term int NOT NULL,
  term_unit text NOT NULL CHECK (term_unit IN ('day','week','month')),
  repayment_frequency text NOT NULL CHECK (repayment_frequency IN ('weekly','fortnightly','monthly','bullet')),
  interest_method text NOT NULL CHECK (interest_method IN ('flat','declining_equal_installment','declining_equal_principal','none')),
  interest_rate_bps int NOT NULL CHECK (interest_rate_bps >= 0),
  interest_rate_period text NOT NULL CHECK (interest_rate_period IN ('month','year')),
  grace_periods int NOT NULL DEFAULT 0 CHECK (grace_periods >= 0),
  fees jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(fees) = 'array'),
  penalty jsonb CHECK (penalty IS NULL OR jsonb_typeof(penalty) = 'object'),
  allocation_order text[] NOT NULL DEFAULT '{penalty,fee,interest,principal}'
    CHECK (cardinality(allocation_order) = 4 AND allocation_order @> ARRAY['penalty','fee','interest','principal']),
  scorecard_version text,
  policy jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(policy) = 'object'),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','retired')),
  -- Bumped on every draft edit; the API exposes it as the ETag for If-Match.
  revision int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_by uuid,
  activated_at timestamptz,
  retired_by uuid,
  retired_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code, version),
  CHECK (max_amount_minor >= min_amount_minor),
  CHECK (max_term >= min_term),
  CHECK ((interest_method = 'none') = (interest_rate_bps = 0)),
  -- Terms count periods of the repayment frequency, so the unit must match it (bullet: any unit).
  CHECK (repayment_frequency = 'bullet'
         OR (repayment_frequency = 'monthly' AND term_unit = 'month')
         OR (repayment_frequency IN ('weekly','fortnightly') AND term_unit = 'week')),
  CHECK (repayment_frequency <> 'bullet' OR grace_periods = 0),
  CHECK ((status = 'draft') = (activated_at IS NULL)),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, activated_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, retired_by) REFERENCES users (tenant_id, id)
);
-- One live version per product code, and at most one draft being prepared.
CREATE UNIQUE INDEX loan_products_one_active ON loan_products (tenant_id, code) WHERE status = 'active';
CREATE UNIQUE INDEX loan_products_one_draft ON loan_products (tenant_id, code) WHERE status = 'draft';
SELECT lendgrid_enable_tenant_rls('loan_products');

-- A product version that has been activated is frozen: loans reference the exact terms they were issued
-- under. Only the lifecycle columns may change, and only forwards (draft → active → retired).
CREATE OR REPLACE FUNCTION lendgrid_guard_product_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  lifecycle text[] := ARRAY['status','activated_by','activated_at','retired_by','retired_at','revision'];
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.code <> OLD.code OR NEW.version <> OLD.version THEN
    RAISE EXCEPTION 'product_identity: id, tenant, code and version never change';
  END IF;
  IF OLD.status <> 'draft' AND (to_jsonb(NEW) - lifecycle) IS DISTINCT FROM (to_jsonb(OLD) - lifecycle) THEN
    RAISE EXCEPTION 'product_immutable: product % v% is %; create a new version instead', OLD.code, OLD.version, OLD.status;
  END IF;
  IF NOT ((OLD.status = NEW.status)
          OR (OLD.status = 'draft' AND NEW.status = 'active')
          OR (OLD.status = 'active' AND NEW.status = 'retired')) THEN
    RAISE EXCEPTION 'product_lifecycle: % → % is not allowed', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER loan_products_guard BEFORE UPDATE ON loan_products FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_product_update();

REVOKE ALL ON loan_products FROM lendgrid_app;
GRANT SELECT, INSERT, UPDATE ON loan_products TO lendgrid_app;

------------------------------------------------------------------------------------------------
-- Ledger
------------------------------------------------------------------------------------------------
-- Chart of accounts per tenant per currency. Codes come from a fixed template (LedgerService) and
-- channel-specific clearing accounts look like DISBURSEMENT_CLEARING:ECOCASH.
CREATE TABLE ledger_accounts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]*(:[A-Z0-9_]+)?$'),
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  type text NOT NULL CHECK (type IN ('asset','liability','income','expense','equity')),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code, currency),
  -- Target of the journal_lines FK that pins a line's currency to its account's currency.
  UNIQUE (tenant_id, id, currency)
);
SELECT lendgrid_enable_tenant_rls('ledger_accounts');

CREATE TABLE journal_entries (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  entry_type text NOT NULL CHECK (entry_type IN (
    'DISBURSEMENT','REPAYMENT','FEE_CHARGE','PENALTY_CHARGE','INTEREST_DUE','WRITE_OFF','RECOVERY','REVERSAL','WAIVER','ADJUSTMENT')),
  effective_on date NOT NULL,                   -- business date, Africa/Harare
  posted_at timestamptz NOT NULL DEFAULT now(),
  -- FK to loans is added with the loans table (S8); until then this is an opaque sub-ledger key.
  loan_id uuid,
  source_type text,
  source_id uuid,
  reverses_entry_id uuid,
  memo text NOT NULL DEFAULT '' CHECK (length(memo) <= 500),
  posted_by uuid,                               -- null for system postings (jobs, webhooks)
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  -- sha256 of the posting request; a replayed key with a different body is rejected.
  fingerprint text NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, reverses_entry_id),        -- an entry is reversed at most once
  CHECK ((entry_type = 'REVERSAL') = (reverses_entry_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, reverses_entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, posted_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX journal_entries_loan_idx ON journal_entries (tenant_id, loan_id, effective_on) WHERE loan_id IS NOT NULL;
CREATE INDEX journal_entries_effective_idx ON journal_entries (tenant_id, effective_on DESC);
SELECT lendgrid_enable_tenant_rls('journal_entries');

CREATE TABLE journal_lines (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  entry_id uuid NOT NULL,
  account_id uuid NOT NULL,
  loan_id uuid,
  currency char(3) NOT NULL,
  debit_minor bigint NOT NULL DEFAULT 0 CHECK (debit_minor >= 0),
  credit_minor bigint NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
  CHECK ((debit_minor = 0) <> (credit_minor = 0)),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries (tenant_id, id),
  -- Same tenant, and the line's currency is the account's currency.
  FOREIGN KEY (tenant_id, account_id, currency) REFERENCES ledger_accounts (tenant_id, id, currency)
);
CREATE INDEX journal_lines_entry_idx ON journal_lines (tenant_id, entry_id);
CREATE INDEX journal_lines_loan_idx ON journal_lines (tenant_id, loan_id) WHERE loan_id IS NOT NULL;
CREATE INDEX journal_lines_account_idx ON journal_lines (tenant_id, account_id);
SELECT lendgrid_enable_tenant_rls('journal_lines');

-- Double-entry invariant, checked at COMMIT so an entry can be inserted line by line:
-- every entry has at least two lines, and per currency its debits equal its credits.
CREATE OR REPLACE FUNCTION lendgrid_check_entry_balanced() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  target uuid;
  tenant uuid := NEW.tenant_id;
  line_count int;
  bad record;
BEGIN
  -- Separate branches: PL/pgSQL resolves NEW.<field> even in an untaken CASE arm.
  IF TG_TABLE_NAME = 'journal_entries' THEN
    target := NEW.id;
  ELSE
    target := NEW.entry_id;
  END IF;
  SELECT count(*) INTO line_count FROM journal_lines WHERE tenant_id = tenant AND entry_id = target;
  IF line_count < 2 THEN
    RAISE EXCEPTION 'journal_unbalanced: entry % has % line(s); at least 2 are required', target, line_count;
  END IF;
  SELECT currency, sum(debit_minor) AS debits, sum(credit_minor) AS credits INTO bad
    FROM journal_lines WHERE tenant_id = tenant AND entry_id = target
    GROUP BY currency HAVING sum(debit_minor) <> sum(credit_minor) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'journal_unbalanced: entry % in %: debits % ≠ credits %', target, bad.currency, bad.debits, bad.credits;
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER journal_entries_balanced AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lendgrid_check_entry_balanced();
CREATE CONSTRAINT TRIGGER journal_lines_balanced AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lendgrid_check_entry_balanced();

-- Journal rows are immutable (CLAUDE.md rule 3): corrections are reversing entries.
REVOKE ALL ON ledger_accounts, journal_entries, journal_lines FROM lendgrid_app;
GRANT SELECT, INSERT ON ledger_accounts, journal_entries, journal_lines TO lendgrid_app;
GRANT USAGE ON SEQUENCE journal_lines_id_seq TO lendgrid_app;
