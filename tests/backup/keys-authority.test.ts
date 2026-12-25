import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CANARY_PROOF,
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
  makeRole,
  writeInput,
} from './fixtures.ts';

test('BKP-UT-29 D-28 capability/escrow posture subcases', async () => {
  // (a) issue key_unavailable
  {
    const h = createHarness();
    h.keyCustody.issueRefusal = { refusal: 'key_unavailable' };
    const outcome = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(outcome, { refusal: 'key_unavailable', field: 'key' });
    assert.equal(h.keyCustody.issueCalls.length, 1);
    assert.equal(h.keyCustody.redeemCalls.length, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.logs.entries.length, 1);
    const log = assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'key_unavailable',
      field: 'key',
    });
    assertNoCanaries(log, allCanaries());
  }
  // (b1) getKeyRecord destroyed/missing -> key_unavailable, zero issue/redeem
  for (const mode of ['destroyed', 'missing'] as const) {
    const h = createHarness();
    if (mode === 'destroyed') {
      h.keyCustody.seedWikiKey('w-1', 't-1', 'client_escrow_wrapped', { state: 'destroyed' });
    } else {
      h.keyCustody.deleteKey('w-1', 't-1');
    }
    const outcome = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(outcome, { refusal: 'key_unavailable', field: 'key' });
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.keyCustody.redeemCalls.length, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'key_unavailable',
      field: 'key',
    });
  }
  // (b2) redeem key_unavailable
  {
    const h = createHarness();
    h.keyCustody.redeemRefusal = { refusal: 'key_unavailable' };
    const outcome = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(outcome, { refusal: 'key_unavailable', field: 'key' });
    assert.equal(h.keyCustody.redeemCalls.length, 1);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
  }
  // (c) client_escrow_wrapped missing/invalid owner second factor
  {
    const h = createHarness();
    const missing = await h.service.writeSnapshot(writeInput({ secondFactor: null }) as never);
    assertOutcomeRefusal(missing, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.keyCustody.redeemCalls.length, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'escrow_factor_required',
      subject: 'escrow.factor',
    });
    const h2 = createHarness();
    const invalid = await h2.service.writeSnapshot(
      writeInput({ secondFactor: { method: 'totp', proof: CANARY_PROOF } }) as never,
    );
    assertOutcomeRefusal(invalid, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });
    // Non-mutating metadata proof verification rejects before capability issuance.
    assert.equal(h2.keyCustody.verifyProofCalls, 1);
    assert.equal(h2.keyCustody.issueCalls.length, 0);
    assert.equal(h2.keyCustody.redeemCalls.length, 0);
    assert.equal(h2.backdrop.commitCount('repo-1'), 0);
    const log = assertLog(h2.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'escrow_factor_required',
      subject: 'escrow.factor',
    });
    assertNoCanaries(log, [CANARY_PROOF, 'valid-proof', ...allCanaries()]);
  }
  // (d) issue forbidden -> forbidden field key, zero redeem
  {
    const h = createHarness();
    h.keyCustody.issueRefusal = { refusal: 'forbidden' };
    const outcome = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', field: 'key' });
    assert.equal(h.keyCustody.redeemCalls.length, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
  }
});

test('BKP-UT-45 scoped capability seam fail-closed and raw key input rejected', async () => {
  // Weak authority role viewer/editor fails before capability calls.
  for (const role of ['viewer', 'editor'] as const) {
    const h = createHarness();
    const outcome = await h.service.writeSnapshot(
      writeInput({ authority: makeRole(role) }) as never,
    );
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', field: 'authority' });
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.keyCustody.redeemCalls.length, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
  }
  // Raw key shaped extra input rejected as validation_error with exact field.
  {
    const h = createHarness();
    const outcome = await h.service.writeSnapshot(
      writeInput({ extra: { rawKey: 'SENTINEL_RAW_KEY_INPUT' } }) as never,
    );
    assertOutcomeRefusal(outcome, { refusal: 'validation_error', field: 'input' });
    assert.equal(h.keyCustody.getKeyRecordCalls.length, 0);
    assert.equal(h.keyCustody.issueCalls.length, 0);
    const log = assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'validation_error',
      field: 'input',
    });
    assertNoCanaries(log, ['SENTINEL_RAW_KEY_INPUT']);
  }
  // Successful capability redeem always uses internal surface and exact operation.
  {
    const h = createHarness();
    const outcome = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(outcome.ok, true);
    assert.equal(h.keyCustody.redeemCalls.length, 1);
    assert.equal(h.keyCustody.redeemCalls[0]?.ctx.surface, 'internal');
    assert.equal(h.keyCustody.redeemCalls[0]?.operation, 'repository.encrypt');
    assert.equal(h.keyCustody.issueCalls.length, 1);
    assert.equal(h.keyCustody.issueCalls[0]?.operation, 'repository.encrypt');
  }
});

