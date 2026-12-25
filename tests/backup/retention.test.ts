import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_TIME,
  OWNER_PROOF,
  OPERATOR_SESSION,
  assertLog,
  assertNoCanaries,
  assertOutcomeRefusal,
  allCanaries,
  asRepositoryId,
  asRestoreId,
  createHarness,
  makeAuthority,
  makeCtx,
  makeExportSnapshot,
  writeInput,
} from './fixtures.ts';

function tenantRecord(
  state: 'active' | 'deletion_requested' | 'deleted',
  deletionRequestedAt?: string,
): {
  tenantId: string;
  wikiId: string;
  databaseId: string;
  state: 'active' | 'provisioning' | 'deletion_requested' | 'deleted';
  createdAt: string;
  deletionRequestedAt?: string;
} {
  return {
    tenantId: 't-1',
    wikiId: 'w-1',
    databaseId: 'db-t-1',
    state,
    createdAt: BASE_TIME,
    ...(deletionRequestedAt !== undefined ? { deletionRequestedAt } : {}),
  };
}

test('BKP-UT-33/53 D-17 retention window pre-window refusal and post-window multi-repository sweep', async () => {
  const bindings = [
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: 'repo-2', tenantId: 't-1', wikiId: 'w-1', primary: false },
  ];
  const h = createHarness({ bindings });
  // Two snapshots per repository.
  const idsByRepo = new Map<string, string[]>();
  for (const repoId of ['repo-1', 'repo-2']) {
    const ids: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      h.clock.advanceMs(1000);
      h.exportPort.setSnapshot(
        makeExportSnapshot({
          watermark: String(Number(repoId.slice(-1)) * 100 + i),
        }),
      );
      const out = await h.service.writeSnapshot(
        writeInput({ repositoryId: repoId as never }) as never,
      );
      assert.equal(out.ok, true);
      if (!out.ok || out.value.status !== 'written') return;
      ids.push(out.value.snapshot.snapshotId);
    }
    idsByRepo.set(repoId, ids);
  }
  // Quarantine w-1 via whole-store restore; deletion sweep must still be allowed.
  const snapshotForRestore = asSnapshotForRestore(idsByRepo.get('repo-1')?.[1] ?? '');
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: snapshotForRestore,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)), true);

  // Soft-delete at T0; key record moves to pending_destroy (allowed for sweep rotation).
  const t0 = h.clock.now();
  h.identity.seedTenant(tenantRecord('deletion_requested', t0));
  const record = h.keyCustody.getKey('w-1', 't-1');
  h.keyCustody.seedWikiKey('w-1', 't-1', 'client_escrow_wrapped', {
    state: 'pending_destroy',
    generation: record?.repositoryKeyGeneration ?? 1,
  });
  const issueBefore = h.keyCustody.issueCalls.length;
  const leaseBefore = h.leaseBacking.snapshot(asRepositoryId('repo-1')).tokenCounter;

  // T0 + 29 days: pre-window refuses forbidden deletion.retention_window with zero mutation.
  h.clock.advanceDays(29);
  h.logs.entries.length = 0;
  const ctxPre = makeCtx();
  const pre = await h.service.pruneSnapshots({
    ctx: ctxPre,
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'deleted_wiki_generations',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(pre, { refusal: 'forbidden', subject: 'deletion.retention_window' });
  assert.equal(h.backdrop.snapshotIds('repo-1').length, 2);
  assert.equal(h.backdrop.snapshotIds('repo-2').length, 2);
  assert.equal(h.backdrop.repackCount('repo-1'), 0);
  assert.equal(h.backdrop.repackCount('repo-2'), 0);
  assert.equal(h.backdrop.keyGeneration('repo-1'), 1);
  assert.equal(h.backdrop.keyGeneration('repo-2'), 1);
  assert.equal(h.keyCustody.issueCalls.length, issueBefore);
  assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).tokenCounter, leaseBefore);
  assertLog(h.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'pruneSnapshots',
    refusal: 'forbidden',
    subject: 'deletion.retention_window',
    ctx: ctxPre,
  });

  // Exactly T0 + 30 days: sweep succeeds across both bound repositories; quarantine remains.
  h.clock.advanceDays(1);
  h.logs.entries.length = 0;
  const ctxPost = makeCtx();
  const post = await h.service.pruneSnapshots({
    ctx: ctxPost,
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'deleted_wiki_generations',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(post.ok, true);
  if (!post.ok || post.value.mode !== 'deleted_wiki_generations') return;
  assert.equal(post.value.repositories.length, 2);
  assert.deepEqual(
    post.value.repositories.map((r) => r.repositoryId),
    ['repo-1', 'repo-2'],
  );
  for (const repoResult of post.value.repositories) {
    assert.equal(repoResult.repacked, true);
    assert.equal(repoResult.residueVerified, true);
    assert.equal(repoResult.keyGenerationRotated, true);
    assert.equal(repoResult.remainingSnapshotCount, 0);
    assert.equal(repoResult.deletedSnapshotIds.length, 2);
  }
  assert.deepEqual(h.backdrop.snapshotIds('repo-1'), []);
  assert.deepEqual(h.backdrop.snapshotIds('repo-2'), []);
  assert.equal(h.backdrop.repackCount('repo-1'), 1);
  assert.equal(h.backdrop.repackCount('repo-2'), 1);
  assert.equal(h.backdrop.keyGeneration('repo-1'), 2);
  assert.equal(h.backdrop.keyGeneration('repo-2'), 2);
  assert.equal(h.backdrop.chunkCount('repo-1'), 0);
  assert.equal(h.backdrop.chunkCount('repo-2'), 0);
  // Evidence only: no D-29 publication tombstone/global completion claim fields.
  const rawResult = post.value as unknown as Record<string, unknown>;
  assert.equal(rawResult['tombstonePropagation'], undefined);
  assert.equal(rawResult['completionBlockedBy'], undefined);
  // Quarantine is not released or blocked by deletion sweep.
  assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)), true);
  const log = assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.snapshot.pruned',
    operation: 'pruneSnapshots',
    ctx: ctxPost,
    detailSubset: {
      mode: 'deleted_wiki_generations',
      repositoryCount: 2,
      deletedSnapshotCount: 4,
      rotatedCount: 2,
    },
  });
  assertNoCanaries(log, allCanaries());
});

