-- Proposed isolated inbox; never run automatically on an existing installation.
-- Apply only after separate authorization and a verified backup.
CREATE SCHEMA buhguy_quarantine;
REVOKE ALL ON SCHEMA buhguy_quarantine FROM PUBLIC;
CREATE TABLE buhguy_quarantine.inbox (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bank_source_id BIGINT NOT NULL REFERENCES public.bank_sources(id) ON DELETE RESTRICT,
  event_key CHAR(64) NOT NULL,
  event_sha256 CHAR(64) NOT NULL,
  event JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  posted_at TIMESTAMPTZ,
  posted_bank_transaction_id BIGINT REFERENCES public.bank_transactions(id) ON DELETE RESTRICT,
  CHECK ((posted_at IS NULL) = (posted_bank_transaction_id IS NULL)),
  UNIQUE (bank_source_id, event_key, event_sha256)
) TABLESPACE pg_default;
REVOKE ALL ON ALL TABLES IN SCHEMA buhguy_quarantine FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA buhguy_quarantine FROM PUBLIC;
