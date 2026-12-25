import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASE_TIME,
  CANARY_KEY_MATERIAL_PREFIX,
  OWNER_PROOF,
  OPERATOR_SESSION,
  TEST_CURSOR_SIGNING_KEY,
  asRepositoryId,
  asRestoreId,
  asSnapshotId,
  assertLog,
  assertNoCanaries,
  assertOutcomeRefusal,
  authorityFor,
  createHarness,
  makeAuthority,
  makeCtx,
  makeExportSnapshot,
  makeRole,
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
import { BackupRepositoryService } from '../../src/backup/service/backup-repository-service.ts';
import { DefaultQuarantineRegistry } from '../../src/backup/restore/quarantine-registry.ts';
import {
  cloneDirective,
  type RestoreRecord,
} from '../../src/backup/restore/quarantine-store.ts';
import {
  InMemoryRepositoryLeaseStore,
  isFencingTokenOlder,
  parseFencingTokenSequence,
} from '../../src/backup/repository/lease-store.ts';
import { InMemoryRepositoryBindingResolver } from '../../src/backup/repository/repository-binding.ts';
import {
  BACKUP_ADAPTER_RELEASE_GATES,
  IN_MEMORY_REFERENCE_CAPABILITIES,
} from '../../src/backup/repository/restic-repository.ts';
import * as backupComposition from '../../src/backup/composition.ts';
import {
  assertProductionRepositoryFactory,
  createBackupRepositoryService,
} from '../../src/backup/composition.ts';
import { buildLogRecord } from '../../src/backup/logging/redacted-events.ts';
import { canonicalJsonStringify } from '../../src/backup/snapshots/provenance-manifest.ts';

function stripCtx(record: BackupLogRecord): BackupLogRecord {
  return { ...record, requestId: 'x', correlationId: 'x' };
}

function tamperQuarantine(
  h: ReturnType<typeof createHarness>,
  patch: Partial<RestoreQuarantineDirective>,
): void {
  const existing = h.quarantineBacking.getByRestoreId('r-1');
  assert.ok(existing);
  h.quarantineBacking.replaceRecord({
    ...existing,
    quarantine: { ...existing.quarantine, ...patch } as RestoreQuarantineDirective,
  });
}

