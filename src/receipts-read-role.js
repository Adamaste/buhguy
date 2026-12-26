// Refuse any persistent write privilege, broad table access, or privileged role.
export async function assertReceiptsReadRole(pool) {
  const info = await pool.query(`SELECT current_user AS username,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,rolinherit,
    has_database_privilege(current_user,current_database(),'CREATE') AS database_create,
    EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=current_user) AS member_of_any_role
    FROM pg_roles WHERE rolname=current_user`);
  const r = info.rows?.[0];
  if (info.rowCount !== 1 || r.username !== 'buhguy_receipts_ro' || r.rolsuper || r.rolcreatedb || r.rolcreaterole ||
      r.rolreplication || r.rolbypassrls || r.rolinherit || r.database_create || r.member_of_any_role) throw new Error('ROLE_UNSAFE');
  const unsafe = await pool.query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','f') AND (
      has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
      has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE,REFERENCES'))`);
  if (unsafe.rows?.[0]?.n !== 0) throw new Error('ROLE_WRITES_PERSISTENT_TABLES');
  const schema = await pool.query(`SELECT count(*)::int AS n FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg_%'
    AND n.nspname <> 'information_schema' AND has_schema_privilege(current_user,n.oid,'CREATE')`);
  if (schema.rows?.[0]?.n !== 0) throw new Error('ROLE_CREATES_SCHEMA_OBJECTS');
  const extraReads = await pool.query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','f')
      AND NOT (n.nspname='chatgpt_accounting' AND c.relname IN ('receipts','receipt_items'))
      AND has_any_column_privilege(current_user,c.oid,'SELECT')`);
  if (extraReads.rows?.[0]?.n !== 0) throw new Error('ROLE_EXCESS_SELECT');
  const read = await pool.query(`SELECT
    has_any_column_privilege(current_user,'public.receipts','SELECT') AS direct_receipts,
    has_any_column_privilege(current_user,'public.receipt_items','SELECT') AS direct_items,
    has_any_column_privilege(current_user,'public.receipt_raw','SELECT') AS raw,
    has_any_column_privilege(current_user,'public.bank_device_credentials','SELECT') AS bank_credentials,
    has_table_privilege(current_user,'chatgpt_accounting.receipts','SELECT') AS receipt_view,
    has_table_privilege(current_user,'chatgpt_accounting.receipt_items','SELECT') AS items_view`);
  const access = read.rows?.[0];
  if (!access || access.direct_receipts || access.direct_items || access.raw || access.bank_credentials || !access.receipt_view || !access.items_view) throw new Error('ROLE_READ_SCOPE_UNSAFE');
}
