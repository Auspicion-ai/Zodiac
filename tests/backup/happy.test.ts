import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_TIME,
  CANARY_KEY_MATERIAL_PREFIX,
  OWNER_PROOF,
  OPERATOR_SESSION,
  allCanaries,
  assertLog,
  assertNoCanaries,
  assertOutcomeRefusal,
  asRestoreId,
  asSnapshotId,
  createHarness,
  makeAuthority,
  makeCtx,
  makeExportSnapshot,
  makeRole,
  writeInput,
} from './fixtures.ts';
import { validateRestoreQuarantineDirective } from '../../src/backup/restore/quarantine-registry.ts';

test('BKP-UT-01 additive writeSnapshot happy path with D-28 capability and restic shape', async () => {
  const h = createHarness();
  const ctx = makeCtx();
  const input = writeInput({ ctx, posture: 'additive', expectedPreviousSnapshotId: null });
  const outcome = await h.service.writeSnapshot(input as never);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.status, 'written');
  if (outcome.value.status !== 'written') return;
  const record = outcome.value.snapshot;
  assert.equal(record.repositoryFormat, 'restic');
  assert.equal(record.chunking, 'content-defined');
  assert.equal(record.encryption, 'client-side');
  assert.equal(record.snapshotId, 's-1');
  assert.equal(record.manifest.wikiId, 'w-1');
  assert.equal(record.manifest.tenantId, 't-1');
  assert.equal(record.manifest.previousSnapshotId, null);
  assert.equal(record.manifest.provenance.watermark, '42');
  assert.equal(record.manifest.provenance.format, 'provident-graph/1');
  assert.equal(record.manifest.provenance.formatVersion, 1);
  assert.equal(record.manifest.provenance.counts.documents, 1);
  assert.equal(record.manifest.provenance.counts.facts, 1);
  assert.equal(record.manifest.provenance.counts.ignoredUnknown, 0);
  assert.equal(record.manifest.createdAt, BASE_TIME);
  assert.ok(record.artifactDigest.length > 0);
  // D-28 capability issue/redeem seam, in-process internal redemption.
  assert.equal(h.keyCustody.getKeyRecordCalls.length, 1);
  assert.equal(h.keyCustody.issueCalls.length, 1);
  assert.equal(h.keyCustody.issueCalls[0]?.operation, 'repository.encrypt');
  assert.deepEqual(h.keyCustody.issueCalls[0]?.secondFactor, OWNER_PROOF);
  assert.equal(h.keyCustody.redeemCalls.length, 1);
  assert.equal(h.keyCustody.redeemCalls[0]?.ctx.surface, 'internal');
  assert.equal(h.keyCustody.redeemCalls[0]?.operation, 'repository.encrypt');
  // Export port called only with additive posture, no Gnosis writes/settings.
  assert.equal(h.exportPort.pullCalls.length, 1);
  assert.equal(h.exportPort.pullCalls[0]?.posture, 'additive');
  assert.deepEqual(h.exportPort.otherCalls, []);
  assert.equal(h.faults.count('fault.gnosis.import'), 0);
  // Restic doc shape stored; no plaintext payload/key in metadata.
  const stored = h.backdrop.snapshotSummary('repo-1', asSnapshotId('s-1')) as Record<string, unknown>;
  const doc = stored['resticDocument'] as Record<string, unknown>;
  assert.equal(typeof doc['time'], 'string');
  assert.equal(typeof doc['tree'], 'string');
  assert.ok(Array.isArray(doc['tags']));
  assert.equal(doc['parent'], null);
  const metadata = h.backdrop.serializedMetadata('repo-1');
  assertNoCanaries(metadata, [CANARY_KEY_MATERIAL_PREFIX, 'valid-proof', 'Doc 1', 'Fact 1']);
  assertNoCanaries(JSON.stringify(outcome), allCanaries());
  assert.equal(h.logs.entries.length, 1);
  const log = assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.snapshot.written',
    operation: 'writeSnapshot',
    ctx,
    detailSubset: { wikiId: 'w-1', repositoryId: 'repo-1', snapshotId: 's-1', documents: 1 },
  });
  assertNoCanaries(log, allCanaries());
});