test('BKP-REV-01 quarantine directive tamper fails closed across service/store paths', async () => {
  const patches: Array<{ readonly label: string; readonly patch: Partial<RestoreQuarantineDirective> }> = [
    { label: 'restoreId', patch: { restoreId: asRestoreId('r-tampered') } },
    { label: 'affectedWikiIds', patch: { affectedWikiIds: ['w-1', 'w-2'] } },
    { label: 'durable', patch: { durable: false as never } },
    { label: 'persistedAt', patch: { persistedAt: '2020-01-01T00:00:00.000Z' } },
    { label: 'state', patch: { state: 'reconciled' as never } },
  ];
  for (const c of patches) {
    const h = createHarness();
    const { snapshotId } = await seedRestored(h);
    tamperQuarantine(h, c.patch);
    h.logs.entries.length = 0;

    // Write is blocked fail-closed via quarantine registry/store validation.
    const write = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(write, { refusal: 'quarantined', subject: 'restore.quarantine' });

    // Status refuses with canonical quarantined subject.
    const status = await h.service.getRestoreStatus({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assertOutcomeRefusal(status, { refusal: 'quarantined', subject: 'restore.quarantine' });

    // Reconcile does not release or mutate the record.
    const reconcile = await h.service.reconcileRestore({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assertOutcomeRefusal(reconcile, { refusal: 'quarantined', subject: 'restore.quarantine' });
    const afterReconcile = h.quarantineBacking.getByRestoreId('r-1');
    assert.equal(afterReconcile?.perWikiState.get('w-1'), 'quarantined');
    assert.equal(afterReconcile?.reconciledAt, undefined);

    // Replay refuses before key acquisition/record mutation.
    const decryptBefore = h.keyCustody.issueCalls.filter(
      (call) => call.operation === 'repository.decrypt',
    ).length;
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
    assert.equal(
      h.keyCustody.issueCalls.filter((call) => call.operation === 'repository.decrypt').length,
      decryptBefore,
    );
    assert.equal(h.quarantineBacking.count(), 1);

    // Recovery refuses tampered durable record and emits no recovered success.
    const recovery = await h.service.recoverOnStartup();
    assertOutcomeRefusal(recovery, { refusal: 'quarantined', subject: 'restore.quarantine' });

    // Every refusal log is canonical with no recovered success log.
    assert.equal(h.logs.entries.length, 5, c.label);
    for (const log of h.logs.entries) {
      assert.equal(log.level, 'warn', c.label);
      assert.equal(log.event, 'backup.refusal', c.label);
      assert.equal(log.refusal, 'quarantined', c.label);
      assert.equal(log.subject, 'restore.quarantine', c.label);
    }
    assert.ok(!h.logs.entries.some((log) => log.detail['recovered'] === true && log.level === 'info'));
  }
});

test('BKP-REV-02 multi-wiki restore checks every affected wiki quarantine before keys/staging and atomically', async () => {
  const bindings = [
    { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: 'repo-2', tenantId: 't-1', wikiId: 'w-2', primary: true },
  ];
  const h = createHarness({ bindings });
  h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
  const authorityB = authorityFor('w-2', 't-1');
  // Quarantine secondary wiki w-2 via an earlier restore.
  h.exportPort.setSnapshot(makeExportSnapshot({ wikiId: 'w-2' }));
  const w2 = await h.service.writeSnapshot(
    writeInput({ authority: authorityB, wikiId: 'w-2', repositoryId: 'repo-2' as never }) as never,
  );
  assert.equal(w2.ok, true);
  if (!w2.ok || w2.value.status !== 'written') return;
  const restoreExisting = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-existing'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: authorityB,
    wikiId: 'w-2',
    snapshotId: w2.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restoreExisting.ok, true);

  // w-1 snapshot whose committed manifest names both affected wikis.
  h.exportPort.setSnapshot(makeExportSnapshot({ wikiId: 'w-1' }));
  const w1 = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w1.ok, true);
  if (!w1.ok || w1.value.status !== 'written') return;
  const snapshotId = w1.value.snapshot.snapshotId;
  assert.equal(
    h.backdrop.tamperAffectedWikiIds(
      'repo-1',
      snapshotId,
      ['w-1', 'w-2'],
      h.keyCustody.keyMaterialFor('w-1', 't-1'),
    ),
    true,
  );
  const decryptBefore = h.keyCustody.issueCalls.filter(
    (call) => call.operation === 'repository.decrypt',
  ).length;
  const stagingBefore = h.backdrop.restoreStagingCount();
  h.logs.entries.length = 0;
  const blocked = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-new'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    keyAuthorities: [makeAuthority(), authorityB],
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(blocked, { refusal: 'quarantined', subject: 'restore.quarantine' });
  assert.equal(
    h.keyCustody.issueCalls.filter((call) => call.operation === 'repository.decrypt').length,
    decryptBefore,
  );
  assert.equal(h.quarantineBacking.count(), 1);
  assert.equal(h.quarantineBacking.hasRestore('r-new'), false);
  assert.equal(h.backdrop.restoreStagingCount(), stagingBefore);
  assertLog(h.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'restoreStore',
    refusal: 'quarantined',
    subject: 'restore.quarantine',
  });

  // Atomic store-level gate: direct commit affecting quarantined secondary refused.
  const h2 = createHarness({ bindings });
  const makeRecord = (
    restoreId: string,
    wikiId: string,
    affectedWikiIds: readonly string[],
    repositoryId: string,
  ): RestoreRecord => {
    const directive: RestoreQuarantineDirective = {
      restoreId: asRestoreId(restoreId),
      repositoryId: asRepositoryId(repositoryId),
      snapshotId: asSnapshotId(`s-${restoreId}`),
      wikiId,
      affectedWikiIds: [...affectedWikiIds],
      state: 'quarantined',
      durable: true,
      persistedAt: BASE_TIME,
    };
    const provenance = {
      wikiId,
      wikiName: `Wiki ${wikiId}`,
      watermark: '42',
      format: 'provident-graph/1' as const,
      formatVersion: 1 as const,
      perItemRevisions: [],
      counts: { documents: 0, facts: 0, ignoredUnknown: 0 },
      capturedAt: BASE_TIME,
    };
    return {
      restoreId: asRestoreId(restoreId),
      repositoryId: asRepositoryId(repositoryId),
      snapshotId: asSnapshotId(`s-${restoreId}`),
      wikiId,
      tenantId: 't-1',
      affectedWikiIds: [...affectedWikiIds],
      scope: 'whole_store',
      perWikiState: new Map(affectedWikiIds.map((w) => [w, 'quarantined' as const])),
      quarantine: directive,
      restoreAuthorization: {
        restoreAuthorityId: `restore-auth-${restoreId}`,
        restoreId: asRestoreId(restoreId),
        affectedWikiIds: [...affectedWikiIds],
        authorityKind: 'system_operator',
        issuedAt: BASE_TIME,
        expiresAt: new Date(Date.parse(BASE_TIME) + 3_600_000).toISOString(),
        state: 'active',
      },
      restoreResult: {
        restoreId: asRestoreId(restoreId),
        repositoryId: asRepositoryId(repositoryId),
        snapshotId: asSnapshotId(`s-${restoreId}`),
        wikiId,
        affectedWikiIds: [...affectedWikiIds],
        scope: 'whole_store',
        state: 'quarantined',
        quarantine: directive,
        provenance: provenance as never,
        restoredAt: BASE_TIME,
      },
      createdAt: BASE_TIME,
      scopeTenants: new Map(affectedWikiIds.map((w) => [w, 't-1'])),
    };
  };
  const existingRecord = makeRecord('r-2', 'w-2', ['w-2'], 'repo-2');
  const committedExisting = await h2.quarantineStore.commitRestoreAtomically(existingRecord);
  assert.equal(committedExisting.ok, true);
  const conflicting = makeRecord('r-3', 'w-1', ['w-1', 'w-2'], 'repo-1');
  const atomic = await h2.quarantineStore.commitRestoreAtomically(conflicting);
  assertOutcomeRefusal(atomic, { refusal: 'quarantined', subject: 'restore.quarantine' });
  assert.equal(h2.quarantineBacking.count(), 1);
  assert.equal(h2.quarantineBacking.hasRestore('r-3'), false);
});

test('BKP-REV-03 tenant-scoped store key isolates cross-tenant same restoreId/wikiId and rejects mismatched replay', async () => {
  const bindings = [
    { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: 'repo-1', tenantId: 't-2', wikiId: 'w-1', primary: true },
  ];
  const h = createHarness({ bindings });
  h.keyCustody.seedWikiKey('w-1', 't-1', 'client_escrow_wrapped', {
    keyMaterial: 'material-tenant-1',
  });
  h.keyCustody.seedWikiKey('w-1', 't-2', 'client_escrow_wrapped', {
    keyMaterial: 'material-tenant-2',
  });
  const authT1 = makeAuthority({
    tenantId: 't-1',
    wikiId: 'w-1',
    authorityRef: 'auth-t1',
    principalId: 'owner-t1',
  });
  const authT2 = makeAuthority({
    tenantId: 't-2',
    wikiId: 'w-1',
    authorityRef: 'auth-t2',
    principalId: 'owner-t2',
  });
  const w1 = await h.service.writeSnapshot(writeInput({ authority: authT1, wikiId: 'w-1' }) as never);
  assert.equal(w1.ok, true);
  if (!w1.ok || w1.value.status !== 'written') return;
  h.clock.advanceMs(1000);
  const w2 = await h.service.writeSnapshot(writeInput({ authority: authT2, wikiId: 'w-1' }) as never);
  assert.equal(w2.ok, true);
  if (!w2.ok || w2.value.status !== 'written') return;
  const snapT1 = w1.value.snapshot.snapshotId;
  const snapT2 = w2.value.snapshot.snapshotId;
  const listT1 = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: authT1,
    wikiId: 'w-1',
  } as never);
  const listT2 = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: authT2,
    wikiId: 'w-1',
  } as never);
  assert.equal(listT1.ok, true);
  assert.equal(listT2.ok, true);
  if (listT1.ok && listT2.ok) {
    assert.deepEqual(listT1.value.items.map((i) => i.snapshotId), [snapT1]);
    assert.deepEqual(listT2.value.items.map((i) => i.snapshotId), [snapT2]);
  }

  // Same restoreId and same wikiId under different tenants are independent.
  const rT1 = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: authT1,
    wikiId: 'w-1',
    snapshotId: snapT1,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(rT1.ok, true);
  if (!rT1.ok) return;
  assert.equal(rT1.value.snapshotId, snapT1);
  const rT2 = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: authT2,
    wikiId: 'w-1',
    snapshotId: snapT2,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(rT2.ok, true);
  if (!rT2.ok) return;
  assert.equal(rT2.value.snapshotId, snapT2);
  assert.equal(h.quarantineBacking.count(), 2);
  const statusT1 = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: authT1,
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  const statusT2 = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: authT2,
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(statusT1.ok, true);
  assert.equal(statusT2.ok, true);
  if (statusT1.ok && statusT2.ok) {
    assert.equal(statusT1.value.snapshotId, snapT1);
    assert.equal(statusT2.value.snapshotId, snapT2);
  }
  const lookupT1 = await h.quarantineStore.lookupByRestoreId(asRestoreId('r-1'), 't-1');
  const lookupT2 = await h.quarantineStore.lookupByRestoreId(asRestoreId('r-1'), 't-2');
  const lookupOther = await h.quarantineStore.lookupByRestoreId(asRestoreId('r-1'), 't-3');
  assert.equal(lookupT1.ok && lookupT1.value?.snapshotId === snapT1, true);
  assert.equal(lookupT2.ok && lookupT2.value?.snapshotId === snapT2, true);
  assert.equal(lookupOther.ok && lookupOther.value === null, true);

  const recT1 = await h.service.reconcileRestore({
    ctx: makeCtx(),
    authority: authT1,
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(recT1.ok, true);
  assert.equal(
    await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)),
    false,
  );
  assert.equal(
    await h.quarantine.isQuarantined('w-1', 't-2').then((o) => (o.ok ? o.value : true)),
    true,
  );

  // Replay with same tenant/wiki but different repository or snapshot is refused.
  const bindings2 = [
    { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: 'repo-2', tenantId: 't-1', wikiId: 'w-1', primary: false },
  ];
  const h2 = createHarness({ bindings: bindings2 });
  const s1 = await h2.service.writeSnapshot(writeInput({ repositoryId: 'repo-1' as never }) as never);
  const s2 = await h2.service.writeSnapshot(writeInput({ repositoryId: 'repo-2' as never }) as never);
  const s3 = await h2.service.writeSnapshot(writeInput({ repositoryId: 'repo-1' as never }) as never);
  assert.equal(s1.ok && s1.value.status === 'written', true);
  assert.equal(s2.ok && s2.value.status === 'written', true);
  assert.equal(s3.ok && s3.value.status === 'written', true);
  if (
    !s1.ok || s1.value.status !== 'written' ||
    !s2.ok || s2.value.status !== 'written' ||
    !s3.ok || s3.value.status !== 'written'
  ) return;
  const r1 = await h2.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    repositoryId: 'repo-1' as never,
    snapshotId: s1.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(r1.ok, true);
  h2.logs.entries.length = 0;
  const decryptBefore = h2.keyCustody.issueCalls.filter(
    (call) => call.operation === 'repository.decrypt',
  ).length;
  const replayDiffRepo = await h2.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    repositoryId: 'repo-2' as never,
    snapshotId: s2.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(replayDiffRepo, { refusal: 'snapshot_conflict', field: 'restoreId' });
  const replayDiffSnapshot = await h2.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    repositoryId: 'repo-1' as never,
    snapshotId: s3.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(replayDiffSnapshot, { refusal: 'snapshot_conflict', field: 'restoreId' });
  assert.equal(
    h2.keyCustody.issueCalls.filter((call) => call.operation === 'repository.decrypt').length,
    decryptBefore,
  );
  assert.equal(h2.quarantineBacking.count(), 1);
  assertLog(h2.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'restoreStore',
    refusal: 'snapshot_conflict',
    field: 'restoreId',
  });
});

