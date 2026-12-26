import { ingestBankEvent, normalizeBankEvent, validateBankEventInput } from './bank-ingestion.js';
import { prepareQuarantineEvent } from './bank-quarantine.js';
import { writeBankOnlyPurchase } from './bank-only-purchase.js';

const validId = id => Number.isSafeInteger(Number(id)) && Number(id) > 0;

export async function pendingQuarantineCount(pool) {
  const result = await pool.query('SELECT count(*)::int AS n FROM buhguy_quarantine.inbox WHERE posted_at IS NULL');
  return result.rows[0].n;
}

export async function listPendingQuarantine(pool, afterId = 0) {
  if (!Number.isSafeInteger(Number(afterId)) || Number(afterId) < 0) throw new Error('INVALID_CURSOR');
  const result = await pool.query(`SELECT i.id,i.received_at,EXISTS (
      SELECT 1 FROM public.bank_event_observations o WHERE o.bank_source_id=i.bank_source_id
      AND o.source_event_id=i.event->>'sourceEventId' AND o.payload=i.event->'payload') AS partially_ingested
    FROM buhguy_quarantine.inbox i WHERE i.posted_at IS NULL AND i.id>$1 ORDER BY i.id LIMIT 100`, [afterId]);
  return result.rows.map(row => ({ id: Number(row.id), receivedAt: row.received_at, partiallyIngested: row.partially_ingested }));
}

export async function inspectQuarantine(pool, id) {
  if (!validId(id)) throw new Error('INVALID_ID');
  const r = await pool.query(`SELECT i.id,i.bank_source_id,i.event,i.event_sha256,i.posted_at,s.source_key
    FROM buhguy_quarantine.inbox i JOIN public.bank_sources s ON s.id=i.bank_source_id WHERE i.id=$1`, [id]);
  if (r.rowCount !== 1) throw new Error('NOT_FOUND');
  const row = r.rows[0]; const event = row.event;
  const prepared = prepareQuarantineEvent(event, { ok: true, sourceKey: row.source_key, bankSourceId: Number(row.bank_source_id) });
  if (prepared.digest !== row.event_sha256.trim()) throw new Error('INBOX_INTEGRITY_FAILURE');
  let normalized;
  try { normalized = normalizeBankEvent(event); } catch { normalized = { eventType: 'UNKNOWN', direction: 'UNKNOWN', normalizationStatus: 'INVALID_TIME' }; }
  const matches = await pool.query(`SELECT
    (SELECT count(*)::int FROM buhguy_quarantine.inbox other WHERE other.bank_source_id=$1 AND other.id<>$2 AND (other.event_key=$5 OR other.event->'payload'=$3::jsonb)) AS inbox,
    (SELECT count(*)::int FROM public.bank_event_observations o WHERE o.bank_source_id=$1 AND
      ((o.payload=$3::jsonb AND o.source_event_id IS DISTINCT FROM $4) OR
       (o.source_event_id=$4 AND o.payload<>$3::jsonb))) AS history,
    (SELECT count(*)::int FROM public.bank_event_observations o WHERE o.bank_source_id=$1 AND o.source_event_id=$4 AND o.payload=$3::jsonb) AS same_event`,
  [row.bank_source_id, row.id, JSON.stringify(event.payload), event.sourceEventId, prepared.key]);
  let nearby = 0;
  if (normalized.amount && normalized.currency && normalized.occurredAt) {
    const same = await pool.query(`SELECT count(*)::int AS n FROM public.bank_transactions t
      JOIN public.bank_event_observations o ON o.id=t.observation_id WHERE o.bank_source_id=$1
      AND o.source_event_id IS DISTINCT FROM $2 AND t.amount=$3 AND t.currency=$4
      AND t.occurred_at BETWEEN $5::timestamptz - interval '24 hours' AND $5::timestamptz + interval '24 hours'`,
    [row.bank_source_id, event.sourceEventId, normalized.amount, normalized.currency, normalized.occurredAt]);
    nearby = same.rows[0].n;
  }
  return { id: Number(row.id), digest: prepared.digest, sourceId: Number(row.bank_source_id), event,
    alreadyPosted: row.posted_at !== null, partiallyIngested: row.posted_at === null && matches.rows[0].same_event > 0,
    normalized, probable: { inbox: matches.rows[0].inbox, history: matches.rows[0].history, nearby } };
}