test('BKP-UT-02 direct writeSnapshot enforces expectedPreviousSnapshotId base', async () => {
  const h = createHarness();
  const first = await h.service.writeSnapshot(writeInput({ posture: 'direct' }) as never);
  assert.equal(first.ok, true);
  if (!first.ok || first.value.status !== 'written') return;
  assert.equal(first.value.snapshot.manifest.previousSnapshotId, null);
  const s1 = first.value.snapshot.snapshotId;
  h.clock.advanceMs(1000);
  const second = await h.service.writeSnapshot(
    writeInput({ posture: 'direct', expectedPreviousSnapshotId: s1 }) as never,
  );
  assert.equal(second.ok, true);
  if (!second.ok || second.value.status !== 'written') return;
  assert.equal(second.value.snapshot.snapshotId, 's-2');
  assert.equal(second.value.snapshot.manifest.previousSnapshotId, s1);
  assert.equal(h.backdrop.snapshotIds('repo-1').length, 2);
  assert.equal(h.logs.entries.length, 2);
  assertLog(h.logs, 1, { level: 'info', event: 'backup.snapshot.written', operation: 'writeSnapshot' });
});

test('BKP-UT-03 verifySnapshot happy path matches expected provenance and leaves repository unchanged', async () => {
  const h = createHarness();
  const write = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(write.ok, true);
  if (!write.ok || write.value.status !== 'written') return;
  const snapshotId = write.value.snapshot.snapshotId;
  const before = h.backdrop.serializedMetadata('repo-1');
  const ctx = makeCtx();
  const outcome = await h.service.verifySnapshot({
    ctx,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    expectedProvenance: {
      wikiId: 'w-1',
      watermark: '42' as never,
      format: 'provident-graph/1',
      formatVersion: 1,
    },
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.verified, true);
  assert.equal(outcome.value.repositoryFormat, 'restic');
  assert.equal(outcome.value.snapshotId, snapshotId);
  assert.equal(outcome.value.checkedAt, BASE_TIME);
  assert.equal(h.backdrop.serializedMetadata('repo-1'), before);
  assert.equal(h.keyCustody.issueCalls.at(-1)?.operation, 'repository.verify');
  assert.equal(h.logs.entries.length, 2);
  assertLog(h.logs, 1, { level: 'info', event: 'backup.snapshot.verified', operation: 'verifySnapshot', ctx });
});

test('BKP-UT-04 listSnapshots deterministic bounded pagination and cursor follow', async () => {
  const h = createHarness({ bindings: [
    { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
  ] });
  for (let i = 0; i < 3; i += 1) {
    h.clock.advanceMs(1000);
    const out = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(out.ok, true);
  }
  h.logs.entries.length = 0;
  const defaultPage = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
  } as never);
  assert.equal(defaultPage.ok, true);
  if (!defaultPage.ok) return;
  assert.equal(defaultPage.value.items.length, 3);
  assert.deepEqual(
    defaultPage.value.items.map((i) => i.snapshotId),
    ['s-1', 's-2', 's-3'],
  );
  assert.equal(defaultPage.value.nextCursor, null);
  assertLog(h.logs, 0, { level: 'info', event: 'backup.snapshot.listed', operation: 'listSnapshots' });

  const page1 = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    limit: 2,
  } as never);
  assert.equal(page1.ok, true);
  if (!page1.ok) return;
  assert.equal(page1.value.items.length, 2);
  assert.ok(page1.value.nextCursor !== null);
  const cursor = page1.value.nextCursor;
  const page2 = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    limit: 2,
    cursor: cursor ?? undefined,
  } as never);
  assert.equal(page2.ok, true);
  if (!page2.ok) return;
  assert.deepEqual(page2.value.items.map((i) => i.snapshotId), ['s-3']);
  assert.equal(page2.value.nextCursor, null);

  const maxPage = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    limit: 100,
  } as never);
  assert.equal(maxPage.ok, true);
});

