import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_TIME,
  OPERATOR_SESSION,
  OWNER_PROOF,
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
  RestoreAuthorization,
  RestoreResult,
} from '../../src/backup/ports/backup-repository-port.ts';
import { BackupRepositoryService } from '../../src/backup/service/backup-repository-service.ts';
import { DefaultQuarantineRegistry } from '../../src/backup/restore/quarantine-registry.ts';
import {
  cloneRestoreAuthorization,
  cloneRestoreResult,
  type RestoreRecord,
} from '../../src/backup/restore/quarantine-store.ts';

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
    restoreAuthorization: {
      ...record.restoreAuthorization,
      affectedWikiIds: [...record.restoreAuthorization.affectedWikiIds],
    },
    restoreResult: {
      ...record.restoreResult,
      affectedWikiIds: [...record.restoreResult.affectedWikiIds],
      quarantine: {
        ...record.restoreResult.quarantine,
        affectedWikiIds: [...record.restoreResult.quarantine.affectedWikiIds],
      },
      provenance: JSON.parse(JSON.stringify(record.restoreResult.provenance)) as RestoreResult['provenance'],
    },
  };
}

test('BKP-DELTA-01 durable restore evidence is captured atomically, returned frozen by status and matches identity authorization', async () => {
  const h = createHarness();
  const w = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  if (!w.ok || w.value.status !== 'written') return;
  const snapshotId = w.value.snapshot.snapshotId;
  let issuedAuthorization: RestoreAuthorization | undefined;
  h.identity.systemRestoreHandler = (input) => {
    const issued = h.clock.now();
    const authorization: RestoreAuthorization = {
      restoreAuthorityId: 'custom-system-auth-e2e-1',
      restoreId: input.restoreId,
      affectedWikiIds: [...input.affectedWikiIds],
      authorityKind: 'system_operator',
      issuedAt: issued,
      expiresAt: new Date(Date.parse(issued) + 3_600_000).toISOString(),
      state: 'active',
    };
    issuedAuthorization = authorization;
    return { ok: true, value: authorization };
  };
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
  assert.ok(issuedAuthorization);
  assert.equal(restored.value.restoreId, 'r-1');
  const record = h.quarantineBacking.getByRestoreId('r-1');
  assert.ok(record);
  assert.equal(record?.restoreAuthorization.restoreAuthorityId, 'custom-system-auth-e2e-1');
  assert.equal(record?.restoreResult.restoreId, 'r-1');
  assert.equal(record?.restoreResult.restoredAt, restored.value.restoredAt);
  assert.equal(record?.restoreAuthorization.restoreId, 'r-1');

  const status = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(status.ok, true);
  if (!status.ok) return;
  assert.equal(status.value.restoreAuthorization.restoreAuthorityId, 'custom-system-auth-e2e-1');
  assert.equal(status.value.restoreAuthorization.authorityKind, 'system_operator');
  assert.equal(status.value.restoreAuthorization.state, 'active');
  assert.deepEqual(status.value.restoreAuthorization.affectedWikiIds, ['w-1']);
  assert.equal(status.value.restoreAuthorization.issuedAt, BASE_TIME);
  assert.equal(status.value.restoreResult.restoreId, 'r-1');
  assert.equal(status.value.restoreResult.repositoryId, 'repo-1');
  assert.equal(status.value.restoreResult.snapshotId, snapshotId);
  assert.equal(status.value.restoreResult.wikiId, 'w-1');
  assert.equal(status.value.restoreResult.scope, 'whole_store');
  assert.equal(status.value.restoreResult.state, 'quarantined');
  assert.equal(status.value.restoreResult.restoredAt, restored.value.restoredAt);
  assert.deepEqual(status.value.restoreResult.affectedWikiIds, ['w-1']);
  assert.equal(status.value.restoreResult.quarantine.durable, true);
  assert.equal(status.value.restoreResult.provenance.watermark, '42');
  assert.deepEqual(status.value.restoreResult, restored.value);
  // Validated/cloned/frozen fields on read.
  assert.equal(Object.isFrozen(status.value.restoreAuthorization), true);
  assert.equal(Object.isFrozen(status.value.restoreAuthorization.affectedWikiIds), true);
  assert.equal(Object.isFrozen(status.value.restoreResult), true);
  assert.equal(Object.isFrozen(status.value.restoreResult.affectedWikiIds), true);
  assert.equal(Object.isFrozen(status.value.restoreResult.quarantine), true);
  assert.equal(Object.isFrozen(status.value.restoreResult.quarantine.affectedWikiIds), true);
  assert.equal(Object.isFrozen(status.value.restoreResult.provenance), true);
  assert.equal(Object.isFrozen(status.value.restoreResult.provenance.counts), true);
  assert.equal(Object.isFrozen(status.value.restoreResult.provenance.perItemRevisions), true);
  const status2 = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(status2.ok, true);
  if (!status2.ok) return;
  assert.notEqual(status2.value.restoreAuthorization, status.value.restoreAuthorization);
  assert.notEqual(status2.value.restoreResult, status.value.restoreResult);
  assert.deepEqual(status2.value.restoreAuthorization, status.value.restoreAuthorization);
  assert.deepEqual(status2.value.restoreResult, status.value.restoreResult);
  assert.throws(() => {
    (status.value.restoreResult as unknown as Record<string, unknown>)['wikiId'] = 'w-x';
  });
  assert.throws(() => {
    (status.value.restoreResult.provenance as unknown as Record<string, unknown>)['watermark'] = '99';
  });
  assert.deepEqual(
    cloneRestoreAuthorization(status.value.restoreAuthorization),
    status.value.restoreAuthorization,
  );
  assert.deepEqual(cloneRestoreResult(status.value.restoreResult), status.value.restoreResult);
});

