import http from 'node:http';
import { authenticateBankDevice } from './bank-device-auth.js';
import { prepareQuarantineEvent, persistQuarantineEvent } from './bank-quarantine.js';

const LIMIT = 32768;
function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data), ...(status === 503 ? { 'retry-after': '300', connection: 'close' } : {}) });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let failed = false;
    req.on('data', chunk => { if (failed) return; size += chunk.length; if (size > LIMIT) { failed = true; reject(new Error('too large')); } else chunks.push(chunk); });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('aborted')));
  });
}

// Prototype has no timers, normalization, event processing, reconciliation or ledger writer.
export function createBankQuarantineServer({ pool, guard, authenticate = (p, token) => authenticateBankDevice(p, token, { updateLastUsed: false, quarantineView: true }) } = {}) {
  if (!pool || typeof guard !== 'function') throw new Error('pool and disk guard required');
  let busy = false;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { status: 'ok', mode: 'quarantine' });
    if (req.method !== 'POST' || req.url !== '/api/v1/bank/events') return send(res, 404, { status: 'not_found' });
    if (busy) return send(res, 503, { status: 'unavailable', code: 'QUARANTINE_RETRY' });
    busy = true;
    try {
      await guard();
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw new Error('content type');
      const header = req.headers.authorization || '';
      const token = /^Bearer\s+\S+$/.test(header) ? header.slice(header.indexOf(' ') + 1) : null;
      const auth = await authenticate(pool, token);
      const body = JSON.parse(await readBody(req));
      const event = prepareQuarantineEvent(body, auth);
      await guard();
      const result = await persistQuarantineEvent(pool, event);
      return send(res, result.status === 'created' ? 201 : 200, result);
    } catch {
      // Validation, authentication, conflicts, storage and uncertain commits all
      // remain retryable; never log tokens, payloads, or database exceptions.
      if (!res.headersSent && !res.destroyed) send(res, 503, { status: 'unavailable', code: 'QUARANTINE_RETRY' });
    } finally { busy = false; }
  });
  // Idle clients must see a network failure (retry), not a 408 (permanent rejection
  // in some Android versions). No financial service is restarted on timeout.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 15000;
  server.on('timeout', socket => socket.destroy());
  return server;
}