test('BKP-UT-05 explicit prune happy path with physical repack evidence', async () => {
  const h = createHarness();
  for (let i = 0; i < 3; i += 1) {
    h.clock.advanceMs(1000);
    const out = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(out.ok, true);
  }
  h.logs.entries.length = 0;
  h.clock.advanceMs(1000);
  const ctx = makeCtx();
  const outcome = await h.service.pruneSnapshots({
    ctx,
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'explicit_snapshots',
    snapshotIds: [asSnapshotId('s-1')],
    expectedLatestSnapshotId: asSnapshotId('s-3'),
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.mode, 'explicit_snapshots');
  if (outcome.value.mode !== 'explicit_snapshots') return;
  assert.equal(outcome.value.repositoryId, 'repo-1');
  assert.deepEqual(outcome.value.deletedSnapshotIds, ['s-1']);
  assert.equal(outcome.value.remainingSnapshotCount, 2);
  assert.equal(outcome.value.repacked, true);
  assert.equal(outcome.value.residueVerified, true);
  assert.equal(outcome.value.keyGenerationRotated, false);
  assert.deepEqual(h.backdrop.snapshotIds('repo-1'), ['s-2', 's-3']);
  assert.equal(h.backdrop.repackCount('repo-1'), 1);
  assert.equal(h.backdrop.keyGeneration('repo-1'), 1);
  assert.equal(h.keyCustody.issueCalls.at(-1)?.operation, 'repository.verify');
  assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.snapshot.pruned',
    operation: 'pruneSnapshots',
    ctx,
    detailSubset: { deletedSnapshotCount: 1, remainingSnapshotCount: 2, repacked: true, residueVerified: true },
  });
});

test('BKP-UT-06 whole-store restore happy path commits durable quarantine directive before visibility', async () => {
  const h = createHarness();
  const write = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(write.ok, true);
  if (!write.ok || write.value.status !== 'written') return;
  const snapshotId = write.value.snapshot.snapshotId;
  h.logs.entries.length = 0;
  h.clock.advanceMs(5000);
  let authObservedBeforeKeyCalls = false;
  h.identity.systemRestoreHandler = (input) => {
    assert.equal(h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length, 0);
    assert.equal(h.keyCustody.redeemCalls.filter((c) => c.operation === 'repository.decrypt').length, 0);
    authObservedBeforeKeyCalls = true;
    const issued = h.clock.now();
    return {
      ok: true,
      value: {
        restoreAuthorityId: 'restore-auth-r-1',
        restoreId: input.restoreId,
        affectedWikiIds: [...input.affectedWikiIds],
        authorityKind: 'system_operator',
        issuedAt: issued,
        expiresAt: new Date(Date.parse(issued) + 3600000).toISOString(),
        state: 'active',
      },
    };
  };
  const ctx = makeCtx();
  const outcome = await h.service.restoreStore({
    ctx,
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(authObservedBeforeKeyCalls, true);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.restoreId, 'r-1');
  assert.equal(outcome.value.repositoryId, 'repo-1');
  assert.equal(outcome.value.snapshotId, snapshotId);
  assert.equal(outcome.value.scope, 'whole_store');
  assert.equal(outcome.value.state, 'quarantined');
  assert.deepEqual(outcome.value.affectedWikiIds, ['w-1']);
  assert.equal(outcome.value.quarantine.restoreId, 'r-1');
  assert.equal(outcome.value.quarantine.affectedWikiIds.includes('w-1'), true);
  assert.equal(outcome.value.quarantine.state, 'quarantined');
  assert.equal(outcome.value.quarantine.durable, true);
  assert.equal(outcome.value.quarantine.persistedAt, h.clock.now());
  assert.equal(outcome.value.restoredAt, h.clock.now());
  assert.equal(outcome.value.provenance.watermark, '42');
  assert.equal(h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length, 1);
  assert.equal(h.keyCustody.redeemCalls.filter((c) => c.operation === 'repository.decrypt').length, 1);
  assert.equal(h.quarantineBacking.hasRestore('r-1'), true);
  assert.equal(h.backdrop.restoreStagingCount(), 1);
  assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), true);
  assert.equal(h.faults.count('fault.gnosis.import'), 0);
  assert.equal(h.logs.entries.length, 1);
  const log = assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.restore.completed',
    operation: 'restoreStore',
    ctx,
    detailSubset: { restoreId: 'r-1', state: 'quarantined', durable: true },
  });
  assertNoCanaries(log, [OPERATOR_SESSION, 'valid-proof', CANARY_KEY_MATERIAL_PREFIX]);
});

