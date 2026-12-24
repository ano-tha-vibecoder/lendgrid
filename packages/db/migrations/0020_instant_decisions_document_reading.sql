-- Instant decisions and document reading (docs/11-INSTANT-DECISIONS-AND-DOCUMENTS.md). Expand-only: new nullable
-- columns and a wider files.kind CHECK; nothing existing changes meaning.

-- Payslips are a document kind of their own, so they can be required by a product and read.
ALTER TABLE files DROP CONSTRAINT files_kind_check;
ALTER TABLE files ADD CONSTRAINT files_kind_check CHECK (kind IN (
  'id_front','id_back','selfie','proof_of_residence','stall_photo','farm_photo','statement','contract','signature','consent_recording','other','export',
  'payslip'));

-- What the instant-decision rule concluded when verification completed: which outcome and why (plain reasons, no PII).
-- Null for applications completed before this migration, or whose product has no instant-decision rule.
ALTER TABLE applications ADD COLUMN instant_decision jsonb CHECK (instant_decision IS NULL OR jsonb_typeof(instant_decision) = 'object');

-- The latest reading of a checklist document. `reading` holds only comparison results and non-identifying values
-- (employer, pay amounts); the fields read from the document (name, ID number, dates) are AES-GCM encrypted in
-- `reading_fields_enc`. A reading belongs to the file it read: when a newer file is attached, the reading is stale.
ALTER TABLE application_documents ADD COLUMN reading_status text CHECK (reading_status IN ('read','unreadable','unsupported'));
ALTER TABLE application_documents ADD COLUMN reading jsonb CHECK (reading IS NULL OR jsonb_typeof(reading) = 'object');
ALTER TABLE application_documents ADD COLUMN reading_fields_enc bytea;
ALTER TABLE application_documents ADD COLUMN reading_file_id uuid;
ALTER TABLE application_documents ADD COLUMN read_by uuid;
ALTER TABLE application_documents ADD COLUMN read_at timestamptz;
ALTER TABLE application_documents ADD CONSTRAINT application_documents_reading_complete
  CHECK ((reading_status IS NULL) = (reading IS NULL) AND (reading_status IS NULL) = (reading_file_id IS NULL)
     AND (reading_status IS NULL) = (read_by IS NULL) AND (reading_status IS NULL) = (read_at IS NULL));
ALTER TABLE application_documents ADD FOREIGN KEY (tenant_id, reading_file_id) REFERENCES files (tenant_id, id);
ALTER TABLE application_documents ADD FOREIGN KEY (tenant_id, read_by) REFERENCES users (tenant_id, id);

-- Reading a document re-runs the fraud check (docs/09 §3), recorded with its own trigger.
ALTER TABLE fraud_checks DROP CONSTRAINT fraud_checks_trigger_check;
ALTER TABLE fraud_checks ADD CONSTRAINT fraud_checks_trigger_check CHECK (trigger IN ('submit','verification','manual','document'));
