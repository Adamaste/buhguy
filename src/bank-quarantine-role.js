// Refuse a role with general write privileges in public, even if a mistaken
// grant would not be exercised by this particular server implementation.
export async function assertQuarantineRole(pool) {
  const info = await pool.query(`SELECT current_user AS username, rolsuper, rolcreatedb, rolcreaterole,
      rolreplication, rolbypassrls, pg_has_role(current_user,'pg_read_server_files','MEMBER') AS read_files,
      pg_has_role(current_user,'pg_write_server_files','MEMBER') AS write_files,
      pg_has_role(current_user,'pg_execute_server_program','MEMBER') AS exec_program,
      has_database_privilege(current_user,current_database(),'CREATE') AS database_create,
      has_schema_privilege(current_user,'public','CREATE') AS public_create,
      has_schema_privilege(current_user,'buhguy_quarantine','CREATE') AS inbox_create
    FROM pg_roles WHERE rolname=current_user`);
  const r = info.rows?.[0];
  if (info.rowCount !== 1 || r.username !== 'buhguy_quarantine' || r.rolsuper || r.rolcreatedb || r.rolcreaterole ||
      r.rolreplication || r.rolbypassrls || r.read_files || r.write_files || r.exec_program || r.database_create || r.public_create || r.inbox_create) throw new Error('ROLE_UNSAFE');
  const unsafe = await pool.query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname NOT IN ('information_schema','buhguy_quarantine') AND c.relkind IN ('r','p','v','m','f') AND (
      has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
      has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE,REFERENCES'))`);
  if (unsafe.rows?.[0]?.n !== 0) throw new Error('ROLE_WRITES_PUBLIC');
  const auth = await pool.query(`SELECT
    has_table_privilege(current_user,'buhguy_quarantine.device_auth','SELECT') AS can_use_view,
    has_any_column_privilege(current_user,'public.bank_device_credentials','SELECT') AS direct_credentials,
    has_any_column_privilege(current_user,'public.bank_sources','SELECT') AS direct_sources`);
  if (!auth.rows?.[0]?.can_use_view || auth.rows[0].direct_credentials || auth.rows[0].direct_sources) throw new Error('ROLE_AUTH_VIEW_UNSAFE');
  const inbox = await pool.query(`SELECT
    has_column_privilege(current_user,'buhguy_quarantine.inbox','id','SELECT') AND
    has_column_privilege(current_user,'buhguy_quarantine.inbox','bank_source_id','SELECT') AND
    has_column_privilege(current_user,'buhguy_quarantine.inbox','event_key','SELECT') AND
    has_column_privilege(current_user,'buhguy_quarantine.inbox','event_sha256','SELECT') AS can_read,
    has_column_privilege(current_user,'buhguy_quarantine.inbox','bank_source_id','INSERT') AND
    has_column_privilege(current_user,'buhguy_quarantine.inbox','event_key','INSERT') AND
    has_column_privilege(current_user,'buhguy_quarantine.inbox','event_sha256','INSERT') AND
    has_column_privilege(current_user,'buhguy_quarantine.inbox','event','INSERT') AS can_insert,
    has_function_privilege(current_user,'pg_catalog.pg_ls_waldir()','EXECUTE') AS can_check_wal,
    has_table_privilege(current_user,'buhguy_quarantine.inbox','UPDATE,DELETE,TRUNCATE') AS can_change_inbox,
    has_any_column_privilege(current_user,'buhguy_quarantine.inbox','UPDATE') AS can_update_columns`);
  if (!inbox.rows?.[0]?.can_read || !inbox.rows?.[0]?.can_insert || !inbox.rows?.[0]?.can_check_wal || inbox.rows[0].can_change_inbox || inbox.rows[0].can_update_columns) throw new Error('ROLE_MISSING_OR_EXCESS_PRIVILEGE');
}