test('BKP-DELTA-01 durable restore evidence is committed before activation and survives activation failure', async () => {
  const h = createHarness();
  const w = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  if (!w.ok || w.value.status !== 'written') return;
  let recordObservedAtStage: RestoreRecord | undefined;
  h.backdrop.setHook('afterRestoreStage', () => {
    recordObservedAtStage = h.quarantineBacking.getByRestoreId('r-1');
  });
  h.backdrop.failNextActivation();
  const failed = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: w.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(failed, { refusal: 'upstream_unavailable' });
  // Evidence was not yet committed at staging time, but was committed before
  // activation was attempted and remains durable after activation failure.
  assert.equal(recordObservedAtStage, undefined);
  const record = h.quarantineBacking.getByRestoreId('r-1');
  assert.ok(record);
  assert.equal(record?.restoreAuthorization.restoreId, 'r-1');
  assert.equal(record?.restoreResult.restoreId, 'r-1');
  assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), false);
  const status = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(status.ok, true);
  if (status.ok) {
    assert.equal(status.value.restoreAuthorization.restoreId, 'r-1');
    assert.equal(status.value.restoreResult.restoreId, 'r-1');
    assert.equal(status.value.restoreResult.quarantine.durable, true);
  }
});

test('BKP-DELTA-01 missing/corrupt durable restore evidence fails closed and is never synthesized', async () => {
  const tamperCases: Array<{
    readonly label: string;
    readonly tamper: (record: RestoreRecord) => RestoreRecord;
  }> = [
    {
      label: 'missing restoreAuthorization',
      tamper: (r) => {
        const c = copyRecord(r);
        delete (c as unknown as Record<string, unknown>)['restoreAuthorization'];
        return c;
      },
    },
    {
      label: 'restoreAuthorization null',
      tamper: (r) => ({ ...copyRecord(r), restoreAuthorization: null as never }),
    },
    {
      label: 'restoreAuthorization wrong authorityKind',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreAuthorization: {
          ...r.restoreAuthorization,
          authorityKind: 'local_owner' as never,
        },
      }),
    },
    {
      label: 'restoreAuthorization wrong restoreId',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreAuthorization: {
          ...r.restoreAuthorization,
          restoreId: asRestoreId('r-other'),
        },
      }),
    },
    {
      label: 'restoreAuthorization wrong affectedWikiIds',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreAuthorization: {
          ...r.restoreAuthorization,
          affectedWikiIds: ['w-1', 'w-2'],
        },
      }),
    },
    {
      label: 'restoreAuthorization wrong state',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreAuthorization: {
          ...r.restoreAuthorization,
          state: 'expired' as never,
        },
      }),
    },
    {
      label: 'restoreAuthorization extra field',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreAuthorization: {
          ...r.restoreAuthorization,
          forged: true,
        } as never,
      }),
    },
    {
      label: 'missing restoreResult',
      tamper: (r) => {
        const c = copyRecord(r);
        delete (c as unknown as Record<string, unknown>)['restoreResult'];
        return c;
      },
    },
    {
      label: 'restoreResult null',
      tamper: (r) => ({ ...copyRecord(r), restoreResult: null as never }),
    },
    {
      label: 'restoreResult wrong restoreId',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: { ...r.restoreResult, restoreId: asRestoreId('r-other') },
      }),
    },
    {
      label: 'restoreResult wrong repositoryId',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: {
          ...r.restoreResult,
          repositoryId: asRepositoryId('repo-2'),
        },
      }),
    },
    {
      label: 'restoreResult wrong snapshotId',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: {
          ...r.restoreResult,
          snapshotId: asSnapshotId('s-other'),
        },
      }),
    },
    {
      label: 'restoreResult wrong wikiId',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: { ...r.restoreResult, wikiId: 'w-2' },
      }),
    },
    {
      label: 'restoreResult wrong affectedWikiIds',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: {
          ...r.restoreResult,
          affectedWikiIds: ['w-1', 'w-2'],
        },
      }),
    },
    {
      label: 'restoreResult wrong state',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: { ...r.restoreResult, state: 'reconciled' as never },
      }),
    },
    {
      label: 'restoreResult wrong scope',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: { ...r.restoreResult, scope: 'per_wiki' as never },
      }),
    },
    {
      label: 'restoreResult wrong restoredAt',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: {
          ...r.restoreResult,
          restoredAt: '2020-01-01T00:00:00.000Z',
        },
      }),
    },
    {
      label: 'restoreResult tampered quarantine directive',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: {
          ...r.restoreResult,
          quarantine: {
            ...r.restoreResult.quarantine,
            durable: false as never,
          },
        },
      }),
    },
    {
      label: 'restoreResult tampered provenance watermark',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: {
          ...r.restoreResult,
          provenance: {
            ...r.restoreResult.provenance,
            watermark: '' as never,
          },
        },
      }),
    },
    {
      label: 'restoreResult tampered provenance format',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: {
          ...r.restoreResult,
          provenance: {
            ...r.restoreResult.provenance,
            format: 'other' as never,
          },
        },
      }),
    },
    {
      label: 'restoreResult tampered provenance wikiId',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: {
          ...r.restoreResult,
          provenance: {
            ...r.restoreResult.provenance,
            wikiId: 'w-2',
          },
        },
      }),
    },
    {
      label: 'restoreResult tampered provenance counts',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: {
          ...r.restoreResult,
          provenance: {
            ...r.restoreResult.provenance,
            counts: { documents: -1, facts: 0, ignoredUnknown: 0 },
          },
        },
      }),
    },
    {
      label: 'restoreResult extra field',
      tamper: (r) => ({
        ...copyRecord(r),
        restoreResult: { ...r.restoreResult, fabricated: true } as never,
      }),
    },
  ];
  for (const c of tamperCases) {
    const h = createHarness();
    const { snapshotId } = await seedRestored(h);
    const existing = h.quarantineBacking.getByRestoreId('r-1') as RestoreRecord;
    h.quarantineBacking.replaceRecord(c.tamper(existing));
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
    assertOutcomeRefusal(replay, { refusal: 'quarantined', subject: 'restore.quarantine' });
    const recovery = await h.service.recoverOnStartup();
    assertOutcomeRefusal(recovery, { refusal: 'quarantined', subject: 'restore.quarantine' });
    assert.equal(h.quarantineBacking.count(), 1);
    assert.equal(
      h.quarantineBacking.getByRestoreId('r-1')?.perWikiState.get('w-1'),
      'quarantined',
    );
    assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), true);
    assert.equal(h.backdrop.restoreStagingCount(), 1);
  }

  // Direct store commit rejects records missing evidence.
  const h = createHarness();
  const existing = await h.quarantineStore.commitRestoreAtomically(
    (() => {
      const rec = copyRecord({
        restoreId: asRestoreId('r-x'),
        repositoryId: asRepositoryId('repo-1'),
        snapshotId: asSnapshotId('s-x'),
        wikiId: 'w-1',
        tenantId: 't-1',
        affectedWikiIds: ['w-1'],
        scope: 'whole_store',
        perWikiState: new Map([['w-1', 'quarantined' as const]]),
        quarantine: {
          restoreId: asRestoreId('r-x'),
          repositoryId: asRepositoryId('repo-1'),
          snapshotId: asSnapshotId('s-x'),
          wikiId: 'w-1',
          affectedWikiIds: ['w-1'],
          state: 'quarantined',
          durable: true,
          persistedAt: BASE_TIME,
        },
        restoreAuthorization: {
          restoreAuthorityId: 'auth-r-x',
          restoreId: asRestoreId('r-x'),
          affectedWikiIds: ['w-1'],
          authorityKind: 'system_operator',
          issuedAt: BASE_TIME,
          expiresAt: new Date(Date.parse(BASE_TIME) + 3_600_000).toISOString(),
          state: 'active',
        },
        restoreResult: {
          restoreId: asRestoreId('r-x'),
          repositoryId: asRepositoryId('repo-1'),
          snapshotId: asSnapshotId('s-x'),
          wikiId: 'w-1',
          affectedWikiIds: ['w-1'],
          scope: 'whole_store',
          state: 'quarantined',
          quarantine: {
            restoreId: asRestoreId('r-x'),
            repositoryId: asRepositoryId('repo-1'),
            snapshotId: asSnapshotId('s-x'),
            wikiId: 'w-1',
            affectedWikiIds: ['w-1'],
            state: 'quarantined',
            durable: true,
            persistedAt: BASE_TIME,
          },
          provenance: {
            wikiId: 'w-1',
            wikiName: 'Wiki w-1',
            watermark: '42',
            format: 'provident-graph/1',
            formatVersion: 1,
            perItemRevisions: [],
            counts: { documents: 0, facts: 0, ignoredUnknown: 0 },
            capturedAt: BASE_TIME,
          } as never,
          restoredAt: BASE_TIME,
        },
        createdAt: BASE_TIME,
        scopeTenants: new Map([['w-1', 't-1']]),
      });
      delete (rec as unknown as Record<string, unknown>)['restoreAuthorization'];
      return rec;
    })(),
  );
  assertOutcomeRefusal(existing, { refusal: 'quarantined', subject: 'restore.quarantine' });
  assert.equal(h.quarantineBacking.count(), 0);
});