function asSnapshotForRestore(id: string): import('../../src/backup/ports/backup-repository-port.ts').SnapshotId {
  return id as import('../../src/backup/ports/backup-repository-port.ts').SnapshotId;
}

test('BKP-UT-33 configurable retention window and malformed/refusal guards', async () => {
  // Configurable window 10 days.
  {
    const h = createHarness({ retentionWindowDays: 10 });
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    const t0 = h.clock.now();
    h.identity.seedTenant(tenantRecord('deletion_requested', t0));
    h.clock.advanceDays(9);
    const pre = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(pre, { refusal: 'forbidden', subject: 'deletion.retention_window' });
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
    h.clock.advanceDays(1);
    const post = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assert.equal(post.ok, true);
    assert.deepEqual(h.backdrop.snapshotIds('repo-1'), []);
  }
  // Active tenant (deletion never requested) refuses deletion.retention_window.
  {
    const h = createHarness();
    const outcome = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', subject: 'deletion.retention_window' });
    assert.equal(h.backdrop.repackCount('repo-1'), 0);
    assert.equal(h.keyCustody.issueCalls.length, 0);
  }
  // Identity getTenantRecord refusal propagates and mutates nothing.
  {
    const h = createHarness();
    h.identity.tenantHandler = () => ({ ok: false, refusal: 'forbidden' });
    const outcome = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden' });
    assert.equal(h.backdrop.repackCount('repo-1'), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'pruneSnapshots',
      refusal: 'forbidden',
    });
  }
});

