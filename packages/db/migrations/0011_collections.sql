-- Collections and notifications (docs/05-DATA-MODEL.md §8, docs/02-PRODUCT.md §6.1 H). Expand-only.
--
-- A daily job per tenant and business date: recognises interest and fees as they fall due, ages every live loan
-- (days past due, bucket, ACTIVE ⇄ IN_ARREARS), charges product penalties, opens and resolves collection cases,
-- settles promises to pay and queues reminders. `daily_runs` is its checkpoint, so a missed day is caught up and a
-- repeated day does nothing new. Reminders are sent by a dispatcher that keeps to the tenant's contact hours and
-- frequency caps (collections conduct, docs/08 checklist); suppressed messages are kept with the reason.

ALTER TABLE loans
  ADD COLUMN days_past_due int NOT NULL DEFAULT 0 CHECK (days_past_due >= 0),
  ADD COLUMN arrears_bucket text NOT NULL DEFAULT '0' CHECK (arrears_bucket IN ('0','1-7','8-30','31-60','61-90','90+')),
  ADD COLUMN aged_on date;
CREATE INDEX loans_arrears_idx ON loans (tenant_id, state, arrears_bucket);

-- When the instalment's interest and fees became income (INTEREST_DUE entry). Null until due.
ALTER TABLE installments ADD COLUMN recognised_on date;

CREATE TABLE daily_runs (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  as_of date NOT NULL,
  status text NOT NULL CHECK (status IN ('running','done','failed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  stats jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(stats) = 'object'),
  error text CHECK (length(error) <= 300),
  PRIMARY KEY (tenant_id, as_of)
);
SELECT lendgrid_enable_tenant_rls('daily_runs');

-- Contact rules for automated messages. One row per tenant; defaults apply when absent.
CREATE TABLE notification_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  reminders_enabled boolean NOT NULL DEFAULT true,
  -- Local (Africa/Harare) hours in which automated SMS may go out: [start, end).
  send_from time NOT NULL DEFAULT '08:00',
  send_until time NOT NULL DEFAULT '18:00',
  max_per_day int NOT NULL DEFAULT 1 CHECK (max_per_day BETWEEN 1 AND 5),
  max_per_week int NOT NULL DEFAULT 3 CHECK (max_per_week BETWEEN 1 AND 14),
  reminder_offsets int[] NOT NULL DEFAULT '{-3,0,1,7}',
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (send_from < send_until),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('notification_settings');

-- A tenant's own wording; the platform defaults live in code (DEFAULT_TEMPLATES) and apply when no override exists.
CREATE TABLE notification_templates (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9_]{3,40}$'),
  channel text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms')),
  language text NOT NULL CHECK (language IN ('en','sn','nd')),
  body text NOT NULL CHECK (length(body) BETWEEN 10 AND 480),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code, channel, language),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('notification_templates');

CREATE TABLE notifications (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  borrower_id uuid NOT NULL,
  loan_id uuid,
  channel text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms')),
  template_code text NOT NULL,
  language text NOT NULL CHECK (language IN ('en','sn','nd')),
  -- One message per purpose, e.g. reminder:T-3:<instalment id>: a re-run of the day queues nothing new.
  dedupe_key text NOT NULL CHECK (length(dedupe_key) <= 200),
  to_address_enc bytea,                            -- AES-GCM E.164 number; null when there was none to send to
  body_rendered text NOT NULL CHECK (length(body_rendered) <= 480),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','suppressed','cancelled')),
  suppression_reason text CHECK (suppression_reason IN ('outside_hours','frequency_cap','consent_revoked','no_verified_phone','reminders_off','paid')),
  scheduled_for timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,                 -- a reminder is not sent days late
  sent_at timestamptz,
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text CHECK (length(last_error) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, dedupe_key),
  CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  CHECK ((status = 'suppressed') = (suppression_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id)
);
CREATE INDEX notifications_due_idx ON notifications (tenant_id, scheduled_for) WHERE status = 'queued';
CREATE INDEX notifications_borrower_idx ON notifications (tenant_id, borrower_id, sent_at);
SELECT lendgrid_enable_tenant_rls('notifications');

-- One case per arrears episode: opened when a loan enters arrears, resolved when it is current again.
CREATE TABLE collection_cases (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  loan_id uuid NOT NULL,
  borrower_id uuid NOT NULL,
  assigned_to uuid,
  priority_score int NOT NULL DEFAULT 0 CHECK (priority_score >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','ptp','escalated','legal','resolved')),
  opened_on date NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolution text CHECK (resolution IN ('cured','closed','written_off')),
  last_action_at timestamptz,
  next_action_on date,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'resolved') = (resolved_at IS NOT NULL AND resolution IS NOT NULL)),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id),
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES users (tenant_id, id)
);
CREATE UNIQUE INDEX collection_cases_live_idx ON collection_cases (tenant_id, loan_id) WHERE status <> 'resolved';
CREATE INDEX collection_cases_worklist_idx ON collection_cases (tenant_id, assigned_to, status, priority_score DESC);
SELECT lendgrid_enable_tenant_rls('collection_cases');

-- Calls, visits and messages by staff. Append-only; offline field entries carry the device's mutation id.
CREATE TABLE collection_actions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  case_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('call','sms','visit','whatsapp','letter')),
  outcome text NOT NULL CHECK (outcome IN ('no_answer','ptp','paid','refused','wrong_number','dispute','not_home','other')),
  note text CHECK (length(note) <= 1000),
  gps_lat numeric(9,6) CHECK (gps_lat BETWEEN -90 AND 90),
  gps_lng numeric(9,6) CHECK (gps_lng BETWEEN -180 AND 180),
  user_id uuid NOT NULL,
  performed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, case_id) REFERENCES collection_cases (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
CREATE INDEX collection_actions_case_idx ON collection_actions (tenant_id, case_id, performed_at);
SELECT lendgrid_enable_tenant_rls('collection_actions');

CREATE TABLE promises_to_pay (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  case_id uuid NOT NULL,
  loan_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  promised_on date NOT NULL,
  made_on date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','kept','partially_kept','broken','cancelled')),
  paid_minor bigint NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),   -- repayments between made_on and promised_on
  settled_on date,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (promised_on >= made_on),
  CHECK (status = 'cancelled' OR (status = 'open') = (settled_on IS NULL)),
  FOREIGN KEY (tenant_id, case_id) REFERENCES collection_cases (tenant_id, id),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES loans (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE UNIQUE INDEX promises_open_idx ON promises_to_pay (tenant_id, case_id) WHERE status = 'open';
SELECT lendgrid_enable_tenant_rls('promises_to_pay');

REVOKE ALL ON daily_runs, notification_settings, notification_templates, notifications, collection_cases, collection_actions, promises_to_pay FROM lendgrid_app;
GRANT SELECT, INSERT, UPDATE ON daily_runs, notification_settings, notification_templates, notifications, collection_cases, promises_to_pay TO lendgrid_app;
GRANT SELECT, INSERT ON collection_actions TO lendgrid_app;
-- A tenant can drop its own wording to go back to the platform default.
GRANT DELETE ON notification_templates TO lendgrid_app;