test('BKP-UT-07 getRestoreStatus reports durable active quarantine read-only', async () => {
  const h = createHarness();
  const write = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(write.ok, true);
  if (!write.ok || write.value.status !== 'written') return;
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: write.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  h.logs.entries.length = 0;
  const ctx = makeCtx();
  const status = await h.service.getRestoreStatus({
    ctx,
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(status.ok, true);
  if (!status.ok) return;
  assert.deepEqual(status.value.affectedWikiIds, ['w-1']);
  assert.deepEqual(status.value.quarantinedWikiIds, ['w-1']);
  assert.deepEqual(status.value.reconciledWikiIds, []);
  assert.equal(status.value.quarantine.durable, true);
  assert.equal(status.value.quarantine.state, 'quarantined');
  assertLog(h.logs, 0, { level: 'info', event: 'backup.restore.status', operation: 'getRestoreStatus', ctx });
});

test('BKP-UT-08 reconcileRestore releases quarantine after authority + ACL and is idempotent', async () => {
  const h = createHarness();
  const write = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(write.ok, true);
  if (!write.ok || write.value.status !== 'written') return;
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: write.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  h.logs.entries.length = 0;
  h.clock.advanceMs(1000);
  const reconcileCtx = makeCtx();
  const reconciled = await h.service.reconcileRestore({
    ctx: reconcileCtx,
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(reconciled.ok, true);
  if (!reconciled.ok) return;
  assert.equal(reconciled.value.state, 'reconciled');
  assert.equal(reconciled.value.reconciledAt, h.clock.now());
  assert.equal(h.identity.getAclRowCalls.length, 1);
  assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.restore.reconciled',
    operation: 'reconcileRestore',
    ctx: reconcileCtx,
    detailSubset: { alreadyReconciled: false, allReconciled: true },
  });
  const status = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(status.ok, true);
  if (!status.ok) return;
  assert.deepEqual(status.value.quarantinedWikiIds, []);
  assert.deepEqual(status.value.reconciledWikiIds, ['w-1']);
  assert.equal(status.value.reconciledAt, reconciled.value.reconciledAt);
  // Subsequent write is allowed after reconciliation.
  const writeAfter = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(writeAfter.ok, true);
  if (writeAfter.ok) assert.equal(writeAfter.value.status, 'written');
  // Idempotent replay preserves reconciledAt and record count.
  h.clock.advanceMs(5000);
  h.logs.entries.length = 0;
  const again = await h.service.reconcileRestore({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.value.reconciledAt, reconciled.value.reconciledAt);
  assert.equal(h.quarantineBacking.count(), 1);
  assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.restore.reconciled',
    operation: 'reconcileRestore',
    detailSubset: { alreadyReconciled: true, allReconciled: true },
  });
});

test('BKP-UT-11 public wiki uses explicit public_managed key handling without client escrow', async () => {
  const h = createHarness({
    bindings: [
      { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
      { repositoryId: 'repo-2', tenantId: 't-1', wikiId: 'w-2', primary: true },
    ],
  });
  h.keyCustody.seedWikiKey('w-2', 't-1', 'public');
  const authority = makeAuthority({ wikiId: 'w-2', authorityRef: 'auth-w-2', encryptionLevel: 'public' });
  h.exportPort.setSnapshot(makeExportSnapshot({ wikiId: 'w-2' }));
  const outcome = await h.service.writeSnapshot(
    writeInput({
      authority,
      wikiId: 'w-2',
      repositoryId: 'repo-2' as never,
      secondFactor: null,
    }) as never,
  );
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.value.status, 'written');
  if (outcome.value.status !== 'written') return;
  assert.equal(outcome.value.snapshot.repositoryId, 'repo-2');
  assert.equal(h.keyCustody.issueCalls.length, 1);
  assert.equal(h.keyCustody.issueCalls[0]?.operation, 'repository.encrypt');
  assert.equal(h.keyCustody.issueCalls[0]?.secondFactor, undefined);
  assert.equal(h.keyCustody.getKey('w-2', 't-1')?.repositoryKeySource, 'public_managed');
  const log = assertLog(h.logs, 0, { level: 'info', event: 'backup.snapshot.written', operation: 'writeSnapshot' });
  assertNoCanaries(log, [CANARY_KEY_MATERIAL_PREFIX, 'valid-proof']);
});

test('BKP-UT-12 unknown item kind is ignored and counted; client-encrypted wiki backup-only', async () => {
  const h = createHarness();
  h.exportPort.setSnapshot(
    makeExportSnapshot({
      items: [
        { kind: 'document', itemId: 'doc-1', revision: 'rev-1', payload: { title: 'DOC_BODY_SENTINEL' } },
        { kind: 'fact', itemId: 'fact-1', revision: 'rev-1', payload: { statement: 'FACT_BODY_SENTINEL' } },
        { kind: 'ontology_instance', itemId: 'unknown-1', revision: 'rev-9', payload: { x: 1 } },
      ],
      counts: { documents: 1, facts: 1, ignoredUnknown: 1 },
    }),
  );
  const outcome = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.value.status !== 'written') return;
  const counts = outcome.value.snapshot.manifest.provenance.counts;
  assert.equal(counts.documents, 1);
  assert.equal(counts.facts, 1);
  assert.equal(counts.ignoredUnknown, 1);
  // No plaintext payload projection in repository metadata/chunks.
  const metadata = h.backdrop.serializedMetadata('repo-1');
  assert.ok(!metadata.includes('DOC_BODY_SENTINEL'));
  assert.ok(!metadata.includes('FACT_BODY_SENTINEL'));
  assert.ok(!metadata.toLowerCase().includes('vector'));
  assert.ok(!metadata.toLowerCase().includes('plaintext projection'));
  const log = assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.snapshot.written',
    operation: 'writeSnapshot',
    detailSubset: { documents: 1, facts: 1, ignoredUnknown: 1 },
  });
  assertNoCanaries(log, allCanaries());
});

