-- Proposal only; requires separate production approval. Existing semantic views
-- are prerequisites and no existing financial tables or data are modified.
CREATE ROLE buhguy_receipts_ro LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3;
GRANT USAGE ON SCHEMA chatgpt_accounting TO buhguy_receipts_ro;
GRANT SELECT ON chatgpt_accounting.receipts,chatgpt_accounting.receipt_items TO buhguy_receipts_ro;
ALTER ROLE buhguy_receipts_ro SET default_transaction_read_only = on;
