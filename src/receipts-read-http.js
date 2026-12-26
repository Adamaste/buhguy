import http from 'node:http';
import crypto from 'node:crypto';

const MAX_ID = 9223372036854775807n;
const MAX_POSITION = 2147483647;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CONCURRENT = 4;

function send(res, status, payload, extra = {}) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > MAX_BODY_BYTES) return send(res, 503, { error: 'RESPONSE_TOO_LARGE' });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store', pragma: 'no-cache', 'x-content-type-options': 'nosniff', ...extra });
  res.end(body);
}

function idValue(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)) return null;
  try { return BigInt(value) <= MAX_ID ? value : null; } catch { return null; }
}

function parsePage(params, cursorName, max) {
  const keys = [...params.keys()];
  if (keys.some(key => !['limit', cursorName].includes(key)) || keys.some(key => params.getAll(key).length !== 1)) return null;
  const rawLimit = params.get('limit');
  if (rawLimit !== null && !/^[1-9][0-9]{0,2}$/.test(rawLimit)) return null;
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (limit > 100) return null;
  const cursor = params.get(cursorName);
  if (cursor === null) return { limit, cursor: null };
  if (cursorName === 'before') return idValue(cursor) ? { limit, cursor } : null;
  if (!/^(0|[1-9][0-9]{0,9})$/.test(cursor) || Number(cursor) > max) return null;
  return { limit, cursor: Number(cursor) };
}

async function readOnly(pool, action) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '3s'");
    await client.query("SET LOCAL lock_timeout = '500ms'");
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* connection may be lost */ }
    throw error;
  } finally { client.release(); }
}

function isAuthorized(req, expected) {
  const headers = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === 'authorization');
  if (headers.length !== 1) return false;
  const match = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
  if (!match) return false;
  return crypto.timingSafeEqual(Buffer.from(match[1], 'ascii'), expected);
}

// Dedicated HTTP adapter only; it has no bank, FNS, migration or posting imports.
export function createReceiptsReadServer({ pool, token } = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new TypeError('pool required');
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw new TypeError('invalid token');
  const expected = Buffer.from(token, 'ascii');
  let active = 0;
  const server = http.createServer({ maxHeaderSize: 4096 }, async (req, res) => {
    if (!isAuthorized(req, expected)) return send(res, 401, { error: 'UNAUTHORIZED' }, { 'www-authenticate': 'Bearer', connection: 'close' });
    if (req.method !== 'GET') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'GET', connection: 'close' });
    if (req.headers['transfer-encoding'] || (req.headers['content-length'] && req.headers['content-length'] !== '0')) return send(res, 400, { error: 'INVALID_REQUEST' }, { connection: 'close' });
    if (!req.url || req.url.length > 2048) return send(res, 400, { error: 'INVALID_REQUEST' });
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return send(res, 400, { error: 'INVALID_REQUEST' }); }
    const match = /^\/api\/v1\/receipts(?:\/([1-9][0-9]{0,18})(\/items)?)?$/.exec(url.pathname);
    if (!match) return send(res, 404, { error: 'NOT_FOUND' });
    const id = match[1] ? idValue(match[1]) : null;
    if (match[1] && !id) return send(res, 400, { error: 'INVALID_REQUEST' });
    const kind = !id ? 'list' : match[2] ? 'items' : 'detail';
    const page = kind === 'list' ? parsePage(url.searchParams, 'before', MAX_ID) : kind === 'items' ? parsePage(url.searchParams, 'afterPosition', MAX_POSITION) : null;
    if ((kind !== 'detail' && !page) || (kind === 'detail' && [...url.searchParams.keys()].length)) return send(res, 400, { error: 'INVALID_REQUEST' });
    if (active >= MAX_CONCURRENT) return send(res, 503, { error: 'UNAVAILABLE' }, { 'retry-after': '5' });
    active += 1;
    try {
      const result = await readOnly(pool, async client => {
        if (kind === 'list') {
          const rows = (await client.query(`SELECT id::text,fns_id,date_time,seller,total_sum::text,currency
            FROM chatgpt_accounting.receipts WHERE ($1::bigint IS NULL OR id<$1::bigint) ORDER BY id DESC LIMIT $2`, [page.cursor, page.limit + 1])).rows;
          const hasMore = rows.length > page.limit; const items = rows.slice(0, page.limit);
          return { status: 200, body: { receipts: items, nextBefore: hasMore ? items.at(-1).id : null } };
        }
        const receipt = (await client.query(`SELECT id::text,fns_id,date_time,seller,seller_inn,total_sum::text,currency,source,received_at,
          fiscal_document_number,fiscal_drive_number,fiscal_sign,kkt_reg_id
          FROM chatgpt_accounting.receipts WHERE id=$1::bigint`, [id])).rows[0];
        if (!receipt) return { status: 404, body: { error: 'NOT_FOUND' } };
        if (kind === 'detail') return { status: 200, body: { receipt } };
        const rows = (await client.query(`SELECT id::text,position,name,quantity::text,price::text,item_sum::text,provider_inn,nds::text
          FROM chatgpt_accounting.receipt_items WHERE receipt_id=$1::bigint AND ($2::integer IS NULL OR position>$2::integer)
          ORDER BY position LIMIT $3`, [id, page.cursor, page.limit + 1])).rows;
        const hasMore = rows.length > page.limit; const items = rows.slice(0, page.limit);
        return { status: 200, body: { receiptId: id, items, nextAfterPosition: hasMore ? items.at(-1).position : null } };
      });
      return send(res, result.status, result.body);
    } catch {
      return send(res, 503, { error: 'UNAVAILABLE' }, { 'retry-after': '5' });
    } finally { active -= 1; }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  server.timeout = 10000;
  server.maxRequestsPerSocket = 100;
  return server;
}
