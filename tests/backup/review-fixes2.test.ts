import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_TIME,
  OWNER_PROOF,
  OPERATOR_SESSION,
  asRepositoryId,
  asRestoreId,
  asSnapshotId,
  assertLog,
  assertOutcomeRefusal,
  authorityFor,
  createHarness,
  makeAuthority,
  makeCtx,
  makeExportSnapshot,
  seedRestored,
  sleep,
  wrapWithOverrides,
  writeInput,
} from './fixtures.ts';
import type {
  BackupLogRecord,
  OperationContext,
  RestoreQuarantineDirective,
  SnapshotId,
} from '../../src/backup/ports/backup-repository-port.ts';
import type { ResolvedAuthority } from '../../src/backup/ports/backup-repository-port.ts';
import { BackupRepositoryService } from '../../src/backup/service/backup-repository-service.ts';
import { DefaultQuarantineRegistry } from '../../src/backup/restore/quarantine-registry.ts';
import type { RestoreRecord } from '../../src/backup/restore/quarantine-store.ts';
import {
  InMemoryRepositoryLeaseStore,
  isFencingTokenOlder,
  isValidFencingToken,
  parseFencingToken,
  parseFencingTokenSequence,
} from '../../src/backup/repository/lease-store.ts';
import type {
  RepositoryBinding,
} from '../../src/backup/repository/repository-binding.ts';

function stripCtx(record: BackupLogRecord): BackupLogRecord {
  return { ...record, requestId: 'x', correlationId: 'x' };
}

function copyRecord(record: RestoreRecord): RestoreRecord {
  return {
    ...record,
    affectedWikiIds: [...record.affectedWikiIds],
    perWikiState: new Map(record.perWikiState),
    ...(record.perWikiReconciledAt
      ? { perWikiReconciledAt: new Map(record.perWikiReconciledAt) }
      : {}),
    ...(record.scopeTenants ? { scopeTenants: new Map(record.scopeTenants) } : {}),
    quarantine: {
      ...record.quarantine,
      affectedWikiIds: [...record.quarantine.affectedWikiIds],
    },
  };
}

function makeSimpleRecord(input: {
  readonly restoreId: string;
  readonly tenantId?: string;
  readonly wikiId: string;
  readonly affectedWikiIds?: readonly string[];
  readonly repositoryId?: string;
  readonly snapshotId?: string;
}): RestoreRecord {
  const tenantId = input.tenantId ?? 't-1';
  const affected = input.affectedWikiIds ?? [input.wikiId];
  const restoreId = asRestoreId(input.restoreId);
  const repositoryId = asRepositoryId(input.repositoryId ?? 'repo-1');
  const snapshotId = asSnapshotId(input.snapshotId ?? `s-${input.restoreId}`);
  const directive: RestoreQuarantineDirective = {
    restoreId,
    repositoryId,
    snapshotId,
    wikiId: input.wikiId,
    affectedWikiIds: [...affected],
    state: 'quarantined',
    durable: true,
    persistedAt: BASE_TIME,
  };
  const provenance = {
    wikiId: input.wikiId,
    wikiName: `Wiki ${input.wikiId}`,
    watermark: '42',
    format: 'provident-graph/1' as const,
    formatVersion: 1 as const,
    perItemRevisions: [],
    counts: { documents: 0, facts: 0, ignoredUnknown: 0 },
    capturedAt: BASE_TIME,
  };
  return {
    restoreId,
    repositoryId,
    snapshotId,
    wikiId: input.wikiId,
    tenantId,
    affectedWikiIds: [...affected],
    scope: 'whole_store',
    perWikiState: new Map(affected.map((w) => [w, 'quarantined' as const])),
    quarantine: directive,
    restoreAuthorization: {
      restoreAuthorityId: `restore-auth-${input.restoreId}`,
      restoreId,
      affectedWikiIds: [...affected],
      authorityKind: 'system_operator',
      issuedAt: BASE_TIME,
      expiresAt: new Date(Date.parse(BASE_TIME) + 3_600_000).toISOString(),
      state: 'active',
    },
    restoreResult: {
      restoreId,
      repositoryId,
      snapshotId,
      wikiId: input.wikiId,
      affectedWikiIds: [...affected],
      scope: 'whole_store',
      state: 'quarantined',
      quarantine: directive,
      provenance: provenance as never,
      restoredAt: BASE_TIME,
    },
    createdAt: BASE_TIME,
    scopeTenants: new Map(affected.map((w) => [w, tenantId])),
  };
}

