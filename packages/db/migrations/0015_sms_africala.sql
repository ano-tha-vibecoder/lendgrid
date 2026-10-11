-- A second SMS provider (Africala). Expand-only: widens the provider check on notifications.
ALTER TABLE notifications DROP CONSTRAINT notifications_provider_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_provider_check CHECK (provider IN ('console','esms','africala'));
