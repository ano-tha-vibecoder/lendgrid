-- Decisioning: score runs, officer decisions and override sign-offs (docs/06-SCORING.md §1, §8).
-- All three tables are append-only for the app role: a decision is never edited, a sign-off is a new row.

CREATE TABLE score_runs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  applicant_ref text NOT NULL,                 -- the lender's own application reference (no PII)
  run_id text NOT NULL,                        -- fingerprint of inputs + scorecard version
  scorecard_version text NOT NULL,
  -- Applicant inputs, statement rows, officer corrections and file flags, AES-256-GCM via CryptoService.
  -- AAD = tenant|score_run|id, so a ciphertext copied to another row or tenant will not decrypt.
  inputs_enc bytea NOT NULL,
  consent_given boolean NOT NULL,
  consent_version text NOT NULL,
  score int NOT NULL CHECK (score BETWEEN 300 AND 850),
  band char(1) NOT NULL CHECK (band IN ('A','B','C','D','E')),
  recommendation text NOT NULL CHECK (recommendation IN ('approve','refer','decline')),
  limit_minor bigint NOT NULL CHECK (limit_minor >= 0),
  max_affordable_minor bigint NOT NULL CHECK (max_affordable_minor >= 0),
  input_errors int NOT NULL DEFAULT 0,
  result jsonb NOT NULL,                       -- factors, reasons, warnings: derived values, no PII
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX score_runs_ref_idx ON score_runs (tenant_id, applicant_ref);
SELECT lendgrid_enable_tenant_rls('score_runs');

CREATE TABLE credit_decisions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  score_run_id uuid NOT NULL,
  decided_by uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approve','refer','decline')),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency char(3) NOT NULL DEFAULT 'USD',
  is_override boolean NOT NULL,
  reason_category text,
  reason text NOT NULL DEFAULT '',
  above_cap boolean NOT NULL,
  needs_signoff boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, score_run_id),            -- one decision per score run
  CHECK (NOT is_override OR (reason_category IS NOT NULL AND length(reason) >= 20)),
  CHECK (decision = 'approve' OR amount_minor = 0),
  FOREIGN KEY (tenant_id, score_run_id) REFERENCES score_runs (tenant_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX credit_decisions_created_idx ON credit_decisions (tenant_id, created_at DESC);
SELECT lendgrid_enable_tenant_rls('credit_decisions');

CREATE TABLE decision_signoffs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  decision_id uuid NOT NULL,
  signed_by uuid NOT NULL,
  approved boolean NOT NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, decision_id),             -- one sign-off per decision
  FOREIGN KEY (tenant_id, decision_id) REFERENCES credit_decisions (tenant_id, id),
  FOREIGN KEY (tenant_id, signed_by) REFERENCES users (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('decision_signoffs');

-- Maker ≠ checker, enforced by the database as well as the service: the person who made a decision cannot
-- sign it off, and only decisions that need a sign-off can get one.
CREATE OR REPLACE FUNCTION lendgrid_check_signoff() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  d record;
BEGIN
  SELECT decided_by, needs_signoff INTO d FROM credit_decisions WHERE tenant_id = NEW.tenant_id AND id = NEW.decision_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'decision % not found', NEW.decision_id;
  END IF;
  IF d.decided_by = NEW.signed_by THEN
    RAISE EXCEPTION 'maker_checker: the decider cannot sign off their own decision';
  END IF;
  IF NOT d.needs_signoff THEN
    RAISE EXCEPTION 'signoff_not_required: decision % does not need a sign-off', NEW.decision_id;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER decision_signoffs_check BEFORE INSERT ON decision_signoffs FOR EACH ROW EXECUTE FUNCTION lendgrid_check_signoff();

REVOKE ALL ON score_runs, credit_decisions, decision_signoffs FROM lendgrid_app;
GRANT SELECT, INSERT ON score_runs, credit_decisions, decision_signoffs TO lendgrid_app;