test('BKP-UT-44 client-encrypted wikis backup/verify/restore normally with no index projection', async () => {
  const h = createHarness();
  const write = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(write.ok, true);
  if (!write.ok || write.value.status !== 'written') return;
  const snapshotId = write.value.snapshot.snapshotId;
  const verify = await h.service.verifySnapshot({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(verify.ok, true);
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  assert.equal(restored.value.state, 'quarantined');
  assert.equal(restored.value.quarantine.durable, true);
  // Backup exposes only the 7 declared port operations; no publish/index/import surface.
  assert.deepEqual(
    Object.getOwnPropertyNames(Object.getPrototypeOf(h.service)).filter((n) => n !== 'constructor' && n !== 'recoverOnStartup').sort(),
    [
      'getRestoreStatus',
      'listSnapshots',
      'pruneSnapshots',
      'reconcileRestore',
      'restoreStore',
      'verifySnapshot',
      'writeSnapshot',
    ],
  );
  for (const log of h.logs.entries) {
    assertNoCanaries(log, ['DOC_BODY_SENTINEL', 'DOC', 'vector', 'encryption_lift_required']);
  }
});

test('BKP-UT-55 RestoreQuarantineDirective validated mapping preserves fields and rejects mismatches fail-closed', async () => {
  const h = createHarness();
  const write = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(write.ok, true);
  if (!write.ok || write.value.status !== 'written') return;
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: write.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  const expected = restored.value.quarantine;
  const mappingFixture = {
    restoreId: expected.restoreId,
    repositoryId: expected.repositoryId,
    snapshotId: expected.snapshotId,
    wikiId: expected.wikiId,
    affectedWikiIds: [...expected.affectedWikiIds],
    state: expected.state,
    durable: expected.durable,
    persistedAt: expected.persistedAt,
  };
  const mapped = validateRestoreQuarantineDirective(mappingFixture, expected);
  assert.equal(mapped.ok, true);
  const mismatches: Record<string, unknown>[] = [
    { ...mappingFixture, restoreId: 'r-other' },
    { ...mappingFixture, affectedWikiIds: ['w-1', 'w-2'] },
    { ...mappingFixture, durable: false },
    { ...mappingFixture, persistedAt: '2020-01-01T00:00:00.000Z' },
    { ...mappingFixture, state: 'reconciled' },
  ];
  for (const candidate of mismatches) {
    const rejected = validateRestoreQuarantineDirective(candidate, expected);
    assertOutcomeRefusal(rejected, { refusal: 'quarantined', subject: 'restore.quarantine' });
  }
  // Quarantine remains active for every affected wiki and release is refused.
  assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : false)), true);
  const status = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(status.ok, true);
  if (status.ok) assert.deepEqual(status.value.quarantinedWikiIds, ['w-1']);
});

