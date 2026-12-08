-- Data protection operations (docs/10-DATA-PROTECTION.md): per-tenant deadlines, a register of data subject requests and a
-- breach register. Deadlines default to the values in docs/08 and are editable per tenant because they still need legal
-- confirmation. Nothing here holds PII beyond a borrower id; free-text fields are for the DPO's notes and must not copy
-- ID numbers or phone numbers into them.

CREATE TABLE privacy_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  -- Days to answer a data subject request. [verify] with counsel; 30 is a placeholder.
  dsr_response_days int NOT NULL DEFAULT 30 CHECK (dsr_response_days BETWEEN 1 AND 90),
  -- Hours after detection to notify POTRAZ (docs/08: 24h) and affected people when high risk (docs/08: 72h).
  breach_regulator_hours int NOT NULL DEFAULT 24 CHECK (breach_regulator_hours BETWEEN 1 AND 720),
  breach_subject_hours int NOT NULL DEFAULT 72 CHECK (breach_subject_hours BETWEEN 1 AND 720),
  dpo_user_id uuid,
  -- POTRAZ data controller licence reference and expiry, as the DPO records them.
  licence_reference text CHECK (length(licence_reference) <= 100),
  licence_expires_on date,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, dpo_user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('privacy_settings');

CREATE TABLE data_subject_requests (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  borrower_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('access','rectification','objection','restriction','erasure')),
  channel text NOT NULL CHECK (channel IN ('branch','phone','email','letter','field')),
  received_on date NOT NULL,
  due_on date NOT NULL CHECK (due_on >= received_on),
  details text NOT NULL CHECK (length(details) BETWEEN 5 AND 2000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','refused')),
  outcome text CHECK (length(outcome) BETWEEN 10 AND 2000),
  exported_at timestamptz,
  created_by uuid NOT NULL,
  closed_by uuid,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'open') = (closed_at IS NULL)),
  CHECK (status = 'open' OR (outcome IS NOT NULL AND closed_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, closed_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX data_subject_requests_open_idx ON data_subject_requests (tenant_id, due_on) WHERE status = 'open';
SELECT lendgrid_enable_tenant_rls('data_subject_requests');

CREATE TABLE breach_incidents (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  title text NOT NULL CHECK (length(title) BETWEEN 5 AND 200),
  description text NOT NULL CHECK (length(description) BETWEEN 10 AND 4000),
  detected_at timestamptz NOT NULL,
  occurred_at timestamptz,
  data_categories text[] NOT NULL DEFAULT '{}',
  affected_estimate int CHECK (affected_estimate >= 0),
  severity text NOT NULL CHECK (severity IN ('low','medium','high')),
  high_risk_to_people boolean NOT NULL DEFAULT false,
  contained_at timestamptz,
  regulator_notified_at timestamptz,
  people_notified_at timestamptz,
  root_cause text CHECK (length(root_cause) <= 4000),
  actions text CHECK (length(actions) <= 4000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_at timestamptz,
  reported_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (occurred_at IS NULL OR occurred_at <= detected_at),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  CHECK (status = 'open' OR (contained_at IS NOT NULL AND root_cause IS NOT NULL)),
  FOREIGN KEY (tenant_id, reported_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('breach_incidents');

-- Closed requests and closed incidents are records: they cannot change afterwards (a correction is a new entry).
-- An erasure request cannot be completed until erasure itself is built (docs/10 §5): it can only stay open or be refused.
CREATE OR REPLACE FUNCTION lendgrid_guard_privacy_records() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_TABLE_NAME = 'data_subject_requests' THEN
    IF OLD.status <> 'open' THEN RAISE EXCEPTION 'privacy_record_closed: a closed request cannot change'; END IF;
    IF NEW.kind = 'erasure' AND NEW.status = 'completed' THEN
      RAISE EXCEPTION 'privacy_erasure_unavailable: erasure is not built yet; refuse with a reason or keep the request open';
    END IF;
    IF (NEW.borrower_id, NEW.kind, NEW.received_on, NEW.created_by) IS DISTINCT FROM (OLD.borrower_id, OLD.kind, OLD.received_on, OLD.created_by) THEN
      RAISE EXCEPTION 'privacy_record_immutable: who, what and when a request was received cannot change';
    END IF;
  ELSE
    IF OLD.status = 'closed' THEN RAISE EXCEPTION 'privacy_record_closed: a closed incident cannot change'; END IF;
    IF (NEW.detected_at, NEW.reported_by) IS DISTINCT FROM (OLD.detected_at, OLD.reported_by) THEN
      RAISE EXCEPTION 'privacy_record_immutable: detection time and reporter cannot change';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER data_subject_requests_guard BEFORE UPDATE ON data_subject_requests FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_privacy_records();
CREATE TRIGGER breach_incidents_guard BEFORE UPDATE ON breach_incidents FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_privacy_records();

CREATE OR REPLACE FUNCTION lendgrid_guard_dsr_insert() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.kind = 'erasure' AND NEW.status = 'completed' THEN
    RAISE EXCEPTION 'privacy_erasure_unavailable: erasure is not built yet';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER data_subject_requests_insert_guard BEFORE INSERT ON data_subject_requests FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_dsr_insert();

REVOKE ALL ON privacy_settings, data_subject_requests, breach_incidents FROM lendgrid_app;
GRANT SELECT, INSERT, UPDATE ON privacy_settings, data_subject_requests, breach_incidents TO lendgrid_app;
