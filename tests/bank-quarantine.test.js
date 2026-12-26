import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareQuarantineEvent, persistQuarantineEvent } from '../src/bank-quarantine.js';
import { createBankQuarantineServer } from '../src/bank-quarantine-http.js';
import { createQuarantineGuard, MIN_FREE_BYTES, MAX_WAL_BYTES } from '../src/bank-quarantine-guard.js';

const auth = { ok: true, bankSourceId: 7, sourceKey: 'synthetic' };
const body = { sourceKey: 'synthetic', sourceEventId: 'old-event', observedAt: 'unknown', eventTime: null, payload: { text: 'synthetic' } };

test('quarantine retains untrusted time and fails closed on identity and secret fields', () => {
  const event = prepareQuarantineEvent(body, auth);
  assert.equal(JSON.parse(event.json).observedAt, 'unknown');
  assert.equal(JSON.parse(event.json).eventTime, null);
  assert.throws(() => prepareQuarantineEvent({ ...body, sourceKey: 'different' }, auth));
  assert.throws(() => prepareQuarantineEvent({ ...body, secret: 'synthetic' }, auth));
  assert.throws(() => prepareQuarantineEvent({ ...body, sourceEventId: '' }, auth));
});

function poolWith(query) { return { connect: async () => ({ query, release() {} }) }; }
test('success follows durable commit; a failed commit is never acknowledged', async () => {
  const queries = [];
  const event = prepareQuarantineEvent(body, auth);
  const result = await persistQuarantineEvent(poolWith(async (sql) => {
    queries.push(sql); return { rowCount: sql.startsWith('INSERT') ? 1 : 0 };
  }), event);
  assert.equal(result.status, 'created');
  assert.equal(queries[1], 'SET LOCAL synchronous_commit = on');
  assert.equal(queries.at(-1), 'COMMIT');
  assert.ok(queries.every(sql => !/bank_transactions|ledger_entries|business_events|bank_event_observations/.test(sql)));
  const failed = [];
  await assert.rejects(persistQuarantineEvent(poolWith(async (sql) => {
    failed.push(sql); if (sql === 'COMMIT') throw new Error('simulated lost connection');
    return { rowCount: sql.startsWith('INSERT') ? 1 : 0 };
  }), event));
  assert.equal(failed.at(-1), 'ROLLBACK');
});

test('HTTP returns retry instead of success when the database or authentication fails', async () => {
  const pool = poolWith(async (sql) => { if (sql.startsWith('INSERT')) throw new Error('simulated disk full'); return { rowCount: 0 }; });
  const server = createBankQuarantineServer({ pool, guard: async () => {}, authenticate: async () => auth });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/bank/events`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), { status: 'unavailable', code: 'QUARANTINE_RETRY' });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('space, inode, WAL, measurement and connection failures block writes', async () => {
  const disk = (bytes, inodes = 10001n) => async () => ({ bavail: bytes, bsize: 1n, ffree: inodes });
  const pool = bytes => ({ query: async () => ({ rowCount: 1, rows: [{ bytes }] }) });
  assert.equal(MIN_FREE_BYTES, 1536n * 1024n * 1024n);
  assert.equal(MAX_WAL_BYTES, 256n * 1024n * 1024n);
  await createQuarantineGuard({ pool: pool('0'), readFs: disk(MIN_FREE_BYTES) })();
  await createQuarantineGuard({ pool: pool(String(MAX_WAL_BYTES)), readFs: disk(MIN_FREE_BYTES + 1n, 10000n) })();
  await assert.rejects(createQuarantineGuard({ pool: pool('0'), readFs: disk(MIN_FREE_BYTES - 1n) })());
  await assert.rejects(createQuarantineGuard({ pool: pool('0'), readFs: disk(MIN_FREE_BYTES, 9999n) })());
  await assert.rejects(createQuarantineGuard({ pool: pool(String(MAX_WAL_BYTES + 1n)), readFs: disk(MIN_FREE_BYTES) })());
  await assert.rejects(createQuarantineGuard({ pool: pool('not-a-number'), readFs: disk(MIN_FREE_BYTES) })());
  await assert.rejects(createQuarantineGuard({ pool: { query: async () => { throw new Error('connection lost'); } }, readFs: disk(MIN_FREE_BYTES) })());
  await assert.rejects(createQuarantineGuard({ pool: pool('0'), readFs: async () => { throw new Error('stat failed'); } })());
});

test('HTTP never authenticates or acknowledges when space guard fails', async () => {
  let authCalls = 0;
  const server = createBankQuarantineServer({ pool: {}, guard: async () => { throw new Error('low space'); }, authenticate: async () => { authCalls++; return auth; } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/bank/events`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(r.status, 503);
    assert.equal(authCalls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