async function setupMultiWikiRestore(): Promise<{
  readonly h: ReturnType<typeof createHarness>;
  readonly snapshotId: SnapshotId;
  readonly authorityA: ResolvedAuthority;
  readonly authorityB: ResolvedAuthority;
  readonly targetRef: string;
}> {
  const h = createHarness();
  const w = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  if (!w.ok || w.value.status !== 'written') throw new Error('write failed');
  const snapshotId = w.value.snapshot.snapshotId;
  assert.equal(
    h.backdrop.tamperAffectedWikiIds(
      'repo-1',
      snapshotId,
      ['w-1', 'w-2'],
      h.keyCustody.keyMaterialFor('w-1', 't-1'),
    ),
    true,
  );
  h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
  const authorityA = makeAuthority();
  const authorityB = authorityFor('w-2', 't-1');
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: authorityA,
    keyAuthorities: [authorityA, authorityB],
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  return {
    h,
    snapshotId,
    authorityA,
    authorityB,
    targetRef: 'restore-target:t-1:w-1:r-1',
  };
}

test('BKP-REV2-01 reconciled and partially reconciled replay never re-stages/re-activates or resets progress', async () => {
  // Fully reconciled + lost staging replay returns existing result with no
  // staging/activation/key calls and no reconciliation reset.
  {
    const h = createHarness();
    const { snapshotId, targetRef } = await seedRestored(h);
    const reconciled = await h.service.reconcileRestore({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assert.equal(reconciled.ok, true);
    const reconciledRecordBefore = h.quarantineBacking.getByRestoreId('r-1');
    assert.ok(reconciledRecordBefore?.reconciledAt);
    // Simulate lost restore staging.
    h.backdrop.deleteStagedRestore(targetRef);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.backdrop.isRestoreVisible(targetRef), false);
    assert.equal(
      await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)),
      false,
    );
    h.logs.entries.length = 0;
    const keyCallsBefore = {
      getKey: h.keyCustody.getKeyRecordCalls.length,
      issue: h.keyCustody.issueCalls.length,
      redeem: h.keyCustody.redeemCalls.length,
    };
    const replay = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assert.equal(replay.ok, true);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.backdrop.isRestoreVisible(targetRef), false);
    assert.equal(h.quarantineBacking.count(), 1);
    const after = h.quarantineBacking.getByRestoreId('r-1');
    assert.equal(after?.reconciledAt, reconciledRecordBefore?.reconciledAt);
    assert.equal(after?.perWikiState.get('w-1'), 'reconciled');
    assert.equal(
      await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)),
      false,
    );
    assert.equal(h.keyCustody.getKeyRecordCalls.length, keyCallsBefore.getKey);
    assert.equal(h.keyCustody.issueCalls.length, keyCallsBefore.issue);
    assert.equal(h.keyCustody.redeemCalls.length, keyCallsBefore.redeem);
    assertLog(h.logs, 0, {
      level: 'info',
      event: 'backup.restore.completed',
      operation: 'restoreStore',
      detailSubset: { replay: true, reconciled: true },
    });
  }

  // Partial reconciliation replay fails closed quarantined with no staging,
  // activation, overwrite, key calls or quarantine bypass.
  {
    const { h, snapshotId, authorityA, authorityB, targetRef } =
      await setupMultiWikiRestore();
    const recA = await h.service.reconcileRestore({
      ctx: makeCtx(),
      authority: authorityA,
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assert.equal(recA.ok, true);
    const before = h.quarantineBacking.getByRestoreId('r-1');
    assert.equal(before?.perWikiState.get('w-1'), 'reconciled');
    assert.equal(before?.perWikiState.get('w-2'), 'quarantined');
    assert.equal(before?.reconciledAt, undefined);
    // Simulate lost staging so replay must not recreate/activate it.
    h.backdrop.deleteStagedRestore(targetRef);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.backdrop.isRestoreVisible(targetRef), false);
    h.logs.entries.length = 0;
    const keyCallsBefore = {
      getKey: h.keyCustody.getKeyRecordCalls.length,
      issue: h.keyCustody.issueCalls.length,
      redeem: h.keyCustody.redeemCalls.length,
    };
    const replay = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: authorityA,
      keyAuthorities: [authorityA, authorityB],
      wikiId: 'w-1',
      snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(replay, { refusal: 'quarantined', subject: 'restore.quarantine' });
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.backdrop.isRestoreVisible(targetRef), false);
    assert.equal(h.quarantineBacking.count(), 1);
    const after = h.quarantineBacking.getByRestoreId('r-1');
    assert.equal(after?.perWikiState.get('w-1'), 'reconciled');
    assert.equal(after?.perWikiState.get('w-2'), 'quarantined');
    assert.equal(after?.reconciledAt, undefined);
    assert.equal(h.keyCustody.getKeyRecordCalls.length, keyCallsBefore.getKey);
    assert.equal(h.keyCustody.issueCalls.length, keyCallsBefore.issue);
    assert.equal(h.keyCustody.redeemCalls.length, keyCallsBefore.redeem);
    assert.equal(
      await h.quarantine.isQuarantined('w-2', 't-1').then((o) => (o.ok ? o.value : true)),
      true,
    );
    const writeB = await h.service.writeSnapshot(
      writeInput({ authority: authorityB, wikiId: 'w-2' }) as never,
    );
    assertOutcomeRefusal(writeB, { refusal: 'quarantined', subject: 'restore.quarantine' });
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'quarantined',
      subject: 'restore.quarantine',
      detailSubset: { reconciledCount: 1, quarantinedCount: 1 },
    });
  }
});