test('BKP-REV-04 forged primary and secondary keyAuthorities refused before any KeyCustody call', async () => {
  // Forged primary candidate denied by identity.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    const forgedPrimary = makeAuthority({
      authorityRef: 'forged-primary',
      principalId: 'forged-owner',
    });
    h.identity.actionHandler = (input) =>
      input.authority.authorityRef === 'forged-primary'
        ? { ok: false, refusal: 'forbidden' }
        : undefined;
    const decryptIssuesBefore = h.keyCustody.issueCalls.filter(
      (c) => c.operation === 'repository.decrypt',
    ).length;
    const decryptRedeemsBefore = h.keyCustody.redeemCalls.filter(
      (c) => c.operation === 'repository.decrypt',
    ).length;
    h.logs.entries.length = 0;
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      keyAuthorities: [forgedPrimary],
      wikiId: 'w-1',
      snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', field: 'authority' });
    assert.equal(
      h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length,
      decryptIssuesBefore,
    );
    assert.equal(
      h.keyCustody.redeemCalls.filter((c) => c.operation === 'repository.decrypt').length,
      decryptRedeemsBefore,
    );
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'forbidden',
      field: 'authority',
    });
  }
  // Weak primary keyAuthorities candidate fails before plan/key calls.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const decryptBefore = h.keyCustody.issueCalls.filter(
      (c) => c.operation === 'repository.decrypt',
    ).length;
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      keyAuthorities: [makeAuthority({ role: 'editor' })],
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', field: 'authority' });
    assert.equal(
      h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length,
      decryptBefore,
    );
    assert.equal(h.quarantineBacking.count(), 0);
  }
  // Forged secondary candidate denied by identity: zero capability calls before refusal.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    h.backdrop.tamperAffectedWikiIds(
      'repo-1',
      snapshotId,
      ['w-1', 'w-2'],
      h.keyCustody.keyMaterialFor('w-1', 't-1'),
    );
    h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
    const forgedSecondary = authorityFor('w-2', 't-1', {
      authorityRef: 'forged-secondary',
      principalId: 'forged-b',
    });
    h.identity.actionHandler = (input) =>
      input.authority.authorityRef === 'forged-secondary'
        ? { ok: false, refusal: 'forbidden' }
        : undefined;
    const decryptIssuesBefore = h.keyCustody.issueCalls.filter(
      (c) => c.operation === 'repository.decrypt',
    ).length;
    const decryptRedeemsBefore = h.keyCustody.redeemCalls.filter(
      (c) => c.operation === 'repository.decrypt',
    ).length;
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
    assert.equal(
      h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length,
      decryptIssuesBefore,
    );
    assert.equal(
      h.keyCustody.redeemCalls.filter((c) => c.operation === 'repository.decrypt').length,
      decryptRedeemsBefore,
    );
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'forbidden',
      field: 'authority',
    });
  }
});

