import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createReceiptsReadServer } from '../src/receipts-read-http.js';

const token = 'a'.repeat(64);
async function usingServer(pool, fn) {
  const server = createReceiptsReadServer({ pool, token });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await fn(`http://127.0.0.1:${server.address().port}`, server.address().port); }
  finally { await new Promise(resolve => server.close(resolve)); }
}
const neverPool = { connect: async () => { throw new Error('must not query'); } };

test('requires a valid separate token before touching database', async () => {
  assert.throws(() => createReceiptsReadServer({ pool: neverPool, token: '' }), /invalid token/);
  await usingServer(neverPool, async (base, port) => {
    for (const auth of [undefined, 'Bearer ' + 'b'.repeat(64), 'Bearer short', 'Basic xxx']) {
      const response = await fetch(`${base}/api/v1/receipts`, { headers: auth ? { authorization: auth } : {} });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    const duplicate = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/v1/receipts', headers: ['Host', '127.0.0.1', 'Authorization', `Bearer ${token}`, 'Authorization', `Bearer ${token}`] }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end();
    });
    assert.equal(duplicate, 401);
  });
});

test('only bounded GET routes reach the read-only database layer', async () => {
  const seen = [];
  const pool = { connect: async () => ({ query: async (sql, args) => {
    seen.push({ sql, args });
    if (sql.includes('FROM chatgpt_accounting.receipts WHERE ($1')) return { rows: [
      { id: '2', fns_id: 'synthetic-2', total_sum: '12.34' }, { id: '1', fns_id: 'synthetic-1', total_sum: '4.00' },
    ] };
    throw new Error('unexpected query');
  }, release() {} }) };
  // Transaction control is deliberately checked separately from SELECTs.
  const original = pool.connect;
  pool.connect = async () => {
    const c = await original(); const query = c.query;
    c.query = async (sql, args) => /^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(sql) ? (seen.push({ sql }), { rows: [] }) : query(sql, args);
    return c;
  };
  await usingServer(pool, async base => {
    const headers = { authorization: `Bearer ${token}` };
    const response = await fetch(`${base}/api/v1/receipts?limit=1`, { headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { receipts: [{ id: '2', fns_id: 'synthetic-2', total_sum: '12.34' }], nextBefore: '2' });
    assert.equal(seen[0].sql, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.equal(seen.at(-1).sql, 'COMMIT');
    for (const suffix of ['?limit=0', '?limit=101', '?limit=1&limit=2', '?before=1%3BDELETE', '?unused=1']) {
      assert.equal((await fetch(`${base}/api/v1/receipts${suffix}`, { headers })).status, 400);
    }
    assert.equal((await fetch(`${base}/api/v1/receipts`, { method: 'POST', headers })).status, 405);
    assert.equal((await fetch(`${base}/api/v1/bank/events`, { headers })).status, 404);
  });
});

test('database failures return generic 503 without leaking details', async () => {
  const pool = { connect: async () => { throw new Error('synthetic private database details'); } };
  await usingServer(pool, async base => {
    const response = await fetch(`${base}/api/v1/receipts`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'UNAVAILABLE' });
  });
});
