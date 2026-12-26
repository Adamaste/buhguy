-- Proposal only. Requires separate authorization and PostgreSQL backup.
-- Local OS user and PostgreSQL role have the same name for peer auth.
CREATE ROLE buhguy_quarantine LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA buhguy_quarantine TO buhguy_quarantine;
GRANT SELECT ON buhguy_quarantine.device_auth TO buhguy_quarantine;
GRANT SELECT (id,bank_source_id,event_key,event_sha256) ON buhguy_quarantine.inbox TO buhguy_quarantine;
GRANT INSERT (bank_source_id,event_key,event_sha256,event) ON buhguy_quarantine.inbox TO buhguy_quarantine;
GRANT USAGE, SELECT ON SEQUENCE buhguy_quarantine.inbox_id_seq TO buhguy_quarantine;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_ls_waldir() TO buhguy_quarantine;