test('BKP-REV-05 unknown-key/context refusals never echo attacker key names into fields/logs', async () => {
  const maliciousKeys = [
    '/var/private/SENTINEL_KEY_PATH',
    'bad\nSENTINEL_NEWLINE',
    'SENTINEL_KEY_NAME',
    'x'.repeat(500),
  ];
  for (const key of maliciousKeys) {
    const h = createHarness();
    const input: Record<string, unknown> = { ...writeInput(), [key]: 'value' };
    const outcome = await h.service.writeSnapshot(input as never);
    assertOutcomeRefusal(outcome, { refusal: 'validation_error', field: 'input' });
    const log = assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'validation_error',
      field: 'input',
    });
    assertNoCanaries(JSON.stringify(outcome), ['/var/private', 'SENTINEL', '\n', 'x'.repeat(500)]);
    const logText = JSON.stringify(log);
    assert.ok(!logText.includes('/var/private'));
    assert.ok(!logText.includes('SENTINEL'));
    assert.ok(!logText.includes('\\n'));
    assert.ok(!logText.includes('x'.repeat(500)));

    const ctx = { ...makeCtx(), [key]: 'value' };
    const ctxInput: Record<string, unknown> = { ctx, authority: makeAuthority(), wikiId: 'w-1' };
    const ctxOutcome = await h.service.listSnapshots(ctxInput as never);
    assertOutcomeRefusal(ctxOutcome, { refusal: 'validation_error', field: 'ctx' });
    const ctxLog = assertLog(h.logs, 1, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'listSnapshots',
      refusal: 'validation_error',
      field: 'ctx',
    });
    const ctxText = JSON.stringify(ctxLog);
    assert.ok(!ctxText.includes('/var/private'));
    assert.ok(!ctxText.includes('SENTINEL'));
    assert.ok(!ctxText.includes('\\n'));
  }
  const record = buildLogRecord({
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'validation_error',
    ctx: { requestId: 'req', correlationId: 'corr', surface: 'http' },
    field: 'bad\nSENTINEL_FIELD',
    subject: '/var/private/SENTINEL_SUBJECT',
    detail: {},
  });
  assert.equal(record.field, '[redacted]');
  assert.equal(record.subject, '[redacted]');
  assert.ok(!JSON.stringify(record).includes('SENTINEL'));
  assert.ok(!JSON.stringify(record).includes('/var/private'));
});

test('BKP-REV-06 provenance counts validation rejects ignoredUnknown mismatch', async () => {
  const h = createHarness();
  h.exportPort.setSnapshot(
    makeExportSnapshot({
      items: [
        { kind: 'document', itemId: 'doc-1', revision: 'rev-1' },
        { kind: 'fact', itemId: 'fact-1', revision: 'rev-1' },
        { kind: 'ontology_instance', itemId: 'unknown-1', revision: 'rev-1' },
      ],
      counts: { documents: 1, facts: 1, ignoredUnknown: 0 },
    }),
  );
  const outcome = await h.service.writeSnapshot(writeInput() as never);
  assertOutcomeRefusal(outcome, { refusal: 'snapshot_integrity_failed', field: 'counts' });
  assert.equal(h.keyCustody.getKeyRecordCalls.length, 0);
  assert.equal(h.keyCustody.issueCalls.length, 0);
  assert.equal(h.backdrop.commitCount('repo-1'), 0);
  assertLog(h.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'snapshot_integrity_failed',
    field: 'counts',
  });
});

function setupSweepHarness(): ReturnType<typeof createHarness> {
  const bindings = [
    { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: 'repo-2', tenantId: 't-1', wikiId: 'w-1', primary: false },
  ];
  const h = createHarness({ bindings });
  return h;
}

test('BKP-REV-07 sweep preflights rotation and provides fail-closed partial evidence with retry', async () => {
  // Rotation failure preflight: no repository mutated across all repos.
  {
    const h = setupSweepHarness();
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
    h.backdrop.failNextRotation('repo-2');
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
    assert.equal(h.backdrop.snapshotIds('repo-2').length, 1);
    assert.equal(h.backdrop.repackCount('repo-1'), 0);
    assert.equal(h.backdrop.repackCount('repo-2'), 0);
    assert.equal(h.backdrop.keyGeneration('repo-1'), 1);
    assert.equal(h.backdrop.keyGeneration('repo-2'), 1);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'pruneSnapshots',
      refusal: 'upstream_unavailable',
      detailSubset: {
        failedRepositoryId: 'repo-2',
        partialMutation: false,
        mutatedRepositoryCount: 0,
        retryRequired: true,
      },
    });
    assert.ok(!h.logs.entries.some((log) => log.event === 'backup.snapshot.pruned'));
    // Retry succeeds after hook consumed.
    const retry = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assert.equal(retry.ok, true);
    assert.deepEqual(h.backdrop.snapshotIds('repo-1'), []);
    assert.deepEqual(h.backdrop.snapshotIds('repo-2'), []);
  }
  // Second-repository mutation failure after first repo committed: refusal with
  // explicit partial evidence, no misleading success, retry completes.
  {
    const h = setupSweepHarness();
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
    h.logs.entries.length = 0;
    const outcome = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'deleted_wiki_generations',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'upstream_unavailable' });
    assert.deepEqual(h.backdrop.snapshotIds('repo-1'), []);
    assert.equal(h.backdrop.repackCount('repo-1'), 1);
    assert.equal(h.backdrop.keyGeneration('repo-1'), 2);
    assert.equal(h.backdrop.snapshotIds('repo-2').length, 1);
    assert.equal(h.backdrop.repackCount('repo-2'), 0);
    assert.equal(h.backdrop.keyGeneration('repo-2'), 1);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'pruneSnapshots',
      refusal: 'upstream_unavailable',
      detailSubset: {
        failedRepositoryId: 'repo-2',
        partialMutation: true,
        mutatedRepositoryCount: 1,
        mutatedSnapshotCount: 1,
        pendingRepositoryCount: 1,
        retryRequired: true,
      },
    });
    assert.ok(!h.logs.entries.some((log) => log.event === 'backup.snapshot.pruned'));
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
    }
    assert.deepEqual(h.backdrop.snapshotIds('repo-1'), []);
    assert.deepEqual(h.backdrop.snapshotIds('repo-2'), []);
    const successLog = h.logs.entries[h.logs.entries.length - 1];
    assert.ok(successLog);
    assert.equal(successLog?.event, 'backup.snapshot.pruned');
    assert.equal(successLog?.level, 'info');
  }
});

