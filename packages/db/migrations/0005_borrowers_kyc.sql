-- Borrowers, KYC, consent and files (docs/05-DATA-MODEL.md §2, §3 files; docs/07-API-SPEC.md §2.2, §2.3).
-- PII rules: national ID numbers are AES-GCM encrypted (CryptoService) with an HMAC blind index for
-- duplicate search; phone numbers are stored in E.164 (needed to send SMS) with their own blind index.

-- Bumped on every insert/update so the field app can pull changes since a cursor (S4).
CREATE SEQUENCE borrower_change_seq;

CREATE TABLE borrowers (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  branch_id uuid,
  type text NOT NULL CHECK (type IN ('individual','business','group')),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 160),
  -- Individual fields (null for business/group borrowers).
  first_name text,
  last_name text,
  date_of_birth date,
  -- Stored for fairness monitoring only. NEVER a scoring feature (CLAUDE.md rule 9).
  gender text CHECK (gender IN ('female','male','other','undisclosed')),
  national_id_enc bytea,
  national_id_bidx bytea,
  -- Lower-cased, accent- and punctuation-free sorted name tokens: "near-identical name + DOB" duplicate check.
  name_key text,
  phone_e164 text CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  phone_bidx bytea,
  phone_verified_at timestamptz,
  address text,
  ward text,
  district text,
  province text,
  location_lat numeric(9,6),
  location_lng numeric(9,6),
  preferred_language text NOT NULL DEFAULT 'en' CHECK (preferred_language IN ('en','sn','nd')),
  kyc_status text NOT NULL DEFAULT 'pending' CHECK (kyc_status IN ('pending','verified','failed','manual_review')),
  risk_flags text[] NOT NULL DEFAULT '{}',
  assigned_officer_id uuid,
  source text NOT NULL DEFAULT 'branch' CHECK (source IN ('field','branch','api','import')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','blacklisted_internal','deceased','erased')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  change_seq bigint NOT NULL DEFAULT nextval('borrower_change_seq'),
  UNIQUE (tenant_id, id),
  CHECK ((national_id_enc IS NULL) = (national_id_bidx IS NULL)),
  CHECK ((phone_e164 IS NULL) = (phone_bidx IS NULL)),
  CHECK (type = 'individual' OR (first_name IS NULL AND last_name IS NULL AND date_of_birth IS NULL AND gender IS NULL)),
  CHECK (type <> 'individual' OR (first_name IS NOT NULL AND last_name IS NOT NULL)),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  FOREIGN KEY (tenant_id, assigned_officer_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
-- The same national ID cannot belong to two borrowers in one tenant.
CREATE UNIQUE INDEX borrowers_national_id_uq ON borrowers (tenant_id, national_id_bidx) WHERE national_id_bidx IS NOT NULL AND status <> 'erased';
CREATE INDEX borrowers_phone_idx ON borrowers (tenant_id, phone_bidx) WHERE phone_bidx IS NOT NULL;
CREATE INDEX borrowers_name_dob_idx ON borrowers (tenant_id, name_key, date_of_birth);
CREATE INDEX borrowers_display_name_idx ON borrowers (tenant_id, lower(display_name));
CREATE INDEX borrowers_change_seq_idx ON borrowers (tenant_id, change_seq);
SELECT lendgrid_enable_tenant_rls('borrowers');

CREATE OR REPLACE FUNCTION lendgrid_touch_borrower() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  NEW.updated_at := now();
  NEW.change_seq := nextval('borrower_change_seq');
  RETURN NEW;
END
$$;
CREATE TRIGGER borrowers_touch BEFORE UPDATE ON borrowers FOR EACH ROW EXECUTE FUNCTION lendgrid_touch_borrower();

CREATE TABLE businesses (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  borrower_id uuid NOT NULL,
  name text,
  sector text NOT NULL CHECK (sector IN (
    'retail_food','retail_clothing','retail_hardware','retail_general','services_salon','services_repair','food_vending',
    'transport','manufacturing_small','agri_trading','other')),
  registration_status text CHECK (registration_status IN ('unregistered','council_licence','registered_company')),
  registration_no text,
  started_on date,
  premises text CHECK (premises IN ('market_stall','home','shop_rented','shop_owned','mobile','other')),
  employees int CHECK (employees >= 0),
  declared_monthly_sales_minor bigint CHECK (declared_monthly_sales_minor >= 0),
  verified_daily_sales_minor bigint CHECK (verified_daily_sales_minor >= 0),
  verified_stock_value_minor bigint CHECK (verified_stock_value_minor >= 0),
  currency char(3) CHECK (currency IN ('USD','ZWG')),
  location_lat numeric(9,6),
  location_lng numeric(9,6),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, borrower_id),
  CHECK (currency IS NOT NULL OR (declared_monthly_sales_minor IS NULL AND verified_daily_sales_minor IS NULL AND verified_stock_value_minor IS NULL)),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('businesses');

CREATE TABLE farms (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  borrower_id uuid NOT NULL,
  hectares numeric(8,2) CHECK (hectares >= 0),
  tenure text CHECK (tenure IN ('communal','a1','a2','leased','other')),
  irrigation boolean,
  crops jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(crops) = 'array'),
  offtaker_name text,
  offtaker_contract_ref text,
  history jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(history) = 'array'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, borrower_id),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('farms');

-- Solidarity groups: the group is itself a borrower (type = 'group'); members are individual borrowers.
CREATE TABLE borrower_groups (
  borrower_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  meeting_day text CHECK (meeting_day IN ('mon','tue','wed','thu','fri','sat','sun')),
  meeting_location text,
  liability text NOT NULL CHECK (liability IN ('joint','individual_with_guarantee')),
  UNIQUE (tenant_id, borrower_id),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('borrower_groups');

CREATE TABLE group_members (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_borrower_id uuid NOT NULL,
  member_borrower_id uuid NOT NULL,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('chair','secretary','treasurer','member')),
  joined_on date NOT NULL,
  left_on date,
  PRIMARY KEY (tenant_id, group_borrower_id, member_borrower_id),
  CHECK (group_borrower_id <> member_borrower_id),
  CHECK (left_on IS NULL OR left_on >= joined_on),
  FOREIGN KEY (tenant_id, group_borrower_id) REFERENCES borrower_groups (tenant_id, borrower_id),
  FOREIGN KEY (tenant_id, member_borrower_id) REFERENCES borrowers (tenant_id, id)
);
SELECT lendgrid_enable_tenant_rls('group_members');

-- Consent is evidence: rows are never edited or deleted, only revoked (CLAUDE.md rule 8).
CREATE TABLE consents (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  borrower_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('data_processing','credit_bureau_check','statement_analysis','marketing','credit_bureau_reporting')),
  granted boolean NOT NULL,
  text_version text NOT NULL CHECK (length(text_version) BETWEEN 1 AND 64),
  language text NOT NULL CHECK (language IN ('en','sn','nd')),
  channel text NOT NULL CHECK (channel IN ('field_app','branch','ussd','whatsapp','web')),
  evidence_file_id uuid,
  captured_by uuid NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid,
  UNIQUE (tenant_id, id),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id),
  FOREIGN KEY (tenant_id, captured_by) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX consents_lookup_idx ON consents (tenant_id, borrower_id, purpose, captured_at DESC);
