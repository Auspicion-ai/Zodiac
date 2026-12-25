import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CANARY_SESSION,
  OWNER_PROOF,
  OPERATOR_SESSION,
  allCanaries,
  assertLog,
  assertNoCanaries,
  assertOutcomeRefusal,
  asRestoreId,
  asSnapshotId,
  authorityFor,
  createHarness,
  makeAuthority,
  makeCtx,
  writeInput,
} from './fixtures.ts';
import { validateRestoreQuarantineDirective } from '../../src/backup/restore/quarantine-registry.ts';

test('BKP-UT-47 durable restore commit failure/crash-before-commit leaves no record or activation', async () => {
  for (const mode of ['before_commit', 'fail_next'] as const) {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    h.logs.entries.length = 0;
    if (mode === 'before_commit') h.quarantineStore.setCrashMode('before_commit');
    else h.quarantineStore.failNextCommit();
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
    assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)), false);
    assertLog(h.logs, 0, {
      level: 'error',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'upstream_unavailable',
    });
    const recovered = await h.service.recoverOnStartup();
    assert.equal(recovered.ok, true);
    if (recovered.ok) assert.equal(recovered.value.length, 0);
    // No recovered log emitted.
    assert.equal(h.logs.entries.length, 1);
  }
});

test('BKP-UT-47 crash after durable commit recovers fail-closed, blocks writes, replays idempotently', async () => {
  const h = createHarness();
  const w = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  if (!w.ok || w.value.status !== 'written') return;
  const snapshotId = w.value.snapshot.snapshotId;
  h.logs.entries.length = 0;
  h.quarantineStore.setCrashMode('after_commit_before_response');
  const crashed = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(crashed, { refusal: 'upstream_unavailable' });
  // Record committed but response lost; staging not activated.
  assert.equal(h.quarantineBacking.count(), 1);
  assert.equal(h.backdrop.restoreStagingCount(), 0);
  assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), false);
  assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)), true);
  assertLog(h.logs, 0, {
    level: 'error',
    event: 'backup.refusal',
    operation: 'restoreStore',
    refusal: 'upstream_unavailable',
  });

  // Restart: new service sharing durable backing/backdrop/identity/key custody.
  h.quarantineStore.setCrashMode('none');
  const h2 = createHarness({
    clock: h.clock,
    ids: h.ids,
    identity: h.identity,
    keyCustody: h.keyCustody,
    exportPort: h.exportPort,
    factory: h.factory,
    backdrop: h.backdrop,
    leaseStore: h.leaseStore,
    quarantineStore: h.quarantineStore,
    bindings: h.bindings,
    faults: h.faults,
  });
  const recovered = await h2.service.recoverOnStartup();
  assert.equal(recovered.ok, true);
  if (recovered.ok) assert.equal(recovered.value.length, 1);
  assert.equal(h2.logs.entries.length, 1);
  const recoveredLog = assertLog(h2.logs, 0, {
    level: 'info',
    event: 'backup.restore.completed',
    operation: 'restoreStore',
    detailSubset: { recovered: true, restoreId: 'r-1', durable: true },
  });
  assertNoCanaries(recoveredLog, allCanaries());
  // Quarantine is re-asserted; write refused.
  const status = await h2.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(status.ok, true);
  if (status.ok) assert.deepEqual(status.value.quarantinedWikiIds, ['w-1']);
  const blocked = await h2.service.writeSnapshot(writeInput() as never);
  assertOutcomeRefusal(blocked, { refusal: 'quarantined', subject: 'restore.quarantine' });
  assertLog(h2.logs, h2.logs.entries.length - 1, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'quarantined',
    subject: 'restore.quarantine',
  });
  // Replay same restore is idempotent: no new record, no key decrypt calls, same directive.
  const decryptIssuesBefore = h.keyCustody.issueCalls.filter(
    (c) => c.operation === 'repository.decrypt',
  ).length;
  const replay = await h2.service.restoreStore({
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
  assert.equal(replay.value.restoreId, 'r-1');
  assert.equal(replay.value.quarantine.persistedAt, h.quarantineBacking.getByRestoreId('r-1')?.quarantine.persistedAt);
  assert.equal(h.quarantineBacking.count(), 1);
  // Committed-but-unactivated crash replay re-stages/activates idempotently,
  // requiring one decrypt capability for staging; visibility becomes true.
  assert.equal(
    h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length,
    decryptIssuesBefore + 1,
  );
  assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), true);
  assert.equal(h.backdrop.restoreStagingCount(), 1);
  assert.equal(h2.logs.entries[h2.logs.entries.length - 1]?.detail['replay'], true);
  assert.equal(h2.logs.entries[h2.logs.entries.length - 1]?.detail['reactivated'], true);
  const decryptAfterReactivation = h.keyCustody.issueCalls.filter(
    (c) => c.operation === 'repository.decrypt',
  ).length;
  assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)), true);
  // New restore for quarantined wiki refused without key capability calls.
  const newRestore = await h2.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-2'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(newRestore, { refusal: 'quarantined', subject: 'restore.quarantine' });
  assert.equal(
    h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length,
    decryptAfterReactivation,
  );
  const beforeReconcileLogs = h2.logs.entries.length;
  assertLog(h2.logs, beforeReconcileLogs - 1, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'restoreStore',
    refusal: 'quarantined',
    subject: 'restore.quarantine',
  });
  // Reconciliation progress is not reset by replay.
  const reconciled = await h2.service.reconcileRestore({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(reconciled.ok, true);
  const replayAfterReconcile = await h2.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(replayAfterReconcile.ok, true);
  const statusAfter = await h2.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assert.equal(statusAfter.ok, true);
  if (statusAfter.ok) {
    assert.deepEqual(statusAfter.value.quarantinedWikiIds, []);
    assert.deepEqual(statusAfter.value.reconciledWikiIds, ['w-1']);
  }
});

