import crypto from 'node:crypto';
import { canonicalBankJson, validateBankEventInput } from './bank-ingestion.js';

const FIELDS = new Set(['sourceKey', 'sourceEventId', 'observedAt', 'eventTime', 'payload', 'ingestionMetadata']);
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// Times are deliberately retained as received, including missing/ambiguous times.
// Validation uses synthetic times only to validate the existing payload and metadata contract.
export function prepareQuarantineEvent(body, auth) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !FIELDS.has(k))) throw new Error('invalid event');
  if (!auth?.ok || !Number.isSafeInteger(auth.bankSourceId) || auth.bankSourceId < 1 || body.sourceKey !== auth.sourceKey) throw new Error('source mismatch');
  for (const k of ['observedAt', 'eventTime']) {
    if (body[k] != null && (typeof body[k] !== 'string' || body[k].length > 128)) throw new Error('invalid time');
  }
  if (typeof body.sourceEventId !== 'string' || !body.sourceEventId.trim() || body.sourceEventId.length > 512) throw new Error('missing event id');
  validateBankEventInput({ ...body, observedAt: '2000-01-01T00:00:00.000Z', eventTime: null });
  const json = canonicalBankJson(body);
  if (Buffer.byteLength(json, 'utf8') > 32768) throw new Error('event too large');
  return { sourceId: auth.bankSourceId, key: sha(`event:${body.sourceEventId}`), digest: sha(json), json };
}

// A 2xx may only be returned after COMMIT has acknowledged durable local WAL.
// A failed/ambiguous COMMIT is a retry; unique key + digest makes retry safe.
export async function persistQuarantineEvent(pool, event) {
  const client = await pool.connect();
  let committed = false;
  let releaseError;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    const inserted = await client.query(`INSERT INTO buhguy_quarantine.inbox
      (bank_source_id,event_key,event_sha256,event) VALUES($1,$2,$3,$4::jsonb)
      ON CONFLICT (bank_source_id,event_key,event_sha256) DO NOTHING RETURNING id`,
    [event.sourceId, event.key, event.digest, event.json]);
    let status = 'created';
    if (!inserted.rowCount) {
      const prior = await client.query('SELECT event_sha256 FROM buhguy_quarantine.inbox WHERE bank_source_id=$1 AND event_key=$2 AND event_sha256=$3', [event.sourceId, event.key, event.digest]);
      if (prior.rowCount !== 1 || prior.rows[0].event_sha256.trim() !== event.digest) throw new Error('event identity conflict');
      status = 'duplicate';
    }
    await client.query('COMMIT');
    committed = true;
    return { status };
  } catch (error) {
    releaseError = error;
    if (!committed) { try { await client.query('ROLLBACK'); } catch { /* connection may be lost */ } }
    throw error;
  } finally { client.release(releaseError); }
}