// Only an explicit single-ID confirmation can call this function. Existing
// ingestion and ledger writers retain their own transactional/idempotent checks.
// A crash can leave an observation without a ledger or marker: retry is safe for
// that same ID, and all other IDs with probable matches remain blocked.
export async function confirmQuarantinePurchase(pool, { id, digest, scopeKey, startAt, alfaStartAt = null, guard }) {
  if (!validId(id) || !/^[a-f0-9]{64}$/.test(digest ?? '') || !/^[a-zA-Z0-9._-]{1,128}$/.test(scopeKey ?? '') ||
      !Number.isFinite(Date.parse(startAt)) || new Date(startAt).toISOString() !== startAt || typeof guard !== 'function') throw new Error('CONFIRMATION_INVALID');
  const first = await inspectQuarantine(pool, id);
  if (first.digest !== digest) throw new Error('CONFIRMATION_MISMATCH');
  const lock = await pool.connect();
  let locked = false;
  try {
    const acquired = await lock.query("SELECT pg_try_advisory_lock(hashtextextended('buhguy-quarantine-source:' || $1::text,0)) AS ok", [first.sourceId]);
    if (!acquired.rows[0].ok) throw new Error('REVIEW_BUSY');
    locked = true;
    const item = await inspectQuarantine(pool, id);
    if (item.digest !== digest) throw new Error('CONFIRMATION_MISMATCH');
    if (item.alreadyPosted) return { status: 'ALREADY_POSTED' };
    if (item.probable.inbox || item.probable.history || item.probable.nearby) return { status: 'BLOCKED', reasonCode: 'POSSIBLE_DUPLICATE' };
    try { validateBankEventInput(item.event); } catch { return { status: 'BLOCKED', reasonCode: 'UNTRUSTED_EVENT' }; }
    if (item.normalized.eventType !== 'PURCHASE' || item.normalized.direction !== 'DEBIT') return { status: 'BLOCKED', reasonCode: 'NOT_A_PROVEN_PURCHASE' };
    await guard();
    const saved = await ingestBankEvent(pool, item.event);
    if (!['created', 'duplicate'].includes(saved.status)) return { status: 'BLOCKED', reasonCode: 'INGEST_REJECTED' };
    let txId = saved.transactionId;
    if (!txId) {
      const tx = await pool.query('SELECT id FROM public.bank_transactions WHERE observation_id=$1', [saved.observationId]);
      if (tx.rowCount !== 1) throw new Error('TRANSACTION_NOT_FOUND');
      txId = Number(tx.rows[0].id);
    }
    await guard();
    const outcome = await writeBankOnlyPurchase(pool, { bankTransactionId: txId, optIn: { enabled: true, scopeKey, startAt, alfaStartAt } });
    if (!['PERSISTED', 'REUSED'].includes(outcome.status)) return { status: 'BLOCKED', reasonCode: outcome.reasonCode };
    const marked = await pool.query(`UPDATE buhguy_quarantine.inbox SET posted_at=clock_timestamp(),posted_bank_transaction_id=$1
      WHERE id=$2 AND event_sha256=$3 AND posted_at IS NULL RETURNING id`, [txId, id, digest]);
    if (marked.rowCount !== 1) throw new Error('MARK_FAILED_RETRY_SAME_ID');
    return { status: outcome.status, bankTransactionId: Number(txId) };
  } finally {
    let releaseError;
    if (locked) { try { await lock.query("SELECT pg_advisory_unlock(hashtextextended('buhguy-quarantine-source:' || $1::text,0))", [first.sourceId]); } catch (error) { releaseError = error; } }
    lock.release(releaseError);
  }
}