test('BKP-REV2-02 forged secondary authority refusal is identical whether secondary wiki is quarantined or not', async () => {
  const prepare = async (quarantineSecondary: boolean) => {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') throw new Error('write failed');
    const snapshotId = w.value.snapshot.snapshotId;
    h.backdrop.tamperAffectedWikiIds(
      'repo-1',
      snapshotId,
      ['w-1', 'w-2'],
      h.keyCustody.keyMaterialFor('w-1', 't-1'),
    );
    h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
    if (quarantineSecondary) {
      const committed = await h.quarantineStore.commitRestoreAtomically(
        makeSimpleRecord({
          restoreId: 'r-existing',
          wikiId: 'w-2',
          affectedWikiIds: ['w-2'],
          snapshotId: 's-existing',
        }),
      );
      assert.equal(committed.ok, true);
      assert.equal(
        await h.quarantine.isQuarantined('w-2', 't-1').then((o) => (o.ok ? o.value : true)),
        true,
      );
    }
    const forgedSecondary = authorityFor('w-2', 't-1', {
      authorityRef: 'forged-secondary',
      principalId: 'forged-b',
    });
    h.identity.actionHandler = (input) =>
      input.authority.authorityRef === 'forged-secondary'
        ? { ok: false, refusal: 'forbidden' }
        : undefined;
    const keyCallsBefore = {
      getKey: h.keyCustody.getKeyRecordCalls.length,
      issue: h.keyCustody.issueCalls.length,
      redeem: h.keyCustody.redeemCalls.length,
    };
    h.logs.entries.length = 0;
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      keyAuthorities: [makeAuthority(), forgedSecondary],
      wikiId: 'w-1',
      snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', field: 'authority' });
    assert.equal(h.keyCustody.getKeyRecordCalls.length, keyCallsBefore.getKey);
    assert.equal(h.keyCustody.issueCalls.length, keyCallsBefore.issue);
    assert.equal(h.keyCustody.redeemCalls.length, keyCallsBefore.redeem);
    assert.equal(h.logs.entries.length, 1);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'forbidden',
      field: 'authority',
    });
    return {
      outcome,
      log: stripCtx(h.logs.entries[0] as BackupLogRecord),
      secondaryQuarantined: quarantineSecondary
        ? await h.quarantine.isQuarantined('w-2', 't-1').then((o) => (o.ok ? o.value : true))
        : false,
      records: h.quarantineBacking.count(),
    };
  };
  const clean = await prepare(false);
  const quarantined = await prepare(true);
  assert.deepEqual(quarantined.outcome, clean.outcome);
  assert.deepEqual(quarantined.log, clean.log);
  assert.equal(clean.secondaryQuarantined, false);
  assert.equal(quarantined.secondaryQuarantined, true);
  assert.equal(clean.records, 0);
  assert.equal(quarantined.records, 1); // existing quarantine untouched, no r-1 record
});

