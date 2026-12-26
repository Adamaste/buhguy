-- Proposed isolated inbox; never run automatically on an existing installation.
-- Apply only after separate authorization and a verified backup.
CREATE SCHEMA buhguy_quarantine;
REVOKE ALL ON SCHEMA buhguy_quarantine FROM PUBLIC;
CREATE TABLE buhguy_quarantine.inbox (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bank_source_id BIGINT NOT NULL CHECK (bank_source_id > 0),
  event_key CHAR(64) NOT NULL,
  event_sha256 CHAR(64) NOT NULL,
  event JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  posted_at TIMESTAMPTZ,
  posted_bank_transaction_id BIGINT CHECK (posted_bank_transaction_id > 0),
  CHECK ((posted_at IS NULL) = (posted_bank_transaction_id IS NULL)),
  UNIQUE (bank_source_id, event_key, event_sha256)
) TABLESPACE pg_default;
REVOKE ALL ON ALL TABLES IN SCHEMA buhguy_quarantine FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA buhguy_quarantine FROM PUBLIC;
-- Owner-executed, read-only view: quarantine never receives grants on existing tables.
-- Provision this view as the trusted owner with SELECT access to both base tables.
CREATE VIEW buhguy_quarantine.device_auth WITH (security_barrier = true) AS
  SELECT c.id, c.credential_key, c.secret_hash, c.enabled, c.revoked_at,
    s.id AS bank_source_id, s.source_key, s.enabled AS source_enabled
  FROM public.bank_device_credentials c JOIN public.bank_sources s ON s.id=c.bank_source_id;
REVOKE ALL ON buhguy_quarantine.device_auth FROM PUBLIC;
