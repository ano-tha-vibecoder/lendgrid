-- Loan applications: origination workflow, document checklist, link to scoring and decisions
-- (docs/05-DATA-MODEL.md §5, docs/03-ARCHITECTURE.md §5.4). Expand-only for existing tables.

CREATE SEQUENCE application_change_seq;

CREATE TABLE applications (
  id uuid PRIMARY KEY,                         -- client UUIDv7 when captured in the field app
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  branch_id uuid,
  borrower_id uuid NOT NULL,
  product_id uuid NOT NULL,                    -- the exact product version applied for
  officer_id uuid NOT NULL,                    -- who captured it (the maker)
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  requested_amount_minor bigint NOT NULL CHECK (requested_amount_minor > 0),
  requested_term int NOT NULL CHECK (requested_term > 0),
  purpose text NOT NULL CHECK (length(purpose) BETWEEN 1 AND 300),
  -- Form answers used for scoring, validated against form_version (packages/schemas ApplicationForm).
  data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object'),
  form_version text NOT NULL,
  state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN (
    'DRAFT','SUBMITTED','IN_VERIFICATION','IN_REVIEW','APPROVED','DECLINED','REFERRED','WITHDRAWN')),
  state_changed_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  verified_at timestamptz,
  score_run_id uuid,
  decision_id uuid,
  decision text CHECK (decision IN ('approved','declined','referred')),
  approved_amount_minor bigint CHECK (approved_amount_minor > 0),
  approved_term int CHECK (approved_term > 0),
  decided_by uuid,
  decided_at timestamptz,
  decline_reasons text[] NOT NULL DEFAULT '{}',
  source text NOT NULL DEFAULT 'branch' CHECK (source IN ('field','branch','api')),
  revision int NOT NULL DEFAULT 1,             -- ETag for If-Match on draft edits
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  change_seq bigint NOT NULL DEFAULT nextval('application_change_seq'),
  UNIQUE (tenant_id, id),
  CHECK (decision IS DISTINCT FROM 'declined' OR cardinality(decline_reasons) >= 1),
  CHECK ((state = 'APPROVED') = (decision IS NOT DISTINCT FROM 'approved')),
  CHECK (decision IS DISTINCT FROM 'approved' OR (approved_amount_minor IS NOT NULL AND approved_term IS NOT NULL)),
  -- Maker ≠ checker, enforced here as well as in the service.
  CHECK (decision IS DISTINCT FROM 'approved' OR decided_by <> officer_id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES loan_products (tenant_id, id),
  FOREIGN KEY (tenant_id, officer_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, score_run_id) REFERENCES score_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, decision_id) REFERENCES credit_decisions (tenant_id, id)
);
CREATE INDEX applications_queue_idx ON applications (tenant_id, state, state_changed_at);
CREATE INDEX applications_borrower_idx ON applications (tenant_id, borrower_id);
CREATE INDEX applications_change_seq_idx ON applications (tenant_id, officer_id, change_seq);
SELECT lendgrid_enable_tenant_rls('applications');

-- Explicit transitions only (docs/03 §5.4), and terms are frozen once the application leaves DRAFT.
CREATE OR REPLACE FUNCTION lendgrid_guard_application_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  allowed text[];
BEGIN
  NEW.updated_at := now();
  NEW.change_seq := nextval('application_change_seq');
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.officer_id <> OLD.officer_id OR NEW.borrower_id <> OLD.borrower_id THEN
    RAISE EXCEPTION 'application_identity: id, tenant, officer and borrower never change';
  END IF;
  IF OLD.state <> 'DRAFT' AND (NEW.product_id, NEW.requested_amount_minor, NEW.requested_term, NEW.purpose, NEW.data, NEW.currency)
      IS DISTINCT FROM (OLD.product_id, OLD.requested_amount_minor, OLD.requested_term, OLD.purpose, OLD.data, OLD.currency) THEN
    RAISE EXCEPTION 'application_frozen: terms cannot change after submission (state %)', OLD.state;
  END IF;
  IF NEW.state <> OLD.state THEN
    allowed := CASE OLD.state
      WHEN 'DRAFT' THEN ARRAY['SUBMITTED','WITHDRAWN']
      WHEN 'SUBMITTED' THEN ARRAY['IN_VERIFICATION','WITHDRAWN']
      WHEN 'IN_VERIFICATION' THEN ARRAY['IN_REVIEW','SUBMITTED','WITHDRAWN']
      WHEN 'IN_REVIEW' THEN ARRAY['APPROVED','DECLINED','REFERRED','WITHDRAWN']
      WHEN 'REFERRED' THEN ARRAY['APPROVED','DECLINED','WITHDRAWN']
      ELSE ARRAY[]::text[]
    END;
    IF NOT NEW.state = ANY (allowed) THEN
      RAISE EXCEPTION 'application_transition: % → % is not allowed', OLD.state, NEW.state;
    END IF;
    NEW.state_changed_at := now();
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER applications_guard BEFORE UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_application_update();

-- Document checklist, created at submission from the product's required documents.
CREATE TABLE application_documents (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  application_id uuid NOT NULL,
  kind text NOT NULL,
  file_id uuid,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','rejected')),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  verified_by uuid,
  verified_at timestamptz,
  UNIQUE (tenant_id, application_id, kind),
  CHECK ((status = 'pending') = (verified_by IS NULL)),
  CHECK (status <> 'verified' OR file_id IS NOT NULL),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications (tenant_id, id),
  FOREIGN KEY (tenant_id, file_id) REFERENCES files (tenant_id, id),
  FOREIGN KEY (tenant_id, verified_by) REFERENCES users (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('application_documents');

-- Score runs can now belong to an application (expand; applicant_ref stays for direct runs).
ALTER TABLE score_runs ADD COLUMN application_id uuid;
ALTER TABLE score_runs ADD FOREIGN KEY (tenant_id, application_id) REFERENCES applications (tenant_id, id);
CREATE INDEX score_runs_application_idx ON score_runs (tenant_id, application_id) WHERE application_id IS NOT NULL;

REVOKE ALL ON applications, application_documents FROM lendgrid_app;
GRANT SELECT, INSERT, UPDATE ON applications, application_documents TO lendgrid_app;
GRANT USAGE ON SEQUENCE application_change_seq TO lendgrid_app;