test('BKP-UT-31 reconcile missing/inconsistent ACL stays quarantined/private', async () => {
  // Missing ACL: authorize refuses wiki_not_found (normal identity missing-ACL behavior).
  {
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
    h.identity.missingAcl.add('w-1');
    h.identity.actionHandler = (input) =>
      input.action === 'wiki.write' ? { ok: false, refusal: 'wiki_not_found' } : undefined;
    h.logs.entries.length = 0;
    const outcome = await h.service.reconcileRestore({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'wiki_not_found', field: 'wikiId' });
    assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)), true);
    const status = await h.service.getRestoreStatus({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assert.equal(status.ok, true);
    if (status.ok) assert.deepEqual(status.value.quarantinedWikiIds, ['w-1']);
    const write = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(write, { refusal: 'quarantined', subject: 'restore.quarantine' });
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'reconcileRestore',
      refusal: 'wiki_not_found',
      field: 'wikiId',
    });
  }
  // Inconsistent identity state: authorize succeeds while getAclRow returns row null.
  {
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
    h.identity.missingAcl.add('w-1');
    h.logs.entries.length = 0;
    const outcome = await h.service.reconcileRestore({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'quarantined', subject: 'restore.acl' });
    assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)), true);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'reconcileRestore',
      refusal: 'quarantined',
      subject: 'restore.acl',
    });
  }
});

