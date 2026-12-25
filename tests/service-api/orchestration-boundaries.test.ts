import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHarness,
  httpCtx,
  ownerAuth,
  editorAuth,
  viewerAuth,
  clientEncryptedAuth,
  sessionAuth,
  validatedProfile,
  okOutcome,
  refusalOutcome,
  WIKI_A,
  WIKI_B,
  TENANT_A,
  TENANT_B,
} from './harness.ts';
import { verifyPublicationDeletionGate } from '../../src/publication/ports/publication-port.ts';

test('D-27 restore authority, ordering, scope validation, and partial barrier', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx('req-restore', 'corr-restore');
  const auth = ownerAuth();
  const sAuth = sessionAuth(ctx);

  const badScope = await api.composition.composeRestoreStore({
    ctx,
    auth,
    wikiId: WIKI_A,
    restoreId: 'reset-1' as never,
    snapshotId: 'snap-1' as never,
    scope: 'per_wiki' as never,
    operatorSessionAuth: sAuth,
  });
  assert.equal(badScope.ok, false);
  if (!badScope.ok) {
    assert.equal(badScope.refusal, 'validation_error');
    assert.equal(badScope.field, 'scope');
  }
  assert.equal(harness.callsFor('backup', 'verifySnapshot').length, 0);
  const scopeLog = harness.logSink.records.at(-1);
  assert.equal(scopeLog?.operation, 'composeRestoreStore');
  assert.equal(scopeLog?.field, 'scope');

  harness.override('identity.authorizeSystemRestore', () =>
    refusalOutcome('forbidden', undefined, 'restore.authority'),
  );
  const unauthorized = await api.composition.composeRestoreStore({
    ctx,
    auth,
    wikiId: WIKI_A,
    restoreId: 'reset-2' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sAuth,
  });
  assert.equal(unauthorized.ok, false);
  if (!unauthorized.ok) {
    assert.equal(unauthorized.refusal, 'forbidden');
    assert.equal(unauthorized.subject, 'restore.authority');
  }
  assert.equal(harness.callsFor('publication', 'closePublicGatesForRestore').length, 0);
  assert.equal(harness.callsFor('backup', 'restoreStore').length, 0);
  assert.equal(harness.callsFor('catalog', 'applyRestoreQuarantineDirective').length, 0);

  harness.override('identity.authorizeSystemRestore', () => okOutcome({}));
  const malformedAuth = await api.composition.composeRestoreStore({
    ctx,
    auth,
    wikiId: WIKI_A,
    restoreId: 'reset-3' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sAuth,
  });
  assert.equal(malformedAuth.ok, false);
  if (!malformedAuth.ok) {
    assert.equal(malformedAuth.refusal, 'validation_error');
    assert.equal(malformedAuth.field, 'restoreAuthorization');
  }
  assert.equal(harness.callsFor('backup', 'restoreStore').length, 0);

  // restore the default authorize handler
  harness.override('identity.authorizeSystemRestore', (input) => {
    const rec = input as Record<string, unknown>;
    const restoreId = typeof rec.restoreId === 'string' ? rec.restoreId : 'restore-1';
    const affected = Array.isArray(rec.affectedWikiIds) ? (rec.affectedWikiIds as string[]) : [WIKI_A];
    return okOutcome({
      restoreAuthorityId: 'restore-authority-1',
      restoreId,
      affectedWikiIds: affected,
      authorityKind: 'system_operator',
      issuedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      state: 'active',
    });
  });

  const happy = await api.composition.composeRestoreStore({
    ctx,
    auth,
    wikiId: WIKI_A,
    restoreId: 'reset-4' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sAuth,
    secondFactor: { method: 'totp', proof: '123456' },
  });
  assert.equal(happy.ok, true, JSON.stringify(happy));
  if (happy.ok) {
    assert.equal(happy.value.complete, true);
    assert.deepEqual(happy.value.blockedWikiIds, []);
    assert.equal(happy.value.restoreAuthorization.authorityKind, 'system_operator');
  }
  const gateInput = harness.callsFor('publication', 'closePublicGatesForRestore').at(-1) as Record<string, unknown>;
  assert.equal((gateInput.restoreAuthorization as Record<string, unknown>).authorityKind, 'system_operator');
  assert.equal(gateInput.restoreAuthorityId, undefined);
  const restoreInput = harness.callsFor('backup', 'restoreStore').at(-1) as Record<string, unknown>;
  assert.deepEqual(restoreInput.secondFactor, { method: 'totp', proof: '123456' });
  const applyInput = harness.callsFor('catalog', 'applyRestoreQuarantineDirective').at(-1) as Record<string, unknown>;
  const directive = applyInput.directive as Record<string, unknown>;
  assert.equal(directive.restoreId, 'reset-4');
  assert.equal(directive.issuedBy, 'restore-authority-1');
  assert.equal(directive.issuedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(directive.restoreRef, 'reset-4');
  assert.equal(directive.sourceWatermark, 'wm-restored');
  assert.deepEqual(directive.affectedWikiIds, [WIKI_A]);

  // partial catalog apply -> ok partial + barrier -> public search quarantined
  harness.override('catalog.applyRestoreQuarantineDirective', () =>
    refusalOutcome('upstream_unavailable'),
  );
  const partial = await api.composition.composeRestoreStore({
    ctx,
    auth,
    wikiId: WIKI_A,
    restoreId: 'reset-5' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sAuth,
  });
  assert.equal(partial.ok, true, JSON.stringify(partial));
  if (partial.ok) {
    assert.equal(partial.value.complete, false);
    assert.ok(partial.value.quarantine.some((q) => q.wikiId === WIKI_A && q.publicExposureBlocked));
    assert.ok(partial.value.blockedWikiIds.includes(WIKI_A));
  }
  const pendingLog = harness.logSink.records.at(-1);
  assert.equal(pendingLog?.event, 'restore.quarantine_pending');
  assert.equal(pendingLog?.operation, 'composeRestoreStore');

  const availabilityBefore = harness.callsFor('publication', 'checkPublicAvailability').length;
  const catalogBefore = harness.callsFor('catalog', 'queryCatalogPublic').length;
  const blocked = await api.composition.composeQueryPublic({
    ctx,
    wikiId: WIKI_A,
    query: { text: 'x' },
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.refusal, 'quarantined');
    assert.equal(blocked.subject, 'wikiId');
  }
  assert.equal(harness.callsFor('publication', 'checkPublicAvailability').length, availabilityBefore);
  assert.equal(harness.callsFor('catalog', 'queryCatalogPublic').length, catalogBefore);
});