function delayedFactory(
  h: ReturnType<typeof createHarness>,
  method: string,
  delayMs: number,
): unknown {
  const baseFactory = h.factory;
  return wrapWithOverrides(baseFactory, {
    open(binding: unknown, clock: unknown, faults: unknown) {
      const real = baseFactory.open(binding as never, clock as never, faults as never);
      return wrapWithOverrides(real as object, {
        [method]: async (...args: unknown[]) => {
          await sleep(delayMs);
          const fn = (real as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[
            method
          ];
          if (fn === undefined) throw new Error(`missing method ${method}`);
          return fn.apply(real, args);
        },
      });
    },
  });
}

test('BKP-REV2-03 late-resolving mutations stay fenced/no-mutation, hung binding times out, operation deadline is shared', async () => {
  // Late-resolving commitSnapshot after timeout must not mutate.
  {
    const h = createHarness();
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryFactory: delayedFactory(h, 'commitSnapshot', 1000) as never,
      requestTimeoutMs: 500,
    });
    h.logs.entries.length = 0;
    const outcome = await svc.writeSnapshot(writeInput({ posture: 'additive' }) as never);
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.equal(outcome.value.status, 'deferred');
    const held = h.leaseBacking.snapshot(asRepositoryId('repo-1')).active;
    assert.ok(held);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.snapshot.deferred',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
      detailSubset: {
        reason: 'timeout',
        ambiguousMutation: true,
        recoveryRequired: true,
        fencingRetained: true,
      },
    });
    await sleep(1200);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 0);
    const stillHeld = h.leaseBacking.snapshot(asRepositoryId('repo-1')).active;
    assert.equal(stillHeld?.fencingToken, held?.fencingToken);
    // After lease TTL expiry, a new operation takes over with a greater fence.
    h.clock.advanceMs(31_000);
    const recovered = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(recovered.ok, true);
    if (recovered.ok) assert.equal(recovered.value.status, 'written');
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
    assert.ok(
      (parseFencingTokenSequence(h.backdrop.lastCommittedFence('repo-1') ?? '') ?? 0) >
        parseFencingTokenSequence(held?.fencingToken ?? ''),
    );
  }

  // Late-resolving prune delete after timeout must not delete.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryFactory: delayedFactory(h, 'deleteSnapshotsAndRepack', 1000) as never,
      requestTimeoutMs: 500,
    });
    h.logs.entries.length = 0;
    const pruned = await svc.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [snapshotId],
      expectedLatestSnapshotId: snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(pruned, { refusal: 'upstream_unavailable' });
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active !== null, true);
    await sleep(1200);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
    assert.equal(h.backdrop.repackCount('repo-1'), 0);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'pruneSnapshots',
      refusal: 'upstream_unavailable',
      detailSubset: {
        reason: 'timeout',
        ambiguousMutation: true,
        recoveryRequired: true,
        fencingRetained: true,
      },
    });
  }

  // Late-resolving durable restore commit after timeout must not create record.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const baseStore = h.quarantineStore;
    const delayedStore = wrapWithOverrides(baseStore as object, {
      commitRestoreAtomically: async (...args: unknown[]) => {
        await sleep(1000);
        return (
          baseStore.commitRestoreAtomically as unknown as (
            ...a: unknown[]
          ) => Promise<unknown>
        ).apply(baseStore, args);
      },
    });
    const svc = new BackupRepositoryService({
      ...h.deps,
      quarantineStore: delayedStore as never,
      quarantine: new DefaultQuarantineRegistry(delayedStore as never),
      requestTimeoutMs: 500,
    });
    h.logs.entries.length = 0;
    const restored = await svc.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(restored, { refusal: 'upstream_unavailable' });
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active !== null, true);
    await sleep(1200);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), false);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'upstream_unavailable',
      detailSubset: {
        reason: 'timeout',
        ambiguousMutation: true,
        recoveryRequired: true,
        fencingRetained: true,
      },
    });
  }

  // Hung binding resolution times out across write/restore with no repo/key/lease mutation.
  {
    const h = createHarness();
    const hungBindings = wrapWithOverrides(h.deps.repositoryBinding as object, {
      resolve: () => new Promise(() => {}),
      listBoundRepositories: () => new Promise(() => {}),
    });
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryBinding: hungBindings as never,
      requestTimeoutMs: 50,
    });
    h.logs.entries.length = 0;
    const additive = await svc.writeSnapshot(writeInput({ posture: 'additive' }) as never);
    assert.equal(additive.ok, true);
    if (additive.ok) assert.equal(additive.value.status, 'deferred');
    const direct = await svc.writeSnapshot(writeInput({ posture: 'direct' }) as never);
    assertOutcomeRefusal(direct, { refusal: 'upstream_unavailable' });
    const restored = await svc.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: asSnapshotId('s-1'),
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(restored, { refusal: 'upstream_unavailable' });
    assert.equal(h.exportPort.pullCalls.length, 0);
    assert.equal(h.keyCustody.getKeyRecordCalls.length, 0);
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.keyCustody.redeemCalls.length, 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).tokenCounter, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.quarantineBacking.count(), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.snapshot.deferred',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
      detailSubset: { reason: 'timeout' },
    });
    assertLog(h.logs, 1, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
      detailSubset: { reason: 'timeout' },
    });
    assertLog(h.logs, 2, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'upstream_unavailable',
      detailSubset: { reason: 'timeout' },
    });
  }

  // Operation deadline reaches hung repository read after binding resolution:
  // deterministic outcome/reason assertion (no tight real-time elapsed bound).
  {
    const h = createHarness();
    const baseBindings = h.deps.repositoryBinding;
    let bindingResolved = false;
    let listCalled = false;
    const observedBindings = wrapWithOverrides(baseBindings as object, {
      resolve: async (...args: unknown[]) => {
        const resolved = await (
          baseBindings.resolve as unknown as (...a: unknown[]) => Promise<unknown>
        ).apply(baseBindings, args);
        bindingResolved = true;
        return resolved;
      },
    });
    const hanging = wrapWithOverrides(h.factory as object, {
      open(binding: unknown, clock: unknown, faults: unknown) {
        const real = h.factory.open(binding as never, clock as never, faults as never);
        return wrapWithOverrides(real as object, {
          listCommittedSnapshots: () => {
            listCalled = true;
            return new Promise(() => {});
          },
        });
      },
    });
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryBinding: observedBindings as never,
      repositoryFactory: hanging as never,
      requestTimeoutMs: 120,
    });
    h.logs.entries.length = 0;
    const started = Date.now();
    const outcome = await svc.writeSnapshot(writeInput({ posture: 'direct' }) as never);
    const elapsed = Date.now() - started;
    assertOutcomeRefusal(outcome, { refusal: 'upstream_unavailable' });
    assert.equal(bindingResolved, true);
    assert.equal(listCalled, true);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
      detailSubset: { reason: 'timeout' },
    });
    // Generous non-flaky sanity bound only (proves bounded timeout, not tight timing).
    assert.ok(elapsed < 30_000, `bounded timeout expected, elapsed=${elapsed}ms`);
  }
});

