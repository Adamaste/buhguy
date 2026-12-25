import http from 'node:http';
import { authenticateBankDevice } from './bank-device-auth.js';
import { createBankIngestionHandler, resolveBankObservationAccountingScope, validateBankEventInput } from './bank-ingestion.js';
import { matchedPurchaseReconciliationWindow, readMatchedPurchaseReconciliationOptIn, runBoundedMatchedPurchaseReconciliation } from './matched-purchase-reconciliation.js';
import { readBankOnlyPurchaseLedgerOptIn, writeBankOnlyPurchase } from './bank-only-purchase.js';

const DEFAULT_BODY_LIMIT = 32 * 1024;
const SAFE_RECONCILIATION_STATUS = new Set(['COMPLETED', 'REVIEW_REQUIRED', 'BLOCKED', 'ERROR', 'DISABLED']);
const SAFE_CODE = /^[A-Z0-9_]{1,64}$/;

function safeReconciliationResult(value) {
  const status = SAFE_RECONCILIATION_STATUS.has(value?.status) ? value.status : 'ERROR';
  const reasonCode = typeof value?.reasonCode === 'string' && SAFE_CODE.test(value.reasonCode) ? value.reasonCode : null;
  return { status, ...(reasonCode ? { reasonCode } : {}) };
}

function safeBankOnlyPurchaseResult(value) {
  const status = new Set(['PERSISTED', 'REUSED', 'DISABLED', 'BLOCKED']).has(value?.status) ? value.status : 'ERROR';
  const reasonCode = typeof value?.reasonCode === 'string' && SAFE_CODE.test(value.reasonCode) ? value.reasonCode : null;
  const diagnosticCode = typeof value?.diagnosticCode === 'string' && SAFE_CODE.test(value.diagnosticCode) ? value.diagnosticCode : null;
  return { status, ...(reasonCode ? { reasonCode } : {}), ...(diagnosticCode ? { diagnosticCode } : {}) };
}

function logSafely(logger, level, event, fields) {
  try { logger[level]?.(event, fields); } catch { /* logging cannot alter a committed ingestion result */ }
}