test('reconcile restore preflight owner-only, missing ACL, partial retry, and ordering', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  const restoreId = 'restore-1' as never;

  const editor = await api.composition.composeReconcileRestore({
    ctx,
    auth: editorAuth(),
    wikiId: WIKI_A,
    restoreId,
  });
  assert.equal(editor.ok, false);
  if (!editor.ok) assert.equal(editor.refusal, 'forbidden');
  assert.equal(harness.callsFor('identity', 'getAclRow').length, 0);

  harness.override('identity.getAclRow', () =>
    okOutcome({ wikiId: WIKI_A, accountId: 'acct-owner', row: null, defaultVisibility: 'private' }),
  );
  const noAcl = await api.composition.composeReconcileRestore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId,
  });
  assert.equal(noAcl.ok, false);
  if (!noAcl.ok) {
    assert.equal(noAcl.refusal, 'wiki_not_found');
    assert.equal(noAcl.subject, 'acl');
  }
  assert.equal(harness.callsFor('backup', 'reconcileRestore').length, 0);

  harness.override('identity.getAclRow', (input) => {
    const rec = input as Record<string, unknown>;
    return okOutcome({
      wikiId: WIKI_A,
      accountId: typeof rec.accountId === 'string' ? rec.accountId : 'acct-owner',
      row: {
        wikiId: WIKI_A,
        accountId: 'acct-owner',
        role: 'owner',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        grantedBy: 'acct-owner',
      },
      defaultVisibility: 'private',
    });
  });
  harness.override('catalog.getCatalogState', (input) => {
    const rec = input as Record<string, unknown>;
    return okOutcome({
      wikiId: typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A,
      tenantId: TENANT_A,
      watermark: 'wm-1',
      format: 'provident-graph/1',
      formatVersion: 1,
      generation: 1,
      quarantine: { wikiId: WIKI_A, state: 'quarantined' },
      publicProjection: { projected: false },
    });
  });
  harness.override('catalog.reconcileWikiQuarantine', () =>
    refusalOutcome('upstream_unavailable'),
  );
  const partial = await api.composition.composeReconcileRestore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId,
  });
  assert.equal(partial.ok, true, JSON.stringify(partial));
  if (partial.ok) {
    assert.equal(partial.value.state, 'partial');
    assert.equal(partial.value.backupState, 'reconciled');
    assert.equal(partial.value.catalogQuarantine, 'quarantined');
    assert.equal(partial.value.publicGate, 'closed');
    assert.equal(partial.value.lastRefusal, 'upstream_unavailable');
  }
  const partialLog = harness.logSink.records.at(-1);
  assert.equal(partialLog?.event, 'reconcile.partial');
  assert.equal(partialLog?.operation, 'composeReconcileRestore');
  assert.equal(partialLog?.detail?.partial, true);
  const backupReconcileCalls = harness.callsFor('backup', 'reconcileRestore').length;
  assert.equal(backupReconcileCalls, 1);

  // Retry skips already reconciled backup step, succeeds on catalog/publication.
  harness.override('backup.getRestoreStatus', (input) => {
    const rec = input as Record<string, unknown>;
    const rId = typeof rec.restoreId === 'string' ? rec.restoreId : 'restore-1';
    return okOutcome({
      restoreId: rId,
      snapshotId: 'snap-1',
      wikiId: WIKI_A,
      affectedWikiIds: [WIKI_A],
      quarantinedWikiIds: [],
      reconciledWikiIds: [WIKI_A],
      quarantine: {
        restoreId: rId,
        repositoryId: 'repo-1',
        snapshotId: 'snap-1',
        wikiId: WIKI_A,
        affectedWikiIds: [WIKI_A],
        state: 'quarantined',
        durable: true,
        persistedAt: '2026-01-01T00:00:00.000Z',
      },
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  });
  harness.override('catalog.reconcileWikiQuarantine', () =>
    okOutcome({ wikiId: WIKI_A, state: 'active' }),
  );
  const retry = await api.composition.composeReconcileRestore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId,
  });
  assert.equal(retry.ok, true);
  if (retry.ok) {
    assert.equal(retry.value.state, 'reconciled');
    assert.equal(retry.value.publicGate, 'released');
  }
  assert.equal(harness.callsFor('backup', 'reconcileRestore').length, backupReconcileCalls);
});