test('BKP-REV-08 activation failure after commit fails closed and replay re-stages/activates idempotently', async () => {
  const h = createHarness();
  const w = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  if (!w.ok || w.value.status !== 'written') return;
  const snapshotId = w.value.snapshot.snapshotId;
  h.logs.entries.length = 0;
  h.backdrop.failNextActivation();
  const failed = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(failed, { refusal: 'upstream_unavailable' });
  assert.equal(h.quarantineBacking.count(), 1);
  assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), false);
  assert.equal(h.backdrop.restoreStagingCount(), 0);
  assert.equal(
    await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)),
    true,
  );
  assertLog(h.logs, 0, {
    level: 'error',
    event: 'backup.refusal',
    operation: 'restoreStore',
    refusal: 'upstream_unavailable',
    detailSubset: { restoreId: 'r-1', activationPending: true },
  });
  const blocked = await h.service.writeSnapshot(writeInput() as never);
  assertOutcomeRefusal(blocked, { refusal: 'quarantined', subject: 'restore.quarantine' });
  const persistedAt = h.quarantineBacking.getByRestoreId('r-1')?.quarantine.persistedAt;
  const decryptBefore = h.keyCustody.issueCalls.filter(
    (c) => c.operation === 'repository.decrypt',
  ).length;
  h.logs.entries.length = 0;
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
  if (!replay.ok) return;
  assert.equal(replay.value.quarantine.persistedAt, persistedAt);
  assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), true);
  assert.equal(h.backdrop.restoreStagingCount(), 1);
  assert.equal(h.quarantineBacking.count(), 1);
  assert.equal(
    h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length,
    decryptBefore + 1,
  );
  assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.restore.completed',
    operation: 'restoreStore',
    detailSubset: { replay: true, reactivated: true },
  });
  const decryptAfter = h.keyCustody.issueCalls.filter(
    (c) => c.operation === 'repository.decrypt',
  ).length;
  const replayAgain = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(replayAgain.ok, true);
  assert.equal(h.quarantineBacking.count(), 1);
  assert.equal(
    h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length,
    decryptAfter,
  );
  assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), true);
});

