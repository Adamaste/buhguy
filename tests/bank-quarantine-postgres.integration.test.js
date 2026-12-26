import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import pg from 'pg';
import { assertDisposableLocalTestDatabase } from '../scripts/assert-disposable-local-test-database.js';
import { createBankQuarantineServer } from '../src/bank-quarantine-http.js';
import { createQuarantineGuard, MIN_FREE_BYTES } from '../src/bank-quarantine-guard.js';
import { assertQuarantineRole } from '../src/bank-quarantine-role.js';
import { pendingQuarantineCount, listPendingQuarantine, inspectQuarantine, confirmQuarantinePurchase } from '../src/bank-quarantine-review.js';
import { createBankSource, ingestBankEvent } from '../src/bank-ingestion.js';
import { authenticateBankDevice, createBankDeviceCredential } from '../src/bank-device-auth.js';
import { migrate } from '../src/database.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

// Capture every existing public relation's definition, privileges, triggers and
// synthetic table rows. In particular this detects RI triggers on referenced tables.
async function snapshotPublic(pool) {
  const relations = (await pool.query(`SELECT c.oid::int, c.relname, c.relkind, c.relowner::int, c.relacl::text,
      c.reloptions, c.relrowsecurity, c.relforcerowsecurity, c.relreplident,
      CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, true) END AS viewdef
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f') ORDER BY c.oid`)).rows;
  const attributes = (await pool.query(`SELECT a.attrelid::int, a.attnum, a.attname, a.atttypid::int,
      a.atttypmod, a.attnotnull, a.attidentity, a.attgenerated, a.attacl::text,
      pg_get_expr(d.adbin,d.adrelid) AS default_expr
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped
    ORDER BY a.attrelid,a.attnum`)).rows;
  const triggers = (await pool.query(`SELECT t.tgrelid::int,t.tgname,t.tgenabled,t.tgisinternal,
      pg_get_triggerdef(t.oid,true) AS definition FROM pg_trigger t
    JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY t.tgrelid,t.tgname`)).rows;
  const constraints = (await pool.query(`SELECT x.conrelid::int,x.conname,x.contype,pg_get_constraintdef(x.oid,true) AS definition
    FROM pg_constraint x JOIN pg_class c ON c.oid=x.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY x.conrelid,x.conname`)).rows;
  const indexes = (await pool.query(`SELECT i.indrelid::int,i.indexrelid::int,pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY i.indrelid,i.indexrelid`)).rows;
  const policies = (await pool.query(`SELECT p.polrelid::int,p.polname,p.polcmd,p.polpermissive,p.polroles,
      pg_get_expr(p.polqual,p.polrelid) AS qual,pg_get_expr(p.polwithcheck,p.polrelid) AS withcheck
    FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY p.polrelid,p.polname`)).rows;
  const data = [];
  for (const relation of relations.filter(r => r.relkind === 'r' || r.relkind === 'p')) {
    const table = `public.${pg.escapeIdentifier(relation.relname)}`;
    const result = await pool.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM ${table} t`);
    data.push({ name: relation.relname, rows: result.rows[0].rows });
  }
  return { relations, attributes, triggers, constraints, indexes, policies, data };
}

integration('isolated quarantine durably receives synthetic events without touching finance', async () => {
  assertDisposableLocalTestDatabase(process.env.TEST_DATABASE_URL);
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let restricted; let server;
  try {
    await migrate(pool);
    const sourceKey = `synthetic-quarantine-${process.pid}`;
    await createBankSource(pool, { sourceKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic' });
    const one = await createBankDeviceCredential(pool, { sourceKey, displayName: 'Synthetic 1' });
    const two = await createBankDeviceCredential(pool, { sourceKey, displayName: 'Synthetic 2' });
    assert.equal((await authenticateBankDevice(pool, one.token, { updateLastUsed: false })).ok, true);
    await assert.rejects(authenticateBankDevice(pool, one.token, { quarantineView: true }), /read only/);
    const originalPublic = await snapshotPublic(pool);
    await pool.query(await fs.readFile(new URL('../deploy/inplace/quarantine-schema.sql', import.meta.url), 'utf8'));
    assert.deepEqual(await snapshotPublic(pool), originalPublic, 'schema must not change existing public relations, ACLs, triggers or data');
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='buhguy_quarantine.inbox'::regclass AND contype='f'")).rows[0].n, 0);
    await assert.rejects(pool.query("INSERT INTO buhguy_quarantine.inbox(bank_source_id,event_key,event_sha256,event) VALUES(0,repeat('a',64),repeat('b',64),'{}')"), error => error.code === '23514');
    await pool.query(await fs.readFile(new URL('../deploy/inplace/quarantine-role.sql', import.meta.url), 'utf8'));
    assert.deepEqual(await snapshotPublic(pool), originalPublic, 'role grants must not change existing public relations, ACLs, triggers or data');
    const url = new URL(process.env.TEST_DATABASE_URL); url.username = 'buhguy_quarantine';
    // Docker CI uses password auth; local synthetic clusters may use trust.
    // The test password is read from the test-only URL and is never logged.
    if (url.password) {
      const literal = (await pool.query('SELECT quote_literal($1) AS value', [decodeURIComponent(url.password)])).rows[0].value;
      await pool.query(`ALTER ROLE buhguy_quarantine PASSWORD ${literal}`);
    }
    restricted = new pg.Pool({ connectionString: url.toString() });
    await assertQuarantineRole(restricted);
    await assert.rejects(restricted.query('SELECT id FROM public.bank_sources'), error => error.code === '42501');
    await assert.rejects(restricted.query('SELECT id FROM public.bank_device_credentials'), error => error.code === '42501');
    await pool.query('GRANT INSERT ON public.bank_transactions TO buhguy_quarantine');
    await assert.rejects(assertQuarantineRole(restricted), /ROLE_WRITES_PUBLIC/);
    await pool.query('REVOKE INSERT ON public.bank_transactions FROM buhguy_quarantine');
    await assertQuarantineRole(restricted);
    await assert.rejects(restricted.query('INSERT INTO public.bank_transactions DEFAULT VALUES'), error => error.code === '42501');
    await assert.rejects(restricted.query('UPDATE public.bank_device_credentials SET last_used_at=now()'), error => error.code === '42501');
    const counts = async () => (await pool.query(`SELECT (SELECT count(*) FROM bank_event_observations) observations,
      (SELECT count(*) FROM bank_transactions) transactions, (SELECT count(*) FROM business_events) events,
      (SELECT count(*) FROM ledger_entries) entries, (SELECT count(*) FROM ledger_postings) postings`)).rows[0];
    const before = await counts();
    const guard = createQuarantineGuard({ pool: restricted, readFs: async () => ({ bavail: MIN_FREE_BYTES, bsize: 1n, ffree: 10001n }) });
    server = createBankQuarantineServer({ pool: restricted, guard });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/bank/events`;
    const event = { sourceKey, sourceEventId: 'synthetic-old', observedAt: 'untrusted', eventTime: null, payload: { text: 'synthetic only' } };
    const post = (item, token) => fetch(base, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(item) });
    let response = await post(event, one.token); assert.equal(response.status, 201); assert.equal((await response.json()).status, 'created');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM buhguy_quarantine.inbox')).rows[0].n, 1, '201 requires a committed row');
    await pool.query('REVOKE INSERT (bank_source_id,event_key,event_sha256,event) ON buhguy_quarantine.inbox FROM buhguy_quarantine');
    response = await post({ ...event, sourceEventId: 'write-denied' }, one.token); assert.equal(response.status, 503);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM buhguy_quarantine.inbox')).rows[0].n, 1, 'failed insert must not be acknowledged or stored');
    await pool.query('GRANT INSERT (bank_source_id,event_key,event_sha256,event) ON buhguy_quarantine.inbox TO buhguy_quarantine');
    response = await post(event, two.token); assert.equal(response.status, 200); assert.equal((await response.json()).status, 'duplicate');
    response = await post({ ...event, payload: { text: 'different' } }, one.token); assert.equal(response.status, 201);
    response = await post({ ...event, sourceEventId: 'synthetic-repost' }, one.token); assert.equal(response.status, 201);
    response = await post({ ...event, sourceEventId: 'unauthorized' }, 'invalid'); assert.equal(response.status, 503);
    await pool.query('UPDATE public.bank_sources SET enabled=false WHERE source_key=$1', [sourceKey]);
    response = await post({ ...event, sourceEventId: 'disabled-source' }, one.token); assert.equal(response.status, 503);
    await pool.query('UPDATE public.bank_sources SET enabled=true WHERE source_key=$1', [sourceKey]);
    const parallel = await Promise.all([post({ ...event, sourceEventId: 'simultaneous' }, one.token), post({ ...event, sourceEventId: 'simultaneous' }, two.token)]);
    assert.deepEqual(parallel.map(item => item.status).sort(), [201, 503]);
    response = await post({ ...event, sourceEventId: 'simultaneous' }, two.token); assert.equal(response.status, 200);
    const inbox = await pool.query('SELECT event FROM buhguy_quarantine.inbox ORDER BY id');
    assert.equal(inbox.rowCount, 4);
    assert.equal(inbox.rows[0].event.observedAt, 'untrusted');
    const conflicting = (await pool.query("SELECT id FROM buhguy_quarantine.inbox WHERE event->>'sourceEventId'='synthetic-old' ORDER BY id")).rows;
    assert.equal(conflicting.length, 2);
    for (const row of conflicting) {
      const conflict = await inspectQuarantine(pool, Number(row.id));
      assert.ok(conflict.probable.inbox > 0);
      assert.equal((await confirmQuarantinePurchase(pool, { id: conflict.id, digest: conflict.digest, scopeKey: 'synthetic', startAt: '2026-01-01T00:00:00.000Z', guard })).reasonCode, 'POSSIBLE_DUPLICATE');
    }
    assert.deepEqual(await counts(), before);

    // One explicit synthetic confirmation; a repost with another ID must not
    // create a second expense, even though its original timestamp can change.
    await pool.query(await fs.readFile(new URL('../db/analytics/011_canonical_spending_analytics_v1.sql', import.meta.url), 'utf8'));
    const scopeKey = `synthetic-review-${process.pid}`;
    const scope = (await pool.query('INSERT INTO accounting_scopes(scope_key,label) VALUES($1,$2) RETURNING id', [scopeKey, 'Synthetic'])).rows[0];
    const person = (await pool.query('INSERT INTO persons(scope_id,person_key,display_name) VALUES($1,$2,$3) RETURNING id', [scope.id, scopeKey, 'Synthetic'])).rows[0];
    const account = (await pool.query("INSERT INTO financial_accounts(scope_id,institution,provider,display_name,currency) VALUES($1,'com.yandex.bank','com.yandex.bank','Synthetic','RUB') RETURNING id", [scope.id])).rows[0];
    await pool.query("INSERT INTO financial_account_person_relations(financial_account_id,person_id,relation_type,provenance,reason) VALUES($1,$2,'OWNER','USER_CONFIRMED','synthetic')", [account.id, person.id]);
    const reviewKey = `${scopeKey}-source`;
    const source = await createBankSource(pool, { sourceKey: reviewKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic' });
    await pool.query("INSERT INTO bank_source_person(bank_source_id,person_id,relation_type) VALUES($1,$2,'OWNER')", [source.id, person.id]);
    await pool.query("INSERT INTO bank_source_provider_account_bindings(bank_source_id,provider,financial_account_id,provenance,reason) VALUES($1,'com.yandex.bank',$2,'USER_CONFIRMED_SOURCE_PROVIDER_ACCOUNT','synthetic')", [source.id, account.id]);
    const credential = await createBankDeviceCredential(pool, { sourceKey: reviewKey, displayName: 'Synthetic 3' });
    const ts = new Date(Date.now() - 60000).toISOString();
    const purchase = { sourceKey: reviewKey, sourceEventId: 'purchase-original', observedAt: ts, eventTime: ts,
      payload: { title: 'Synthetic merchant', description: 'Покупка на 123.50 RUB ТЕСТМАРКЕТ' },
      ingestionMetadata: { adapter: 'android-notification', provider: 'com.yandex.bank', sourcePackage: 'com.yandex.bank', schemaVersion: '1' } };
    const posted = await post(purchase, credential.token); assert.equal(posted.status, 201);
    const row = (await pool.query("SELECT id FROM buhguy_quarantine.inbox WHERE event->>'sourceEventId'='purchase-original'")).rows[0];
    const item = await inspectQuarantine(pool, Number(row.id));
    assert.equal(item.probable.history + item.probable.inbox + item.probable.nearby, 0);
    const cutoff = new Date(Date.now() - 86400000).toISOString();
    await assert.rejects(confirmQuarantinePurchase(pool, { id: item.id, digest: '0'.repeat(64), scopeKey, startAt: cutoff, guard }), /CONFIRMATION_MISMATCH/);
    await assert.rejects(confirmQuarantinePurchase(pool, { id: item.id, digest: item.digest, scopeKey, startAt: cutoff, guard: async () => { throw new Error('INSUFFICIENT_SPACE'); } }), /INSUFFICIENT_SPACE/);
    const otherReviewer = await pool.connect();
    try {
      await otherReviewer.query("SELECT pg_advisory_lock(hashtextextended('buhguy-quarantine-confirm',0))");
      await assert.rejects(confirmQuarantinePurchase(pool, { id: item.id, digest: item.digest, scopeKey, startAt: cutoff, guard }), /REVIEW_BUSY/);
    } finally { await otherReviewer.query("SELECT pg_advisory_unlock(hashtextextended('buhguy-quarantine-confirm',0))"); otherReviewer.release(); }
    assert.deepEqual(await counts(), before);
    const confirmed = await confirmQuarantinePurchase(pool, { id: item.id, digest: item.digest, scopeKey, startAt: cutoff, guard });
    assert.equal(confirmed.status, 'PERSISTED', confirmed.reasonCode);
    assert.equal((await confirmQuarantinePurchase(pool, { id: item.id, digest: item.digest, scopeKey, startAt: cutoff, guard })).status, 'ALREADY_POSTED');
    const repost = await post({ ...purchase, sourceEventId: 'purchase-reposted', eventTime: new Date().toISOString() }, credential.token);
    assert.equal(repost.status, 201);
    const repostId = (await pool.query("SELECT id FROM buhguy_quarantine.inbox WHERE event->>'sourceEventId'='purchase-reposted'")).rows[0].id;
    const other = await inspectQuarantine(pool, Number(repostId));
    assert.ok(other.probable.history > 0);
    assert.equal((await confirmQuarantinePurchase(pool, { id: other.id, digest: other.digest, scopeKey, startAt: cutoff, guard })).reasonCode, 'POSSIBLE_DUPLICATE');
    const anotherKey = `${scopeKey}-other-source`;
    await createBankSource(pool, { sourceKey: anotherKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic other' });
    const anotherCredential = await createBankDeviceCredential(pool, { sourceKey: anotherKey, displayName: 'Synthetic other' });
    assert.equal((await post({ ...purchase, sourceKey: anotherKey, sourceEventId: 'purchase-cross-source' }, anotherCredential.token)).status, 201);
    const crossId = (await pool.query("SELECT id FROM buhguy_quarantine.inbox WHERE event->>'sourceEventId'='purchase-cross-source'")).rows[0].id;
    const cross = await inspectQuarantine(pool, Number(crossId));
    assert.ok(cross.probable.history > 0);
    assert.equal((await confirmQuarantinePurchase(pool, { id: cross.id, digest: cross.digest, scopeKey, startAt: cutoff, guard })).reasonCode, 'POSSIBLE_DUPLICATE');
    assert.ok(await pendingQuarantineCount(pool) >= 1);
    const entries = (await pool.query("SELECT count(*)::int AS n FROM ledger_entries WHERE scope_id=$1 AND derivation_rule='LEDGER_BANK_ONLY_PURCHASE_V1'", [scope.id])).rows[0].n;
    assert.equal(entries, 1);
    const interrupted = { ...purchase, sourceEventId: 'purchase-interrupted', payload: { title: 'Synthetic two', description: 'Покупка на 72.40 RUB ТЕСТМАРКЕТ' } };
    assert.equal((await post(interrupted, credential.token)).status, 201);
    const interruptedId = Number((await pool.query("SELECT id FROM buhguy_quarantine.inbox WHERE event->>'sourceEventId'='purchase-interrupted'")).rows[0].id);
    assert.equal((await ingestBankEvent(pool, interrupted)).status, 'created');
    const partial = await inspectQuarantine(pool, interruptedId);
    assert.equal(partial.partiallyIngested, true);
    assert.equal((await listPendingQuarantine(pool)).find(row => row.id === interruptedId).partiallyIngested, true);
    assert.equal((await confirmQuarantinePurchase(pool, { id: partial.id, digest: partial.digest, scopeKey, startAt: cutoff, guard })).status, 'PERSISTED');
    assert.equal((await inspectQuarantine(pool, interruptedId)).alreadyPosted, true);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (restricted) await restricted.end();
    await pool.end();
  }
});