test('deletion sweep bounded cleanup, tombstone propagation, and publication-derived tenant deletion gate', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();

  const request = await api.composition.composeRequestDeletion({ ctx, auth: ownerAuth(), wikiId: WIKI_A });
  assert.equal(request.ok, true);
  if (request.ok) {
    assert.equal(request.value.interlinkCleanup?.wikiId, WIKI_A);
    assert.equal(request.value.interlinkRefusal, undefined);
  }
  assert.equal(harness.callsFor('publication', 'requestWikiDeletion').length, 1);
  assert.equal(harness.callsFor('interlink', 'revalidateReferences').length, 1);

  harness.override('interlink.revalidateReferences', () => refusalOutcome('upstream_unavailable'));
  const cleanupFail = await api.composition.composeRunDeletionSweep({ ctx, auth: ownerAuth(), wikiId: WIKI_A });
  assert.equal(cleanupFail.ok, true);
  if (cleanupFail.ok) {
    assert.equal(cleanupFail.value.interlinkRefusal, 'upstream_unavailable');
    assert.equal(cleanupFail.value.interlinkCleanup, undefined);
  }

  const missingAudit = await api.composition.composeRecordTombstonePropagation({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    propagation: 'recorded_lazy',
  });
  assert.equal(missingAudit.ok, false);
  if (!missingAudit.ok) {
    assert.equal(missingAudit.refusal, 'validation_error');
    assert.equal(missingAudit.field, 'auditRef');
  }
  const lazy = await api.composition.composeRecordTombstonePropagation({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    propagation: 'recorded_lazy',
    auditRef: 'audit-ref-1',
  });
  assert.equal(lazy.ok, true);
  if (lazy.ok) assert.equal(lazy.value.tombstonePropagation, 'recorded_lazy');

  // coordinate tenant deletion derives gate via publication and never calls identity directly
  const coordination = await api.composition.composeCoordinateTenantDeletion({
    ctx,
    auth: ownerAuth(),
    profile: validatedProfile(),
    wikiId: WIKI_A,
  });
  assert.equal(coordination.ok, true, JSON.stringify(coordination));
  const deploymentCall = harness.callsFor('deployment', 'coordinateTenantDeletionRequest').at(-1) as Record<string, unknown>;
  const gate = deploymentCall.deletionGate;
  assert.equal(verifyPublicationDeletionGate(gate), true);
  const gateRecord = gate as Record<string, unknown>;
  assert.equal(gateRecord.publicationState, 'deletion_pending');
  assert.equal(gateRecord.gateClosed, true);
  assert.equal(gateRecord.sweepInitialized, true);
  assert.equal(gateRecord.source, 'publication_deletion_sweep');
  assert.equal(harness.callsFor('identity', 'requestTenantDeletion').length, 0);

  harness.override('publication.requestWikiDeletion', () => refusalOutcome('upstream_unavailable'));
  const deploymentBefore = harness.callsFor('deployment', 'coordinateTenantDeletionRequest').length;
  const blocked = await api.composition.composeCoordinateTenantDeletion({
    ctx,
    auth: ownerAuth(),
    profile: validatedProfile(),
    wikiId: WIKI_A,
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.refusal, 'upstream_unavailable');
  assert.equal(harness.callsFor('deployment', 'coordinateTenantDeletionRequest').length, deploymentBefore);
});

