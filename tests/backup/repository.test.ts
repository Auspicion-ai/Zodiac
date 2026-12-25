import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_TIME,
  OWNER_PROOF,
  OPERATOR_SESSION,
  assertLog,
  assertOutcomeRefusal,
  asRepositoryId,
  asRestoreId,
  asSnapshotId,
  createHarness,
  makeAuthority,
  makeCtx,
  makeExportSnapshot,
  writeInput,
} from './fixtures.ts';
import { InMemoryRepositoryLeaseStore } from '../../src/backup/repository/lease-store.ts';

test('BKP-UT-09 additive deferral on Gnosis export unavailable, timeout, and direct refusal', async () => {
  const h = createHarness();
  h.exportPort.setDeferred(1000);
  const ctx = makeCtx();
  const additive = await h.service.writeSnapshot(writeInput({ ctx, posture: 'additive' }) as never);
  assert.equal(additive.ok, true);
  if (!additive.ok) return;
  assert.equal(additive.value.status, 'deferred');
  if (additive.value.status === 'deferred') {
    assert.equal(additive.value.refusal, 'upstream_unavailable');
    assert.equal(additive.value.retryAfterMs, 1000);
  }
  assert.equal(h.backdrop.commitCount('repo-1'), 0);
  assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).tokenCounter, 0);
  assert.equal(h.keyCustody.issueCalls.length, 0);
  assertLog(h.logs, 0, {
    level: 'warn',
    event: 'backup.snapshot.deferred',
    operation: 'writeSnapshot',
    refusal: 'upstream_unavailable',
    ctx,
    detailSubset: { retryAfterMs: 1000 },
  });

  const hDirect = createHarness();
  hDirect.exportPort.setRefusal('upstream_unavailable');
  const direct = await hDirect.service.writeSnapshot(writeInput({ posture: 'direct' }) as never);
  assertOutcomeRefusal(direct, { refusal: 'upstream_unavailable' });
  assert.equal(hDirect.backdrop.commitCount('repo-1'), 0);
  assertLog(hDirect.logs, 0, {
    level: 'error',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'upstream_unavailable',
  });

  // Timeout within request_timeout_seconds defers additive and refuses direct.
  const hTimeout = createHarness({ requestTimeoutMs: 5 });
  hTimeout.exportPort.setHandler(() => new Promise(() => {}));
  const timeoutAdditive = await hTimeout.service.writeSnapshot(
    writeInput({ posture: 'additive' }) as never,
  );
  assert.equal(timeoutAdditive.ok, true);
  if (timeoutAdditive.ok) assert.equal(timeoutAdditive.value.status, 'deferred');
  assertLog(hTimeout.logs, 0, {
    level: 'warn',
    event: 'backup.snapshot.deferred',
    operation: 'writeSnapshot',
    refusal: 'upstream_unavailable',
  });
  const timeoutDirect = await hTimeout.service.writeSnapshot(
    writeInput({ posture: 'direct' }) as never,
  );
  assertOutcomeRefusal(timeoutDirect, { refusal: 'upstream_unavailable' });
  assertLog(hTimeout.logs, 1, {
    level: 'error',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'upstream_unavailable',
  });
});