test('BKP-UT-54 deleted-wiki multi-repo sweep preserves retained shared chunks and verifies residue', async () => {
  const bindings = [
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-2', primary: true },
  ];
  const h = createHarness({ bindings });
  h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
  const sharedDoc = {
    kind: 'document',
    itemId: 'shared',
    revision: 'r1',
    payload: { body: 'SHARED_PAYLOAD_'.repeat(50) },
  };
  h.exportPort.setSnapshot(
    makeExportSnapshot({
      wikiId: 'w-1',
      items: [
        sharedDoc,
        { kind: 'fact', itemId: 'w1-only', revision: 'r1', payload: { body: 'W1_UNIQUE_'.repeat(30) } },
      ],
    }),
  );
  const a = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(a.ok, true);
  if (!a.ok || a.value.status !== 'written') return;
  const authorityB = makeAuthority({ wikiId: 'w-2', authorityRef: 'auth-w-2' });
  h.exportPort.setSnapshot(
    makeExportSnapshot({
      wikiId: 'w-2',
      items: [
        sharedDoc,
        { kind: 'fact', itemId: 'w2-only', revision: 'r1', payload: { body: 'W2_UNIQUE_'.repeat(30) } },
      ],
    }),
  );
  const b = await h.service.writeSnapshot(writeInput({ authority: authorityB, wikiId: 'w-2' }) as never);
  assert.equal(b.ok, true);
  if (!b.ok || b.value.status !== 'written') return;
  const snapshotA = a.value.snapshot.snapshotId;
  const snapshotB = b.value.snapshot.snapshotId;
  const summaryA = h.backdrop.snapshotSummary('repo-1', snapshotA) as {
    readonly chunkRefs: readonly { readonly chunkId: string }[];
  };
  const summaryB = h.backdrop.snapshotSummary('repo-1', snapshotB) as {
    readonly chunkRefs: readonly { readonly chunkId: string }[];
  };
  const refsB = new Set(summaryB.chunkRefs.map((r) => r.chunkId));
  const refsA = summaryA.chunkRefs.map((r) => r.chunkId);
  const sharedChunk = refsA.find((id) => refsB.has(id));
  const uniqueA = refsA.find((id) => !refsB.has(id));
  assert.ok(sharedChunk !== undefined);
  assert.ok(uniqueA !== undefined);

  const t0 = h.clock.now();
  h.identity.seedTenant(tenantRecord('deletion_requested', t0));
  h.clock.advanceDays(30);
  h.logs.entries.length = 0;
  const swept = await h.service.pruneSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'deleted_wiki_generations',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(swept.ok, true);
  if (!swept.ok || swept.value.mode !== 'deleted_wiki_generations') return;
  assert.equal(swept.value.repositories.length, 1);
  const repoResult = swept.value.repositories[0];
  assert.deepEqual(repoResult?.deletedSnapshotIds, [snapshotA]);
  assert.equal(repoResult?.remainingSnapshotCount, 0);
  assert.equal(repoResult?.keyGenerationRotated, true);
  // Shared chunk preserved for retained wiki B; wiki-A unique chunk removed.
  assert.equal(h.backdrop.chunkExists('repo-1', sharedChunk), true);
  assert.equal(h.backdrop.chunkExists('repo-1', uniqueA), false);
  assert.deepEqual(h.backdrop.snapshotIds('repo-1'), [snapshotB]);
  const verifyB = await h.service.verifySnapshot({
    ctx: makeCtx(),
    authority: authorityB,
    wikiId: 'w-2',
    snapshotId: snapshotB,
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(verifyB.ok, true);
  // Pre-window repeated sweep has no deletion/repack/rotation side effects.
  const h2 = createHarness({ bindings });
  h2.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
  h2.exportPort.setSnapshot(makeExportSnapshot({ wikiId: 'w-1' }));
  const w = await h2.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  const t = h2.clock.now();
  h2.identity.seedTenant(tenantRecord('deletion_requested', t));
  h2.clock.advanceDays(29);
  const pre = await h2.service.pruneSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'deleted_wiki_generations',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(pre, { refusal: 'forbidden', subject: 'deletion.retention_window' });
  assert.equal(h2.backdrop.repackCount('repo-1'), 0);
  assert.equal(h2.backdrop.keyGeneration('repo-1'), 1);
  assert.equal(h2.backdrop.snapshotIds('repo-1').length, 1);
});

test('BKP-UT-38 post-window repository write fault fails closed without false residue/rotation evidence', async () => {
  const h = createHarness();
  const w = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  const t0 = h.clock.now();
  h.identity.seedTenant(tenantRecord('deletion_requested', t0));
  h.clock.advanceDays(30);
  h.faults.failAlways('fault.backup.repository_write');
  h.logs.entries.length = 0;
  const outcome = await h.service.pruneSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'deleted_wiki_generations',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(outcome, { refusal: 'upstream_unavailable' });
  assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
  assert.equal(h.backdrop.keyGeneration('repo-1'), 1);
  assert.equal(h.backdrop.repackCount('repo-1'), 0);
  assertLog(h.logs, 0, {
    level: 'error',
    event: 'backup.refusal',
    operation: 'pruneSnapshots',
    refusal: 'upstream_unavailable',
  });
});