test('BKP-REV-09 missing key/escrow posture gives identical refusal for known and unknown snapshots', async () => {
  const unknown = asSnapshotId('s-999');

  // Missing secondFactor on client_escrow_wrapped.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const known = w.value.snapshot.snapshotId;
    const ctx = makeCtx();
    const issueBefore = h.keyCustody.issueCalls.length;
    const redeemBefore = h.keyCustody.redeemCalls.length;
    h.logs.entries.length = 0;
    const knownOutcome = await h.service.verifySnapshot({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: known,
    } as never);
    const unknownOutcome = await h.service.verifySnapshot({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: unknown,
    } as never);
    assertOutcomeRefusal(knownOutcome, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });
    assert.deepEqual(unknownOutcome, knownOutcome);
    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    assert.equal(h.keyCustody.redeemCalls.length, redeemBefore);
    assert.equal(h.logs.entries.length, 2);
    assert.deepEqual(stripCtx(h.logs.entries[0] as BackupLogRecord), stripCtx(h.logs.entries[1] as BackupLogRecord));

    const restoreKnown = await h.service.restoreStore({
      ctx,
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: known,
      scope: 'whole_store',
    } as never);
    const restoreUnknown = await h.service.restoreStore({
      ctx,
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: unknown,
      scope: 'whole_store',
    } as never);
    assertOutcomeRefusal(restoreKnown, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });
    assert.deepEqual(restoreUnknown, restoreKnown);
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 2);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    // Prune key gate also runs before snapshot existence lookup.
    const pruneCtx = makeCtx();
    h.logs.entries.length = 0;
    const pruneKnown = await h.service.pruneSnapshots({
      ctx: pruneCtx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [known],
    } as never);
    const pruneUnknown = await h.service.pruneSnapshots({
      ctx: pruneCtx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [unknown],
    } as never);
    assertOutcomeRefusal(pruneKnown, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });
    assert.deepEqual(pruneUnknown, pruneKnown);
    assert.deepEqual(
      stripCtx(h.logs.entries[0] as BackupLogRecord),
      stripCtx(h.logs.entries[1] as BackupLogRecord),
    );
    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
  }

  // Destroyed key.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const known = w.value.snapshot.snapshotId;
    h.keyCustody.seedWikiKey('w-1', 't-1', 'client_escrow_wrapped', { state: 'destroyed' });
    const ctx = makeCtx();
    const issueBefore = h.keyCustody.issueCalls.length;
    const redeemBefore = h.keyCustody.redeemCalls.length;
    h.logs.entries.length = 0;
    const knownOutcome = await h.service.verifySnapshot({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: known,
      secondFactor: OWNER_PROOF,
    } as never);
    const unknownOutcome = await h.service.verifySnapshot({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: unknown,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(knownOutcome, { refusal: 'key_unavailable', field: 'key' });
    assert.deepEqual(unknownOutcome, knownOutcome);
    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    assert.equal(h.keyCustody.redeemCalls.length, redeemBefore);
    assert.deepEqual(stripCtx(h.logs.entries[0] as BackupLogRecord), stripCtx(h.logs.entries[1] as BackupLogRecord));

    const restoreKnown = await h.service.restoreStore({
      ctx,
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: known,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    const restoreUnknown = await h.service.restoreStore({
      ctx,
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: unknown,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(restoreKnown, { refusal: 'key_unavailable', field: 'key' });
    assert.deepEqual(restoreUnknown, restoreKnown);
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 2);
    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    assert.equal(h.quarantineBacking.count(), 0);
  }

  // Weak authority: identical forbidden posture before snapshot lookup.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const weak = makeRole('editor');
    h.logs.entries.length = 0;
    const known = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: weak,
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    const missing = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: weak,
      wikiId: 'w-1',
      snapshotId: unknown,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(known, { refusal: 'forbidden', field: 'authority' });
    assert.deepEqual(missing, known);
  }
});

test('BKP-REV-10 cursor signing key is explicit >=32 bytes and rotation invalidates old cursors', async () => {
  assert.throws(
    () => createHarness({ cursorSigningKey: 'x'.repeat(31) }),
    /cursorSigningKey/,
  );
  assert.throws(() => createHarness({ cursorSigningKey: '' }), /cursorSigningKey/);
  const h = createHarness();
  assert.throws(
    () =>
      new BackupRepositoryService({
        ...h.deps,
        cursorSigningKey: undefined as unknown as string,
      }),
    /cursorSigningKey/,
  );
  assert.ok(Buffer.byteLength(TEST_CURSOR_SIGNING_KEY, 'utf8') >= 32);
  for (let i = 0; i < 3; i += 1) {
    h.clock.advanceMs(1000);
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
  }
  const page1 = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    limit: 1,
  } as never);
  assert.equal(page1.ok, true);
  if (!page1.ok || page1.value.nextCursor === null) return;
  const oldCursor = page1.value.nextCursor;
  const rotatedKey = 'zodiac-backup-rotated-cursor-signing-key-v2-plus';
  assert.ok(Buffer.byteLength(rotatedKey, 'utf8') >= 32);
  const rotated = new BackupRepositoryService({
    ...h.deps,
    cursorSigningKey: rotatedKey,
  });
  h.logs.entries.length = 0;
  const rejected = await rotated.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    limit: 1,
    cursor: oldCursor,
  } as never);
  assertOutcomeRefusal(rejected, { refusal: 'cursor_invalid', field: 'cursor' });
  assertLog(h.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'listSnapshots',
    refusal: 'cursor_invalid',
    field: 'cursor',
  });
  // New key issues its own valid cursor; old-key service still accepts old cursor.
  const fresh = await rotated.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    limit: 1,
  } as never);
  assert.equal(fresh.ok, true);
  if (!fresh.ok || fresh.value.nextCursor === null) return;
  const page2 = await rotated.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    limit: 1,
    cursor: fresh.value.nextCursor,
  } as never);
  assert.equal(page2.ok, true);
  const oldServiceStillValid = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    limit: 1,
    cursor: oldCursor,
  } as never);
  assert.equal(oldServiceStillValid.ok, true);
});

test('BKP-REV-11 lease holder IDs are instance-unique; explicit token reacquire; numeric 7-digit fence; open throw release', async () => {
  // Cross-worker same requestId must conflict, not be treated as same holder.
  {
    const bindings = new InMemoryRepositoryBindingResolver([
      { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
    ]);
    const h1 = createHarness({ bindings, holderInstanceId: 'worker-1' });
    const h2 = createHarness({
      bindings,
      clock: h1.clock,
      identity: h1.identity,
      keyCustody: h1.keyCustody,
      exportPort: h1.exportPort,
      factory: h1.factory,
      backdrop: h1.backdrop,
      leaseStore: h1.leaseStore,
      quarantineStore: h1.quarantineStore,
      quarantineBacking: h1.quarantineBacking,
      faults: h1.faults,
      holderInstanceId: 'worker-2',
    });
    const sharedCtx: OperationContext = {
      requestId: 'shared-request-id',
      correlationId: 'shared-correlation-id',
      surface: 'http',
    };
    let enteredResolve: (() => void) | undefined;
    let release: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h1.backdrop.setHook('beforeWriteCommit', async () => {
      enteredResolve?.();
      await gate;
    });
    const p1 = h1.service.writeSnapshot(
      writeInput({ ctx: sharedCtx, posture: 'direct' }) as never,
    );
    await entered;
    const active = h1.leaseBacking.snapshot(asRepositoryId('repo-1')).active;
    assert.ok(active);
    assert.ok(!active?.holderId.includes('shared-request-id'));
    assert.ok(active?.holderId.startsWith('holder:worker-1'));
    const p2 = await h2.service.writeSnapshot(
      writeInput({ ctx: sharedCtx, posture: 'direct' }) as never,
    );
    assertOutcomeRefusal(p2, { refusal: 'snapshot_conflict', field: 'expectedPreviousSnapshotId' });
    assert.equal(h2.logs.entries.length, 1);
    assertLog(h2.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'snapshot_conflict',
      field: 'expectedPreviousSnapshotId',
      ctx: sharedCtx,
    });
    release?.();
    const r1 = await p1;
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.value.status, 'written');
    assert.equal(h1.backdrop.snapshotIds('repo-1').length, 1);
  }

  // Same-holder reacquire requires explicit current fencing token.
  {
    const store = new InMemoryRepositoryLeaseStore();
    const first = await store.acquire({
      repositoryId: asRepositoryId('repo-1'),
      operation: 'writeSnapshot',
      holderId: 'same-holder',
      ttlSeconds: 60,
      now: BASE_TIME,
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    const implicit = await store.acquire({
      repositoryId: asRepositoryId('repo-1'),
      operation: 'writeSnapshot',
      holderId: 'same-holder',
      ttlSeconds: 60,
      now: BASE_TIME,
    });
    assertOutcomeRefusal(implicit, { refusal: 'snapshot_conflict' });
    const explicit = await store.acquire({
      repositoryId: asRepositoryId('repo-1'),
      operation: 'writeSnapshot',
      holderId: 'same-holder',
      ttlSeconds: 60,
      now: BASE_TIME,
      resumeFencingToken: first.value.fencingToken,
    });
    assert.equal(explicit.ok, true);
    if (explicit.ok) assert.equal(explicit.value.fencingToken, first.value.fencingToken);
  }

  // Numeric monotonic crossing 6 -> 7 digits.
  {
    const h = createHarness();
    h.leaseBacking.setTokenCounterForTests(asRepositoryId('repo-1'), 999998);
    const w1 = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w1.ok, true);
    assert.equal(h.backdrop.lastCommittedFence('repo-1'), 'fence-999999');
    h.clock.advanceMs(1000);
    const w2 = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w2.ok, true);
    assert.equal(h.backdrop.lastCommittedFence('repo-1'), 'fence-1000000');
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 2);
    assert.equal(parseFencingTokenSequence('fence-1000000'), 1000000);
    assert.equal(isFencingTokenOlder('fence-1000000', 'fence-999999'), false);
    assert.equal(isFencingTokenOlder('fence-999999', 'fence-1000000'), true);
  }

  // Adapter open throw still releases the acquired lease.
  {
    const h = createHarness();
    const brokenFactory = wrapWithOverrides(h.factory, {
      open: () => {
        throw new Error('adapter open boom');
      },
    });
    const service = new BackupRepositoryService({
      ...h.deps,
      repositoryFactory: brokenFactory as never,
    });
    h.logs.entries.length = 0;
    const outcome = await service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(outcome, { refusal: 'internal_error' });
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active, null);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).tokenCounter, 1);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'internal_error',
    });
  }
});