test('BKP-UT-10 repository write/read fault exact deferral/refusal and no mutation', async () => {
  // (a1) additive write with repository_write fault -> deferral.
  {
    const h = createHarness();
    h.faults.failAlways('fault.backup.repository_write');
    const outcome = await h.service.writeSnapshot(writeInput({ posture: 'additive' }) as never);
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.value.status, 'deferred');
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.snapshot.deferred',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
    });
  }
  // (a2) additive write with repository_read fault on write path -> deferral.
  {
    const h = createHarness();
    h.faults.failAlways('fault.backup.repository_read');
    const outcome = await h.service.writeSnapshot(writeInput({ posture: 'additive' }) as never);
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.value.status, 'deferred');
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.snapshot.deferred',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
    });
  }
  // (b1) direct write/list/verify under repository_read fault -> upstream_unavailable error.
  {
    const h = createHarness();
    h.faults.failAlways('fault.backup.repository_read');
    const write = await h.service.writeSnapshot(writeInput({ posture: 'direct' }) as never);
    assertOutcomeRefusal(write, { refusal: 'upstream_unavailable' });
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
    });
  }
  {
    const h = createHarness();
    const list = await h.service.listSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
    } as never);
    if (list.ok) return;
    // list with read fault armed below
    const h2 = createHarness();
    h2.faults.failAlways('fault.backup.repository_read');
    const refusedList = await h2.service.listSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
    } as never);
    assertOutcomeRefusal(refusedList, { refusal: 'upstream_unavailable' });
    assertLog(h2.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'listSnapshots',
      refusal: 'upstream_unavailable',
    });
  }
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    h.logs.entries.length = 0;
    h.faults.failAlways('fault.backup.repository_read');
    const verify = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(verify, { refusal: 'upstream_unavailable' });
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'verifySnapshot',
      refusal: 'upstream_unavailable',
    });
  }
  // (b2) direct write and explicit prune under repository_write fault leave state intact.
  {
    const h = createHarness();
    h.faults.failAlways('fault.backup.repository_write');
    const write = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(write, { refusal: 'upstream_unavailable' });
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 0);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
    });
  }
  {
    const h = createHarness();
    const s1 = await h.service.writeSnapshot(writeInput() as never);
    const s2 = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(s1.ok, true);
    assert.equal(s2.ok, true);
    if (!s1.ok || s1.value.status !== 'written' || !s2.ok || s2.value.status !== 'written') return;
    h.logs.entries.length = 0;
    h.faults.failAlways('fault.backup.repository_write');
    const prune = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [s1.value.snapshot.snapshotId],
      expectedLatestSnapshotId: s2.value.snapshot.snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(prune, { refusal: 'upstream_unavailable' });
    assert.deepEqual(h.backdrop.snapshotIds('repo-1'), [
      s1.value.snapshot.snapshotId,
      s2.value.snapshot.snapshotId,
    ]);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'pruneSnapshots',
      refusal: 'upstream_unavailable',
    });
  }
});

test('BKP-UT-14 concurrent writes on one base commit at most one; omitted base loses no index update', async () => {
  const h = createHarness();
  const first = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(first.ok, true);
  if (!first.ok || first.value.status !== 'written') return;
  const base = first.value.snapshot.snapshotId;
  let enteredResolve: (() => void) | undefined;
  let release: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.backdrop.setHook('beforeWriteCommit', async () => {
    enteredResolve?.();
    await gate;
  });
  const p1 = h.service.writeSnapshot(
    writeInput({ posture: 'direct', expectedPreviousSnapshotId: base }) as never,
  );
  await entered;
  const p2 = await h.service.writeSnapshot(
    writeInput({ posture: 'direct', expectedPreviousSnapshotId: base }) as never,
  );
  assertOutcomeRefusal(p2, { refusal: 'snapshot_conflict', field: 'expectedPreviousSnapshotId' });
  release?.();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  if (r1.ok) assert.equal(r1.value.status, 'written');
  h.backdrop.setHook('beforeWriteCommit', null);
  // One new committed snapshot only.
  assert.equal(h.backdrop.snapshotIds('repo-1').length, 2);
  const conflictLog = h.logs.entries.find((l) => l.refusal === 'snapshot_conflict');
  assert.ok(conflictLog);
  assert.equal(conflictLog?.level, 'warn');
  assert.equal(conflictLog?.field, 'expectedPreviousSnapshotId');

  // Omitted-base concurrent writes: lease serializes; one commits, one conflicts, no lost update.
  const h2 = createHarness();
  let enteredResolve2: (() => void) | undefined;
  let release2: (() => void) | undefined;
  const entered2 = new Promise<void>((resolve) => {
    enteredResolve2 = resolve;
  });
  const gate2 = new Promise<void>((resolve) => {
    release2 = resolve;
  });
  h2.backdrop.setHook('beforeWriteCommit', async () => {
    enteredResolve2?.();
    await gate2;
  });
  const q1 = h2.service.writeSnapshot(writeInput({ posture: 'direct' }) as never);
  await entered2;
  const q2 = await h2.service.writeSnapshot(writeInput({ posture: 'direct' }) as never);
  assertOutcomeRefusal(q2, { refusal: 'snapshot_conflict', field: 'expectedPreviousSnapshotId' });
  release2?.();
  const q1Result = await q1;
  assert.equal(q1Result.ok, true);
  assert.equal(h2.backdrop.snapshotIds('repo-1').length, 1);
});

