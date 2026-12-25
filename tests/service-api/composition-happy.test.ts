import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHarness,
  httpCtx,
  ownerAuth,
  clientEncryptedAuth,
  sessionAuth,
  validatedProfile,
  WIKI_A,
  WIKI_B,
  TENANT_A,
  TENANT_B,
  DUMMY_CANARIES,
} from './harness.ts';
import type { Outcome } from '../../src/service-api/index.ts';

test('all composition operations happy path via facade and no secrets leak into logs', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx('req-happy', 'corr-happy');
  const auth = ownerAuth();
  const sAuth = sessionAuth(ctx);
  const profile = validatedProfile();
  const internalCtx = { requestId: 'req-internal', correlationId: 'corr-internal', surface: 'internal' as const };
  const secondFactor = { method: 'totp' as const, proof: 'secret-second-factor-proof' };
  const oidcCallback = { code: 'oidc-code-secret', state: 'state', browserBinding: 'binding' };

  const calls: Array<{ name: string; run: () => Promise<Outcome<unknown>> }> = [
    { name: 'composeBackupSnapshot', run: () => api.composition.composeBackupSnapshot({ ctx, auth, wikiId: WIKI_A, posture: 'direct', secondFactor }) },
    { name: 'composeListSnapshots', run: () => api.composition.composeListSnapshots({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeVerifySnapshot', run: () => api.composition.composeVerifySnapshot({ ctx, auth, wikiId: WIKI_A, snapshotId: 'snap-1' as never, secondFactor }) },
    { name: 'composePruneSnapshots', run: () => api.composition.composePruneSnapshots({ ctx, auth, wikiId: WIKI_A, snapshotIds: ['snap-1' as never], secondFactor }) },
    {
      name: 'composeRestoreStore',
      run: () =>
        api.composition.composeRestoreStore({
          ctx,
          auth,
          wikiId: WIKI_A,
          restoreId: 'restore-1' as never,
          snapshotId: 'snap-1' as never,
          scope: 'whole_store',
          operatorSessionAuth: sAuth,
          secondFactor,
        }),
    },
    { name: 'composeGetRestoreStatus', run: () => api.composition.composeGetRestoreStatus({ ctx, auth, wikiId: WIKI_A, restoreId: 'restore-1' as never }) },
    { name: 'composeReconcileRestore', run: () => api.composition.composeReconcileRestore({ ctx, auth, wikiId: WIKI_A, restoreId: 'restore-1' as never }) },
    { name: 'composeQuarantineWiki', run: () => api.composition.composeQuarantineWiki({ ctx, auth, wikiId: WIKI_A, restoreRef: 'restore-1' }) },
    { name: 'composeRebuildCatalog', run: () => api.composition.composeRebuildCatalog({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeSyncCatalog', run: () => api.composition.composeSyncCatalog({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeGetCatalogState', run: () => api.composition.composeGetCatalogState({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeQueryPrivate', run: () => api.composition.composeQueryPrivate({ ctx, auth, wikiId: WIKI_A, query: { text: 'x' } }) },
    { name: 'composeQueryPublic', run: () => api.composition.composeQueryPublic({ ctx, wikiId: WIKI_A, query: { text: 'x' } }) },
    { name: 'composeExportSnapshot', run: () => api.composition.composeExportSnapshot({ ctx, auth, wikiId: WIKI_A, limit: 10 }) },
    { name: 'composeReadSettings', run: () => api.composition.composeReadSettings({ ctx, auth, wikiId: WIKI_A }) },
    {
      name: 'composeReplaceSetting',
      run: () =>
        api.composition.composeReplaceSetting({
          ctx,
          auth,
          wikiId: WIKI_A,
          settingKey: 'theme',
          schemaId: 'schema',
          version: 1,
          value: { color: 'blue' },
        }),
    },
    { name: 'composeRetireSetting', run: () => api.composition.composeRetireSetting({ ctx, auth, wikiId: WIKI_A, settingKey: 'theme', schemaId: 'schema' }) },
    { name: 'composeGetPublicationState', run: () => api.composition.composeGetPublicationState({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeTransitionPublication', run: () => api.composition.composeTransitionPublication({ ctx, auth, wikiId: WIKI_A, to: 'published', step: 'request' }) },
    { name: 'composeReprojectPublished', run: () => api.composition.composeReprojectPublished({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeCheckPublicationGate', run: () => api.composition.composeCheckPublicationGate({ ctx, auth, wikiId: WIKI_A, path: 'searchability' }) },
    { name: 'composePublicFactSheet', run: () => api.composition.composePublicFactSheet({ ctx, wikiId: WIKI_A }) },
    { name: 'composeGateCitation', run: () => api.composition.composeGateCitation({ ctx, wikiId: WIKI_A }) },
    { name: 'composePullPublishedChanges', run: () => api.composition.composePullPublishedChanges({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeResyncPublishedFeed', run: () => api.composition.composeResyncPublishedFeed({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composePullNotificationBatches', run: () => api.composition.composePullNotificationBatches({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeCheckPublicPublicationGate', run: () => api.composition.composeCheckPublicPublicationGate({ ctx, wikiId: WIKI_A, path: 'vector_egress' }) },
    { name: 'composeRequestDeletion', run: () => api.composition.composeRequestDeletion({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeRunDeletionSweep', run: () => api.composition.composeRunDeletionSweep({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeFinalizeWikiDeletion', run: () => api.composition.composeFinalizeWikiDeletion({ ctx, auth, wikiId: WIKI_A }) },
    {
      name: 'composeRecordTombstonePropagation',
      run: () => api.composition.composeRecordTombstonePropagation({ ctx, auth, wikiId: WIKI_A, propagation: 'propagated' }),
    },
    { name: 'composeGetDeletionSweepStatus', run: () => api.composition.composeGetDeletionSweepStatus({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeCoordinateTenantDeletion', run: () => api.composition.composeCoordinateTenantDeletion({ ctx, auth, profile, wikiId: WIKI_A }) },
    { name: 'composeInterlinkRevalidation', run: () => api.composition.composeInterlinkRevalidation({ ctx, auth, wikiId: WIKI_A }) },
    {
      name: 'composeCreateLiveLink',
      run: () =>
        api.composition.composeCreateLiveLink({
          ctx,
          auth,
          wikiId: WIKI_A,
          command: { sourceWikiId: WIKI_A, targetWikiId: WIKI_B, direction: 'local_to_remote' },
        }),
    },
    {
      name: 'composeCreateCopy',
      run: () =>
        api.composition.composeCreateCopy({
          ctx,
          auth,
          wikiId: WIKI_A,
          command: { sourceWikiId: WIKI_A, targetWikiId: WIKI_B, direction: 'local_to_remote', query: { text: 'x' } },
        }),
    },
    {
      name: 'composeContinueCopy',
      run: () => api.composition.composeContinueCopy({ ctx, auth, wikiId: WIKI_A, command: { referenceId: 'ref-1' } }),
    },
    {
      name: 'composeResolveReference',
      run: () => api.composition.composeResolveReference({ ctx, auth, wikiId: WIKI_A, command: { referenceId: 'ref-1' } }),
    },
    {
      name: 'composeResolveCapabilityLink',
      run: () =>
        api.composition.composeResolveCapabilityLink({
          ctx,
          sharedWikiId: WIKI_A,
          referenceId: 'ref-1',
          capabilityToken: 'cap-token-valid',
        }),
    },
    {
      name: 'composePullLiveUpdate',
      run: () => api.composition.composePullLiveUpdate({ ctx, auth, wikiId: WIKI_A, command: { referenceId: 'ref-1', end: 'source' } }),
    },
    {
      name: 'composeResyncLiveLink',
      run: () => api.composition.composeResyncLiveLink({ ctx, auth, wikiId: WIKI_A, command: { referenceId: 'ref-1' } }),
    },
    {
      name: 'composeRevokeLiveLink',
      run: () => api.composition.composeRevokeLiveLink({ ctx, auth, wikiId: WIKI_A, command: { referenceId: 'ref-1' } }),
    },
    {
      name: 'composeIssueCapabilityLinkGrant',
      run: () =>
        api.composition.composeIssueCapabilityLinkGrant({
          ctx,
          auth,
          wikiId: WIKI_A,
          command: { wikiId: WIKI_A, referenceId: 'ref-1' },
        }),
    },
    {
      name: 'composeRevokeCapabilityLinkGrant',
      run: () =>
        api.composition.composeRevokeCapabilityLinkGrant({
          ctx,
          auth,
          wikiId: WIKI_A,
          command: { wikiId: WIKI_A, bindingId: 'binding-link-1' },
        }),
    },
    {
      name: 'composeListReferences',
      run: () => api.composition.composeListReferences({ ctx, auth, wikiId: WIKI_A, command: { wikiId: WIKI_A } }),
    },
    {
      name: 'composeListCapabilityLinkGrants',
      run: () =>
        api.composition.composeListCapabilityLinkGrants({ ctx, auth, wikiId: WIKI_A, command: { wikiId: WIKI_A } }),
    },
    {
      name: 'composeCrossInstanceCatalogPage',
      run: () =>
        api.composition.composeCrossInstanceCatalogPage({
          ctx,
          auth,
          localWikiId: WIKI_A,
          targetWikiId: WIKI_B,
          query: { text: 'x' },
        }),
    },
    {
      name: 'composeCrossInstanceChanges',
      run: () =>
        api.composition.composeCrossInstanceChanges({
          ctx,
          auth,
          localWikiId: WIKI_A,
          targetWikiId: WIKI_B,
        }),
    },
    {
      name: 'composeCrossInstancePublicGate',
      run: () =>
        api.composition.composeCrossInstancePublicGate({
          ctx,
          auth,
          localWikiId: WIKI_A,
          targetWikiId: WIKI_B,
          path: 'searchability',
        }),
    },
    {
      name: 'composeFetchTargetAuthority',
      run: () =>
        api.composition.composeFetchTargetAuthority({
          ctx,
          auth,
          localWikiId: WIKI_A,
          targetWikiId: WIKI_B,
          targetTenantId: TENANT_B,
          targetReference: 'ref-literal',
          capabilityToken: 'remote-cap-token',
          bindingScope: 'interlink.reference',
        }),
    },
    {
      name: 'composeIssueCrossTenantCapabilityBinding',
      run: () =>
        api.composition.composeIssueCrossTenantCapabilityBinding({
          ctx,
          auth,
          sourceWikiId: WIKI_A,
          targetTenantId: TENANT_B,
          targetWikiId: WIKI_B,
          targetReference: 'ref-literal',
          scope: 'interlink.reference',
        }),
    },
    {
      name: 'composeVerifyCrossTenantCapabilityBinding',
      run: () =>
        api.composition.composeVerifyCrossTenantCapabilityBinding({
          ctx,
          token: 'cross-tenant-token-valid',
          targetTenantId: TENANT_B,
          targetWikiId: WIKI_B,
          targetReference: 'ref-literal',
          scope: 'interlink.reference',
        }),
    },
    {
      name: 'composeRevokeCrossTenantCapabilityBinding',
      run: () =>
        api.composition.composeRevokeCrossTenantCapabilityBinding({
          ctx,
          auth,
          sourceWikiId: WIKI_A,
          bindingId: 'binding-1',
        }),
    },
    { name: 'composeAdvertiseWiki', run: () => api.composition.composeAdvertiseWiki({ ctx, auth, wikiId: WIKI_A, advertiseVectors: false }) },
    { name: 'composeWithdrawWiki', run: () => api.composition.composeWithdrawWiki({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeGetDiscoveryRecord', run: () => api.composition.composeGetDiscoveryRecord({ ctx, auth, wikiId: WIKI_A }) },
    { name: 'composeRecoverEscrowKey', run: () => api.composition.composeRecoverEscrowKey({ ctx, auth, secondFactor }) },
    {
      name: 'composeProvisionTenantWiki',
      run: () =>
        api.composition.composeProvisionTenantWiki({
          ctx,
          sessionAuth: sAuth,
          profile,
          wikiName: 'Test Wiki',
          escrowWrappedKey: 'secret-escrow-wrap',
          requestedRegion: 'us-east',
        }),
    },
    {
      name: 'composeLiftWikiEncryption',
      run: () =>
        api.composition.composeLiftWikiEncryption({
          ctx,
          auth: clientEncryptedAuth(),
          wikiId: WIKI_A,
          confirmIrreversibleLift: true,
          acknowledgeLiftHazard: true,
        }),
    },
    {
      name: 'composeIssueRepositoryKeyCapability',
      run: () =>
        api.composition.composeIssueRepositoryKeyCapability({
          ctx,
          auth: clientEncryptedAuth(),
          wikiId: WIKI_A,
          operation: 'repository.encrypt',
          secondFactor,
        }),
    },
    {
      name: 'composeDeploymentChecks',
      run: () =>
        api.composition.composeDeploymentChecks({
          ctx: internalCtx,
          profile: {
            profileId: 'profile-1',
            mode: 'managed',
            licence: 'AGPL-3.0-only',
            noticeRef: 'notice-ref',
            sourceOfferRef: 'offer-ref',
            gnosisProcess: { posture: 'separate_unmodified_process', wireContractOnly: true },
            backupBackend: 'garage',
            regionPolicy: { defaultRegion: 'us-east', allowedRegions: ['us-east', 'eu-west'] },
            restorePosture: { scope: 'whole_store_only', quarantineOnRestore: true, missingAclReads: 'private' },
            discoveryPosture: { consultPublicationFlag: true, withdrawOnDeletion: true, localOptOutSupported: true },
            parity: profile.parityManifest,
          },
        }),
    },
    {
      name: 'composeVerifyTenantProvisioning',
      run: () =>
        api.composition.composeVerifyTenantProvisioning({
          ctx: { requestId: 'req-verify-tenant', correlationId: 'corr-verify-tenant', surface: 'internal' },
          auth,
          profile,
          placement: {
            __brand: 'TenantPlacement',
            region: 'us-east',
            regionPolicyDigest: 'region-digest',
            databaseIsolation: 'one_database_per_tenant_shared_cluster',
            instanceRevisitPolicy: profile.instanceRevisitPolicy,
          } as never,
          tenantId: TENANT_A,
        }),
    },
    { name: 'composeCreateLocalAccount', run: () => api.composition.composeCreateLocalAccount({ ctx, command: { login: 'user', password: 'supersecret-password', displayName: 'User' } }) },
    { name: 'composeAuthenticateLocalAccount', run: () => api.composition.composeAuthenticateLocalAccount({ ctx, command: { login: 'user', password: 'supersecret-password' } }) },
    { name: 'composeAuthenticateOidcCallback', run: () => api.composition.composeAuthenticateOidcCallback({ ctx, command: { providerId: 'oidc', callback: oidcCallback } }) },
    { name: 'composeLinkOidcSubject', run: () => api.composition.composeLinkOidcSubject({ ctx, sessionAuth: sAuth, command: { providerId: 'oidc', callback: oidcCallback } }) },
    { name: 'composeEnrollDevice', run: () => api.composition.composeEnrollDevice({ ctx, sessionAuth: sAuth, command: { label: 'laptop' } }) },
    { name: 'composeRevokeDevice', run: () => api.composition.composeRevokeDevice({ ctx, sessionAuth: sAuth, command: { deviceId: 'device-1' } }) },
    { name: 'composeEnrollSecondFactor', run: () => api.composition.composeEnrollSecondFactor({ ctx, sessionAuth: sAuth, command: { method: 'totp', proof: 'secret-second-factor-proof' } }) },
    { name: 'composeRevokeSecondFactor', run: () => api.composition.composeRevokeSecondFactor({ ctx, sessionAuth: sAuth, command: { secondFactorId: 'sf-1' } }) },
    { name: 'composeGetTenantRecord', run: () => api.composition.composeGetTenantRecord({ ctx, auth, command: { tenantId: TENANT_A } }) },
    { name: 'composeSetWikiAclRow', run: () => api.composition.composeSetWikiAclRow({ ctx, auth, command: { wikiId: WIKI_A, accountId: 'acct-editor', role: 'editor' } }) },
    { name: 'composeRevokeWikiAclRow', run: () => api.composition.composeRevokeWikiAclRow({ ctx, auth, command: { wikiId: WIKI_A, accountId: 'acct-editor' } }) },
    { name: 'composeGetAclRow', run: () => api.composition.composeGetAclRow({ ctx, auth, command: { wikiId: WIKI_A, accountId: 'acct-owner' } }) },
    { name: 'composeIssueCapabilityGrant', run: () => api.composition.composeIssueCapabilityGrant({ ctx, auth, command: { wikiId: WIKI_A, scope: 'read' } }) },
    { name: 'composeRevokeCapabilityGrant', run: () => api.composition.composeRevokeCapabilityGrant({ ctx, auth, command: { wikiId: WIKI_A, grantId: 'grant-1' } }) },
    { name: 'composeGetKeyRecord', run: () => api.composition.composeGetKeyRecord({ ctx, auth, command: {} }) },
  ];

  assert.equal(calls.length, 77);
  for (const call of calls) {
    const outcome = await call.run();
    assert.equal(outcome.ok, true, `${call.name}: ${JSON.stringify(outcome)}`);
    assert.ok(outcome.ok, call.name);
  }
  // Restore ordering: verify -> authorizeSystemRestore -> closePublicGatesForRestore -> restoreStore -> catalog apply
  const restoreOrder = [
    'identity.authorizeSystemRestore',
    'publication.closePublicGatesForRestore',
    'backup.restoreStore',
    'catalog.applyRestoreQuarantineDirective',
  ];
  for (const entry of restoreOrder) {
    const [port, method] = entry.split('.');
    assert.ok(harness.callsFor(port as string, method as string).length >= 1, entry);
  }
  // Provisioning never initializes a wiki key directly.
  assert.equal(harness.callsFor('keyCustody', 'initializeWikiKey').length, 0);
  assert.equal(harness.callsFor('keyCustody', 'redeemRepositoryKeyCapability').length, 0);
  assert.equal(harness.callsFor('keyCustody', 'destroyWikiKey').length, 0);
  // No dummy secret/canary leaked into logs or refusal envelopes.
  const logText = JSON.stringify(harness.logSink.records);
  for (const canary of DUMMY_CANARIES) {
    assert.equal(logText.includes(canary), false, `log leaked canary ${canary}`);
  }
});

test('one-time return fields are returned once and absent from logs', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  const sAuth = sessionAuth(ctx);
  const auth = ownerAuth();
  const enrolled = await api.composition.composeEnrollDevice({ ctx, sessionAuth: sAuth, command: {} });
  assert.equal(enrolled.ok, true);
  if (enrolled.ok) assert.equal(enrolled.value.deviceToken, 'device-token-one-time-secret');
  const grant = await api.composition.composeIssueCapabilityGrant({ ctx, auth, command: { wikiId: WIKI_A, scope: 'read' } });
  assert.equal(grant.ok, true);
  if (grant.ok) assert.equal(grant.value.token, 'cap-token-one-time-secret');
  const escrow = await api.composition.composeRecoverEscrowKey({ ctx, auth, secondFactor: { method: 'totp', proof: 'p' } });
  assert.equal(escrow.ok, true);
  if (escrow.ok) assert.equal(escrow.value.wrappedKey, 'wrapped-escrow-one-time-secret');
  const tenant = await api.composition.composeGetTenantRecord({ ctx, auth, command: { tenantId: TENANT_A } });
  assert.equal(tenant.ok, true);
  if (tenant.ok) assert.equal(tenant.value.databaseId, 'db-locator-secret-one-time');
  const linkGrant = await api.composition.composeIssueCapabilityLinkGrant({
    ctx,
    auth,
    wikiId: WIKI_A,
    command: { wikiId: WIKI_A, referenceId: 'ref-1' },
  });
  assert.equal(linkGrant.ok, true);
  if (linkGrant.ok && linkGrant.value.ownership === 'source_owned') {
    assert.equal(linkGrant.value.token, 'cap-link-token-one-time-secret');
  }
  const binding = await api.composition.composeIssueCrossTenantCapabilityBinding({
    ctx,
    auth,
    sourceWikiId: WIKI_A,
    targetTenantId: TENANT_B,
    targetWikiId: WIKI_B,
    targetReference: 'ref',
    scope: 'interlink.reference',
  });
  assert.equal(binding.ok, true);
  if (binding.ok) assert.equal(binding.value.token, 'cross-tenant-token-one-time-secret');
  const logText = JSON.stringify(harness.logSink.records);
  for (const secret of [
    'device-token-one-time-secret',
    'cap-token-one-time-secret',
    'wrapped-escrow-one-time-secret',
    'db-locator-secret-one-time',
    'cap-link-token-one-time-secret',
    'cross-tenant-token-one-time-secret',
  ]) {
    assert.equal(logText.includes(secret), false, secret);
  }
});
