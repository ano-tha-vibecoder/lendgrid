-- Phase 1 fraud checks on applications (docs/09-FRAUD-CHECKS.md). Fixed rules flag an application; a person other than the
-- capturing officer reviews the flags. Both tables are append-only: a newer check or review never edits an older one.
-- Facts and flags hold counts and ids only, never PII. Everything stays inside one tenant (no cross-lender sharing).

CREATE TABLE fraud_checks (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  application_id uuid NOT NULL,
  rules_version text NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('submit','verification','manual')),
  facts jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
  flags jsonb NOT NULL CHECK (jsonb_typeof(flags) = 'array'),
  outcome text NOT NULL CHECK (outcome IN ('clear','flagged')),
  run_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  CHECK ((outcome = 'clear') = (jsonb_array_length(flags) = 0)),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications (tenant_id, id),
  FOREIGN KEY (tenant_id, run_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX fraud_checks_application_idx ON fraud_checks (tenant_id, application_id, created_at DESC);
SELECT lendgrid_enable_tenant_rls('fraud_checks');

CREATE TABLE fraud_reviews (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  application_id uuid NOT NULL,
  fraud_check_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('cleared','confirmed')),
  note text NOT NULL CHECK (length(note) BETWEEN 10 AND 1000),
  reviewed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  -- One decision per check; a new check (different flags) needs its own review.
  UNIQUE (tenant_id, fraud_check_id),
  FOREIGN KEY (tenant_id, application_id) REFERENCES applications (tenant_id, id),
  FOREIGN KEY (tenant_id, fraud_check_id) REFERENCES fraud_checks (tenant_id, id),
  FOREIGN KEY (tenant_id, reviewed_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX fraud_reviews_confirmed_idx ON fraud_reviews (tenant_id, application_id) WHERE outcome = 'confirmed';
SELECT lendgrid_enable_tenant_rls('fraud_reviews');

-- The review belongs to the check's application, the check was flagged, and the reviewer did not capture the application.
CREATE OR REPLACE FUNCTION lendgrid_guard_fraud_review() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  chk record;
  officer uuid;
BEGIN
  SELECT application_id, outcome INTO chk FROM fraud_checks WHERE tenant_id = NEW.tenant_id AND id = NEW.fraud_check_id;
  IF chk.application_id IS DISTINCT FROM NEW.application_id THEN
    RAISE EXCEPTION 'fraud_review_mismatch: the check belongs to another application';
  END IF;
  IF chk.outcome <> 'flagged' THEN
    RAISE EXCEPTION 'fraud_review_clear: a clear check has nothing to review';
  END IF;
  SELECT officer_id INTO officer FROM applications WHERE tenant_id = NEW.tenant_id AND id = NEW.application_id;
  IF officer = NEW.reviewed_by THEN
    RAISE EXCEPTION 'fraud_review_maker_checker: the capturing officer cannot review their own application';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER fraud_reviews_guard BEFORE INSERT ON fraud_reviews FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_fraud_review();

REVOKE ALL ON fraud_checks, fraud_reviews FROM lendgrid_app;
GRANT SELECT, INSERT ON fraud_checks, fraud_reviews TO lendgrid_app;