function hangingFactory(
  h: ReturnType<typeof createHarness>,
  method: string,
  resultPromise: () => Promise<unknown>,
): unknown {
  const baseFactory = h.factory;
  return wrapWithOverrides(baseFactory, {
    open(binding: unknown, clock: unknown, faults: unknown) {
      const real = baseFactory.open(binding as never, clock as never, faults as never);
      return wrapWithOverrides(real as object, {
        [method]: () => new Promise(() => {}),
      });
    },
  });
}

test('BKP-REV-12 request timeout bounds repository/lease/durable store phases with cleanup', async () => {
  const timeoutMs = 1000;
  // Hung repository read (write path): additive deferred, direct upstream_unavailable.
  {
    const h = createHarness();
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryFactory: hangingFactory(h, 'listCommittedSnapshots', () => new Promise(() => {})) as never,
      requestTimeoutMs: timeoutMs,
    });
    h.logs.entries.length = 0;
    const direct = await svc.writeSnapshot(writeInput({ posture: 'direct' }) as never);
    assertOutcomeRefusal(direct, { refusal: 'upstream_unavailable' });
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
      detailSubset: { reason: 'timeout' },
    });
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active, null);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    const additive = await svc.writeSnapshot(writeInput({ posture: 'additive' }) as never);
    assert.equal(additive.ok, true);
    if (additive.ok) assert.equal(additive.value.status, 'deferred');
    assertLog(h.logs, 1, {
      level: 'warn',
      event: 'backup.snapshot.deferred',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
      detailSubset: { reason: 'timeout' },
    });
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active, null);
  }
  // Hung repository commit (mutating call): ambiguous outcome with recovery
  // evidence; fencing lease is retained (not released while work may run).
  {
    const h = createHarness();
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryFactory: hangingFactory(h, 'commitSnapshot', () => new Promise(() => {})) as never,
      requestTimeoutMs: timeoutMs,
    });
    h.logs.entries.length = 0;
    const added = await svc.writeSnapshot(writeInput({ posture: 'additive' }) as never);
    assert.equal(added.ok, true);
    if (added.ok) assert.equal(added.value.status, 'deferred');
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active !== null, true);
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
    // Lease retained blocks a takeover until expiry; after expiry the direct
    // call times out with explicit direct-posture refusal + ambiguous evidence.
    h.clock.advanceMs(31_000);
    const direct = await svc.writeSnapshot(writeInput({ posture: 'direct' }) as never);
    assertOutcomeRefusal(direct, { refusal: 'upstream_unavailable' });
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active !== null, true);
    assertLog(h.logs, 1, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
      detailSubset: {
        reason: 'timeout',
        ambiguousMutation: true,
        recoveryRequired: true,
        fencingRetained: true,
      },
    });
  }
  // Hung explicit prune: refusal, snapshots intact, lease released.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryFactory: hangingFactory(h, 'deleteSnapshotsAndRepack', () => new Promise(() => {})) as never,
      requestTimeoutMs: timeoutMs,
    });
    h.logs.entries.length = 0;
    const pruned = await svc.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [w.value.snapshot.snapshotId],
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(pruned, { refusal: 'upstream_unavailable' });
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active !== null, true);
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
  // Hung restore staging / activation timeout.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryFactory: hangingFactory(h, 'restoreWholeStore', () => new Promise(() => {})) as never,
      requestTimeoutMs: timeoutMs,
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
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active !== null, true);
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
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const svc = new BackupRepositoryService({
      ...h.deps,
      repositoryFactory: hangingFactory(h, 'activateRestore', () => new Promise(() => {})) as never,
      requestTimeoutMs: timeoutMs,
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
    assert.equal(h.quarantineBacking.count(), 1);
    assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), false);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active !== null, true);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'upstream_unavailable',
      detailSubset: {
        activationPending: true,
        reason: 'timeout',
        ambiguousMutation: true,
        recoveryRequired: true,
        fencingRetained: true,
      },
    });
  }
  // Hung durable quarantine commit.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const hangingStore = wrapWithOverrides(h.quarantineStore as object, {
      commitRestoreAtomically: () => new Promise(() => {}),
    }) as never;
    const svc = new BackupRepositoryService({
      ...h.deps,
      quarantineStore: hangingStore,
      quarantine: new DefaultQuarantineRegistry(hangingStore),
      requestTimeoutMs: timeoutMs,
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
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active !== null, true);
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
  // Hung lease acquire and hung lease release.
  {
    const h = createHarness();
    const hangingLease = wrapWithOverrides(h.leaseStore as object, {
      acquire: () => new Promise(() => {}),
    }) as never;
    const svc = new BackupRepositoryService({
      ...h.deps,
      leaseStore: hangingLease,
      requestTimeoutMs: timeoutMs,
    });
    h.logs.entries.length = 0;
    const additive = await svc.writeSnapshot(writeInput({ posture: 'additive' }) as never);
    assert.equal(additive.ok, true);
    if (additive.ok) assert.equal(additive.value.status, 'deferred');
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.snapshot.deferred',
      operation: 'writeSnapshot',
      refusal: 'upstream_unavailable',
      detailSubset: { reason: 'timeout' },
    });
  }
  {
    const h = createHarness();
    const hangingLease = wrapWithOverrides(h.leaseStore as object, {
      release: () => new Promise(() => {}),
    }) as never;
    const svc = new BackupRepositoryService({
      ...h.deps,
      leaseStore: hangingLease,
      requestTimeoutMs: timeoutMs,
    });
    h.logs.entries.length = 0;
    const started = Date.now();
    const written = await svc.writeSnapshot(writeInput() as never);
    const elapsed = Date.now() - started;
    assert.equal(written.ok, true);
    if (written.ok) assert.equal(written.value.status, 'written');
    assert.ok(elapsed < 10_000, `release timeout should bound cleanup (${elapsed}ms)`);
    assertLog(h.logs, 0, {
      level: 'info',
      event: 'backup.snapshot.written',
      operation: 'writeSnapshot',
    });
  }
});

