-- Loans, schedules and disbursements (docs/05-DATA-MODEL.md §6–7, docs/03-ARCHITECTURE.md §5). Expand-only.
--
-- A loan is created as an OFFER from an approved application, with the product version's terms frozen into
-- terms_snapshot. The borrower accepts with a one-time code; a disbursement is requested (maker) and approved
-- (checker ≠ maker); when the money is confirmed sent, the loan becomes ACTIVE, its schedule is fixed from the
-- disbursement date and a balanced DISBURSEMENT journal entry is posted in the same transaction.
--
-- Deviations from docs/05 for now: disbursements name their channel ('cash','bank','ecocash') instead of
-- referencing payment_channels (added with provider credentials in S9); loan numbers come from one global sequence.

CREATE SEQUENCE loan_number_seq;

CREATE TABLE loans (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  branch_id uuid,
  loan_number text NOT NULL,                       -- e.g. HRE-2026-000123; also the repayment reference
  application_id uuid,                             -- null only for migrated loans (S12 import)
  borrower_id uuid NOT NULL,
  product_id uuid NOT NULL,                        -- the exact product version
  officer_id uuid NOT NULL,
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  principal_minor bigint NOT NULL CHECK (principal_minor > 0),
  term int NOT NULL CHECK (term > 0),
  term_unit text NOT NULL CHECK (term_unit IN ('day','week','month')),
  terms_snapshot jsonb NOT NULL CHECK (jsonb_typeof(terms_snapshot) = 'object'),
  -- Key facts shown and sent at offer time: indicative schedule, total cost, APR, net amount paid out.
  offer jsonb NOT NULL CHECK (jsonb_typeof(offer) = 'object'),
  apr_bps int NOT NULL CHECK (apr_bps >= 0),
  state text NOT NULL DEFAULT 'OFFERED' CHECK (state IN (
    'OFFERED','PENDING_DISBURSEMENT','ACTIVE','IN_ARREARS','CLOSED','WRITTEN_OFF','CANCELLED')),
  state_changed_at timestamptz NOT NULL DEFAULT now(),
  offered_by uuid NOT NULL,
  offered_at timestamptz NOT NULL DEFAULT now(),
  offer_expires_at timestamptz NOT NULL,
  offer_code_hash bytea,                           -- HMAC of the one-time code; cleared on acceptance
  offer_code_expires_at timestamptz,
  offer_code_attempts int NOT NULL DEFAULT 0 CHECK (offer_code_attempts >= 0),
  accepted_at timestamptz,
  accepted_recorded_by uuid,                       -- the officer who entered the borrower's code
  contract_file_id uuid,
  disbursed_on date,                               -- business date, Africa/Harare
  maturity_on date,
  close_reason text CHECK (length(close_reason) <= 300),
  revision int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, loan_number),
  CHECK ((state = 'OFFERED') OR accepted_at IS NOT NULL OR state = 'CANCELLED'),
  CHECK (state NOT IN ('ACTIVE','IN_ARREARS','CLOSED','WRITTEN_OFF') OR (disbursed_on IS NOT NULL AND maturity_on IS NOT NULL)),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications (tenant_id, id),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES loan_products (tenant_id, id),
  FOREIGN KEY (tenant_id, officer_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, offered_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, accepted_recorded_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, contract_file_id) REFERENCES files (tenant_id, id)
);
-- One live loan per application: a cancelled offer can be replaced.
CREATE UNIQUE INDEX loans_application_live_idx ON loans (tenant_id, application_id) WHERE state <> 'CANCELLED';
CREATE INDEX loans_state_idx ON loans (tenant_id, state, state_changed_at);
CREATE INDEX loans_borrower_idx ON loans (tenant_id, borrower_id);
SELECT lendgrid_enable_tenant_rls('loans');

-- Explicit transitions only, and the terms never change once offered.
CREATE OR REPLACE FUNCTION lendgrid_guard_loan_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  allowed text[];
BEGIN
  NEW.updated_at := now();
  IF (NEW.id, NEW.tenant_id, NEW.loan_number, NEW.application_id, NEW.borrower_id, NEW.product_id, NEW.officer_id, NEW.currency,
      NEW.principal_minor, NEW.term, NEW.term_unit, NEW.terms_snapshot, NEW.offer, NEW.apr_bps, NEW.offered_by, NEW.offered_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.loan_number, OLD.application_id, OLD.borrower_id, OLD.product_id, OLD.officer_id, OLD.currency,
      OLD.principal_minor, OLD.term, OLD.term_unit, OLD.terms_snapshot, OLD.offer, OLD.apr_bps, OLD.offered_by, OLD.offered_at) THEN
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
CREATE TRIGGER loans_guard BEFORE UPDATE ON loans FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_loan_update();