test('public search pre/post availability revision discard, vector gate, and totals', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();

  let call = 0;
  harness.override('publication.checkPublicAvailability', (input) => {
    call += 1;
    const rec = input as Record<string, unknown>;
    const wikiId = typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A;
    if (call === 2) {
      return okOutcome({ publiclyAvailable: true, wikiId, publicationRevision: 2 });
    }
    return okOutcome({ publiclyAvailable: true, wikiId, publicationRevision: 1 });
  });
  const raced = await api.composition.composeQueryPublic({ ctx, wikiId: WIKI_A, query: { text: 'x' } });
  assert.equal(raced.ok, false);
  if (!raced.ok) {
    assert.equal(raced.refusal, 'not_published');
    assert.equal(raced.subject, 'wikiId');
  }
  assert.equal(harness.callsFor('catalog', 'queryCatalogPublic').length, 1);
  const raceLog = harness.logSink.records.at(-1);
  assert.equal(raceLog?.operation, 'composeQueryPublic');
  assert.equal(raceLog?.refusal, 'not_published');

  // pre availability refusal skips catalog
  const catalogBefore = harness.callsFor('catalog', 'queryCatalogPublic').length;
  harness.override('publication.checkPublicAvailability', () => refusalOutcome('not_published'));
  const preRefused = await api.composition.composeQueryPublic({ ctx, wikiId: WIKI_A, query: { text: 'x' } });
  assert.equal(preRefused.ok, false);
  if (!preRefused.ok) assert.equal(preRefused.refusal, 'not_published');
  assert.equal(harness.callsFor('catalog', 'queryCatalogPublic').length, catalogBefore);

  // vector gate failure skips catalog and uses vector_egress path
  harness.override('publication.checkPublicAvailability', (input) => {
    const rec = input as Record<string, unknown>;
    return okOutcome({
      publiclyAvailable: true,
      wikiId: typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A,
      publicationRevision: 1,
    });
  });
  harness.override('publication.checkPublicPublicationGate', () => refusalOutcome('encryption_lift_required'));
  const vectorRefused = await api.composition.composeQueryPublic({
    ctx,
    wikiId: WIKI_A,
    query: { text: 'x' },
    includeVectors: true,
  });
  assert.equal(vectorRefused.ok, false);
  if (!vectorRefused.ok) {
    assert.equal(vectorRefused.refusal, 'encryption_lift_required');
  }
  const gateCalls = harness.callsFor('publication', 'checkPublicPublicationGate');
  assert.ok(gateCalls.length >= 1);
  assert.equal((gateCalls.at(-1) as Record<string, unknown>).path, 'vector_egress');
  assert.equal(harness.callsFor('publication', 'gateCitation').length, 0);

  // allowed vectors and disabled control strip embeddings; plain total unchanged
  harness.override('publication.checkPublicPublicationGate', (input) => {
    const rec = input as Record<string, unknown>;
    return okOutcome({
      allowed: true,
      wikiId: typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A,
      path: 'vector_egress',
      publicationRevision: 1,
    });
  });
  const withVectors = await api.composition.composeQueryPublic({
    ctx,
    wikiId: WIKI_A,
    query: { text: 'x' },
    includeVectors: true,
  });
  assert.equal(withVectors.ok, true);
  if (withVectors.ok) {
    assert.deepEqual((withVectors.value.items[0] as unknown as Record<string, unknown>).embedding, [0.1, 0.2]);
    assert.equal(withVectors.value.total, 1);
  }
  const withoutVectors = await api.composition.composeQueryPublic({
    ctx,
    wikiId: WIKI_A,
    query: { text: 'x' },
  });
  assert.equal(withoutVectors.ok, true);
  if (withoutVectors.ok) {
    assert.equal('embedding' in (withoutVectors.value.items[0] as unknown as Record<string, unknown>), false);
    assert.equal(withoutVectors.value.total, 1);
  }
  const privateQuery = await api.composition.composeQueryPrivate({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    query: { text: 'x' },
  });
  assert.equal(privateQuery.ok, true);
  if (privateQuery.ok) {
    assert.equal('embedding' in (privateQuery.value.items[0] as unknown as Record<string, unknown>), false);
  }
});

