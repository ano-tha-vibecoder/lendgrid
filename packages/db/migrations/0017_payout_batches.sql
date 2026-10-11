-- EcoCash wallet payouts by batch file (S15). Expand-only.
--
-- EcoCash publishes no business-to-customer payout API; payouts go through its EcoPay bulk-payments portal. With
-- PAYOUT_PROVIDER=ecopay_batch an approved wallet disbursement waits for a batch. Creating a batch marks each of its
-- disbursements `sent` (money may move from then on, so it can never be batched, cancelled or sent again); finance
-- downloads the upload file, submits it in EcoPay, and imports EcoPay's results to confirm or fail each payout.
CREATE TABLE payout_batches (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  channel text NOT NULL CHECK (channel IN ('ecocash')),
  currency char(3) NOT NULL CHECK (currency IN ('USD','ZWG')),
  item_count int NOT NULL CHECK (item_count >= 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  downloaded_at timestamptz,
  results_imported_at timestamptz,
  closed_at timestamptz,
  CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX payout_batches_open_idx ON payout_batches (tenant_id, created_at) WHERE status = 'open';
SELECT lendgrid_enable_tenant_rls('payout_batches');

ALTER TABLE disbursements ADD COLUMN batch_id uuid;
ALTER TABLE disbursements ADD FOREIGN KEY (tenant_id, batch_id) REFERENCES payout_batches (tenant_id, id);
ALTER TABLE disbursements ADD CONSTRAINT disbursements_batch_channel CHECK (batch_id IS NULL OR channel = 'ecocash');
CREATE INDEX disbursements_batch_idx ON disbursements (tenant_id, batch_id) WHERE batch_id IS NOT NULL;

-- A disbursement joins a batch once and never leaves it.
CREATE OR REPLACE FUNCTION lendgrid_guard_disbursement_batch() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.batch_id IS NOT NULL AND NEW.batch_id IS DISTINCT FROM OLD.batch_id THEN
    RAISE EXCEPTION 'disbursement_batch_frozen: a batched payout stays in its batch';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER disbursements_batch_guard BEFORE UPDATE ON disbursements FOR EACH ROW EXECUTE FUNCTION lendgrid_guard_disbursement_batch();

REVOKE ALL ON payout_batches FROM lendgrid_app;
GRANT SELECT, INSERT, UPDATE ON payout_batches TO lendgrid_app;