-- The repayment schedule, fixed from the disbursement date when the loan becomes ACTIVE (loan-engine output).
CREATE TABLE installments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  loan_id uuid NOT NULL,
  seq int NOT NULL CHECK (seq >= 1),
  due_on date NOT NULL,
  principal_due_minor bigint NOT NULL CHECK (principal_due_minor >= 0),
  interest_due_minor bigint NOT NULL CHECK (interest_due_minor >= 0),
  fee_due_minor bigint NOT NULL DEFAULT 0 CHECK (fee_due_minor >= 0),
  penalty_due_minor bigint NOT NULL DEFAULT 0 CHECK (penalty_due_minor >= 0),
  principal_paid_minor bigint NOT NULL DEFAULT 0 CHECK (principal_paid_minor >= 0),
  interest_paid_minor bigint NOT NULL DEFAULT 0 CHECK (interest_paid_minor >= 0),
  fee_paid_minor bigint NOT NULL DEFAULT 0 CHECK (fee_paid_minor >= 0),
  penalty_paid_minor bigint NOT NULL DEFAULT 0 CHECK (penalty_paid_minor >= 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','partially_paid','paid','overdue','waived')),
  paid_on date,
  UNIQUE (tenant_id, loan_id, seq),
  CHECK (principal_paid_minor <= principal_due_minor AND interest_paid_minor <= interest_due_minor
         AND fee_paid_minor <= fee_due_minor AND penalty_paid_minor <= penalty_due_minor),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id)
);
CREATE INDEX installments_due_idx ON installments (tenant_id, due_on) WHERE status IN ('pending','partially_paid','overdue');
SELECT lendgrid_enable_tenant_rls('installments');

CREATE TABLE disbursements (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  loan_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('cash','bank','ecocash')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),     -- net of fees deducted at disbursement
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  destination_enc bytea,                                    -- AES-GCM wallet number or bank account; null for cash
  destination_masked text CHECK (length(destination_masked) <= 40),
  status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN (
    'pending_approval','approved','sent','confirmed','failed','unknown','cancelled')),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  maker_id uuid NOT NULL,
  checker_id uuid,
  approved_at timestamptz,
  provider_ref text CHECK (length(provider_ref) <= 100),     -- provider transaction id, or the cash/bank reference
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text CHECK (length(last_error) <= 300),
  sent_at timestamptz,
  confirmed_at timestamptz,
  confirmed_by uuid,                                         -- null when the provider confirmed
  journal_entry_id uuid,
  cancel_reason text CHECK (length(cancel_reason) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  -- Maker ≠ checker, here as well as in the service (CLAUDE.md rule 7).
  CHECK (checker_id IS NULL OR checker_id <> maker_id),
  CHECK (status IN ('pending_approval','cancelled') OR (checker_id IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK ((status = 'confirmed') = (confirmed_at IS NOT NULL AND journal_entry_id IS NOT NULL)),
  CHECK (channel = 'cash' OR destination_enc IS NOT NULL),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id),
  FOREIGN KEY (tenant_id, maker_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, checker_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, confirmed_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES journal_entries (tenant_id, id)
);
-- At most one disbursement in flight or done per loan; failed and cancelled ones can be replaced.
CREATE UNIQUE INDEX disbursements_live_idx ON disbursements (tenant_id, loan_id) WHERE status NOT IN ('failed','cancelled');
CREATE INDEX disbursements_status_idx ON disbursements (tenant_id, status, created_at);
SELECT lendgrid_enable_tenant_rls('disbursements');

-- Status moves forward only; a confirmed disbursement never changes again.
CREATE OR REPLACE FUNCTION lendgrid_guard_disbursement_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  allowed text[];
BEGIN
  NEW.updated_at := now();
  IF (NEW.id, NEW.tenant_id, NEW.loan_id, NEW.channel, NEW.amount_minor, NEW.currency, NEW.destination_enc, NEW.idempotency_key, NEW.maker_id)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.loan_id, OLD.channel, OLD.amount_minor, OLD.currency, OLD.destination_enc, OLD.idempotency_key, OLD.maker_id) THEN
    RAISE EXCEPTION 'disbursement_frozen: what, where and who never change';
  END IF;
  IF NEW.status <> OLD.status THEN
    allowed := CASE OLD.status
      WHEN 'pending_approval' THEN ARRAY['approved','sent','cancelled']   -- sent: a wallet payout goes out on approval
      WHEN 'approved' THEN ARRAY['sent','confirmed','failed','unknown','cancelled']
      WHEN 'sent' THEN ARRAY['confirmed','failed','unknown']
      WHEN 'unknown' THEN ARRAY['confirmed','failed','sent']
      ELSE ARRAY[]::text[]
    END;
    IF NOT NEW.status = ANY (allowed) THEN
      RAISE EXCEPTION 'disbursement_transition: % → % is not allowed', OLD.status, NEW.status;
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER disbursements_guard BEFORE UPDATE ON disbursements FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_disbursement_update();

-- Promised in 0004: journal postings now reference real loans.
ALTER TABLE journal_entries ADD FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id);
ALTER TABLE journal_lines ADD FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id);

REVOKE ALL ON loans, installments, disbursements FROM lendgrid_app;
GRANT SELECT, INSERT, UPDATE ON loans, installments, disbursements TO lendgrid_app;
GRANT USAGE ON SEQUENCE loan_number_seq TO lendgrid_app;