test('backup additive deferral, timeout, direct failure, and snapshot refusals', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  harness.override('backup.writeSnapshot', () => refusalOutcome('upstream_unavailable'));
  const additive = await api.composition.composeBackupSnapshot({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    posture: 'additive',
  });
  assert.equal(additive.ok, true);
  if (additive.ok) {
    assert.equal((additive.value as unknown as Record<string, unknown>).status, 'deferred');
  }
  const deferredLog = harness.logSink.records.at(-1);
  assert.equal(deferredLog?.event, 'backup.deferred');
  assert.equal(deferredLog?.refusal, 'upstream_unavailable');
  assert.deepEqual(deferredLog?.detail, { deferred: true });

  const direct = await api.composition.composeBackupSnapshot({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    posture: 'direct',
  });
  assert.equal(direct.ok, false);
  if (!direct.ok) assert.equal(direct.refusal, 'upstream_unavailable');
  const directLog = harness.logSink.records.at(-1);
  assert.equal(directLog?.operation, 'composeBackupSnapshot');
  assert.equal(directLog?.refusal, 'upstream_unavailable');

  // Editor refused owner key.repository preflight before backup call.
  const backupCalls = harness.callsFor('backup', 'writeSnapshot').length;
  const editor = await api.composition.composeBackupSnapshot({
    ctx,
    auth: editorAuth(),
    wikiId: WIKI_A,
    posture: 'direct',
  });
  assert.equal(editor.ok, false);
  if (!editor.ok) {
    assert.equal(editor.refusal, 'forbidden');
    assert.equal(editor.subject, 'wikiId');
  }
  assert.equal(harness.callsFor('backup', 'writeSnapshot').length, backupCalls);

  harness.override('backup.verifySnapshot', () => refusalOutcome('snapshot_integrity_failed', 'provenance'));
  const tampered = await api.composition.composeVerifySnapshot({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    snapshotId: 'snap-1' as never,
  });
  assert.equal(tampered.ok, false);
  if (!tampered.ok) {
    assert.equal(tampered.refusal, 'snapshot_integrity_failed');
    assert.equal(tampered.field, 'provenance');
  }

  // Timeout configuration tightens deadline; direct -> upstream_unavailable, additive -> deferred.
  const slowHarness = createServiceHarness();
  slowHarness.override('backup.writeSnapshot', () => new Promise(() => {}));
  const slowApi = slowHarness.createApi({ limits: { overrides: { requestTimeoutSeconds: 0.01 } } });
  const slowDirect = await slowApi.composition.composeBackupSnapshot({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    posture: 'direct',
  });
  assert.equal(slowDirect.ok, true);
  if (slowDirect.ok) {
    assert.equal((slowDirect.value as unknown as Record<string, unknown>).ambiguous, true);
  }
  const slowAdditive = await slowApi.composition.composeBackupSnapshot({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    posture: 'additive',
  });
  assert.equal(slowAdditive.ok, true);
  if (slowAdditive.ok) {
    assert.equal((slowAdditive.value as unknown as Record<string, unknown>).status, 'ambiguous');
    assert.equal((slowAdditive.value as unknown as Record<string, unknown>).ambiguous, true);
  }
});