test('BKP-UT-15 partial write failure after staging is invisible and never success', async () => {
  // Additive call: fail on commit (second repository_write fault check).
  {
    const h = createHarness();
    h.faults.failOnCall('fault.backup.repository_write', 'writeSnapshot', 2);
    const outcome = await h.service.writeSnapshot(writeInput({ posture: 'additive' }) as never);
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.value.status, 'deferred');
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 0);
    assert.equal(h.backdrop.chunkCount('repo-1'), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.snapshot.deferred',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
    });
  }
  // Direct call: fail on commit (second fault check).
  {
    const h = createHarness();
    h.faults.failOnCall('fault.backup.repository_write', 'writeSnapshot', 2);
    const outcome = await h.service.writeSnapshot(writeInput({ posture: 'direct' }) as never);
    assertOutcomeRefusal(outcome, { refusal: 'upstream_unavailable' });
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.backdrop.chunkCount('repo-1'), 0);
    const listed = await h.service.listSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
    } as never);
    assert.equal(listed.ok, true);
    if (listed.ok) assert.equal(listed.value.items.length, 0);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
    });
  }
});

test('BKP-UT-16 restore fault and repository read fault leave no restore/quarantine state', async () => {
  // (a) fault.backup.restore
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    h.logs.entries.length = 0;
    h.faults.failAlways('fault.backup.restore');
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'upstream_unavailable' });
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), false);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
    assert.equal(h.faults.count('fault.gnosis.import'), 0);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'upstream_unavailable',
    });
    // getRestoreStatus shows no record created.
    const status = await h.service.getRestoreStatus({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assertOutcomeRefusal(status, { refusal: 'snapshot_not_found', field: 'restoreId' });
  }
  // (b1) fault.backup.repository_read during snapshot plan/read (callIndex 1)
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    h.logs.entries.length = 0;
    h.faults.failOnCall('fault.backup.repository_read', 'restoreStore', 1);
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'upstream_unavailable' });
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 0);
    assert.equal(h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length, 0);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'upstream_unavailable',
    });
  }
  // (b2) fault.backup.repository_read during restore content read (callIndex 2)
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    h.logs.entries.length = 0;
    h.faults.failOnCall('fault.backup.repository_read', 'restoreStore', 2);
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'upstream_unavailable' });
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 1);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'upstream_unavailable',
    });
  }
});