test('BKP-REV2-04 strict D-27 order before key posture and invalid-proof known/unknown no oracle', async () => {
  // Instrument call order across identity and key custody ports.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    const events: string[] = [];
    const wrappedIdentity = wrapWithOverrides(h.identity as object, {
      authorizeSystemRestore: (input: unknown) => {
        events.push('authorizeSystemRestore');
        return (h.identity.authorizeSystemRestore as unknown as (i: unknown) => Promise<unknown>)(input);
      },
      authorizeAction: (input: unknown) => {
        events.push('authorizeAction');
        return (h.identity.authorizeAction as unknown as (i: unknown) => Promise<unknown>)(input);
      },
    });
    const wrappedKeyCustody = wrapWithOverrides(h.keyCustody as object, {
      getKeyRecord: (input: unknown) => {
        events.push('getKeyRecord');
        return (h.keyCustody.getKeyRecord as unknown as (i: unknown) => Promise<unknown>)(input);
      },
      issueRepositoryKeyCapability: (input: unknown) => {
        events.push('issueCapability');
        return (
          h.keyCustody.issueRepositoryKeyCapability as unknown as (i: unknown) => Promise<unknown>
        )(input);
      },
      redeemRepositoryKeyCapability: (input: unknown) => {
        events.push('redeemCapability');
        return (
          h.keyCustody.redeemRepositoryKeyCapability as unknown as (i: unknown) => Promise<unknown>
        )(input);
      },
    });
    const svc = new BackupRepositoryService({
      ...h.deps,
      identity: wrappedIdentity as never,
      keyCustody: wrappedKeyCustody as never,
    });
    const restored = await svc.restoreStore({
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
    assert.equal(events[0], 'authorizeSystemRestore');
    const authIndex = events.indexOf('authorizeSystemRestore');
    for (const later of ['authorizeAction', 'getKeyRecord', 'issueCapability', 'redeemCapability']) {
      const idx = events.indexOf(later);
      assert.ok(idx > authIndex, `expected ${later} after authorizeSystemRestore (${events.join(',')})`);
    }
  }

  // Invalid proof known vs unknown restore snapshots return identical refusal
  // before snapshot lookup (with non-mutating metadata proof seam), zero key
  // capability issuance/redemption and no record/staging.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    h.keyCustody.verifyProofCalls = 0;
    const decryptIssuesBefore = h.keyCustody.issueCalls.filter(
      (c) => c.operation === 'repository.decrypt',
    ).length;
    const decryptRedeemsBefore = h.keyCustody.redeemCalls.filter(
      (c) => c.operation === 'repository.decrypt',
    ).length;
    h.logs.entries.length = 0;
    const ctx = makeCtx();
    const badProof = { method: 'totp' as const, proof: 'KNOWN_UNKNOWN_INVALID_PROOF' };
    const known = await h.service.restoreStore({
      ctx,
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId,
      scope: 'whole_store',
      secondFactor: badProof,
    } as never);
    const unknown = await h.service.restoreStore({
      ctx,
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: asSnapshotId('s-999'),
      scope: 'whole_store',
      secondFactor: badProof,
    } as never);
    assertOutcomeRefusal(known, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });
    assert.deepEqual(unknown, known);
    assert.equal(h.keyCustody.verifyProofCalls, 2);
    assert.equal(
      h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length,
      decryptIssuesBefore,
    );
    assert.equal(
      h.keyCustody.redeemCalls.filter((c) => c.operation === 'repository.decrypt').length,
      decryptRedeemsBefore,
    );
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 2);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.logs.entries.length, 2);
    assert.deepEqual(
      stripCtx(h.logs.entries[0] as BackupLogRecord),
      stripCtx(h.logs.entries[1] as BackupLogRecord),
    );
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'escrow_factor_required',
      subject: 'escrow.factor',
    });
  }
});