test('identity provisioning, lift, repository key, and cross-tenant binding validations', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  const profile = validatedProfile();

  const rawSession = await api.composition.composeProvisionTenantWiki({
    ctx,
    sessionAuth: sessionAuth(ctx),
    profile,
    wikiName: 'Wiki',
    sessionRef: 'raw-should-be-rejected',
  } as never);
  assert.equal(rawSession.ok, false);
  if (!rawSession.ok) {
    assert.equal(rawSession.refusal, 'validation_error');
    assert.equal(rawSession.field, 'sessionRef');
  }
  const missingSession = await api.composition.composeProvisionTenantWiki({
    ctx,
    profile,
    wikiName: 'Wiki',
    escrowWrappedKey: 'wrap',
  } as never);
  assert.equal(missingSession.ok, false);
  if (!missingSession.ok) assert.equal(missingSession.refusal, 'unauthenticated');

  const missingEscrow = await api.composition.composeProvisionTenantWiki({
    ctx,
    sessionAuth: sessionAuth(ctx),
    profile,
    wikiName: 'Wiki',
  });
  assert.equal(missingEscrow.ok, false);
  if (!missingEscrow.ok) {
    assert.equal(missingEscrow.refusal, 'validation_error');
    assert.equal(missingEscrow.field, 'escrowWrappedKey');
  }
  const extraEscrow = await api.composition.composeProvisionTenantWiki({
    ctx,
    sessionAuth: sessionAuth(ctx),
    profile,
    wikiName: 'Wiki',
    encryptionLevel: 'public',
    escrowWrappedKey: 'unexpected',
  });
  assert.equal(extraEscrow.ok, false);
  if (!extraEscrow.ok) assert.equal(extraEscrow.field, 'escrowWrappedKey');

  const noHazardAck = await api.composition.composeProvisionTenantWiki({
    ctx,
    sessionAuth: sessionAuth(ctx),
    profile,
    wikiName: 'Wiki',
    encryptionLevel: 'client_no_escrow',
    acknowledgeNoEscrowHazard: false,
  });
  assert.equal(noHazardAck.ok, false);
  if (!noHazardAck.ok) assert.equal(noHazardAck.field, 'acknowledgeNoEscrowHazard');

  const badRegion = await api.composition.composeProvisionTenantWiki({
    ctx,
    sessionAuth: sessionAuth(ctx),
    profile,
    wikiName: 'Wiki',
    escrowWrappedKey: 'wrap',
    requestedRegion: 'mars-1',
  });
  assert.equal(badRegion.ok, false);
  if (!badRegion.ok) assert.equal(badRegion.field, 'requestedRegion');
  assert.equal(harness.callsFor('identity', 'provisionTenantWiki').length, 0);

  const provisioned = await api.composition.composeProvisionTenantWiki({
    ctx,
    sessionAuth: sessionAuth(ctx),
    profile,
    wikiName: 'Wiki',
    escrowWrappedKey: 'secret-escrow-wrap',
    requestedRegion: 'eu-west',
  });
  assert.equal(provisioned.ok, true);
  const provisionInput = harness.callsFor('identity', 'provisionTenantWiki').at(-1) as Record<string, unknown>;
  assert.equal(provisionInput.escrowWrappedKey, 'secret-escrow-wrap');
  assert.equal(provisionInput.region, 'eu-west');
  assert.equal(provisionInput.encryptionLevel, 'client_escrow_wrapped');
  assert.equal(harness.callsFor('keyCustody', 'initializeWikiKey').length, 0);

  const liftMismatch = await api.composition.composeLiftWikiEncryption({
    ctx,
    auth: clientEncryptedAuth(),
    wikiId: WIKI_A,
    confirmIrreversibleLift: false,
    acknowledgeLiftHazard: true,
  });
  assert.equal(liftMismatch.ok, false);
  if (!liftMismatch.ok) assert.equal(liftMismatch.field, 'confirmIrreversibleLift');
  const liftViewer = await api.composition.composeLiftWikiEncryption({
    ctx,
    auth: viewerAuth({ encryptionLevel: 'client_escrow_wrapped' }),
    wikiId: WIKI_A,
    confirmIrreversibleLift: true,
    acknowledgeLiftHazard: true,
  });
  assert.equal(liftViewer.ok, false);
  if (!liftViewer.ok) assert.equal(liftViewer.refusal, 'forbidden');
  const liftPublic = await api.composition.composeLiftWikiEncryption({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    confirmIrreversibleLift: true,
    acknowledgeLiftHazard: true,
  });
  assert.equal(liftPublic.ok, false);
  if (!liftPublic.ok) {
    assert.equal(liftPublic.refusal, 'validation_error');
    assert.equal(liftPublic.field, 'encryptionLevel');
  }

  const repoMissingFactor = await api.composition.composeIssueRepositoryKeyCapability({
    ctx,
    auth: clientEncryptedAuth(),
    wikiId: WIKI_A,
    operation: 'repository.encrypt',
  });
  assert.equal(repoMissingFactor.ok, false);
  if (!repoMissingFactor.ok) assert.equal(repoMissingFactor.refusal, 'escrow_factor_required');
  const repoPublic = await api.composition.composeIssueRepositoryKeyCapability({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    operation: 'repository.encrypt',
  });
  assert.equal(repoPublic.ok, true);
  if (repoPublic.ok) {
    assert.equal('keyMaterial' in (repoPublic.value as unknown as Record<string, unknown>), false);
    assert.equal(repoPublic.value.repositoryKeySource, 'public_managed');
  }
  assert.equal(harness.callsFor('keyCustody', 'redeemRepositoryKeyCapability').length, 0);

  harness.override('identity.issueCrossTenantCapabilityBinding', () =>
    okOutcome({
      binding: {
        bindingId: 'binding-1',
        sourceTenantId: TENANT_A,
        sourceWikiId: WIKI_A,
        targetTenantId: TENANT_B,
        targetWikiId: 'other-wiki',
        targetReference: 'ref-literal',
        scope: 'interlink.reference',
        state: 'active',
        issuedByAccountId: 'acct-owner',
        issuedAt: '2026-01-01T00:00:00.000Z',
      },
      token: 'cross-tenant-token-one-time-secret',
    }),
  );
  const mismatch = await api.composition.composeIssueCrossTenantCapabilityBinding({
    ctx,
    auth: ownerAuth(),
    sourceWikiId: WIKI_A,
    targetTenantId: TENANT_B,
    targetWikiId: WIKI_B,
    targetReference: 'ref-literal',
    scope: 'interlink.reference',
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) {
    assert.equal(mismatch.refusal, 'internal_error');
    assert.equal(JSON.stringify(mismatch).includes('cross-tenant-token-one-time-secret'), false);
  }
  const mismatchLog = harness.logSink.records.at(-1);
  assert.equal(mismatchLog?.level, 'error');
  assert.equal(mismatchLog?.event, 'request.internal_error');
});