SELECT lendgrid_enable_tenant_rls('consents');

CREATE TABLE files (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  owner_type text NOT NULL CHECK (owner_type IN ('borrower','application','loan','kyc','statement','consent')),
  owner_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('id_front','id_back','selfie','proof_of_residence','stall_photo','farm_photo','statement','contract','signature','consent_recording','other')),
  storage_key text NOT NULL,
  mime text NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp','application/pdf','audio/mpeg','audio/mp4')),
  size_bytes int NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520),
  sha256 bytea NOT NULL CHECK (length(sha256) = 32),
  status text NOT NULL DEFAULT 'pending_upload' CHECK (status IN ('pending_upload','uploaded','rejected')),
  -- not_scanned: no scanner configured (dev only; production config requires one).
  scan_status text NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending','clean','infected','error','not_scanned')),
  reject_reason text,
  gps_lat numeric(9,6),
  gps_lng numeric(9,6),
  captured_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  uploaded_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (storage_key),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX files_owner_idx ON files (tenant_id, owner_type, owner_id);
SELECT lendgrid_enable_tenant_rls('files');

ALTER TABLE consents ADD FOREIGN KEY (tenant_id, evidence_file_id) REFERENCES files (tenant_id, id);

-- One-time codes sent to a borrower's phone. Only the HMAC of the code is stored.
CREATE TABLE phone_verifications (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  borrower_id uuid NOT NULL,
  phone_bidx bytea NOT NULL,
  code_hash bytea NOT NULL,
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX phone_verifications_borrower_idx ON phone_verifications (tenant_id, borrower_id, created_at DESC);
SELECT lendgrid_enable_tenant_rls('phone_verifications');

CREATE TABLE kyc_checks (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  borrower_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('manual','smileid')),
  check_type text NOT NULL CHECK (check_type IN ('document','liveness','face_match','phone_otp','sanctions_pep')),
  result text NOT NULL CHECK (result IN ('pass','fail','review','error')),
  score numeric,
  provider_ref text,
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
  raw_response_file_id uuid,
  performed_by uuid,
  performed_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, borrower_id) REFERENCES borrowers (tenant_id, id),
  FOREIGN KEY (tenant_id, raw_response_file_id) REFERENCES files (tenant_id, id),
  FOREIGN KEY (tenant_id, performed_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX kyc_checks_borrower_idx ON kyc_checks (tenant_id, borrower_id, performed_at DESC);
SELECT lendgrid_enable_tenant_rls('kyc_checks');

-- Grants: KYC results are append-only; consents can only gain a revocation.
REVOKE ALL ON borrowers, businesses, farms, borrower_groups, group_members, consents, files, phone_verifications, kyc_checks FROM lendgrid_app;
GRANT SELECT, INSERT, UPDATE ON borrowers, businesses, farms, borrower_groups, group_members, files, phone_verifications TO lendgrid_app;
GRANT SELECT, INSERT ON consents, kyc_checks TO lendgrid_app;
GRANT UPDATE (revoked_at, revoked_by) ON consents TO lendgrid_app;
GRANT USAGE ON SEQUENCE borrower_change_seq TO lendgrid_app;