test('BKP-UT-56 unauthorized restore performs zero key-capability issue/redeem before authority', async () => {
  // Local owner session refused by identity.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const issueBefore = h.keyCustody.issueCalls.length;
    const redeemBefore = h.keyCustody.redeemCalls.length;
    const ctx = makeCtx();
    const outcome = await h.service.restoreStore({
      ctx,
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: CANARY_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', subject: 'restore.authority' });
    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    assert.equal(h.keyCustody.redeemCalls.length, redeemBefore);
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 1);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
    assert.equal(h.logs.entries.length, 2);
    const log = assertLog(h.logs, 1, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'forbidden',
      subject: 'restore.authority',
      ctx,
    });
    assertNoCanaries(log, [CANARY_SESSION, ...allCanaries()]);
  }
  // Uncovered affectedWikiIds set refused fail-closed before key calls.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const issueBefore = h.keyCustody.issueCalls.length;
    const redeemBefore = h.keyCustody.redeemCalls.length;
    h.identity.systemRestoreHandler = (input) => ({
      ok: true,
      value: {
        restoreAuthorityId: 'restore-auth-r-1',
        restoreId: input.restoreId,
        affectedWikiIds: ['w-2'],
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
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'forbidden', subject: 'restore.authority' });
    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    assert.equal(h.keyCustody.redeemCalls.length, redeemBefore);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    // System authorization was called but uncovered affectedWikiIds refused.
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 1);
    const log = assertLog(h.logs, 1, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'forbidden',
      subject: 'restore.authority',
    });
    assertNoCanaries(log, ['w-2', ...allCanaries()]);
  }
});

test('BKP-UT-57 owner key.repository authority and secondFactor for write/verify/prune', async () => {
  // (a) weaker authority refused forbidden field authority, zero capability calls.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    const issueBefore = h.keyCustody.issueCalls.length;
    const redeemBefore = h.keyCustody.redeemCalls.length;
    const weak = makeRole('editor');

    const writeOutcome = await h.service.writeSnapshot(
      writeInput({ authority: weak }) as never,
    );
    assertOutcomeRefusal(writeOutcome, { refusal: 'forbidden', field: 'authority' });

    const verifyOutcome = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: weak,
      wikiId: 'w-1',
      snapshotId,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(verifyOutcome, { refusal: 'forbidden', field: 'authority' });

    const pruneOutcome = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: weak,
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [snapshotId],
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(pruneOutcome, { refusal: 'forbidden', field: 'authority' });

    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    assert.equal(h.keyCustody.redeemCalls.length, redeemBefore);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
    for (let i = 1; i <= 3; i += 1) {
      assertLog(h.logs, i, {
        level: 'warn',
        event: 'backup.refusal',
        operation: ['writeSnapshot', 'verifySnapshot', 'pruneSnapshots'][i - 1] as never,
        refusal: 'forbidden',
        field: 'authority',
      });
    }
  }
  // (b) owner authority with omitted/invalid secondFactor for client_escrow_wrapped.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const snapshotId = w.value.snapshot.snapshotId;
    const issueBefore = h.keyCustody.issueCalls.length;
    const redeemBefore = h.keyCustody.redeemCalls.length;

    const missingWrite = await h.service.writeSnapshot(writeInput({ secondFactor: null }) as never);
    assertOutcomeRefusal(missingWrite, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });

    const missingVerify = await h.service.verifySnapshot({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId,
    } as never);
    assertOutcomeRefusal(missingVerify, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });

    const missingPrune = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [snapshotId],
    } as never);
    assertOutcomeRefusal(missingPrune, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });

    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    assert.equal(h.keyCustody.redeemCalls.length, redeemBefore);
    assert.equal(h.backdrop.snapshotIds('repo-1').length, 1);
    for (let i = 1; i <= 3; i += 1) {
      const log = assertLog(h.logs, i, {
        level: 'warn',
        event: 'backup.refusal',
        operation: ['writeSnapshot', 'verifySnapshot', 'pruneSnapshots'][i - 1] as never,
        refusal: 'escrow_factor_required',
        subject: 'escrow.factor',
      });
      assertNoCanaries(log, [OWNER_PROOF.proof, ...allCanaries()]);
    }
    // Valid owner proof passes exact secondFactor to issueRepositoryKeyCapability.
    h.exportPort.setSnapshot(makeExportSnapshot());
    const valid = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(valid.ok, true);
    const lastIssue = h.keyCustody.issueCalls[h.keyCustody.issueCalls.length - 1];
    assert.deepEqual(lastIssue?.secondFactor, OWNER_PROOF);
    assertNoCanaries(JSON.stringify(valid), [OWNER_PROOF.proof, ...allCanaries()]);
  }
});

test('BKP-UT-19 key unavailable/escrow/public posture for restore D-28', async () => {
  // client_escrow_wrapped restore with missing proof -> escrow_factor_required no mutation.
  {
    const h = createHarness();
    const w = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(w.ok, true);
    if (!w.ok || w.value.status !== 'written') return;
    const issueBefore = h.keyCustody.issueCalls.length;
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: w.value.snapshot.snapshotId,
      scope: 'whole_store',
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'escrow_factor_required', subject: 'escrow.factor' });
    assert.equal(h.keyCustody.issueCalls.length, issueBefore);
    assert.equal(h.quarantineBacking.count(), 0);
    assert.equal(h.backdrop.restoreStagingCount(), 0);
    // Strict D-27 order: authorizeSystemRestore precedes key posture precheck;
    // no key capability was issued/redeemed.
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 1);
    const log = assertLog(h.logs, 1, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'escrow_factor_required',
      subject: 'escrow.factor',
    });
    assertNoCanaries(log, allCanaries());
  }
  // client_no_escrow missing/unusable capability -> key_unavailable field key.
  {
    const h = createHarness();
    h.keyCustody.seedWikiKey('w-1', 't-1', 'client_no_escrow');
    h.keyCustody.issueRefusal = { refusal: 'key_unavailable' };
    const authority = makeAuthority({ encryptionLevel: 'client_no_escrow' });
    const outcome = await h.service.writeSnapshot(
      writeInput({ authority, secondFactor: null }) as never,
    );
    assertOutcomeRefusal(outcome, { refusal: 'key_unavailable', field: 'key' });
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
  }
});