test('publication transition, settings bounds, export limit, and publication errors', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();

  const clientEncrypted = await api.composition.composeTransitionPublication({
    ctx,
    auth: clientEncryptedAuth(),
    wikiId: WIKI_A,
    to: 'published',
    step: 'request',
  });
  assert.equal(clientEncrypted.ok, false);
  if (!clientEncrypted.ok) {
    assert.equal(clientEncrypted.refusal, 'encryption_lift_required');
    assert.equal(clientEncrypted.field, 'encryptionLevel');
  }
  assert.equal(harness.callsFor('publication', 'transitionPublication').length, 0);

  harness.override('publication.finalizeWikiDeletion', () =>
    refusalOutcome('forbidden', undefined, 'deletion.retention_window'),
  );
  const preWindow = await api.composition.composeFinalizeWikiDeletion({ ctx, auth: ownerAuth(), wikiId: WIKI_A });
  assert.equal(preWindow.ok, false);
  if (!preWindow.ok) {
    assert.equal(preWindow.refusal, 'forbidden');
    assert.equal(preWindow.subject, 'deletion.retention_window');
  }
  const preWindowLog = harness.logSink.records.at(-1);
  assert.equal(preWindowLog?.operation, 'composeFinalizeWikiDeletion');
  assert.equal(preWindowLog?.subject, 'deletion.retention_window');

  const tooLargeValue = { data: 'x'.repeat(api.limits.settingsRecordBytesMax() + 10) };
  const settingLarge = await api.composition.composeReplaceSetting({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    settingKey: 'k',
    schemaId: 's',
    version: 1,
    value: tooLargeValue,
  });
  assert.equal(settingLarge.ok, false);
  if (!settingLarge.ok) {
    assert.equal(settingLarge.refusal, 'payload_too_large');
    assert.equal(settingLarge.subject, 'settings.record');
  }
  assert.equal(harness.callsFor('gnosis', 'replaceSettingRecord').length, 0);

  harness.override('gnosis.replaceSettingRecord', () => refusalOutcome('settings_ownership_conflict'));
  const conflict = await api.composition.composeReplaceSetting({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    settingKey: 'k',
    schemaId: 's2',
    version: 2,
    value: { a: 1 },
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) {
    assert.equal(conflict.refusal, 'settings_ownership_conflict');
    assert.equal(conflict.subject, 'settings.ownership');
  }

  const exportBad = await api.composition.composeExportSnapshot({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    limit: api.limits.gnosisExportPageLimitMax() + 1,
  });
  assert.equal(exportBad.ok, false);
  if (!exportBad.ok) {
    assert.equal(exportBad.refusal, 'validation_error');
    assert.equal(exportBad.field, 'limit');
  }
  harness.override('gnosis.pullExportSnapshot', () => refusalOutcome('payload_too_large'));
  const exportBound = await api.composition.composeExportSnapshot({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(exportBound.ok, false);
  if (!exportBound.ok) assert.equal(exportBound.refusal, 'payload_too_large');
  const pullInput = harness.callsFor('gnosis', 'pullExportSnapshot').at(-1) as Record<string, unknown>;
  assert.equal(pullInput.posture, 'direct');

  // malformed publication transition step / extra since on resync
  const badStep = await api.composition.composeTransitionPublication({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    to: 'published',
    step: 'confirm',
  });
  assert.equal(badStep.ok, false);
  if (!badStep.ok) {
    assert.equal(badStep.refusal, 'validation_error');
    assert.equal(badStep.field, 'transitionId');
  }
  const badSince = await api.composition.composeResyncPublishedFeed({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    since: 'stale',
  } as never);
  assert.equal(badSince.ok, false);
  if (!badSince.ok) {
    assert.equal(badSince.refusal, 'validation_error');
    assert.equal(badSince.field, 'since');
  }
});

test('discovery and interlink wrappers validate inputs and propagate canonical refusals', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();

  const missingBool = await api.composition.composeAdvertiseWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
  } as never);
  assert.equal(missingBool.ok, false);
  if (!missingBool.ok) {
    assert.equal(missingBool.refusal, 'validation_error');
    assert.equal(missingBool.field, 'advertiseVectors');
  }
  const wrongType = await api.composition.composeAdvertiseWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    advertiseVectors: 'yes' as never,
  });
  assert.equal(wrongType.ok, false);
  if (!wrongType.ok) assert.equal(wrongType.field, 'advertiseVectors');

  harness.override('discovery.advertiseWiki', () => refusalOutcome('not_published'));
  const privateAd = await api.composition.composeAdvertiseWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    advertiseVectors: false,
  });
  assert.equal(privateAd.ok, false);
  if (!privateAd.ok) {
    assert.equal(privateAd.refusal, 'not_published');
    assert.equal(privateAd.subject, 'wikiId');
  }

  const badDirection = await api.composition.composeCreateLiveLink({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    command: { sourceWikiId: WIKI_A, targetWikiId: WIKI_B, direction: 'remote_to_local' as never },
  });
  assert.equal(badDirection.ok, false);
  if (!badDirection.ok) {
    assert.equal(badDirection.refusal, 'validation_error');
    assert.equal(badDirection.field, 'direction');
  }
  const selfRef = await api.composition.composeCreateCopy({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    command: { sourceWikiId: WIKI_A, targetWikiId: WIKI_A, direction: 'local_to_remote', query: {} },
  });
  assert.equal(selfRef.ok, false);
  if (!selfRef.ok) assert.equal(selfRef.field, 'targetWikiId');
  assert.equal(harness.callsFor('interlink', 'createLiveLink').length, 0);
  assert.equal(harness.callsFor('interlink', 'createCopy').length, 0);

  harness.override('interlink.resolveCapabilityLink', () => refusalOutcome('capability_revoked'));
  const revoked = await api.composition.composeResolveCapabilityLink({
    ctx,
    sharedWikiId: WIKI_A,
    referenceId: 'ref-1',
    capabilityToken: 'cap-token-valid',
  });
  assert.equal(revoked.ok, false);
  if (!revoked.ok) {
    assert.equal(revoked.refusal, 'capability_revoked');
    assert.equal(revoked.field, 'capabilityToken');
  }

  harness.override('interlink.revalidateReferences', () => refusalOutcome('upstream_unavailable'));
  const cleanupFail = await api.composition.composeInterlinkRevalidation({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(cleanupFail.ok, false);
  if (!cleanupFail.ok) assert.equal(cleanupFail.refusal, 'upstream_unavailable');
});