test('BKP-UT-32/42 tamper, manifest fields, provenance spoof, expected provenance and restore refusal', async () => {
  // Chunk tamper detected by verify and restore before authorization.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    const before = h.backdrop.serializedMetadata('repo-1');
    assert.equal(h.backdrop.tamperChunk('repo-1', snapshotId), true);
    h.logs.entries.length = 0;
    const verified = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(verified, { refusal: 'snapshot_integrity_failed', field: 'snapshotId' });
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'verifySnapshot',
      refusal: 'snapshot_integrity_failed',
      field: 'snapshotId',
    });
    const authBefore = h.identity.authorizeSystemRestoreCalls.length;
    const decryptBefore = h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length;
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
    assertOutcomeRefusal(restored, { refusal: 'snapshot_integrity_failed', field: 'snapshotId' });
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, authBefore);
    assert.equal(
      h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length,
      decryptBefore,
    );
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.ok(before.length > 0);
    assertLog(h.logs, 1, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'snapshot_integrity_failed',
      field: 'snapshotId',
    });
  }
  // Manifest field-specific failures and provenance mismatch.
  const manifestCases: Array<{
    readonly mutate: (manifest: Record<string, unknown>) => void;
    readonly field: string;
  }> = [
    {
      field: 'formatVersion',
      mutate: (m) => {
        (m['provenance'] as Record<string, unknown>)['formatVersion'] = 2;
      },
    },
    {
      field: 'format',
      mutate: (m) => {
        (m['provenance'] as Record<string, unknown>)['format'] = 'other';
      },
    },
    {
      field: 'provenance',
      mutate: (m) => {
        (m['provenance'] as Record<string, unknown>)['watermark'] = '99';
      },
    },
  ];
  for (const c of manifestCases) {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    assert.equal(h.backdrop.tamperManifest('repo-1', snapshotId, c.mutate), true);
    h.logs.entries.length = 0;
    const verified = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(verified, { refusal: 'snapshot_integrity_failed', field: c.field });
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'verifySnapshot',
      refusal: 'snapshot_integrity_failed',
      field: c.field,
    });
  }
  // Provenance spoof in BOTH index and restic document metadata is caught by
  // manifest-chunk binding (encrypted manifest chunk still carries original).
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    assert.equal(
      h.backdrop.tamperManifest('repo-1', snapshotId, (m) => {
        (m['provenance'] as Record<string, unknown>)['watermark'] = '77';
      }),
      true,
    );
    assert.equal(
      h.backdrop.tamperDocumentManifest('repo-1', snapshotId, (m) => {
        (m['provenance'] as Record<string, unknown>)['watermark'] = '77';
      }),
      true,
    );
    h.logs.entries.length = 0;
    const verified = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(verified, { refusal: 'snapshot_integrity_failed', field: 'provenance' });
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
    assertOutcomeRefusal(restored, { refusal: 'snapshot_integrity_failed', field: 'provenance' });
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'verifySnapshot',
      refusal: 'snapshot_integrity_failed',
      field: 'provenance',
    });
    assertLog(h.logs, 1, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'snapshot_integrity_failed',
      field: 'provenance',
    });
  }
  // Expected provenance mismatch -> field expectedProvenance.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    h.logs.entries.length = 0;
    const verified = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      expectedProvenance: { watermark: '99' as never },
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(verified, {
      refusal: 'snapshot_integrity_failed',
      field: 'expectedProvenance',
    });
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'verifySnapshot',
      refusal: 'snapshot_integrity_failed',
      field: 'expectedProvenance',
    });
  }
  // Swapped snapshot content -> field snapshotId.
  {
    const h = createHarness();
    const w1 = await h.service.writeSnapshot(writeInput() as never);
    h.exportPort.setSnapshot(makeExportSnapshot({ items: [{ kind: 'document', itemId: 'doc-2', revision: 'r2', payload: { title: 'Second' } }] }));
    const w2 = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w1.ok, true);
    assert.equal(w2.ok, true);
    if (!w1.ok || w1.value.status !== 'written' || !w2.ok || w2.value.status !== 'written') return;
    assert.equal(
      h.backdrop.swapSnapshotContent('repo-1', w1.value.snapshot.snapshotId, w2.value.snapshot.snapshotId),
      true,
    );
    h.logs.entries.length = 0;
    const verified = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w1.value.snapshot.snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(verified, { refusal: 'snapshot_integrity_failed', field: 'snapshotId' });
  }
});

