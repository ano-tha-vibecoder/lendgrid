-- Repayments (docs/05-DATA-MODEL.md §7, docs/03-ARCHITECTURE.md §6.3). Expand-only.
--
-- Money comes in three ways: a gateway checkout started from a pay link (Paynow, incl. EcoCash express), a manual
-- cash/bank entry, or a bank CSV import. Each becomes one `payments` row, unique on the provider's reference, so a
-- duplicate webhook or a re-imported file finds the row instead of posting twice. A payment that names a live loan is
-- allocated at once (loan-engine allocatePayment) and posts one balanced REPAYMENT entry; one that does not is held in
-- SUSPENSE until someone matches it. Reversals are maker-checker and post ledger reversals.
--
-- Deviations from docs/05 for now: payment_channels only hold gateways (Paynow); manual cash and bank capture need no
-- channel row. Disbursements still name their channel (0009).

-- A tenant's gateway accounts. Credentials (integration id + key) are AES-GCM encrypted by the API.
CREATE TABLE payment_channels (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider text NOT NULL CHECK (provider IN ('paynow')),
  name text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  -- simulator: deterministic sandbox, no credentials, refused in production by the API.
  mode text NOT NULL CHECK (mode IN ('live','simulator')),
  credentials_enc bytea,
  -- Non-secret settings, e.g. {"auth_email": "..."} (Paynow mobile checkouts need the merchant's email).
  config jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config) = 'object'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (mode = 'simulator' OR credentials_enc IS NOT NULL),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
-- One active gateway per currency: pay links pick it.
CREATE UNIQUE INDEX payment_channels_active_idx ON payment_channels (tenant_id, provider, currency) WHERE status = 'active';
SELECT lendgrid_enable_tenant_rls('payment_channels');

CREATE SEQUENCE receipt_number_seq;

-- Bulk CSV uploads (bank statements). Rows become payments with import_id set.
CREATE TABLE payment_imports (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider text NOT NULL CHECK (provider IN ('bank','cash')),
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  filename text CHECK (length(filename) <= 200),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  rows_total int NOT NULL CHECK (rows_total >= 0),
  rows_allocated int NOT NULL CHECK (rows_allocated >= 0),
  rows_unmatched int NOT NULL CHECK (rows_unmatched >= 0),
  rows_duplicate int NOT NULL CHECK (rows_duplicate >= 0),
  rows_rejected int NOT NULL CHECK (rows_rejected >= 0),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),   -- total of the rows posted (allocated + unmatched)
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('payment_imports');

CREATE TABLE payments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  loan_id uuid,                                    -- null while unmatched (in suspense)
  provider text NOT NULL CHECK (provider IN ('paynow','ecocash','bank','cash')),
  provider_ref text CHECK (length(provider_ref) BETWEEN 1 AND 100),  -- gateway/bank transaction id; null for cash
  channel_id uuid,
  checkout_id uuid,
  import_id uuid,
  source text NOT NULL CHECK (source IN ('gateway','manual','import')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  received_at timestamptz NOT NULL,
  received_on date NOT NULL,                       -- business date, Africa/Harare; the allocation's as-of date
  reference_text text CHECK (length(reference_text) <= 200),  -- what the payer wrote (loan number, name …)
  payer_masked text CHECK (length(payer_masked) <= 40),
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 8 AND 200),  -- manual capture, namespaced per user
  status text NOT NULL CHECK (status IN ('allocated','unmatched','reversed')),
  unmatched_reason text CHECK (length(unmatched_reason) <= 200),
  -- {lines: [{seq, component, amount}], by_component: {...}, overpayment} as string decimals.
  allocation jsonb CHECK (allocation IS NULL OR jsonb_typeof(allocation) = 'object'),
  receipt_number text,
  journal_entry_id uuid,                           -- the receipt: Dr clearing / Cr loan components or SUSPENSE
  allocation_entry_id uuid,                        -- when matched later: Dr SUSPENSE / Cr loan components
  captured_by uuid,                                -- manual entry or import; null for gateway payments
  matched_by uuid,
  matched_at timestamptz,
  reversal_requested_by uuid,
  reversal_requested_at timestamptz,
  reversal_reason text CHECK (length(reversal_reason) <= 300),
  reversed_by uuid,
  reversed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- Webhook and import dedupe (CLAUDE.md rule 6).
  UNIQUE (tenant_id, provider, provider_ref),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, receipt_number),
  CHECK (provider = 'cash' OR provider_ref IS NOT NULL),
  CHECK ((status = 'unmatched') = (loan_id IS NULL AND reversed_at IS NULL) OR status = 'reversed'),
  CHECK (status <> 'allocated' OR (loan_id IS NOT NULL AND allocation IS NOT NULL AND receipt_number IS NOT NULL)),
  CHECK ((status = 'reversed') = (reversed_at IS NOT NULL)),
  -- Maker ≠ checker on reversals (CLAUDE.md rule 7).
  CHECK (reversed_by IS NULL OR (reversal_requested_by IS NOT NULL AND reversed_by <> reversal_requested_by)),
  CHECK (journal_entry_id IS NOT NULL),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES payment_channels (tenant_id, id),
  FOREIGN KEY (tenant_id, import_id) REFERENCES payment_imports (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, allocation_entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, captured_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, matched_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, reversal_requested_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, reversed_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX payments_loan_idx ON payments (tenant_id, loan_id, received_at);
CREATE INDEX payments_status_idx ON payments (tenant_id, status, received_on);
SELECT lendgrid_enable_tenant_rls('payments');

-- What was received never changes; status only moves unmatched → allocated → reversed (or unmatched → reversed).
CREATE OR REPLACE FUNCTION lendgrid_guard_payment_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  NEW.updated_at := now();
  IF (NEW.id, NEW.tenant_id, NEW.provider, NEW.provider_ref, NEW.channel_id, NEW.checkout_id, NEW.import_id, NEW.source, NEW.amount_minor,
      NEW.currency, NEW.received_at, NEW.received_on, NEW.reference_text, NEW.payer_masked, NEW.idempotency_key, NEW.journal_entry_id, NEW.captured_by)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.provider, OLD.provider_ref, OLD.channel_id, OLD.checkout_id, OLD.import_id, OLD.source, OLD.amount_minor,
      OLD.currency, OLD.received_at, OLD.received_on, OLD.reference_text, OLD.payer_masked, OLD.idempotency_key, OLD.journal_entry_id, OLD.captured_by) THEN
    RAISE EXCEPTION 'payment_frozen: what was received never changes';
  END IF;
  IF OLD.status = 'reversed' THEN
    RAISE EXCEPTION 'payment_frozen: a reversed payment never changes';
  END IF;
  IF OLD.loan_id IS NOT NULL AND NEW.loan_id IS DISTINCT FROM OLD.loan_id THEN
    RAISE EXCEPTION 'payment_frozen: an allocated payment stays on its loan';
  END IF;
  IF OLD.allocation IS NOT NULL AND NEW.allocation IS DISTINCT FROM OLD.allocation THEN
    RAISE EXCEPTION 'payment_frozen: an allocation is recorded once';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'unmatched' AND NEW.status IN ('allocated','reversed'))
    OR (OLD.status = 'allocated' AND NEW.status = 'reversed')) THEN
    RAISE EXCEPTION 'payment_transition: % → % is not allowed', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER payments_guard BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_payment_update();