function delayedFactoryWithEntered(
  h: ReturnType<typeof createHarness>,
  method: string,
  delayMs: number,
): { readonly factory: unknown; readonly entered: Promise<void> } {
  let enteredResolve: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const baseFactory = h.factory;
  const factory = wrapWithOverrides(baseFactory, {
    open(binding: unknown, clock: unknown, faults: unknown) {
      const real = baseFactory.open(binding as never, clock as never, faults as never);
      return wrapWithOverrides(real as object, {
        [method]: async (...args: unknown[]) => {
          enteredResolve?.();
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
  return { factory, entered };
}

test('BKP-DELTA-02 explicit signal validation, pre-aborted no dependency calls, and delayed commit abort prevents mutation', async () => {
  // Signal shape validation.
  {
    const h = createHarness();
    const outcome = await h.service.writeSnapshot({
      ...writeInput(),
      signal: 'not-a-signal',
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'validation_error', field: 'signal' });
    assert.equal(h.identity.authorizeActionCalls.length, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
  }

  // Pre-aborted signal: zero dependency/repository/lease mutation across operations.
  {
    const h = createHarness();
    const controller = new AbortController();
    controller.abort();
    const ctx = makeCtx();
    const direct = await h.service.writeSnapshot(
      writeInput({ ctx, posture: 'direct', signal: controller.signal }) as never,
    );
    assertOutcomeRefusal(direct, { refusal: 'upstream_unavailable' });
    const additive = await h.service.writeSnapshot(
      writeInput({ ctx, posture: 'additive', signal: controller.signal }) as never,
    );
    assert.equal(additive.ok, true);
    if (additive.ok) assert.equal(additive.value.status, 'deferred');
    const verify = await h.service.verifySnapshot({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: asSnapshotId('s-1'),
      secondFactor: OWNER_PROOF,
      signal: controller.signal,
    } as never);
    assertOutcomeRefusal(verify, { refusal: 'upstream_unavailable' });
    const list = await h.service.listSnapshots({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      signal: controller.signal,
    } as never);
    assertOutcomeRefusal(list, { refusal: 'upstream_unavailable' });
    const prune = await h.service.pruneSnapshots({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [asSnapshotId('s-1')],
      secondFactor: OWNER_PROOF,
      signal: controller.signal,
    } as never);
    assertOutcomeRefusal(prune, { refusal: 'upstream_unavailable' });
    const restore = await h.service.restoreStore({
      ctx,
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: asSnapshotId('s-1'),
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
      signal: controller.signal,
    } as never);
    assertOutcomeRefusal(restore, { refusal: 'upstream_unavailable' });
    const status = await h.service.getRestoreStatus({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
      signal: controller.signal,
    } as never);
    assertOutcomeRefusal(status, { refusal: 'upstream_unavailable' });
    const reconcile = await h.service.reconcileRestore({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
      signal: controller.signal,
    } as never);
    assertOutcomeRefusal(reconcile, { refusal: 'upstream_unavailable' });
    assert.equal(h.identity.authorizeActionCalls.length, 0);
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 0);
    assert.equal(h.exportPort.pullCalls.length, 0);
    assert.equal(h.keyCustody.getKeyRecordCalls.length, 0);
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.keyCustody.redeemCalls.length, 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).tokenCounter, 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active, null);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 0);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.logs.entries.length, 8);
    // Detail reasons distinguish caller abort from internal timeout.
    const refusalLogs = h.logs.entries.filter((l) => l.level === 'error');
    for (const log of refusalLogs) {
      assert.equal(log.detail['reason'], 'aborted');
    }
    const deferredLog = h.logs.entries.find((l) => l.event === 'backup.snapshot.deferred');
    assert.equal(deferredLog?.detail['reason'], 'aborted');
  }

  // Explicit signal aborted during delayed commit prevents mutation, keeps
  // fencing recovery evidence, and late-resolving commit does not mutate.
  {
    const h = createHarness();
    const { factory, entered } = delayedFactoryWithEntered(h, 'commitSnapshot', 60);
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryFactory: factory as never,
      requestTimeoutMs: 5_000,
    });
    const controller = new AbortController();
    h.logs.entries.length = 0;
    const promise = svc.writeSnapshot(
      writeInput({ posture: 'direct', signal: controller.signal }) as never,
    );
    await entered;
    controller.abort();
    const outcome = await promise;
    assertOutcomeRefusal(outcome, { refusal: 'upstream_unavailable' });
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active !== null, true);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
      detailSubset: {
        reason: 'aborted',
        ambiguousMutation: true,
        recoveryRequired: true,
        fencingRetained: true,
      },
    });
    await sleep(90);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 0);
    assert.equal(h.backdrop.chunkCount('repo-1'), 0);
    // Fencing expires and a subsequent normal operation recovers cleanly.
    h.clock.advanceMs(31_000);
    const recovered = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(recovered.ok, true);
    if (recovered.ok) assert.equal(recovered.value.status, 'written');
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
  }

  // Explicit signal aborted during delayed durable restore commit: no record,
  // no staging visibility, no late mutation.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const baseStore = h.quarantineStore;
    let enteredResolve: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const delayedStore = wrapWithOverrides(baseStore as object, {
      commitRestoreAtomically: async (...args: unknown[]) => {
        enteredResolve?.();
        await sleep(60);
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
      requestTimeoutMs: 5_000,
    });
    const controller = new AbortController();
    h.logs.entries.length = 0;
    const promise = svc.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
      signal: controller.signal,
    } as never);
    await entered;
    controller.abort();
    const outcome = await promise;
    assertOutcomeRefusal(outcome, { refusal: 'upstream_unavailable' });
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), false);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'upstream_unavailable',
      detailSubset: {
        reason: 'aborted',
        ambiguousMutation: true,
        recoveryRequired: true,
        fencingRetained: true,
      },
    });
    await sleep(90);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), false);
  }
});
