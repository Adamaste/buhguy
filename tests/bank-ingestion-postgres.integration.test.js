import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { authenticateBankDevice, createBankDeviceCredential } from '../src/bank-device-auth.js';
import { createBankSource, ingestBankEvent, linkBankSourcePerson } from '../src/bank-ingestion.js';
import { createBankAccountReference, createFinancialAccount, createPaymentInstrument } from '../src/bank-account-resolution.js';
import { bindBankSourceProviderAccount } from '../src/bank-source-provider-binding.js';
import { createProvisionedBankSource, linkProvisionedBankSourcePerson, listProvisionedBankSources, setProvisionedBankSourceEnabled } from '../src/bank-source-provisioning.js';
import { migrate } from '../src/database.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;

async function cleanupRuntimeRole(admin) {
  const role = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='receipt_collector'");
  if (!role.rowCount) return;
  await admin.query('DROP OWNED BY receipt_collector');
  await admin.query('DROP ROLE receipt_collector');
}

integration('bank ingestion is immutable, source-scoped, and deterministic', { concurrency: false }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  try {
    await createBankSource(pool, { sourceKey: 'android-bank-test-a', sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic bank A' });
    await createBankSource(pool, { sourceKey: 'android-bank-test-b', sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic bank B' });
    const event = {
      sourceKey: 'android-bank-test-a', sourceEventId: 'evt-1', observedAt: '2026-09-18T10:00:00Z', eventTime: '2026-09-18T09:59:00Z',
      payload: { amount: '125.50', currency: 'RUB', direction: 'DEBIT', merchant: 'Synthetic shop' },
      ingestionMetadata: { adapter: 'test', schemaVersion: '1' },
    };
    const [exactFirst, exactSecond] = await Promise.all([
      ingestBankEvent(pool, event),
      ingestBankEvent(pool, event),
    ]);
    assert.deepEqual([exactFirst.status, exactSecond.status].sort(), ['created', 'duplicate']);
    const conflictEvent = { ...event, sourceEventId: 'evt-conflict' };
    const [conflictFirst, conflictSecond] = await Promise.all([
      ingestBankEvent(pool, conflictEvent),
      ingestBankEvent(pool, { ...conflictEvent, payload: { ...conflictEvent.payload, amount: '126.00' } }),
    ]);
    assert.deepEqual([conflictFirst.status, conflictSecond.status].sort(), ['created', 'rejected']);
    assert.equal([conflictFirst, conflictSecond].filter((result) => result.code === 'SOURCE_EVENT_CONFLICT').length, 1);
    assert.equal((await ingestBankEvent(pool, event)).status, 'duplicate');
    assert.equal((await ingestBankEvent(pool, { ...event, sourceKey: 'android-bank-test-b' })).status, 'created');
    const yandexPurchase = await ingestBankEvent(pool, {
      ...event,
      sourceEventId: 'evt-yandex-purchase',
      payload: { title: 'Покупка', description: 'Покупка на 42.10 RUB ТЕСТОВЫЙ МАГАЗИН' },
      ingestionMetadata: { adapter: 'android-notification', provider: 'com.yandex.bank', deviceType: 'android', schemaVersion: '1' },
    });
    const yandexIncoming = await ingestBankEvent(pool, {
      ...event,
      sourceEventId: 'evt-yandex-incoming',
      payload: { title: 'Входящий перевод', description: 'Пополнение на 100.00 RUB ТЕСТОВЫЙ ОТПРАВИТЕЛЬ' },
      ingestionMetadata: { adapter: 'android-notification', provider: 'com.yandex.bank', deviceType: 'android', schemaVersion: '1', sourcePackage: 'ru.yandex.taximeter', notificationChannel: 'notification_channel_1' },
    });
    assert.equal(yandexPurchase.status, 'created');
    assert.equal(yandexPurchase.normalization.eventType, 'PURCHASE');
    assert.equal(yandexIncoming.status, 'created');
    assert.equal(yandexIncoming.normalization.eventType, 'INCOMING_TRANSFER');
    const yandexMetadata = (await pool.query(`SELECT ingestion_metadata FROM bank_event_observations WHERE source_event_id='evt-yandex-incoming'`)).rows[0];
    assert.deepEqual(yandexMetadata.ingestion_metadata, {
      adapter: 'android-notification',
      provider: 'com.yandex.bank',
      deviceType: 'android',
      schemaVersion: '1',
      sourcePackage: 'ru.yandex.taximeter',
      notificationChannel: 'notification_channel_1',
    });
    const yandexBefore = (await pool.query(`SELECT id,payload,payload_sha256 FROM bank_event_observations WHERE source_event_id='evt-yandex-purchase'`)).rows[0];
    const yandexReplay = await ingestBankEvent(pool, {
      ...event,
      sourceEventId: 'evt-yandex-purchase',
      payload: { title: 'Покупка', description: 'Покупка на 42.10 RUB ТЕСТОВЫЙ МАГАЗИН' },
      ingestionMetadata: { adapter: 'android-notification', provider: 'com.yandex.bank', deviceType: 'android', schemaVersion: '1' },
    });
    assert.equal(yandexReplay.status, 'duplicate');
    assert.equal(yandexReplay.observationId, Number(yandexBefore.id));
    const yandexConflict = await ingestBankEvent(pool, {
      ...event,
      sourceEventId: 'evt-yandex-purchase',
      payload: { title: 'Покупка', description: 'Покупка на 43.10 RUB ТЕСТОВЫЙ МАГАЗИН' },
      ingestionMetadata: { adapter: 'android-notification', provider: 'com.yandex.bank', deviceType: 'android', schemaVersion: '1' },
    });
    assert.deepEqual(yandexConflict, { status: 'rejected', code: 'SOURCE_EVENT_CONFLICT' });
    const yandexAfter = (await pool.query(`SELECT id,payload,payload_sha256 FROM bank_event_observations WHERE source_event_id='evt-yandex-purchase'`)).rows[0];
    assert.deepEqual(yandexAfter, yandexBefore);
    const sberEvent = {
      ...event,
      sourceEventId: 'evt-sber-incoming',
      payload: { title: 'Перевод по СБП от ТЕСТОВЫЙ ОТПРАВИТЕЛЬ.', description: '+ 123 ₽ — Баланс: 6 789,01 ₽ Плат. счёт •• 0000' },
      ingestionMetadata: { adapter: 'android-notification', provider: 'ru.sberbankmobile', deviceType: 'android', schemaVersion: '1' },
    };
    const sberCreated = await ingestBankEvent(pool, sberEvent);
    assert.equal(sberCreated.status, 'created');
    assert.equal(sberCreated.normalization.eventType, 'INCOMING_TRANSFER');
    assert.equal(sberCreated.normalization.direction, 'CREDIT');
    assert.equal(sberCreated.normalization.amount, '123.00');
    assert.equal(sberCreated.normalization.normalizationVersion, 'sber-bank-normalizer-v7');
    assert.equal(sberCreated.normalization.accountReference, '0000');
    const sberBefore = (await pool.query(`SELECT id,payload,payload_sha256 FROM bank_event_observations WHERE source_event_id='evt-sber-incoming'`)).rows[0];
    const sberReplay = await ingestBankEvent(pool, sberEvent);
    assert.equal(sberReplay.status, 'duplicate');
    assert.equal(sberReplay.observationId, Number(sberBefore.id));
    const sberConflict = await ingestBankEvent(pool, { ...sberEvent, payload: { ...sberEvent.payload, description: '+ 124 ₽ — Баланс: 6 790,01 ₽ Плат. счёт •• 0000' } });
    assert.deepEqual(sberConflict, { status: 'rejected', code: 'SOURCE_EVENT_CONFLICT' });
    const sberAfter = (await pool.query(`SELECT id,payload,payload_sha256 FROM bank_event_observations WHERE source_event_id='evt-sber-incoming'`)).rows[0];
    assert.deepEqual(sberAfter, sberBefore);
    const counts = await pool.query(`SELECT (SELECT count(*) FROM bank_event_observations) AS observations,
      (SELECT count(*) FROM bank_transactions) AS transactions,
      (SELECT count(*) FROM information_schema.columns WHERE table_name='bank_transactions' AND column_name IN ('receipt_id','purchase_id')) AS forbidden_links`);
    assert.equal(Number(counts.rows[0].observations), 6);
    assert.equal(Number(counts.rows[0].transactions), 6);
    assert.equal(Number(counts.rows[0].forbidden_links), 0);
    const row = await pool.query('SELECT amount, currency, direction, event_type, normalization_status FROM bank_transactions ORDER BY id LIMIT 1');
    assert.equal(row.rows[0].amount, '125.50');
    assert.equal(row.rows[0].currency, 'RUB');
    assert.equal(row.rows[0].direction, 'DEBIT');
    assert.equal(row.rows[0].event_type, 'UNKNOWN');
    assert.equal(row.rows[0].normalization_status, 'READY');
    const yandexRows = await pool.query(`SELECT event_type,amount,currency,direction,normalization_status
      FROM bank_transactions WHERE observation_id IN
      (SELECT id FROM bank_event_observations WHERE source_event_id IN ('evt-yandex-purchase','evt-yandex-incoming','evt-sber-incoming'))
      ORDER BY event_type, amount`);
    assert.deepEqual(yandexRows.rows, [
      { event_type: 'INCOMING_TRANSFER', amount: '100.00', currency: 'RUB', direction: 'CREDIT', normalization_status: 'READY' },
      { event_type: 'INCOMING_TRANSFER', amount: '123.00', currency: 'RUB', direction: 'CREDIT', normalization_status: 'READY' },
      { event_type: 'PURCHASE', amount: '42.10', currency: 'RUB', direction: 'DEBIT', normalization_status: 'READY' },
    ]);
  } finally {
    await pool.end();
  }
});

integration('Sber outgoing v7 evidence resolves only the proven account reference', { concurrency: false }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const sourceKey = `sber-outgoing-v5-${process.pid}-${Date.now()}`;
  let accountId;
  try {
    await migrate(pool);
    await createBankSource(pool, { sourceKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic Sber outgoing v5' });
    const person = (await pool.query("INSERT INTO persons(scope_id,person_key,display_name) SELECT id,$1,$2 FROM accounting_scopes WHERE scope_key='default' RETURNING id", [`person-${sourceKey}`, 'Synthetic Sber person'])).rows[0];
    await linkBankSourcePerson(pool, { sourceKey, personId: person.id });
    const account = await createFinancialAccount(pool, { institution: 'Synthetic Sber', provider: 'ru.sberbankmobile', displayName: `Synthetic Sber account ${sourceKey}` });
    accountId = Number(account.id);
    await createBankAccountReference(pool, { financialAccountId: accountId, provider: 'ru.sberbankmobile', referenceKind: 'MASKED_ACCOUNT', referenceValue: '0271' });

    const created = await ingestBankEvent(pool, {
      sourceKey,
      sourceEventId: 'synthetic-sber-outgoing-v5',
      observedAt: '2026-10-01T10:00:00Z',
      eventTime: '2026-10-01T09:59:00Z',
      payload: {
        title: 'ТЕСТОВЫЙ СЕРВИС‑ПЕРЕВОД',
        description: '2 468 ₽ — Баланс: 9 876,54 ₽ Плат. счёт •• 0271',
        text: '2 468 ₽ — Баланс: 9 876,54 ₽ Плат. счёт •• 0271',
      },
      ingestionMetadata: { adapter: 'android-notification', provider: 'ru.sberbankmobile', deviceType: 'android', schemaVersion: '1' },
    });

    assert.equal(created.status, 'created');
    assert.equal(created.normalization.normalizationVersion, 'sber-bank-normalizer-v7');
    assert.equal(created.normalization.normalizationStatus, 'READY');
    assert.equal(created.normalization.evidenceQuality, 'EXACT');
    assert.equal(created.normalization.eventType, 'OUTGOING_TRANSFER');
    assert.equal(created.normalization.direction, 'DEBIT');
    assert.equal(created.normalization.amount, '2468.00');
    assert.equal(created.normalization.currency, 'RUB');
    assert.equal(created.normalization.accountReference, '0271');
    assert.equal(created.normalization.accountReferenceKind, 'MASKED_ACCOUNT');
    assert.equal(created.identityResolution.account.resolutionState, 'EXACT');
    assert.equal(created.identityResolution.account.financialAccountId, accountId);
    assert.equal(created.identityResolution.account.provenance, 'OBSERVED_PROVIDER_REFERENCE');

    const persisted = (await pool.query(`SELECT bt.amount,bt.currency,bt.direction,bt.event_type,bt.normalization_status,
        bt.account_reference,bt.account_reference_kind,r.financial_account_id,r.resolution_state,r.provenance
      FROM bank_transactions bt
      JOIN bank_transaction_account_resolution r ON r.bank_transaction_id=bt.id
      WHERE bt.id=$1`, [created.transactionId])).rows[0];
    assert.deepEqual(persisted, {
      amount: '2468.00', currency: 'RUB', direction: 'DEBIT', event_type: 'OUTGOING_TRANSFER', normalization_status: 'READY',
      account_reference: '0271', account_reference_kind: 'MASKED_ACCOUNT', financial_account_id: String(accountId),
      resolution_state: 'EXACT', provenance: 'OBSERVED_PROVIDER_REFERENCE',
    });
  } finally {
    await pool.query('DELETE FROM bank_transactions WHERE observation_id IN (SELECT id FROM bank_event_observations WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1))', [sourceKey]).catch(() => {});
    await pool.query('DELETE FROM bank_event_observations WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1)', [sourceKey]).catch(() => {});
    await pool.query('DELETE FROM bank_source_person WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1)', [sourceKey]).catch(() => {});
    await pool.query('DELETE FROM bank_sources WHERE source_key=$1', [sourceKey]).catch(() => {});
    if (accountId) {
      await pool.query('DELETE FROM bank_account_references WHERE financial_account_id=$1', [accountId]).catch(() => {});
      await pool.query('DELETE FROM financial_accounts WHERE id=$1', [accountId]).catch(() => {});
    }
    await pool.query('DELETE FROM persons WHERE person_key=$1', [`person-${sourceKey}`]).catch(() => {});
    await pool.end();
  }
});

integration('T-Bank v2 exact top-up persists CREDIT without identity inference', { concurrency: false }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const sourceKey = `tbank-v2-${process.pid}-${Date.now()}`;
  try {
    await migrate(pool);
    await createBankSource(pool, { sourceKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic T-Bank v2' });
    const created = await ingestBankEvent(pool, {
      sourceKey,
      sourceEventId: 'synthetic-tbank-v2',
      observedAt: '2026-10-01T10:00:00Z',
      eventTime: '2026-10-01T09:59:00Z',
      payload: { description: 'Пополнение на 2468 ₽, счет RUB. ТЕСТОВЫЙ ОТПРАВИТЕЛЬ Доступно 9 753,21 ₽' },
      ingestionMetadata: { provider: 'com.idamob.tinkoff.android', adapter: 'android-notification', deviceType: 'android', schemaVersion: '1' },
    });

    assert.equal(created.status, 'created');
    assert.equal(created.normalization.normalizationVersion, 'tbank-bank-normalizer-v2');
    assert.equal(created.normalization.eventType, 'UNKNOWN');
    assert.equal(created.normalization.direction, 'CREDIT');
    assert.equal(created.normalization.normalizationStatus, 'READY');
    assert.equal(created.normalization.evidenceQuality, 'EXACT');
    assert.equal(created.normalization.amount, '2468.00');
    assert.equal(created.normalization.currency, 'RUB');
    assert.equal(created.normalization.accountReference, null);
    assert.equal(created.normalization.accountReferenceKind, null);
    assert.equal(created.identityResolution.account.resolutionState, 'UNKNOWN');
    assert.equal(created.identityResolution.account.financialAccountId, null);

    const persisted = (await pool.query(`SELECT bt.amount,bt.currency,bt.direction,bt.event_type,bt.normalization_status,
        bt.account_reference,bt.account_reference_kind,r.financial_account_id,r.resolution_state
      FROM bank_transactions bt
      JOIN bank_transaction_account_resolution r ON r.bank_transaction_id=bt.id
      WHERE bt.id=$1`, [created.transactionId])).rows[0];
    assert.deepEqual(persisted, {
      amount: '2468.00', currency: 'RUB', direction: 'CREDIT', event_type: 'UNKNOWN', normalization_status: 'READY',
      account_reference: null, account_reference_kind: null, financial_account_id: null, resolution_state: 'UNKNOWN',
    });
  } finally {
    await pool.query('DELETE FROM bank_transactions WHERE observation_id IN (SELECT id FROM bank_event_observations WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1))', [sourceKey]).catch(() => {});
    await pool.query('DELETE FROM bank_event_observations WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1)', [sourceKey]).catch(() => {});
    await pool.query('DELETE FROM bank_sources WHERE source_key=$1', [sourceKey]).catch(() => {});
    await pool.end();
  }
});

integration('Alfa exact F5 READY reference does not infer account identity without a proven reference kind', { concurrency: false }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const sourceKey = `alfa-f5-${process.pid}-${Date.now()}`;
  let accountId;
  try {
    await migrate(pool);
    await createBankSource(pool, { sourceKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic Alfa F5' });
    const person = (await pool.query("INSERT INTO persons(scope_id,person_key,display_name) SELECT id,$1,$2 FROM accounting_scopes WHERE scope_key='default' RETURNING id", [`person-${sourceKey}`, 'Synthetic Alfa person'])).rows[0];
    await linkBankSourcePerson(pool, { sourceKey, personId: person.id });
    const account = await createFinancialAccount(pool, { institution: 'Synthetic Alfa', provider: 'ru.alfabank.mobile.android', displayName: `Synthetic Alfa account ${sourceKey}` });
    accountId = Number(account.id);
    await createBankAccountReference(pool, { financialAccountId: accountId, provider: 'ru.alfabank.mobile.android', referenceKind: 'MASKED_ACCOUNT', referenceValue: '1111' });
    const created = await ingestBankEvent(pool, {
      sourceKey,
      sourceEventId: 'synthetic-alfa-f5',
      observedAt: '2026-10-01T10:00:00Z',
      eventTime: '2026-10-01T09:59:00Z',
      payload: { title: '- 2468 ₽', description: 'СИНТЕТИЧЕСКИЙ перевод счета 0000*1111; Перевод на СИНТЕТИЧЕСКИЙ 2468,00 RUB; Получатель: 2222*3333; 12 карта 34:56' },
      ingestionMetadata: { adapter: 'android-notification', provider: 'ru.alfabank.mobile.android', deviceType: 'android', schemaVersion: '1' },
    });
    assert.equal(created.normalization.accountReference, '1111');
    assert.equal(created.normalization.accountReferenceKind, null);
    assert.equal(created.normalization.normalizationVersion, 'alfa-bank-normalizer-v4');
    assert.equal(created.normalization.normalizationStatus, 'READY');
    assert.equal(created.normalization.evidenceQuality, 'EXACT');
    assert.equal(created.normalization.eventType, 'OUTGOING_TRANSFER');
    assert.equal(created.normalization.direction, 'DEBIT');
    assert.equal(created.identityResolution.account.resolutionState, 'UNKNOWN');
    assert.equal(created.identityResolution.account.financialAccountId, null);
  } finally {
    await pool.query('DELETE FROM bank_transactions WHERE observation_id IN (SELECT id FROM bank_event_observations WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1))', [sourceKey]).catch(() => {});
    await pool.query('DELETE FROM bank_event_observations WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1)', [sourceKey]).catch(() => {});
    await pool.query('DELETE FROM bank_source_person WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1)', [sourceKey]).catch(() => {});
    await pool.query('DELETE FROM bank_sources WHERE source_key=$1', [sourceKey]).catch(() => {});
    if (accountId) await pool.query('DELETE FROM bank_account_references WHERE financial_account_id=$1', [accountId]).catch(() => {});
    if (accountId) await pool.query('DELETE FROM financial_accounts WHERE id=$1', [accountId]).catch(() => {});
    await pool.query('DELETE FROM persons WHERE person_key=$1', [`person-${sourceKey}`]).catch(() => {});
    await pool.end();
  }
});

integration('bank ingestion works under the restricted runtime role without extra privileges', { concurrency: false }, async () => {
  const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const password = crypto.randomBytes(24).toString('base64url');
  const sourceKey = `runtime-role-${process.pid}-${Date.now()}`;
  let runtime;
  try {
    await cleanupRuntimeRole(admin);
    await migrate(admin);
    await admin.query(`CREATE ROLE receipt_collector LOGIN PASSWORD '${password.replaceAll("'", "''")}'`);
    await admin.query(readFileSync('db/migrations/020_runtime_payment_instrument_account_lookup.sql', 'utf8'));
    await admin.query(readFileSync('scripts/apply-bank-ingestion-grants.sql', 'utf8'));
    await createBankSource(admin, { sourceKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Runtime role synthetic' });
    const person = (await admin.query("INSERT INTO persons(scope_id,person_key,display_name) SELECT id,$1,$2 FROM accounting_scopes WHERE scope_key='default' RETURNING id", [`runtime-person-${sourceKey}`, 'Runtime synthetic person'])).rows[0];
    await linkBankSourcePerson(admin, { sourceKey, personId: person.id });
    const account = await createFinancialAccount(admin, { institution: 'Runtime synthetic bank', provider: 'runtime.provider', displayName: 'Runtime synthetic account' });
    await bindBankSourceProviderAccount(admin, { sourceKey, provider: 'runtime.provider', financialAccountId: account.id, reason: 'Runtime synthetic explicit source/provider binding' });
    await createBankAccountReference(admin, { financialAccountId: account.id, provider: 'runtime.provider', referenceKind: 'MASKED_ACCOUNT', referenceValue: '****0271' });
    const card = await createPaymentInstrument(admin, { scopeKey: 'default', instrumentType: 'CARD', provider: 'runtime.provider', displayName: 'Runtime synthetic card' });
    await createBankAccountReference(admin, { paymentInstrumentId: card.id, provider: 'runtime.provider', referenceKind: 'MASKED_CARD', referenceValue: '****1913' });
    const credential = await createBankDeviceCredential(admin, { sourceKey, displayName: 'Runtime role synthetic credential' });
    const runtimeUrl = new URL(process.env.TEST_DATABASE_URL);
    runtimeUrl.username = 'receipt_collector';
    runtimeUrl.password = password;
    runtime = new pg.Pool({ connectionString: runtimeUrl.toString() });

    assert.equal((await authenticateBankDevice(runtime, credential.token)).ok, true);
    const event = {
      sourceKey, sourceEventId: 'runtime-exact-event', observedAt: '2026-09-18T10:00:00Z', eventTime: '2026-09-18T09:59:00Z',
      payload: { amount: '125.50', currency: 'RUB', direction: 'DEBIT', merchant: 'Runtime role shop' },
      ingestionMetadata: { adapter: 'test', schemaVersion: '1' },
    };
    const [first, duplicate] = await Promise.all([ingestBankEvent(runtime, event), ingestBankEvent(runtime, event)]);
    assert.deepEqual([first.status, duplicate.status].sort(), ['created', 'duplicate']);
    const accountEvent = await ingestBankEvent(runtime, {
      ...event, sourceEventId: 'runtime-account-event',
      payload: { ...event.payload, accountReference: '****0271', accountReferenceKind: 'MASKED_ACCOUNT' },
      ingestionMetadata: { adapter: 'android-notification', provider: 'runtime.provider', deviceType: 'android', schemaVersion: '1' },
    });
    assert.equal(accountEvent.identityResolution.account.resolutionState, 'EXACT');
    assert.equal(accountEvent.identityResolution.account.financialAccountId, Number(account.id));
    const bindingEvent = await ingestBankEvent(runtime, {
      ...event, sourceEventId: 'runtime-binding-event',
      payload: (() => { const { accountReference, accountReferenceKind, ...payload } = event.payload; return payload; })(),
      ingestionMetadata: { ...event.ingestionMetadata, provider: 'runtime.provider' },
    });
    assert.equal(bindingEvent.identityResolution.account.resolutionState, 'MANUAL');
    assert.equal(bindingEvent.identityResolution.account.financialAccountId, Number(account.id));
    assert.equal(bindingEvent.identityResolution.account.provenance, 'USER_CONFIRMED_SOURCE_PROVIDER_ACCOUNT');
    const cardEvent = await ingestBankEvent(runtime, {
      ...event, sourceEventId: 'runtime-card-event',
      payload: { ...event.payload, accountReference: '****1913', accountReferenceKind: 'MASKED_CARD' },
      ingestionMetadata: { adapter: 'android-notification', provider: 'runtime.provider', deviceType: 'android', schemaVersion: '1' },
    });
    assert.equal(cardEvent.identityResolution.paymentInstrument.resolutionState, 'EXACT');
    assert.equal(cardEvent.identityResolution.paymentInstrument.paymentInstrumentId, Number(card.id));
    assert.equal(cardEvent.identityResolution.account.resolutionState, 'MANUAL');
    assert.equal(cardEvent.identityResolution.account.financialAccountId, Number(account.id));
    assert.equal(cardEvent.identityResolution.account.provenance, 'USER_CONFIRMED_SOURCE_PROVIDER_ACCOUNT');
    const insufficientPrivilege = (error) => error.code === '42501';
    await assert.rejects(() => createFinancialAccount(runtime, { institution: 'Forbidden', displayName: 'Forbidden account' }), insufficientPrivilege);
    await assert.rejects(() => createPaymentInstrument(runtime, { scopeKey: 'default', instrumentType: 'CARD', displayName: 'Forbidden card' }), insufficientPrivilege);
    await assert.rejects(() => createBankAccountReference(runtime, { financialAccountId: account.id, provider: 'runtime.provider', referenceKind: 'MASKED_ACCOUNT', referenceValue: '****9999' }), insufficientPrivilege);
    const conflict = await ingestBankEvent(runtime, { ...event, payload: { ...event.payload, amount: '126.00' } });
    assert.deepEqual(conflict, { status: 'rejected', code: 'SOURCE_EVENT_CONFLICT' });

    const privilegeRows = (await admin.query(`SELECT
      has_schema_privilege('receipt_collector','public','CREATE') AS schema_create,
      has_table_privilege('receipt_collector','public.bank_device_credentials','UPDATE') AS credential_table_update,
      has_column_privilege('receipt_collector','public.bank_device_credentials','last_used_at','UPDATE') AS credential_last_used_update,
      has_table_privilege('receipt_collector','public.bank_transactions','SELECT') AS transactions_table_select,
      has_column_privilege('receipt_collector','public.bank_transactions','event_type','SELECT') AS transactions_event_type_select,
      has_column_privilege('receipt_collector','public.bank_transactions','direction','SELECT') AS transactions_direction_select,
      has_column_privilege('receipt_collector','public.bank_transactions','normalization_status','SELECT') AS transactions_normalization_select,
      has_column_privilege('receipt_collector','public.bank_transactions','evidence_quality','SELECT') AS transactions_quality_select,
      has_column_privilege('receipt_collector','public.bank_transactions','amount','SELECT') AS transactions_amount_select,
      has_column_privilege('receipt_collector','public.bank_transactions','currency','SELECT') AS transactions_currency_select,
      has_column_privilege('receipt_collector','public.bank_transactions','occurred_at','SELECT') AS transactions_occurred_at_select,
      has_column_privilege('receipt_collector','public.bank_transactions','merchant','SELECT') AS transactions_merchant_select,
      has_column_privilege('receipt_collector','public.bank_transaction_account_resolution','bank_transaction_id','SELECT') AS resolution_transaction_select,
      has_column_privilege('receipt_collector','public.bank_transaction_account_resolution','financial_account_id','SELECT') AS resolution_account_select,
      has_column_privilege('receipt_collector','public.bank_transaction_account_resolution','resolution_state','SELECT') AS resolution_state_select,
      has_column_privilege('receipt_collector','public.bank_transaction_account_resolution','provenance','SELECT') AS resolution_provenance_select,
      has_column_privilege('receipt_collector','public.bank_source_provider_account_bindings','provenance','SELECT') AS binding_provenance_select,
      has_column_privilege('receipt_collector','public.financial_accounts','currency','SELECT') AS account_currency_select,
      has_column_privilege('receipt_collector','public.bank_receipt_matches','id','SELECT') AS match_id_select,
      has_column_privilege('receipt_collector','public.bank_receipt_matches','scope_id','SELECT') AS match_scope_select,
      has_column_privilege('receipt_collector','public.bank_receipt_matches','bank_transaction_id','SELECT') AS match_transaction_select,
      has_column_privilege('receipt_collector','public.bank_receipt_matches','receipt_id','SELECT') AS match_receipt_select,
      has_column_privilege('receipt_collector','public.bank_receipt_matches','match_key','SELECT') AS match_key_select,
      has_table_privilege('receipt_collector','public.bank_receipt_matches','SELECT') AS matches_table_select,
      has_table_privilege('receipt_collector','public.bank_receipt_matches','INSERT') AS matches_table_insert,
      has_table_privilege('receipt_collector','public.bank_receipt_matches','UPDATE') AS matches_table_update,
      has_table_privilege('receipt_collector','public.bank_transaction_account_resolution','SELECT') AS resolution_table_select,
      has_table_privilege('receipt_collector','public.bank_transaction_account_resolution','UPDATE') AS resolution_table_update,
      has_table_privilege('receipt_collector','public.bank_event_observations','UPDATE') AS observations_update,
      has_table_privilege('receipt_collector','public.bank_event_observations','DELETE') AS observations_delete,
      has_table_privilege('receipt_collector','public.bank_transactions','DELETE') AS transactions_delete,
      has_table_privilege('receipt_collector','public.bank_sources','REFERENCES') AS sources_references,
      has_table_privilege('receipt_collector','public.bank_event_observations','REFERENCES') AS observations_references`)).rows[0];
    assert.equal(privilegeRows.schema_create, false);
    assert.equal(privilegeRows.credential_table_update, false);
    assert.equal(privilegeRows.credential_last_used_update, true);
    assert.equal(privilegeRows.transactions_table_select, false);
    assert.equal(privilegeRows.transactions_event_type_select, true);
    assert.equal(privilegeRows.transactions_direction_select, true);
    assert.equal(privilegeRows.transactions_normalization_select, true);
    assert.equal(privilegeRows.transactions_quality_select, true);
    assert.equal(privilegeRows.transactions_amount_select, true);
    assert.equal(privilegeRows.transactions_currency_select, true);
    assert.equal(privilegeRows.transactions_occurred_at_select, true);
    assert.equal(privilegeRows.transactions_merchant_select, true);
    assert.equal(privilegeRows.resolution_transaction_select, true);
    assert.equal(privilegeRows.resolution_account_select, true);
    assert.equal(privilegeRows.resolution_state_select, true);
    assert.equal(privilegeRows.resolution_provenance_select, true);
    assert.equal(privilegeRows.binding_provenance_select, true);
    assert.equal(privilegeRows.account_currency_select, true);
    assert.equal(privilegeRows.match_id_select, true);
    assert.equal(privilegeRows.match_scope_select, true);
    assert.equal(privilegeRows.match_transaction_select, true);
    assert.equal(privilegeRows.match_receipt_select, true);
    assert.equal(privilegeRows.match_key_select, true);
    assert.equal(privilegeRows.matches_table_select, false);
    assert.equal(privilegeRows.matches_table_insert, false);
    assert.equal(privilegeRows.matches_table_update, false);
    assert.equal(privilegeRows.resolution_table_select, false);
    assert.equal(privilegeRows.resolution_table_update, false);
    assert.equal(privilegeRows.observations_update, false);
    assert.equal(privilegeRows.observations_delete, false);
    assert.equal(privilegeRows.transactions_delete, false);
    assert.equal(privilegeRows.sources_references, false);
    assert.equal(privilegeRows.observations_references, false);
    const bindingPrivileges = (await admin.query("SELECT has_column_privilege('receipt_collector','public.bank_source_provider_account_bindings','bank_source_id','SELECT') AS source_select, has_column_privilege('receipt_collector','public.bank_source_provider_account_bindings','provider','SELECT') AS provider_select, has_column_privilege('receipt_collector','public.bank_source_provider_account_bindings','financial_account_id','SELECT') AS account_select, has_column_privilege('receipt_collector','public.bank_source_provider_account_bindings','active','SELECT') AS active_select, has_table_privilege('receipt_collector','public.bank_source_provider_account_bindings','INSERT') AS binding_insert, has_table_privilege('receipt_collector','public.bank_source_provider_account_bindings','UPDATE') AS binding_update, has_table_privilege('receipt_collector','public.bank_source_provider_account_bindings','DELETE') AS binding_delete")).rows[0];
    assert.deepEqual(bindingPrivileges, {
      source_select: true,
      provider_select: true,
      account_select: true,
      active_select: true,
      binding_insert: false,
      binding_update: false,
      binding_delete: false
    });
    const instrumentPrivileges = (await admin.query("SELECT has_column_privilege('receipt_collector','public.payment_instruments','id','SELECT') AS id_select, has_column_privilege('receipt_collector','public.payment_instruments','scope_id','SELECT') AS scope_select, has_column_privilege('receipt_collector','public.payment_instruments','financial_account_id','SELECT') AS account_select, has_column_privilege('receipt_collector','public.payment_instruments','display_name','SELECT') AS display_name_select, has_table_privilege('receipt_collector','public.payment_instruments','SELECT') AS table_select")).rows[0];
    assert.deepEqual(instrumentPrivileges, {
      id_select: true,
      scope_select: true,
      account_select: true,
      display_name_select: false,
      table_select: false,
    });
  } finally {
    if (runtime) await runtime.end();
    await admin.query('DELETE FROM bank_device_credentials WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1)', [sourceKey]).catch(() => {});
    await admin.query('DELETE FROM bank_transactions WHERE observation_id IN (SELECT id FROM bank_event_observations WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1))', [sourceKey]).catch(() => {});
    await admin.query('DELETE FROM bank_event_observations WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1)', [sourceKey]).catch(() => {});
    await admin.query('DELETE FROM bank_source_person WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1)', [sourceKey]).catch(() => {});
    await admin.query('DELETE FROM bank_sources WHERE source_key=$1', [sourceKey]).catch(() => {});
    await admin.query('DELETE FROM bank_account_references WHERE financial_account_id IN (SELECT id FROM financial_accounts WHERE display_name=$1) OR payment_instrument_id IN (SELECT id FROM payment_instruments WHERE display_name=$2)', ['Runtime synthetic account', 'Runtime synthetic card']).catch(() => {});
    await admin.query('DELETE FROM payment_instruments WHERE display_name=$1', ['Runtime synthetic card']).catch(() => {});
    await admin.query('DELETE FROM financial_accounts WHERE display_name=$1', ['Runtime synthetic account']).catch(() => {});
    await admin.query('DELETE FROM persons WHERE person_key=$1', [`runtime-person-${sourceKey}`]).catch(() => {});
    await cleanupRuntimeRole(admin);
    assert.equal((await admin.query("SELECT 1 FROM pg_roles WHERE rolname='receipt_collector'")).rowCount, 0);
    await admin.end();
  }
});

integration('bank source provisioning is DML-only, non-upserting, safe, and idempotent', { concurrency: false }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const sourceKey = `provisioning-${process.pid}-${Date.now()}`;
  try {
    await migrate(pool);
    const person = (await pool.query(`INSERT INTO persons(scope_id,person_key,display_name)
      SELECT id,$1,$2 FROM accounting_scopes WHERE scope_key='default' RETURNING person_key`, [`person-${sourceKey}`, 'Synthetic person'])).rows[0];
    const created = await createProvisionedBankSource(pool, { sourceKey, displayName: 'Synthetic phone' });
    assert.equal(created.source_type, 'ANDROID_NOTIFICATION');
    await assert.rejects(() => createProvisionedBankSource(pool, { sourceKey, displayName: 'Changed name', sourceType: 'BANK_API' }), (error) => error.code === 'SOURCE_ALREADY_EXISTS');
    const unchanged = (await pool.query('SELECT source_type,display_name,enabled FROM bank_sources WHERE source_key=$1', [sourceKey])).rows[0];
    assert.deepEqual(unchanged, { source_type: 'ANDROID_NOTIFICATION', display_name: 'Synthetic phone', enabled: true });
    await linkProvisionedBankSourcePerson(pool, { sourceKey, personKey: person.person_key });
    await linkProvisionedBankSourcePerson(pool, { sourceKey, personKey: person.person_key });
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM bank_source_person sp JOIN bank_sources s ON s.id=sp.bank_source_id WHERE s.source_key=$1`, [sourceKey])).rows[0].count, 1);
    await setProvisionedBankSourceEnabled(pool, { sourceKey, enabled: false });
    assert.equal((await listProvisionedBankSources(pool)).find((source) => source.source_key === sourceKey).enabled, false);
    await pool.query('DELETE FROM bank_source_person WHERE bank_source_id=(SELECT id FROM bank_sources WHERE source_key=$1)', [sourceKey]);
    await pool.query('DELETE FROM bank_sources WHERE source_key=$1', [sourceKey]);
    await pool.query('DELETE FROM persons WHERE person_key=$1', [person.person_key]);
  } finally { await pool.end(); }
});

import { createBankIngestionServer } from '../src/bank-ingestion-http.js';

integration('clean start rejects retries before observation and accepts one new event per source', async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const sourceKey = 'restart-' + crypto.randomUUID();
  const eventStartAt = '2026-12-20T12:00:00.000Z';
  const server = createBankIngestionServer({ pool, eventStartAt, now: () => new Date('2026-12-21T00:00:00Z') });
  try {
    await createBankSource(pool, { sourceKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Clean fixture' });
    const cred = await createBankDeviceCredential(pool, { sourceKey, displayName: 'Synthetic' });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const send = async (eventTime, sourceEventId) => {
      const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/bank/events', {
        method: 'POST', headers: { authorization: 'Bearer ' + cred.token, 'content-type': 'application/json' },
        body: JSON.stringify({ sourceKey, sourceEventId, observedAt: eventStartAt, eventTime,
          payload: { amount: '10.00', currency: 'RUB', direction: 'DEBIT' } }),
      });
      return [r.status, (await r.json()).status];
    };
    const counts = async () => (await pool.query('SELECT o.id,t.id FROM bank_event_observations o JOIN bank_sources s ON s.id=o.bank_source_id LEFT JOIN bank_transactions t ON t.observation_id=o.id WHERE s.source_key=$1', [sourceKey])).rowCount;
    for (const time of [null, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z']) assert.deepEqual(await send(time, 'old'), [422,'rejected']);
    assert.equal(await counts(), 0);
    assert.equal((await send(eventStartAt, 'new'))[1], 'created');
    assert.equal((await send(eventStartAt, 'new'))[1], 'duplicate');
    assert.equal(await counts(), 1);
  } finally { server.close(); await pool.end(); }
});