function writeJson(response, statusCode, body) {
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  response.end(payload);
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let rejected = false;
    request.on('data', (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > limit) {
        rejected = true;
        reject(Object.assign(new Error('request body is too large'), { code: 'BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function bearerToken(request) {
  const value = request.headers.authorization;
  if (typeof value !== 'string' || !/^Bearer\s+\S+$/.test(value)) return null;
  return value.slice(value.indexOf(' ') + 1);
}

async function bankTransactionIdForObservation(pool, observationId) {
  const id = Number(observationId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const rows = (await pool.query('SELECT id FROM bank_transactions WHERE observation_id=$1', [id])).rows;
  if (rows.length !== 1) return null;
  const transactionId = Number(rows[0].id);
  return Number.isSafeInteger(transactionId) && transactionId > 0 ? transactionId : null;
}

// Android sends Instant.toString(). Reject calendar rollover and ambiguous local time.
function utcMillis(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
}

export function eventRejection(body, startMs, nowMs) {
  const post = utcMillis(body.eventTime);
  const capture = utcMillis(body.observedAt);
  if (![startMs, post, capture, nowMs].every(Number.isFinite) ||
      post > capture || capture > nowMs || !body.sourceEventId?.trim() ||
      (body.payload?.occurredAt != null && utcMillis(body.payload.occurredAt) !== post)) {
    return 'UNTRUSTED_EVENT_TIME_OR_ID';
  }
  return post < startMs ? 'BEFORE_BANK_START' : null;
}

export function createBankIngestionServer({
  eventStartAt,
  pool,
  bankIntakeDisabled = false,
  logger = console,
  bodyLimit = DEFAULT_BODY_LIMIT,
  matchedPurchaseCanary = readMatchedPurchaseReconciliationOptIn(),
  reconcileMatchedPurchases = runBoundedMatchedPurchaseReconciliation,
  bankOnlyPurchaseOptIn = readBankOnlyPurchaseLedgerOptIn(),
  accountBankOnlyPurchase = writeBankOnlyPurchase,
  now = () => new Date(),
} = {}) {
  if (typeof bankIntakeDisabled !== 'boolean') throw new TypeError('bankIntakeDisabled must be boolean');
  const startMs = utcMillis(eventStartAt);
  if (eventStartAt !== undefined && (!Number.isFinite(startMs) || new Date(startMs).toISOString() !== eventStartAt)) {
    throw new Error('BANK_EVENT_START_AT must be UTC with milliseconds');
  }
  const handler = bankIntakeDisabled ? null : createBankIngestionHandler({ pool });
  return http.createServer(async (request, response) => {
    try {
      if (bankIntakeDisabled) response.setHeader('x-buhguy-bank-intake', 'paused');
      if (request.method === 'GET' && request.url === '/healthz') return writeJson(response, 200, { status: 'ok' });
      if (bankIntakeDisabled && request.method === 'POST') {
        response.setHeader('retry-after', '300');
        response.setHeader('connection', 'close');
        return writeJson(response, 503, { status: 'unavailable', code: 'BANK_INTAKE_PAUSED' });
      }
      if (request.url !== '/api/v1/bank/events') return writeJson(response, 404, { status: 'not_found' });
      if (request.method !== 'POST') return writeJson(response, 405, { status: 'rejected', code: 'METHOD_NOT_ALLOWED' });
      if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return writeJson(response, 415, { status: 'rejected', code: 'UNSUPPORTED_MEDIA_TYPE' });
      const auth = await authenticateBankDevice(pool, bearerToken(request));
      if (!auth.ok) return writeJson(response, 401, { status: 'unauthorized', code: 'AUTHENTICATION_FAILED' });
      let body;
      try {
        body = JSON.parse(await readBody(request, bodyLimit));
      } catch (error) {
        if (error.code === 'BODY_TOO_LARGE') return writeJson(response, 413, { status: 'rejected', code: 'BODY_TOO_LARGE' });
        return writeJson(response, 400, { status: 'rejected', code: 'INVALID_EVENT' });
      }
      try { validateBankEventInput(body); } catch { return writeJson(response, 400, { status: 'rejected', code: 'INVALID_EVENT' }); }
      if (body.sourceKey !== auth.sourceKey) return writeJson(response, 403, { status: 'rejected', code: 'SOURCE_MISMATCH' });
      if (eventStartAt !== undefined) {
        const code = eventRejection(body, startMs, now().getTime());
        if (code) return writeJson(response, 422, { status: 'rejected', code });
      }
      const result = await handler({ body });
      let responseResult = result;
      let retryableBankOnlyFailure = false;
      if (matchedPurchaseCanary?.enabled === true && result.status === 'created') {
        let reconciliation = { status: 'BLOCKED', reasonCode: 'BANK_EVENT_SCOPE_UNRESOLVED' };
        try {
          const resolved = await resolveBankObservationAccountingScope(pool, {
            bankSourceId: auth.bankSourceId,
            observationId: result.observationId,
          });
          if (resolved.status !== 'RESOLVED') reconciliation = resolved;
          else if (resolved.scopeKey !== matchedPurchaseCanary.canaryScopeKey) reconciliation = { status: 'BLOCKED', reasonCode: 'CANARY_SCOPE_MISMATCH' };
          else {
            const summary = await reconcileMatchedPurchases(pool, {
              ...matchedPurchaseReconciliationWindow(now()),
              enabled: true,
              canaryScopeKey: matchedPurchaseCanary.canaryScopeKey,
              scopeKey: resolved.scopeKey,
              approvedMatchKey: matchedPurchaseCanary.approvedMatchKey,
              automaticPolicy: matchedPurchaseCanary.automaticPolicy ?? null,
              bankIngestedAfter: matchedPurchaseCanary.bankIngestedAfter ?? null,
            });
            reconciliation = safeReconciliationResult(summary);
          }
        } catch (error) {
          reconciliation = {
            status: 'ERROR',
            reasonCode: typeof error?.code === 'string' && SAFE_CODE.test(error.code) ? error.code : 'RECONCILIATION_ERROR',
          };
        }
        responseResult = { ...result, reconciliation };
        const level = reconciliation.status === 'ERROR' ? 'error' : reconciliation.status === 'BLOCKED' ? 'warn' : 'info';
        logSafely(logger, level, 'matched_purchase_reconciliation_after_ingestion', reconciliation);
      }
      if (bankOnlyPurchaseOptIn?.enabled === true && result.status === 'created') {
        let bankOnlyPurchase = { status: 'BLOCKED', reasonCode: 'BANK_TRANSACTION_ID_MISSING' };
        try {
          bankOnlyPurchase = safeBankOnlyPurchaseResult(await accountBankOnlyPurchase(pool, {
            bankTransactionId: result.transactionId,
            optIn: bankOnlyPurchaseOptIn,
            now: now(),
          }));
        } catch (error) {
          bankOnlyPurchase = {
            status: 'ERROR',
            reasonCode: typeof error?.code === 'string' && SAFE_CODE.test(error.code) ? error.code : 'BANK_ONLY_WRITE_FAILED',
          };
        }
        responseResult = { ...responseResult, bankOnlyPurchase };
        retryableBankOnlyFailure = bankOnlyPurchase.status === 'ERROR';
        logSafely(logger, bankOnlyPurchase.status === 'ERROR' ? 'error' : 'info', 'bank_only_purchase_after_ingestion', {
          bankTransactionId: Number.isSafeInteger(Number(result.transactionId)) ? Number(result.transactionId) : null,
          trigger: 'CREATED',
          ...bankOnlyPurchase,
        });
      } else if (bankOnlyPurchaseOptIn?.enabled === true && result.status === 'duplicate') {
        let bankOnlyPurchase = { status: 'ERROR', reasonCode: 'BANK_TRANSACTION_ID_MISSING' };
        let bankTransactionId = null;
        try {
          bankTransactionId = await bankTransactionIdForObservation(pool, result.observationId);
          if (bankTransactionId) {
            bankOnlyPurchase = safeBankOnlyPurchaseResult(await accountBankOnlyPurchase(pool, {
              bankTransactionId,
              optIn: bankOnlyPurchaseOptIn,
              now: now(),
            }));
          }
        } catch (error) {
          bankOnlyPurchase = {
            status: 'ERROR',
            reasonCode: typeof error?.code === 'string' && SAFE_CODE.test(error.code) ? error.code : 'BANK_ONLY_WRITE_FAILED',
          };
        }
        responseResult = { ...responseResult, bankOnlyPurchase };
        retryableBankOnlyFailure = bankOnlyPurchase.status === 'ERROR';
        logSafely(logger, bankOnlyPurchase.status === 'ERROR' ? 'error' : 'info', 'bank_only_purchase_after_ingestion', {
          bankTransactionId,
          trigger: 'DUPLICATE_RETRY',
          ...bankOnlyPurchase,
        });
      }
      if (result.status === 'created') return writeJson(response, retryableBankOnlyFailure ? 503 : 201, responseResult);
      if (result.status === 'duplicate') return writeJson(response, retryableBankOnlyFailure ? 503 : 200, responseResult);
      if (result.code === 'SOURCE_EVENT_CONFLICT') return writeJson(response, 409, responseResult);
      return writeJson(response, 400, responseResult);
    } catch (error) {
      logger.error?.('bank_ingestion_request_failed', { errorCode: error.code || 'INTERNAL_ERROR', status: error.status });
      if (!response.headersSent) writeJson(response, 500, { status: 'error', code: 'INTERNAL_ERROR' });
    }
  });
}

export { DEFAULT_BODY_LIMIT };