test('BKP-UT-30 quarantine blocks write/restore, read-only allowed, deletion-privileged prune allowed', async () => {
  const h = createHarness();
  // commit S0, S1 then restore S1 to activate quarantine.
  const w0 = await h.service.writeSnapshot(writeInput() as never);
  const w1 = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w0.ok, true);
  assert.equal(w1.ok, true);
  if (!w0.ok || w0.value.status !== 'written' || !w1.ok || w1.value.status !== 'written') return;
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: w1.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  h.logs.entries.length = 0;
  const blockedWrite = await h.service.writeSnapshot(writeInput() as never);
  assertOutcomeRefusal(blockedWrite, { refusal: 'quarantined', subject: 'restore.quarantine' });
  assertLog(h.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'quarantined',
    subject: 'restore.quarantine',
  });
  const blockedRestore = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-2'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: w1.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(blockedRestore, { refusal: 'quarantined', subject: 'restore.quarantine' });
  assert.equal(h.logs.entries.length, 2);
  assertLog(h.logs, 1, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'restoreStore',
    refusal: 'quarantined',
    subject: 'restore.quarantine',
  });
  // Read-only diagnostics allowed.
  const listed = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
  } as never);
  assert.equal(listed.ok, true);
  const verified = await h.service.verifySnapshot({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: w1.value.snapshot.snapshotId,
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(verified.ok, true);
  // Deletion-privileged prune is allowed under quarantine and does not release it.
  const pruned = await h.service.pruneSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'explicit_snapshots',
    snapshotIds: [w0.value.snapshot.snapshotId],
    expectedLatestSnapshotId: w1.value.snapshot.snapshotId,
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(pruned.ok, true);
  if (pruned.ok && pruned.value.mode === 'explicit_snapshots') {
    assert.equal(pruned.value.repacked, true);
    assert.equal(pruned.value.residueVerified, true);
    assert.equal(pruned.value.keyGenerationRotated, false);
  }
  assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : false)), true);
});