-- Pay links sent to borrowers. Only an HMAC of the token is stored (like refresh tokens).
CREATE TABLE payment_links (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  loan_id uuid NOT NULL,
  token_hash bytea NOT NULL,
  amount_minor bigint CHECK (amount_minor > 0),    -- null: the borrower pays what is due (or chooses)
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_to_masked text CHECK (length(sent_to_masked) <= 40),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, token_hash),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX payment_links_loan_idx ON payment_links (tenant_id, loan_id, created_at);
SELECT lendgrid_enable_tenant_rls('payment_links');

-- One gateway transaction started from a pay link. Its id is the merchant reference sent to the gateway, so the
-- result URL and the poll find it. A checkout is never re-sent: an uncertain one is resolved by polling.
CREATE TABLE payment_checkouts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  loan_id uuid NOT NULL,
  link_id uuid,
  channel_id uuid NOT NULL,
  method text NOT NULL CHECK (method IN ('ecocash','web')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  payer_masked text CHECK (length(payer_masked) <= 40),
  -- Where we ask the gateway for the status: stored at initiation and never taken from a webhook (no SSRF).
  poll_url text CHECK (length(poll_url) <= 500),
  provider_ref text CHECK (length(provider_ref) <= 100),
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created','sent','paid','failed','cancelled','unknown')),
  last_error text CHECK (length(last_error) <= 300),
  payment_id uuid,
  last_polled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'paid') = (payment_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id),
  FOREIGN KEY (tenant_id, link_id) REFERENCES payment_links (tenant_id, id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES payment_channels (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES payments (tenant_id, id)
);
CREATE INDEX payment_checkouts_status_idx ON payment_checkouts (tenant_id, status, created_at);
SELECT lendgrid_enable_tenant_rls('payment_checkouts');
ALTER TABLE payments ADD FOREIGN KEY (tenant_id, checkout_id) REFERENCES payment_checkouts (tenant_id, id);

-- Every verified gateway notification, kept for reconciliation and support. Repeats of the same status are
-- stored once; the payment itself is deduplicated on (provider, provider_ref).
CREATE TABLE webhook_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  channel_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('paynow')),
  external_ref text NOT NULL CHECK (length(external_ref) <= 100),   -- our merchant reference (the checkout id)
  provider_status text NOT NULL CHECK (length(provider_status) <= 40),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),  -- the verified fields; no PII in Paynow updates
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  outcome text CHECK (outcome IN ('paid','pending','failed','ignored','error')),
  error text CHECK (length(error) <= 300),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, channel_id, external_ref, provider_status),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES payment_channels (tenant_id, id)
);
CREATE INDEX webhook_events_received_idx ON webhook_events (tenant_id, received_at);
SELECT lendgrid_enable_tenant_rls('webhook_events');

-- A loan closed by repayment reopens if one of its payments is reversed. Same function as 0009 plus that edge.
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

REVOKE ALL ON payment_channels, payment_imports, payments, payment_links, payment_checkouts, webhook_events FROM lendgrid_app;
GRANT SELECT, INSERT, UPDATE ON payment_channels, payments, payment_checkouts, webhook_events TO lendgrid_app;
GRANT SELECT, INSERT ON payment_imports, payment_links TO lendgrid_app;
GRANT USAGE ON SEQUENCE receipt_number_seq TO lendgrid_app;