test('BKP-REV-13 in-memory adapter is marked reference-only and production composition fails closed', async () => {
  const h = createHarness();
  assert.equal(h.factory.capabilities.engine, 'in-memory-reference');
  assert.equal(h.factory.capabilities.referenceOnly, true);
  assert.equal(h.factory.capabilities.productionReady, false);
  assert.equal(h.factory.capabilities.embeddedRusticCore, false);
  assert.equal(h.factory.capabilities.stockResticOracleVerified, false);
  assert.equal(h.factory.capabilities.s3BackendFixtureVerified, false);
  assert.deepEqual(IN_MEMORY_REFERENCE_CAPABILITIES, h.factory.capabilities);
  assert.deepEqual([...BACKUP_ADAPTER_RELEASE_GATES].sort(), [
    'embedded-rustic-core-adapter',
    's3-compatible-backend-fixture-parity',
    'stock-restic-inspect-restore-oracle',
  ]);
  assert.throws(() => assertProductionRepositoryFactory(h.factory), /rustic_core|in-memory reference/);
  assert.throws(() => createBackupRepositoryService(h.deps), /rustic_core|in-memory reference/);
  assert.equal('createReferenceBackupRepositoryService' in backupComposition, false);
  assert.equal('BackupRepositoryService' in backupComposition, false);
  assert.equal('CreateBackupServiceOptions' in backupComposition, false);
  const adapter = h.factory.open(
    {
      repositoryId: asRepositoryId('repo-1'),
      tenantId: 't-1',
      wikiId: 'w-1',
      format: 'restic',
      encryption: 'client-side',
      chunking: 'content-defined',
    },
    h.clock,
    h.faults,
  );
  assert.equal(adapter.capabilities.productionReady, false);
  assert.equal(adapter.capabilities.referenceOnly, true);
  // No misleading production success.
  const prodFactory = wrapWithOverrides(h.factory, {
    capabilities: {
      engine: 'rustic-core',
      referenceOnly: false,
      productionReady: true,
      embeddedRusticCore: true,
      stockResticOracleVerified: true,
      s3BackendFixtureVerified: true,
    },
  });
  assert.doesNotThrow(() =>
    assertProductionRepositoryFactory(prodFactory as never),
  );
  const prodPort = createBackupRepositoryService({
    ...h.deps,
    repositoryFactory: prodFactory as never,
  });
  assert.equal(typeof prodPort.writeSnapshot, 'function');
});

test('BKP-REV-14 service-level refusals stay inert with canonical logs and no state mutation', async () => {
  const h = createHarness();
  const w = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  if (!w.ok || w.value.status !== 'written') return;
  const snapshotId = w.value.snapshot.snapshotId;
  const beforeMeta = h.backdrop.serializedMetadata('repo-1');
  const beforeIds = [...h.backdrop.snapshotIds('repo-1')];
  h.logs.entries.length = 0;

  const verifyUnknown = await h.service.verifySnapshot({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: asSnapshotId('s-999'),
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(verifyUnknown, { refusal: 'snapshot_not_found', field: 'snapshotId' });

  const pruneUnknown = await h.service.pruneSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'explicit_snapshots',
    snapshotIds: [asSnapshotId('s-999')],
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(pruneUnknown, { refusal: 'snapshot_not_found', field: 'snapshotIds' });

  const restoreUnauthorized = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: 'local-owner-session',
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(restoreUnauthorized, { refusal: 'forbidden', subject: 'restore.authority' });

  h.identity.actionHandler = (input) =>
    input.action === 'wiki.read' || input.action === 'wiki.write'
      ? { ok: false, refusal: 'forbidden' }
      : undefined;
  const statusForbidden = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assertOutcomeRefusal(statusForbidden, { refusal: 'forbidden' });
  const reconcileForbidden = await h.service.reconcileRestore({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assertOutcomeRefusal(reconcileForbidden, { refusal: 'forbidden' });

  assert.deepEqual([...h.backdrop.snapshotIds('repo-1')], beforeIds);
  assert.equal(h.backdrop.serializedMetadata('repo-1'), beforeMeta);
  assert.equal(h.quarantineBacking.count(), 0);
  assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).active, null);
  assert.equal(h.logs.entries.length, 5);
  for (const log of h.logs.entries) {
    assert.equal(log.subsystem, 'backup');
    assert.equal(typeof log.operation, 'string');
    assert.equal(typeof log.requestId, 'string');
    assert.equal(typeof log.correlationId, 'string');
    assert.ok(Buffer.byteLength(JSON.stringify(log.detail), 'utf8') <= 4096);
  }
  assert.doesNotThrow(() => canonicalJsonStringify(h.logs.entries));
});