test('BKP-UT-42 prune base mismatch and restore lease conflict exact fields; stale fencing across processes', async () => {
  // Prune base mismatch.
  {
    const h = createHarness();
    const s1 = await h.service.writeSnapshot(writeInput() as never);
    const s2 = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(s1.ok, true);
    assert.equal(s2.ok, true);
    if (!s1.ok || s1.value.status !== 'written' || !s2.ok || s2.value.status !== 'written') return;
    h.logs.entries.length = 0;
    const prune = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [s1.value.snapshot.snapshotId],
      expectedLatestSnapshotId: s1.value.snapshot.snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(prune, { refusal: 'snapshot_conflict', field: 'expectedLatestSnapshotId' });
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 2);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'pruneSnapshots',
      refusal: 'snapshot_conflict',
      field: 'expectedLatestSnapshotId',
    });
  }
  // Restore lease conflict -> snapshot_conflict field snapshotId, no record/staging.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const held = await h.leaseStore.acquire({
      repositoryId: asRepositoryId('repo-1'),
      operation: 'other-worker',
      holderId: 'worker-other',
      ttlSeconds: 60,
      now: h.clock.now(),
    });
    assert.equal(held.ok, true);
    h.logs.entries.length = 0;
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'snapshot_conflict', field: 'snapshotId' });
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'snapshot_conflict',
      field: 'snapshotId',
    });
  }
  // Cross-process lease backing: active conflict, expiry takeover monotonic token, stale commit rejected.
  {
    const h = createHarness();
    const s1 = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(s1.ok, true);
    if (!s1.ok || s1.value.status !== 'written') return;

    let enteredResolve: (() => void) | undefined;
    let release: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.backdrop.setHook('beforeWriteCommit', async () => {
      enteredResolve?.();
      await gate;
    });
    const staleWorkerPromise = h.service.writeSnapshot(writeInput() as never);
    await entered;
    // A second durable store instance over the same backing sees the same lease.
    const otherStore = new InMemoryRepositoryLeaseStore(h.leaseBacking);
    const conflict = await otherStore.acquire({
      repositoryId: asRepositoryId('repo-1'),
      operation: 'writeSnapshot',
      holderId: 'worker-2',
      ttlSeconds: 60,
      now: h.clock.now(),
    });
    assertOutcomeRefusal(conflict, { refusal: 'snapshot_conflict' });
    // Expire the first lease and take over with a strictly greater fencing token.
    h.clock.advanceMs(31_000); // leaseTtlSeconds default is canonical request_timeout_seconds (30)
    h.backdrop.setHook('beforeWriteCommit', null);
    const takeover = await otherStore.acquire({
      repositoryId: asRepositoryId('repo-1'),
      operation: 'writeSnapshot',
      holderId: 'worker-2',
      ttlSeconds: 30,
      now: h.clock.now(),
    });
    assert.equal(takeover.ok, true);
    if (takeover.ok) assert.ok(takeover.value.fencingToken > 'fence-000001');
    const activeLease = h.leaseBacking.getActive(asRepositoryId('repo-1'));
    if (activeLease) {
      const oldLease = {
        repositoryId: activeLease.repositoryId,
        holderId: 'worker-1',
        fencingToken: 'fence-000001',
        acquiredAt: BASE_TIME,
        expiresAt: activeLease.expiresAt,
      };
      assert.equal(await otherStore.isCurrent(oldLease, h.clock.now()).then((o) => (o.ok ? o.value : true)), false);
    }
    // Worker 1 resumes; its stale fencing token cannot commit.
    release?.();
    const staleResult = await staleWorkerPromise;
    assertOutcomeRefusal(staleResult, {
      refusal: 'snapshot_conflict',
      field: 'expectedPreviousSnapshotId',
    });
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
  }
});

