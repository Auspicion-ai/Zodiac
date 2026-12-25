import test from 'node:test';
import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import {
  CANARY_CAPABILITY_PREFIX,
  CANARY_KEY_MATERIAL_PREFIX,
  CANARY_PROOF,
  CANARY_RAW_PATH,
  CANARY_SESSION,
  OPERATOR_SESSION,
  OWNER_PROOF,
  allCanaries,
  assertLog,
  assertNoCanaries,
  assertOutcomeRefusal,
  asRestoreId,
  createHarness,
  makeAuthority,
  makeCtx,
  makeExportSnapshot,
  writeInput,
} from './fixtures.ts';
import { buildLogRecord } from '../../src/backup/logging/redacted-events.ts';

test('BKP-UT-35/43 secret redaction canaries across success, deferral, refusal and restore', async () => {
  const h = createHarness();
  h.keyCustody.validProof = CANARY_PROOF;
  h.identity.systemRestoreHandler = (input) => ({
    ok: true,
    value: {
      restoreAuthorityId: 'restore-auth-r-1',
      restoreId: input.restoreId,
      affectedWikiIds: [...input.affectedWikiIds],
      authorityKind: 'system_operator',
      issuedAt: h.clock.now(),
      expiresAt: new Date(Date.parse(h.clock.now()) + 3600000).toISOString(),
      state: 'active',
    },
  });
  const secretProof = { method: 'totp' as const, proof: CANARY_PROOF };
  const sensitiveExport = makeExportSnapshot({
    items: [
      {
        kind: 'document',
        itemId: 'doc-secret',
        revision: 'rev-1',
        payload: { body: 'SENTINEL_DOC_BODY', token: 'SENTINEL_PAYLOAD_TOKEN' },
      },
    ],
  });
  h.exportPort.setSnapshot(sensitiveExport);
  const write = await h.service.writeSnapshot(
    writeInput({ secondFactor: secretProof, posture: 'additive' }) as never,
  );
  assert.equal(write.ok, true);
  if (!write.ok || write.value.status !== 'written') return;
  const snapshotId = write.value.snapshot.snapshotId;
  const verify = await h.service.verifySnapshot({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    secondFactor: secretProof,
  } as never);
  assert.equal(verify.ok, true);
  // Deferral path (before restore quarantine).
  h.exportPort.setDeferred(250);
  const deferred = await h.service.writeSnapshot(
    writeInput({ secondFactor: secretProof, posture: 'additive' }) as never,
  );
  assert.equal(deferred.ok, true);
  if (deferred.ok) assert.equal(deferred.value.status, 'deferred');
  const restore = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: CANARY_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: secretProof,
  } as never);
  assert.equal(restore.ok, true);
  // Refusal with secret-bearing malformed extra/request-body-like fields.
  const refused = await h.service.writeSnapshot(
    writeInput({
      secondFactor: secretProof,
      extra: { requestBody: 'SENTINEL_REQUEST_BODY', rawLocator: CANARY_RAW_PATH },
    }) as never,
  );
  assertOutcomeRefusal(refused, { refusal: 'validation_error', field: 'input' });
  // Refusal with secret raw repositoryId value.
  const rawLocatorRefused = await h.service.writeSnapshot(
    writeInput({ repositoryId: CANARY_RAW_PATH as never, secondFactor: secretProof }) as never,
  );
  assertOutcomeRefusal(rawLocatorRefused, { refusal: 'validation_error', field: 'repositoryId' });

  const canaries = [
    ...allCanaries(),
    CANARY_PROOF,
    CANARY_SESSION,
    'SENTINEL_DOC_BODY',
    'SENTINEL_PAYLOAD_TOKEN',
    'SENTINEL_REQUEST_BODY',
    CANARY_RAW_PATH,
    '/var/private',
  ];
  assert.ok(h.keyCustody.capabilityIds.every((id) => id.startsWith(CANARY_CAPABILITY_PREFIX) || id.startsWith('cap-')));
  for (const outcome of [write, verify, restore, deferred, refused, rawLocatorRefused]) {
    assertNoCanaries(JSON.stringify(outcome), canaries);
  }
  assertNoCanaries(h.backdrop.serializedMetadata('repo-1'), canaries);
  const maxBytes = getLimitNumber('log_detail_bytes_max');
  assert.ok(h.logs.entries.length >= 6);
  for (const log of h.logs.entries) {
    assert.equal(log.subsystem, 'backup');
    assert.equal(typeof log.level, 'string');
    assert.equal(typeof log.event, 'string');
    assert.equal(typeof log.operation, 'string');
    assert.equal(typeof log.requestId, 'string');
    assert.equal(typeof log.correlationId, 'string');
    const serialized = JSON.stringify(log);
    assertNoCanaries(serialized, canaries);
    assert.ok(!serialized.includes('stack'));
    assert.ok(Buffer.byteLength(JSON.stringify(log.detail), 'utf8') <= maxBytes);
  }
  // Specific event shapes: success info, deferral warn, refusals warn.
  assertLog(h.logs, 0, { level: 'info', event: 'backup.snapshot.written', operation: 'writeSnapshot' });
  assertLog(h.logs, 1, { level: 'info', event: 'backup.snapshot.verified', operation: 'verifySnapshot' });
  assertLog(h.logs, 2, {
    level: 'warn',
    event: 'backup.snapshot.deferred',
    operation: 'writeSnapshot',
    refusal: 'upstream_unavailable',
  });
  assertLog(h.logs, 3, { level: 'info', event: 'backup.restore.completed', operation: 'restoreStore' });
  assertLog(h.logs, 4, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'validation_error',
    field: 'input',
  });
  assertLog(h.logs, 5, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'validation_error',
    field: 'repositoryId',
  });
});

