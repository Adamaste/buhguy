import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import pg from 'pg';
import { assertDisposableLocalTestDatabase } from '../scripts/assert-disposable-local-test-database.js';
import { migrate } from '../src/database.js';
import { createReceiptsReadServer } from '../src/receipts-read-http.js';
import { assertReceiptsReadRole } from '../src/receipts-read-role.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;
async function publicMetadata(pool) {
  return (await pool.query(`SELECT jsonb_build_object(
    'relations',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.oid) FROM (SELECT c.oid::bigint,c.relname,c.relkind,c.relowner::bigint,c.relacl::text,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')) x),
    'columns',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.relid,x.attnum) FROM (SELECT a.attrelid::bigint AS relid,a.attnum,a.attname,a.atttypid::bigint,a.attnotnull,a.attacl::text FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped) x),
    'triggers',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.relid,x.tgname) FROM (SELECT t.tgrelid::bigint AS relid,t.tgname,t.tgenabled,t.tgisinternal,pg_get_triggerdef(t.oid,true) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public') x),
    'constraints',(SELECT jsonb_agg(to_jsonb(x) ORDER BY x.relid,x.conname) FROM (SELECT t.conrelid::bigint AS relid,t.conname,t.contype,pg_get_constraintdef(t.oid,true) AS definition FROM pg_constraint t JOIN pg_class c ON c.oid=t.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public') x)
  ) AS metadata`)).rows[0].metadata;
}
integration('read-only receipt API reads synthetic receipts and items without financial writes', async () => {
  assertDisposableLocalTestDatabase(process.env.TEST_DATABASE_URL);
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let restricted; let server; let createdRole = false;
  const tag = `synthetic-receipts-${process.pid}-${Date.now()}`;
  try {
    await migrate(pool);
    const metadataBefore = await publicMetadata(pool);
    const present = (await pool.query("SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='buhguy_receipts_ro') AS present")).rows[0].present;
    if (present) throw new Error('test role already exists');
    const semantic = await fs.readFile(new URL('../db/analytics/010_chatgpt_accounting_semantic_layer.sql', import.meta.url), 'utf8');
    const end = semantic.indexOf('CREATE OR REPLACE VIEW chatgpt_accounting.receipt_fiscal_facts');
    if (end < 0) throw new Error('semantic fixture not found');
    await pool.query(semantic.slice(0, end));
    const r1 = (await pool.query(`INSERT INTO public.receipts(fns_id,date_time,seller,seller_inn,total_sum,currency,fiscal_sign)
      VALUES($1,'2026-01-02T03:04:05Z','SYNTHETIC STORE','TEST-INN',12.34,'RUB','TEST-SIGN') RETURNING id::text`, [tag+'-1'])).rows[0].id;
    const r2 = (await pool.query(`INSERT INTO public.receipts(fns_id,date_time,seller,total_sum,currency)
      VALUES($1,'2026-01-03T03:04:05Z','SYNTHETIC SECOND',4.00,'RUB') RETURNING id::text`, [tag+'-2'])).rows[0].id;
    await pool.query(`INSERT INTO public.receipt_items(receipt_id,position,name,quantity,price,item_sum) VALUES
      ($1,0,'SYNTHETIC ITEM A',0.500,10.00,5.00),($1,1,'SYNTHETIC ITEM B',1.000,7.34,7.34)`, [r1]);
    const snapshot = async () => (await pool.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.receipts r WHERE r.id=ANY($1::bigint[])) AS receipts,
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM public.receipt_items i WHERE i.receipt_id=ANY($1::bigint[])) AS items,
      (SELECT count(*) FROM public.bank_transactions) AS bank_transactions,
      (SELECT count(*) FROM public.ledger_entries) AS ledger_entries,
      (SELECT count(*) FROM public.ledger_postings) AS ledger_postings`, [[r1,r2]])).rows[0];
    const before = await snapshot();
    await pool.query(await fs.readFile(new URL('../deploy/inplace/receipts-read-role.sql', import.meta.url), 'utf8'));
    createdRole = true;
    assert.deepEqual(await publicMetadata(pool), metadataBefore, 'role/view provisioning must not change existing public tables, privileges or triggers');
    const url = new URL(process.env.TEST_DATABASE_URL); url.username = 'buhguy_receipts_ro';
    if (url.password) {
      const literal = (await pool.query('SELECT quote_literal($1) AS value', [decodeURIComponent(url.password)])).rows[0].value;
      await pool.query(`ALTER ROLE buhguy_receipts_ro PASSWORD ${literal}`);
    }
    restricted = new pg.Pool({ connectionString: url.toString(), max: 1 });
    await assertReceiptsReadRole(restricted);
    // Disabling the role's default read-only transaction must still not confer writes.
    const deny = await restricted.connect();
    try {
      await deny.query('SET default_transaction_read_only=off');
      for (const sql of ["INSERT INTO public.receipts(fns_id) VALUES('forbidden')", "UPDATE public.receipts SET seller='forbidden'", 'DELETE FROM public.receipts', 'SELECT payload FROM public.receipt_raw', 'SELECT secret_hash FROM public.bank_device_credentials']) {
        await assert.rejects(deny.query(sql), error => error.code === '42501');
      }
    } finally { deny.release(); }
    const token = 'c'.repeat(64);
    server = createReceiptsReadServer({ pool: restricted, token });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/receipts`;
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await fetch(base)).status, 401);
    const page = await (await fetch(`${base}?limit=1`, { headers })).json();
    assert.equal(page.receipts.length, 1);
    assert.equal(page.receipts[0].id, r2);
    assert.equal(page.receipts[0].total_sum, '4.00');
    assert.equal(page.nextBefore, r2);
    const next = await (await fetch(`${base}?limit=1&before=${r2}`, { headers })).json();
    assert.equal(next.receipts[0].id, r1);
    const detail = await (await fetch(`${base}/${r1}`, { headers })).json();
    assert.equal(detail.receipt.fns_id, tag+'-1');
    assert.equal(detail.receipt.total_sum, '12.34');
    assert.equal(detail.receipt.fiscal_sign, 'TEST-SIGN');
    assert.equal(Object.hasOwn(detail.receipt, 'payload'), false);
    const item1 = await (await fetch(`${base}/${r1}/items?limit=1`, { headers })).json();
    assert.equal(item1.items[0].name, 'SYNTHETIC ITEM A');
    assert.equal(item1.items[0].quantity, '0.500');
    assert.equal(item1.nextAfterPosition, 0);
    const item2 = await (await fetch(`${base}/${r1}/items?limit=1&afterPosition=0`, { headers })).json();
    assert.equal(item2.items[0].name, 'SYNTHETIC ITEM B');
    assert.equal(item2.nextAfterPosition, null);
    assert.equal((await fetch(`${base}/9223372036854775807`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/${r1}/items?afterPosition=-1`, { headers })).status, 400);
    assert.deepEqual(await snapshot(), before);
    await pool.query('GRANT SELECT ON public.bank_transactions TO buhguy_receipts_ro');
    await assert.rejects(assertReceiptsReadRole(restricted), /ROLE_EXCESS_SELECT/);
    await pool.query('REVOKE SELECT ON public.bank_transactions FROM buhguy_receipts_ro');
    await pool.query('GRANT INSERT ON public.receipts TO buhguy_receipts_ro');
    await assert.rejects(assertReceiptsReadRole(restricted), /ROLE_WRITES_PERSISTENT_TABLES/);
    await pool.query('REVOKE INSERT ON public.receipts FROM buhguy_receipts_ro');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (restricted) await restricted.end();
    if (createdRole) { await pool.query('DROP OWNED BY buhguy_receipts_ro'); await pool.query('DROP ROLE buhguy_receipts_ro'); }
    await pool.query('DELETE FROM public.receipts WHERE fns_id IN ($1,$2)', [tag+'-1',tag+'-2']).catch(() => {});
    await pool.end();
  }
});
