-- Proposal only. Requires separate authorization and PostgreSQL backup.
-- Local OS user and PostgreSQL role have the same name for peer auth.
CREATE ROLE buhguy_quarantine LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA public, buhguy_quarantine TO buhguy_quarantine;
GRANT SELECT (id,secret_hash,enabled,revoked_at,credential_key,bank_source_id) ON public.bank_device_credentials TO buhguy_quarantine;
GRANT SELECT (id,source_key,enabled) ON public.bank_sources TO buhguy_quarantine;
GRANT SELECT (id,bank_source_id,event_key,event_sha256) ON buhguy_quarantine.inbox TO buhguy_quarantine;
GRANT INSERT (bank_source_id,event_key,event_sha256,event) ON buhguy_quarantine.inbox TO buhguy_quarantine;
GRANT USAGE, SELECT ON SEQUENCE buhguy_quarantine.inbox_id_seq TO buhguy_quarantine;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_ls_waldir() TO buhguy_quarantine;