test('BKP-UT-35 log detail is bounded by log_detail_bytes_max and redacts secret-like keys', () => {
  const maxBytes = getLimitNumber('log_detail_bytes_max');
  const record = buildLogRecord({
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'validation_error',
    field: 'wikiId',
    ctx: { requestId: 'req-1', correlationId: 'corr-1', surface: 'http' },
    detail: {
      keyMaterial: 'SENTINEL_KEY',
      capabilityId: 'SENTINEL_CAP',
      secondFactorProof: 'SENTINEL_PROOF',
      operatorSession: 'SENTINEL_SESSION',
      rawPath: '/var/private/repo',
      longText: 'x'.repeat(10000),
      counts: 3,
    },
  });
  assert.equal(record.subsystem, 'backup');
  assert.ok(Buffer.byteLength(JSON.stringify(record.detail), 'utf8') <= maxBytes);
  const text = JSON.stringify(record);
  for (const canary of ['SENTINEL_KEY', 'SENTINEL_CAP', 'SENTINEL_PROOF', 'SENTINEL_SESSION', '/var/private/repo']) {
    assert.ok(!text.includes(canary), canary);
  }
  assert.equal(record.detail['counts'], 3);
});

test('BKP redaction: D-25 backup-only has no encryption_lift_required emission; identity action refusals propagate for status/reconcile', async () => {
  const h = createHarness();
  const w = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  if (!w.ok || w.value.status !== 'written') return;
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: w.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  assert.ok(!h.logs.entries.some((l) => l.refusal === 'encryption_lift_required'));
  h.identity.actionHandler = (input) =>
    input.action === 'wiki.read' || input.action === 'wiki.write'
      ? { ok: false, refusal: 'forbidden' }
      : undefined;
  const status = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assertOutcomeRefusal(status, { refusal: 'forbidden' });
  const reconcile = await h.service.reconcileRestore({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assertOutcomeRefusal(reconcile, { refusal: 'forbidden' });
  assert.equal(h.logs.entries[h.logs.entries.length - 2]?.event, 'backup.refusal');
  assert.equal(h.logs.entries[h.logs.entries.length - 1]?.event, 'backup.refusal');
});