test('BKP-UT-48 missing ACL restore with stale public rows stays fail-closed and directive committed before visibility', async () => {
  const h = createHarness();
  const w = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w.ok, true);
  if (!w.ok || w.value.status !== 'written') return;
  const snapshotId = w.value.snapshot.snapshotId;
  const stalePublicRows = [
    { wikiId: 'w-1', tier: 'public_catalog', text: 'STALE_PUBLIC_ROW_SENTINEL' },
  ];
  const publicGateClosedFor: string[] = [];
  let preCommitObservation: { readonly visible: boolean; readonly recordExists: boolean } | undefined;
  h.backdrop.setHook('afterRestoreStage', () => {
    preCommitObservation = {
      visible: h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'),
      recordExists: h.quarantineBacking.hasRestore('r-1'),
    };
  });
  h.logs.entries.length = 0;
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
  assert.deepEqual(preCommitObservation, { visible: false, recordExists: false });
  assert.equal(h.quarantineBacking.hasRestore('r-1'), true);
  assert.equal(h.backdrop.isRestoreVisible('restore-target:t-1:w-1:r-1'), true);
  assert.equal(restored.value.quarantine.durable, true);
  assert.equal(restored.value.quarantine.state, 'quarantined');
  // Validated mapping preserves directive fields; composition closes public gates.
  const mapping = validateRestoreQuarantineDirective(restored.value.quarantine, restored.value.quarantine);
  assert.equal(mapping.ok, true);
  publicGateClosedFor.push(...restored.value.quarantine.affectedWikiIds);
  const visibleRows = stalePublicRows.filter((row) => !publicGateClosedFor.includes(row.wikiId));
  assert.deepEqual(visibleRows, []);
  assert.deepEqual(stalePublicRows.map((r) => r.text), ['STALE_PUBLIC_ROW_SENTINEL']);
  // Missing ACL at reconcile refuses wiki_not_found, no release, write quarantined.
  h.identity.missingAcl.add('w-1');
  h.identity.actionHandler = (input) =>
    input.action === 'wiki.write' ? { ok: false, refusal: 'wiki_not_found' } : undefined;
  const reconcile = await h.service.reconcileRestore({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    restoreId: asRestoreId('r-1'),
  } as never);
  assertOutcomeRefusal(reconcile, { refusal: 'wiki_not_found', field: 'wikiId' });
  assert.equal(await h.quarantine.isQuarantined('w-1', 't-1').then((o) => (o.ok ? o.value : true)), true);
  const blocked = await h.service.writeSnapshot(writeInput() as never);
  assertOutcomeRefusal(blocked, { refusal: 'quarantined', subject: 'restore.quarantine' });
  assert.equal(h.logs.entries.length, 3);
  assertLog(h.logs, 0, {
    level: 'info',
    event: 'backup.restore.completed',
    operation: 'restoreStore',
  });
  assertLog(h.logs, 1, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'reconcileRestore',
    refusal: 'wiki_not_found',
    field: 'wikiId',
  });
  assertLog(h.logs, 2, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'quarantined',
    subject: 'restore.quarantine',
  });
});