test('BKP-UT-51/50 physical prune preserves shared chunks, removes unique chunks, and works under quarantine', async () => {
  const bindings = [
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-2', primary: true },
  ];
  const h = createHarness({ bindings });
  h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
  const sharedDoc = {
    kind: 'document',
    itemId: 'shared-doc',
    revision: 'rev-1',
    payload: { body: 'shared-prefix-'.repeat(60) },
  };
  h.exportPort.setSnapshot(
    makeExportSnapshot({
      wikiId: 'w-1',
      items: [
        sharedDoc,
        { kind: 'fact', itemId: 'a-unique-1', revision: 'rev-1', payload: { body: 'A_UNIQUE_'.repeat(40) } },
      ],
    }),
  );
  const a = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(a.ok, true);
  if (!a.ok || a.value.status !== 'written') return;
  const snapshotA = a.value.snapshot.snapshotId;

  h.exportPort.setSnapshot(
    makeExportSnapshot({
      wikiId: 'w-2',
      items: [
        sharedDoc,
        { kind: 'fact', itemId: 'b-unique-1', revision: 'rev-1', payload: { body: 'B_UNIQUE_'.repeat(40) } },
      ],
    }),
  );
  const authorityB = makeAuthority({ wikiId: 'w-2', authorityRef: 'auth-w-2' });
  const b = await h.service.writeSnapshot(writeInput({ authority: authorityB, wikiId: 'w-2' }) as never);
  assert.equal(b.ok, true);
  if (!b.ok || b.value.status !== 'written') return;
  const snapshotB = b.value.snapshot.snapshotId;

  const summaryA = h.backdrop.snapshotSummary('repo-1', snapshotA) as {
    readonly chunkRefs: readonly { readonly chunkId: string }[];
  };
  const summaryB = h.backdrop.snapshotSummary('repo-1', snapshotB) as {
    readonly chunkRefs: readonly { readonly chunkId: string }[];
  };
  const refsA = summaryA.chunkRefs.map((r) => r.chunkId);
  const refsB = new Set(summaryB.chunkRefs.map((r) => r.chunkId));
  const sharedChunk = refsA.find((id) => refsB.has(id));
  const uniqueChunk = refsA.find((id) => !refsB.has(id));
  assert.ok(sharedChunk !== undefined, 'expected a shared chunk across wiki snapshots');
  assert.ok(uniqueChunk !== undefined, 'expected a wiki-A unique chunk');

  // Quarantine wiki A via restore, then deletion-privileged prune is allowed.
  h.clock.advanceMs(1000);
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: snapshotA,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  h.logs.entries.length = 0;
  h.clock.advanceMs(1000);
  const pruned = await h.service.pruneSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'explicit_snapshots',
    snapshotIds: [snapshotA],
    expectedLatestSnapshotId: snapshotA,
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(pruned.ok, true);
  if (!pruned.ok || pruned.value.mode !== 'explicit_snapshots') return;
  assert.deepEqual(pruned.value.deletedSnapshotIds, [snapshotA]);
  assert.equal(pruned.value.remainingSnapshotCount, 0);
  assert.equal(pruned.value.repacked, true);
  assert.equal(pruned.value.residueVerified, true);
  assert.equal(pruned.value.keyGenerationRotated, false);
  // Shared chunk retained for wiki B; A-unique chunk physically removed.
  assert.equal(h.backdrop.chunkExists('repo-1', sharedChunk), true);
  assert.equal(h.backdrop.chunkExists('repo-1', uniqueChunk), false);
  assert.ok(h.backdrop.snapshotIds('repo-1').includes(snapshotB));
  assert.ok(!h.backdrop.snapshotIds('repo-1').includes(snapshotA));
  // Quarantine remains active for A; B snapshot still verifies with its key.
  assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : false)), true);
  const verifyB = await h.service.verifySnapshot({
    ctx: makeCtx(),
    authority: authorityB,
    wikiId: 'w-2',
    snapshotId: snapshotB,
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(verifyB.ok, true);
  assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.snapshot.pruned',
    operation: 'pruneSnapshots',
    detailSubset: { deletedSnapshotCount: 1, remainingSnapshotCount: 0, repacked: true, residueVerified: true },
  });
});

test('BKP-UT-36 unexpected internal exception returns redacted internal_error without throw', async () => {
  const h = createHarness();
  // Make clock fail after validation (during write).
  let calls = 0;
  h.deps.clock; // keep reference
  const originalNow = h.clock.now.bind(h.clock);
  (h.clock as unknown as { now: () => string }).now = () => {
    calls += 1;
    if (calls > 1) throw new Error(`/raw/secret/path ${BASE_TIME}`);
    return originalNow();
  };
  const outcome = await h.service.writeSnapshot(writeInput() as never);
  assertOutcomeRefusal(outcome, { refusal: 'internal_error' });
  assert.equal(h.logs.entries.length, 1);
  const log = assertLog(h.logs, 0, {
    level: 'error',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'internal_error',
  });
  const text = JSON.stringify(log);
  assert.ok(!text.includes('/raw/secret/path'));
  assert.ok(!text.includes('stack'));
  assert.equal(log.detail['errorClass'], 'Error');
  // Lease released on unexpected failure.
  assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active, null);
  assert.equal(h.backdrop.commitCount('repo-1'), 0);
});
