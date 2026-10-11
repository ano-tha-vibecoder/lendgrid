-- SMS through a real provider (eSMS Africa). Expand-only.
--
-- A sent notification keeps the provider that took it and the provider's message id, so its delivery can be
-- checked afterwards (queued → submitted → delivered or failed). The number and text are never sent anywhere else.
ALTER TABLE notifications ADD COLUMN provider text CHECK (provider IN ('console','esms'));
ALTER TABLE notifications ADD COLUMN provider_ref text CHECK (length(provider_ref) <= 100);
ALTER TABLE notifications ADD COLUMN delivery_status text CHECK (delivery_status IN ('queued','submitted','delivered','failed','unknown'));
ALTER TABLE notifications ADD COLUMN delivery_checked_at timestamptz;
ALTER TABLE notifications ADD CONSTRAINT notifications_delivery_check CHECK (delivery_status IS NULL OR status = 'sent');
-- The delivery check reads recent sent messages whose outcome is still open.
CREATE INDEX notifications_delivery_open_idx ON notifications (tenant_id, sent_at)
  WHERE status = 'sent' AND delivery_status IN ('queued','submitted');