test('BKP-UT-49 multi-wiki affectedWikiIds require full system/operator coverage; durable directive names all', async () => {
  // Subcase (a) local owner session refused before any key capability calls.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    assert.equal(h.backdrop.tamperAffectedWikiIds('repo-1', snapshotId, ['w-1', 'w-2'], h.keyCustody.keyMaterialFor('w-1', 't-1')), true);
    h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
    const authorityB = authorityFor('w-2', 't-1');
    const decryptBefore = h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length;
    const redeemBefore = h.keyCustody.redeemCalls.filter((c) => c.operation === 'repository.decrypt').length;
    h.logs.entries.length = 0;
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: CANARY_SESSION,
      authority: makeAuthority(),
      keyAuthorities: [makeAuthority(), authorityB],
      wikiId: 'w-1',
      snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', subject: 'restore.authority' });
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 1);
    assert.deepEqual(h.identity.authorizeSystemRestoreCalls[0]?.affectedWikiIds, ['w-1', 'w-2']);
    assert.equal(h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length, decryptBefore);
    assert.equal(h.keyCustody.redeemCalls.filter((c) => c.operation === 'repository.decrypt').length, redeemBefore);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    const log = assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'forbidden',
      subject: 'restore.authority',
    });
    assert.ok(!JSON.stringify(log).includes('w-2'));
    assertNoCanaries(log, [CANARY_SESSION, ...allCanaries()]);
  }
  // Subcase (a2) uncovered authorization (operator covers only [w-1]) refused fail-closed.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    h.backdrop.tamperAffectedWikiIds('repo-1', snapshotId, ['w-1', 'w-2'], h.keyCustody.keyMaterialFor('w-1', 't-1'));
    h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
    h.identity.systemRestoreHandler = (input) => ({
      ok: true,
      value: {
        restoreAuthorityId: 'partial-auth',
        restoreId: input.restoreId,
        affectedWikiIds: ['w-1'],
        authorityKind: 'system_operator',
        issuedAt: h.clock.now(),
        expiresAt: new Date(Date.parse(h.clock.now()) + 3600000).toISOString(),
        state: 'active',
      },
    });
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      keyAuthorities: [makeAuthority(), authorityFor('w-2', 't-1')],
      wikiId: 'w-1',
      snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', subject: 'restore.authority' });
    assert.equal(h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length, 0);
    assert.equal(h.quarantineBacking.count(), 0);
  }
  // Subcase (b) operator covers exact [w-1, w-2]; per-wiki key authorities acquired after authorization.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    h.backdrop.tamperAffectedWikiIds('repo-1', snapshotId, ['w-1', 'w-2'], h.keyCustody.keyMaterialFor('w-1', 't-1'));
    h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
    const authorityB = authorityFor('w-2', 't-1');
    h.identity.systemRestoreHandler = (input) => {
      assert.equal(h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length, 0);
      assert.equal(h.keyCustody.redeemCalls.filter((c) => c.operation === 'repository.decrypt').length, 0);
      return {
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
      };
    };
    h.logs.entries.length = 0;
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      keyAuthorities: [makeAuthority(), authorityB],
      wikiId: 'w-1',
      snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.deepEqual(outcome.value.affectedWikiIds, ['w-1', 'w-2']);
    const directive = outcome.value.quarantine;
    assert.deepEqual(directive.affectedWikiIds, ['w-1', 'w-2']);
    assert.equal(directive.durable, true);
    assert.equal(directive.state, 'quarantined');
    const mapped = validateRestoreQuarantineDirective(
      {
        ...directive,
        affectedWikiIds: [...directive.affectedWikiIds],
      },
      directive,
    );
    assert.equal(mapped.ok, true);
    const decryptIssues = h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt');
    assert.deepEqual(
      new Set(decryptIssues.map((c) => c.authority.wikiId)),
      new Set(['w-1', 'w-2']),
    );
    const record = h.quarantineBacking.getByRestoreId('r-1');
    assert.ok(record);
    assert.equal(record?.perWikiState.get('w-1'), 'quarantined');
    assert.equal(record?.perWikiState.get('w-2'), 'quarantined');
    const status = await h.service.getRestoreStatus({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assert.equal(status.ok, true);
    if (status.ok) {
      assert.deepEqual(status.value.quarantinedWikiIds, ['w-1', 'w-2']);
      assert.deepEqual(status.value.reconciledWikiIds, []);
    }
    // Both affected wikis are quarantined for writes (authority-independent).
    const blockedA = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(blockedA, { refusal: 'quarantined', subject: 'restore.quarantine' });
    const blockedB = await h.service.writeSnapshot(
      writeInput({ authority: authorityB, wikiId: 'w-2' }) as never,
    );
    assertOutcomeRefusal(blockedB, { refusal: 'quarantined', subject: 'restore.quarantine' });
    // Reconcile A first: record not fully reconciled; B still quarantined.
    const recA = await h.service.reconcileRestore({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assert.equal(recA.ok, true);
    let statusMid = await h.service.getRestoreStatus({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assert.equal(statusMid.ok, true);
    if (statusMid.ok) {
      assert.deepEqual(statusMid.value.quarantinedWikiIds, ['w-2']);
      assert.deepEqual(statusMid.value.reconciledWikiIds, ['w-1']);
      assert.equal(statusMid.value.reconciledAt, undefined);
    }
    assert.equal(await h.quarantine.isQuarantined('w-2', 't-1').then((o) => (o.ok ? o.value : true)), true);
    h.clock.advanceMs(1000);
    const recB = await h.service.reconcileRestore({
      ctx: makeCtx(),
      authority: authorityB,
      wikiId: 'w-2',
      restoreId: asRestoreId('r-1'),
    } as never);
    assert.equal(recB.ok, true);
    statusMid = await h.service.getRestoreStatus({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      restoreId: asRestoreId('r-1'),
    } as never);
    assert.equal(statusMid.ok, true);
    if (statusMid.ok) {
      assert.deepEqual(statusMid.value.quarantinedWikiIds, []);
      assert.deepEqual(statusMid.value.reconciledWikiIds, ['w-1', 'w-2']);
      assert.ok(statusMid.value.reconciledAt !== undefined);
    }
    const completionLog = h.logs.entries[h.logs.entries.length - 1];
    assert.ok(completionLog);
    assertNoCanaries(completionLog, allCanaries());
  }
});