test('BKP-REV2-05 generation sweep retry is idempotent per repository and zero-generation skips counters', async () => {
  // Existing retry scenario: partial failure then retry and repeated sweep keep counters stable.
  {
    const bindings = [
      { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
      { repositoryId: 'repo-2', tenantId: 't-1', wikiId: 'w-1', primary: false },
    ];
    const h = createHarness({ bindings });
    for (const repoId of ['repo-1', 'repo-2']) {
      const w = await h.service.writeSnapshot(writeInput({ repositoryId: repoId as never }) as never);
      assert.equal(w.ok, true);
    }
    const t0 = h.clock.now();
    h.identity.seedTenant({
      tenantId: 't-1',
      wikiId: 'w-1',
      databaseId: 'db-t-1',
      state: 'deletion_requested',
      createdAt: BASE_TIME,
      deletionRequestedAt: t0,
    });
    h.clock.advanceDays(30);
    h.backdrop.failNextSweepMutation('repo-2');
    const first = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(first, { refusal: 'upstream_unavailable' });
    assert.equal(h.backdrop.repackCount('repo-1'), 1);
    assert.equal(h.backdrop.keyGeneration('repo-1'), 2);
    const retry = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assert.equal(retry.ok, true);
    if (retry.ok && retry.value.mode === 'deleted_wiki_generations') {
      assert.equal(retry.value.repositories.length, 2);
      const r1 = retry.value.repositories.find((r) => r.repositoryId === 'repo-1');
      const r2 = retry.value.repositories.find((r) => r.repositoryId === 'repo-2');
      assert.deepEqual(r1?.deletedSnapshotIds, []);
      assert.equal(r1?.keyGenerationRotated, true);
      assert.equal(r2?.deletedSnapshotIds.length, 1);
      assert.equal(r2?.keyGenerationRotated, true);
    }
    // Retry did not increment already-swept repo-1 again; repo-2 swept once.
    assert.equal(h.backdrop.repackCount('repo-1'), 1);
    assert.equal(h.backdrop.keyGeneration('repo-1'), 2);
    assert.equal(h.backdrop.repackCount('repo-2'), 1);
    assert.equal(h.backdrop.keyGeneration('repo-2'), 2);
    // Repeated sweep remains a stable no-op for both repositories.
    const repeated = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assert.equal(repeated.ok, true);
    if (repeated.ok && repeated.value.mode === 'deleted_wiki_generations') {
      assert.equal(repeated.value.repositories.length, 2);
      for (const repoResult of repeated.value.repositories) {
        assert.deepEqual(repoResult.deletedSnapshotIds, []);
        assert.equal(repoResult.repacked, true);
        assert.equal(repoResult.residueVerified, true);
        assert.equal(repoResult.keyGenerationRotated, true);
      }
    }
    assert.equal(h.backdrop.repackCount('repo-1'), 1);
    assert.equal(h.backdrop.keyGeneration('repo-1'), 2);
    assert.equal(h.backdrop.repackCount('repo-2'), 1);
    assert.equal(h.backdrop.keyGeneration('repo-2'), 2);
  }

  // Zero-generation repository is skipped (no repack/keyGeneration growth);
  // repeated sweep remains stable and reports truthful rotation evidence.
  {
    const bindings = [
      { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
      { repositoryId: 'repo-2', tenantId: 't-1', wikiId: 'w-1', primary: false },
    ];
    const h = createHarness({ bindings });
    const w = await h.service.writeSnapshot(writeInput({ repositoryId: 'repo-1' as never }) as never);
    assert.equal(w.ok, true);
    // repo-2 has zero generations.
    assert.equal(h.backdrop.snapshotIds('repo-2').length, 0);
    const t0 = h.clock.now();
    h.identity.seedTenant({
      tenantId: 't-1',
      wikiId: 'w-1',
      databaseId: 'db-t-1',
      state: 'deletion_requested',
      createdAt: BASE_TIME,
      deletionRequestedAt: t0,
    });
    h.clock.advanceDays(30);
    const sweep = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assert.equal(sweep.ok, true);
    if (sweep.ok && sweep.value.mode === 'deleted_wiki_generations') {
      const r1 = sweep.value.repositories.find((r) => r.repositoryId === 'repo-1');
      const r2 = sweep.value.repositories.find((r) => r.repositoryId === 'repo-2');
      assert.equal(r1?.deletedSnapshotIds.length, 1);
      assert.equal(r1?.keyGenerationRotated, true);
      assert.equal(r2?.deletedSnapshotIds.length, 0);
      assert.equal(r2?.keyGenerationRotated, false);
    }
    assert.equal(h.backdrop.repackCount('repo-1'), 1);
    assert.equal(h.backdrop.keyGeneration('repo-1'), 2);
    assert.equal(h.backdrop.repackCount('repo-2'), 0);
    assert.equal(h.backdrop.keyGeneration('repo-2'), 1);
    const repeated = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assert.equal(repeated.ok, true);
    assert.equal(h.backdrop.repackCount('repo-1'), 1);
    assert.equal(h.backdrop.keyGeneration('repo-1'), 2);
    assert.equal(h.backdrop.repackCount('repo-2'), 0);
    assert.equal(h.backdrop.keyGeneration('repo-2'), 1);
  }
});

test('BKP-REV2-06 record state/tamper consistency validation fails closed across fields', async () => {
  type Tamper = (record: RestoreRecord) => RestoreRecord;
  const quarantinedTampers: Array<{ readonly label: string; readonly tamper: Tamper }> = [
    {
      label: 'perWikiState missing affected wiki',
      tamper: (r) => {
        const c = copyRecord(r);
        const map = new Map(c.perWikiState);
        map.delete('w-1');
        return { ...c, perWikiState: map };
      },
    },
    {
      label: 'perWikiState extra wiki',
      tamper: (r) => {
        const c = copyRecord(r);
        const map = new Map(c.perWikiState);
        map.set('w-2', 'quarantined');
        return { ...c, perWikiState: map };
      },
    },
    {
      label: 'perWikiState invalid value',
      tamper: (r) => {
        const c = copyRecord(r);
        const map = new Map(c.perWikiState);
        map.set('w-1', 'pending' as never);
        return { ...c, perWikiState: map };
      },
    },
    {
      label: 'scopeTenants missing wiki',
      tamper: (r) => {
        const c = copyRecord(r);
        const map = new Map(c.scopeTenants ?? []);
        map.delete('w-1');
        return { ...c, scopeTenants: map };
      },
    },
    {
      label: 'scopeTenants extra wiki',
      tamper: (r) => {
        const c = copyRecord(r);
        const map = new Map(c.scopeTenants ?? []);
        map.set('w-2', 't-1');
        return { ...c, scopeTenants: map };
      },
    },
    {
      label: 'scopeTenants empty tenant',
      tamper: (r) => {
        const c = copyRecord(r);
        const map = new Map(c.scopeTenants ?? []);
        map.set('w-1', '');
        return { ...c, scopeTenants: map };
      },
    },
    {
      label: 'perWikiReconciledAt present while quarantined',
      tamper: (r) => {
        const c = copyRecord(r);
        return { ...c, perWikiReconciledAt: new Map([['w-1', BASE_TIME]]) };
      },
    },
    {
      label: 'reconciledAt set while not all reconciled',
      tamper: (r) => ({ ...copyRecord(r), reconciledAt: BASE_TIME }),
    },
  ];
  for (const c of quarantinedTampers) {
    const h = createHarness();
    await seedRestored(h);
    const tampered = c.tamper(h.quarantineBacking.getByRestoreId('r-1') as RestoreRecord);
    h.quarantineBacking.replaceRecord(tampered);
    const status = await h.service.getRestoreStatus({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assertOutcomeRefusal(status, { refusal: 'quarantined', subject: 'restore.quarantine' });
    const reconcile = await h.service.reconcileRestore({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assertOutcomeRefusal(reconcile, { refusal: 'quarantined', subject: 'restore.quarantine' });
    const write = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(write, { refusal: 'quarantined', subject: 'restore.quarantine' });
    assert.equal(
      h.quarantineBacking.getByRestoreId('r-1')?.perWikiState.get('w-1'),
      c.label === 'perWikiState missing affected wiki' ? undefined : c.label === 'perWikiState invalid value' ? 'pending' : 'quarantined',
    );
  }

  const reconciledTampers: Array<{ readonly label: string; readonly tamper: Tamper }> = [
    {
      label: 'reconciledAt missing while all reconciled',
      tamper: (r) => {
        const c = copyRecord(r);
        delete (c as unknown as Record<string, unknown>)['reconciledAt'];
        return c;
      },
    },
    {
      label: 'perWikiReconciledAt missing while reconciled',
      tamper: (r) => {
        const c = copyRecord(r);
        const { perWikiReconciledAt: _drop, ...rest } = c;
        return rest;
      },
    },
    {
      label: 'perWikiReconciledAt invalid timestamp',
      tamper: (r) => {
        const c = copyRecord(r);
        return { ...c, perWikiReconciledAt: new Map([['w-1', 'not-a-date']]) };
      },
    },
    {
      label: 'perWikiReconciledAt extra key',
      tamper: (r) => {
        const c = copyRecord(r);
        const map = new Map(c.perWikiReconciledAt ?? []);
        map.set('w-2', BASE_TIME);
        return { ...c, perWikiReconciledAt: map };
      },
    },
  ];
  for (const c of reconciledTampers) {
    const h = createHarness();
    await seedRestored(h);
    const rec = await h.service.reconcileRestore({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assert.equal(rec.ok, true);
    const tampered = c.tamper(h.quarantineBacking.getByRestoreId('r-1') as RestoreRecord);
    h.quarantineBacking.replaceRecord(tampered);
    const status = await h.service.getRestoreStatus({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assertOutcomeRefusal(status, { refusal: 'quarantined', subject: 'restore.quarantine' });
    const write = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(write, { refusal: 'quarantined', subject: 'restore.quarantine' });
    assert.equal(h.backdrop.restoreStagingCount(), 1);
  }
});

test('BKP-REV2-07 fencing token grammar and opaque/non-numeric token rejection are explicit', async () => {
  const invalidTokens = ['opaque-token', 'fence-', 'fence-abc', 'fence-0', '', '12345'];
  for (const token of invalidTokens) {
    const parsed = parseFencingToken(token);
    assert.equal(parsed.valid, false, token);
    assert.equal(Number.isNaN(parsed.sequence), true, token);
    assert.equal(isValidFencingToken(token), false, token);
    assert.equal(Number.isNaN(parseFencingTokenSequence(token)), true, token);
    assert.equal(isFencingTokenOlder(token, 'fence-000001'), true, token);
    assert.equal(isFencingTokenOlder('fence-000001', token), true, token);
  }
  assert.equal(parseFencingTokenSequence('fence-000001'), 1);
  assert.equal(parseFencingTokenSequence('fence-1000000'), 1_000_000);
  assert.equal(isFencingTokenOlder('fence-1000000', 'fence-999999'), false);
  assert.equal(isFencingTokenOlder('fence-999999', 'fence-1000000'), true);

  // Lease-store resume with opaque token is rejected explicitly.
  {
    const store = new InMemoryRepositoryLeaseStore();
    const first = await store.acquire({
      repositoryId: asRepositoryId('repo-1'),
      operation: 'writeSnapshot',
      holderId: 'holder-a',
      ttlSeconds: 60,
      now: BASE_TIME,
    });
    assert.equal(first.ok, true);
    const opaqueResume = await store.acquire({
      repositoryId: asRepositoryId('repo-1'),
      operation: 'writeSnapshot',
      holderId: 'holder-a',
      ttlSeconds: 60,
      now: BASE_TIME,
      resumeFencingToken: 'opaque-token',
    });
    assertOutcomeRefusal(opaqueResume, { refusal: 'snapshot_conflict' });
  }

  // Adapter explicitly rejects opaque lease token before any mutation.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    const binding: RepositoryBinding = {
      repositoryId: asRepositoryId('repo-1'),
      tenantId: 't-1',
      wikiId: 'w-1',
      format: 'restic',
      encryption: 'client-side',
      chunking: 'content-defined',
    };
    const adapter = h.factory.open(binding, h.clock, h.faults);
    const opaqueLease = {
      repositoryId: asRepositoryId('repo-1'),
      holderId: 'opaque-holder',
      fencingToken: 'opaque-token',
      acquiredAt: BASE_TIME,
      expiresAt: new Date(Date.parse(BASE_TIME) + 3_600_000).toISOString(),
    };
    const preflight = await adapter.preflightSweep(binding, opaqueLease, {
      operation: 'pruneSnapshots',
    });
    assertOutcomeRefusal(preflight, {
      refusal: 'snapshot_conflict',
      field: 'expectedLatestSnapshotId',
    });
    const deleted = await adapter.deleteSnapshotsAndRepack(
      binding,
      [snapshotId],
      opaqueLease,
      undefined,
      undefined,
      { operation: 'pruneSnapshots' },
    );
    assertOutcomeRefusal(deleted, {
      refusal: 'snapshot_conflict',
      field: 'expectedLatestSnapshotId',
    });
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
    assert.equal(h.backdrop.repackCount('repo-1'), 0);
    assert.equal(h.backdrop.keyGeneration('repo-1'), 1);
  }
});
