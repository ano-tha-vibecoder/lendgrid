-- Loan-book migration (docs/04-PLAN.md S12; docs/runbooks/go-live.md). Expand-only.
--
-- A lender's live loans come over from Excel or a legacy system as one CSV per cutover. Each row becomes a borrower
-- (deduplicated by the national-ID blind index), a loan with its schedule rebuilt by loan-engine from the product, the
-- repaid-to-date amount allocated over that schedule, and ONE opening journal entry per loan:
--   Dr receivables (principal still owed; interest and fees due by the cutover and unpaid) / Cr MIGRATION_OPENING.
-- Instalments due on or before the cutover are marked recognised (their income was booked in the old system); the daily
-- job recognises later ones as usual.

CREATE TABLE loan_imports (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  cutover_on date NOT NULL,                        -- balances are as at the close of this business date
  filename text CHECK (length(filename) <= 200),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 300),
  rows_total int NOT NULL CHECK (rows_total >= 0),
  rows_imported int NOT NULL CHECK (rows_imported >= 0),
  rows_duplicate int NOT NULL CHECK (rows_duplicate >= 0),
  rows_rejected int NOT NULL CHECK (rows_rejected >= 0),
  borrowers_created int NOT NULL CHECK (borrowers_created >= 0),
  -- Control totals per currency of what was imported: {"USD": {"loans": 3, "principal_outstanding": "123.45", ...}}.
  totals jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(totals) = 'object'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  CHECK (rows_imported + rows_duplicate + rows_rejected = rows_total),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX loan_imports_created_idx ON loan_imports (tenant_id, created_at);
SELECT lendgrid_enable_tenant_rls('loan_imports');
REVOKE ALL ON loan_imports FROM lendgrid_app;
GRANT SELECT, INSERT ON loan_imports TO lendgrid_app;

-- Migrated loans keep the lender's old number (borrowers quote it) and point at their import.
ALTER TABLE loans ADD COLUMN legacy_number text CHECK (legacy_number ~ '^[A-Z0-9][A-Z0-9/._-]{0,39}$');
ALTER TABLE loans ADD COLUMN import_id uuid;
ALTER TABLE loans ADD CONSTRAINT loans_import_fk FOREIGN KEY (tenant_id, import_id) REFERENCES loan_imports (tenant_id, id);
ALTER TABLE loans ADD CONSTRAINT loans_migrated_check CHECK ((import_id IS NULL) = (legacy_number IS NULL));
CREATE UNIQUE INDEX loans_legacy_number_uq ON loans (tenant_id, legacy_number) WHERE legacy_number IS NOT NULL;

-- The two new columns are frozen like the rest of the loan's identity (otherwise the 0010 version, unchanged).
CREATE OR REPLACE FUNCTION lendgrid_guard_loan_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  allowed text[];
BEGIN
  NEW.updated_at := now();
  IF (NEW.id, NEW.tenant_id, NEW.loan_number, NEW.application_id, NEW.borrower_id, NEW.product_id, NEW.officer_id, NEW.currency,
      NEW.principal_minor, NEW.term, NEW.term_unit, NEW.terms_snapshot, NEW.offer, NEW.apr_bps, NEW.offered_by, NEW.offered_at,
      NEW.legacy_number, NEW.import_id)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.loan_number, OLD.application_id, OLD.borrower_id, OLD.product_id, OLD.officer_id, OLD.currency,
      OLD.principal_minor, OLD.term, OLD.term_unit, OLD.terms_snapshot, OLD.offer, OLD.apr_bps, OLD.offered_by, OLD.offered_at,
      OLD.legacy_number, OLD.import_id) THEN
    RAISE EXCEPTION 'loan_frozen: identity and offered terms never change';
  END IF;
  IF OLD.accepted_at IS NOT NULL AND NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
    RAISE EXCEPTION 'loan_frozen: acceptance is recorded once';
  END IF;
  IF OLD.disbursed_on IS NOT NULL AND NEW.disbursed_on IS DISTINCT FROM OLD.disbursed_on THEN
    RAISE EXCEPTION 'loan_frozen: disbursement date is recorded once';
  END IF;
  IF NEW.state <> OLD.state THEN
    allowed := CASE OLD.state
      WHEN 'OFFERED' THEN ARRAY['PENDING_DISBURSEMENT','CANCELLED']
      WHEN 'PENDING_DISBURSEMENT' THEN ARRAY['ACTIVE','CANCELLED']
      WHEN 'ACTIVE' THEN ARRAY['IN_ARREARS','CLOSED','WRITTEN_OFF']
      WHEN 'IN_ARREARS' THEN ARRAY['ACTIVE','CLOSED','WRITTEN_OFF']
      WHEN 'CLOSED' THEN CASE WHEN OLD.close_reason = 'repaid' THEN ARRAY['ACTIVE','IN_ARREARS'] ELSE ARRAY[]::text[] END
      ELSE ARRAY[]::text[]
    END;
    IF NOT NEW.state = ANY (allowed) THEN
      RAISE EXCEPTION 'loan_transition: % → % is not allowed', OLD.state, NEW.state;
    END IF;
    NEW.state_changed_at := now();
  END IF;
  RETURN NEW;
END
$$;

-- The opening entry of a migrated loan.
ALTER TABLE journal_entries DROP CONSTRAINT journal_entries_entry_type_check;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_entry_type_check CHECK (entry_type IN (
  'DISBURSEMENT','REPAYMENT','FEE_CHARGE','PENALTY_CHARGE','INTEREST_DUE','WRITE_OFF','RECOVERY','REVERSAL','WAIVER','ADJUSTMENT','OPENING_BALANCE'));

-- Consent the lender already holds on paper, carried over by the import (the API never accepts this channel from a client).
ALTER TABLE consents DROP CONSTRAINT consents_channel_check;
ALTER TABLE consents ADD CONSTRAINT consents_channel_check CHECK (channel IN ('field_app','branch','ussd','whatsapp','web','legacy_import'));
