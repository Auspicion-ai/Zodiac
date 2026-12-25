import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FixtureLicenceEvidenceSource,
  LicenceBuildGate,
  LicenceLint,
  ACCEPTED_INSTANCE_REVISIT_POLICY,
  DeploymentLicenceSurfaceImpl,
  type DeploymentProfileInput,
  type KeyRecord,
  type OperationContext,
  type StructuredLogInput,
} from '../../src/deployment-licence/index.ts';
import {
  assertNoLeak,
  assertNoRefusalLogs,
  makeCtx,
  makeHarness,
  makeKeyRecord,
  managedProfileInput,
  profileInput,
  validatedProfile,
  validGate,
} from './helpers.ts';

test('DEP-UT-01 validateDeploymentProfile self-instantiated parity and retained evidence', async () => {
  const h = makeHarness();
  const ctx = makeCtx('01');
  const result = await h.surface.validateDeploymentProfile({
    ctx,
    profile: profileInput(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const profile = result.value;
  assert.equal(profile.__brand, 'ValidatedDeploymentProfile');
  assert.equal(profile.profileId, 'prof-self-1');
  assert.equal(profile.mode, 'self_instantiated');
  assert.equal(profile.licence, 'AGPL-3.0-only');
  assert.equal(profile.backupBackend, 'garage');
  assert.deepEqual(profile.regionPolicy, {
    defaultRegion: 'eu-west-1',
    allowedRegions: ['eu-west-1'],
    policyDigest: profile.regionPolicy.policyDigest,
  });
  assert.equal(profile.regionPolicy.policyDigest.length > 0, true);
  assert.equal(profile.parityManifest.length, 5);
  for (const entry of profile.parityManifest) {
    assert.equal(entry.managed, 'available');
    assert.equal(entry.selfInstantiated, 'available');
  }
  assert.deepEqual(profile.notice, {
    present: true,
    evidenceDigest: profile.notice.evidenceDigest,
  });
  assert.equal(profile.sourceOffer.present, true);
  assert.equal(profile.sourceOffer.ref, 'offer-self-1');
  assert.equal(profile.gnosisProcess.posture, 'separate_unmodified_process');
  assert.equal(profile.gnosisProcess.linkedImport, false);
  assert.equal(profile.gnosisProcess.wireContractOnly, true);
  assert.equal(profile.gnosisProcess.moduleGraphDigest, 'g-open-01');
  assert.equal(profile.gnosisProcess.processLaunchDigest, 'p-open-01');
  assert.deepEqual(profile.instanceRevisitPolicy, ACCEPTED_INSTANCE_REVISIT_POLICY);
  assert.equal(profile.encryptionCapability.client_no_escrow.backupRestore, true);
  assert.equal(profile.encryptionCapability.client_no_escrow.publicationAllowed, false);
  assert.equal(profile.encryptionCapability.client_escrow_wrapped.discoveryAllowed, false);
  assert.equal(profile.encryptionCapability.client_escrow_wrapped.clientOwnsVectorIndexing, true);
  assert.equal(profile.encryptionCapability.public.publicationAllowed, true);
  assert.equal(profile.encryptionCapability.public.clientOwnsVectorIndexing, false);
  assert.deepEqual(profile.repositoryKeyHierarchy, {
    hierarchy: 'per_wiki_repository_key_hierarchy',
    masterKey: 'deployment_repository_master',
    perWikiDataKey: 'per_wiki_data_key',
    clientLevels: 'client_owned',
    escrowWrappedRelease: 'owner_second_factor',
    publicLevel: 'public_managed_explicit',
    backupMaterialAccess: 'scoped_key_custody_capability',
    rawKeysNeverLogged: true,
  });
  assertNoRefusalLogs(h.records);
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0]?.event, 'deployment_profile_validated');
  assert.deepEqual(h.records[0]?.detail, { stage: 'profile', parity: 'verified' });
  assert.equal('hostedOnly' in profile, false);
});

test('DEP-UT-02 managed deployment differs only in operational defaults', async () => {
  const selfHarness = makeHarness();
  const selfProfile = await validatedProfile(selfHarness.surface, makeCtx('02self'));
  const h = makeHarness();
  const result = await h.surface.validateDeploymentProfile({
    ctx: makeCtx('02'),
    profile: managedProfileInput(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const managed = result.value;
  assert.equal(managed.mode, 'managed');
  assert.equal(managed.backupBackend, 'managed_s3');
  assert.equal(managed.regionPolicy.defaultRegion, 'eu-west-1');
  assert.equal(managed.sourceOffer.ref, 'offer-managed-1');
  assert.deepEqual(managed.parityManifest, selfProfile.parityManifest);
  assert.deepEqual(managed.instanceRevisitPolicy, selfProfile.instanceRevisitPolicy);
  assert.deepEqual(managed.encryptionCapability, selfProfile.encryptionCapability);
  assert.deepEqual(managed.repositoryKeyHierarchy, selfProfile.repositoryKeyHierarchy);
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-03 accepted backup backends and restore/discovery postures preserved', async () => {
  for (const backend of ['garage', 'seaweedfs', 'managed_s3'] as const) {
    const h = makeHarness();
    const input = profileInput({
      profileId: `prof-${backend}`,
      sourceOfferRef: `offer-${backend}`,
      backupBackend: backend,
    });
    const result = await h.surface.validateDeploymentProfile({
      ctx: makeCtx(`03-${backend}`),
      profile: input,
    });
    assert.equal(result.ok, true);
    if (!result.ok) continue;
    assert.equal(result.value.backupBackend, backend);
    assert.deepEqual(result.value.restorePosture, {
      scope: 'whole_store_only',
      quarantineOnRestore: true,
      missingAclReads: 'private',
    });
    assert.deepEqual(result.value.discoveryPosture, {
      consultPublicationFlag: true,
      withdrawOnDeletion: true,
      localOptOutSupported: true,
    });
    assert.equal(result.value.notice.present, true);
    assert.equal(result.value.sourceOffer.present, true);
  }
});

test('DEP-UT-04 resolveTenantPlacement from immutable region policy and accepted D-21 policy', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('04p'));
  h.clearLogs();
  const requested = await h.surface.resolveTenantPlacement({
    ctx: makeCtx('04a'),
    profile,
    requestedRegion: 'eu-west-1',
  });
  assert.equal(requested.ok, true);
  if (!requested.ok) return;
  assert.equal(requested.value.__brand, 'TenantPlacement');
  assert.equal(requested.value.region, 'eu-west-1');
  assert.equal(requested.value.regionPolicyDigest, profile.regionPolicy.policyDigest);
  assert.equal(requested.value.databaseIsolation, 'one_database_per_tenant_shared_cluster');
  assert.deepEqual(requested.value.instanceRevisitPolicy, ACCEPTED_INSTANCE_REVISIT_POLICY);
  const defaulted = await h.surface.resolveTenantPlacement({
    ctx: makeCtx('04b'),
    profile,
  });
  assert.equal(defaulted.ok, true);
  if (defaulted.ok) {
    assert.equal(defaulted.value.region, 'eu-west-1');
  }
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-05 verifyTenantProvisioning owner observation exposes no locator', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('05p'));
  const placement = await h.surface.resolveTenantPlacement({
    ctx: makeCtx('05pl'),
    profile,
    requestedRegion: 'eu-west-1',
  });
  assert.equal(placement.ok, true);
  if (!placement.ok) return;
  h.clearLogs();
  const result = await h.surface.verifyTenantProvisioning({
    ctx: makeCtx('05'),
    authority: {
      authorityRef: 'auth-1',
      principalId: 'acct-1',
      tenantId: 't-1',
      wikiId: 'w-1',
      role: 'owner',
      encryptionLevel: 'client_escrow_wrapped',
      authMethod: 'local_password',
      issuedAt: '2026-12-23T00:00:00.000Z',
      expiresAt: '2027-12-23T00:00:00.000Z',
    },
    profile,
    placement: placement.value,
    tenantId: 't-1',
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.tenantId, 't-1');
  assert.equal(result.value.wikiId, 'w-1');
  assert.equal(result.value.tenantState, 'active');
  assert.equal(result.value.region, 'eu-west-1');
  assert.equal(result.value.regionPolicyDigest, profile.regionPolicy.policyDigest);
  assert.equal(result.value.databaseLocatorPresent, true);
  assert.equal(result.value.encryptionLevel, 'client_escrow_wrapped');
  assert.equal(result.value.keyState, 'active');
  assert.equal(result.value.escrowPresent, true);
  assert.equal(result.value.deletionProof, 'drop_tenant_database');
  assert.deepEqual(result.value.instanceRevisitPolicy, ACCEPTED_INSTANCE_REVISIT_POLICY);
  assert.equal(result.value.backupOnly, true);
  assert.equal(result.value.publicationEligible, false);
  assert.equal(Object.hasOwn(result.value, 'databaseId'), false);
  assertNoLeak(result.value, ['opaque-db-1']);
  assertNoLeak(h.records, ['opaque-db-1']);
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-06 getKeyEscrowPosture covers all three encryption levels', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('06p'));
  const ctx = makeCtx('06');
  const authority = makeAuthorityForTest();

  const wrapped = await h.surface.getKeyEscrowPosture({ ctx, authority, profile });
  assert.equal(wrapped.ok, true);
  if (!wrapped.ok) return;
  assert.equal(wrapped.value.keyId, 'k-1');
  assert.equal(wrapped.value.secondFactorRequiredForRecovery, true);
  assert.equal(wrapped.value.escrowPresent, true);
  assert.equal('noEscrowHazard' in wrapped.value, false);
  assert.equal(wrapped.value.repositoryKeyId, 'rk-1');
  assert.equal(wrapped.value.repositoryKeySource, 'client_owned');
  assert.equal(wrapped.value.repositoryKeyGeneration, 1);
  assert.equal(wrapped.value.keyHierarchy.hierarchy, 'per_wiki_repository_key_hierarchy');
  assert.equal(wrapped.value.backupOnly, true);
  assert.equal(wrapped.value.publicationEligible, false);
  assert.equal(wrapped.value.requiresEncryptionLiftForPublication, true);
  assert.equal(wrapped.value.clientOwnsVectorIndexing, true);
  assert.equal(wrapped.value.retentionWindowDays, 30);
  assert.equal(wrapped.value.retentionWindowConfigurable, true);
  assert.equal(wrapped.value.rotationTiming, 'after_retention_window');
  assert.equal(wrapped.value.hardDeleteAfterWindow, true);
  assert.equal(wrapped.value.keyRotationAfterWindow, true);
  assert.equal(wrapped.value.repositoryRotationAfterWindow, true);

  h.keyCustody.keyRecord = makeKeyRecord({
    keyId: 'k-no-escrow-1',
    level: 'client_no_escrow',
    escrowPresent: false,
  });
  const noEscrow = await h.surface.getKeyEscrowPosture({ ctx, authority, profile });
  assert.equal(noEscrow.ok, true);
  if (!noEscrow.ok) return;
  assert.equal(noEscrow.value.noEscrowHazard, 'EX-01');
  assert.equal(noEscrow.value.escrowPresent, false);
  assert.equal(noEscrow.value.secondFactorRequiredForRecovery, false);
  assert.equal(noEscrow.value.backupOnly, true);
  assert.equal(noEscrow.value.publicationEligible, false);
  assert.equal(noEscrow.value.repositoryKeySource, 'client_owned');

  h.keyCustody.keyRecord = makeKeyRecord({
    keyId: 'k-public-1',
    level: 'public',
    escrowPresent: false,
    repositoryKeyId: 'rk-public-1',
    repositoryKeySource: 'public_managed',
    repositoryKeyGeneration: 3,
  });
  const publicPosture = await h.surface.getKeyEscrowPosture({ ctx, authority, profile });
  assert.equal(publicPosture.ok, true);
  if (!publicPosture.ok) return;
  assert.equal(publicPosture.value.backupOnly, false);
  assert.equal(publicPosture.value.publicationEligible, true);
  assert.equal(publicPosture.value.requiresEncryptionLiftForPublication, false);
  assert.equal(publicPosture.value.clientOwnsVectorIndexing, false);
  assert.equal(publicPosture.value.secondFactorRequiredForRecovery, false);
  assert.equal(publicPosture.value.repositoryKeySource, 'public_managed');
  assertNoRefusalLogs(h.records);
});

test('DEP-07 recoverEscrowKey owner returns opaque release and never logs proof or wrapped key', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('07p'));
  h.clearLogs();
  const result = await h.surface.recoverEscrowKey({
    ctx: makeCtx('07'),
    authority: makeAuthorityForTest(),
    profile,
    secondFactor: { method: 'totp', proof: 'fx-factor-07' },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.keyId, 'k-1');
  assert.equal(result.value.wikiId, 'w-1');
  assert.equal(result.value.level, 'client_escrow_wrapped');
  assert.equal(result.value.wrappedKey, 'synthetic-wrapped-key-01');
  assert.equal(h.keyCustody.calls.releaseEscrowKey.length, 1);
  assertNoLeak(h.records, ['fx-factor-07', 'synthetic-wrapped-key-01']);
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-08 coordinateKeyRotation reports accepted D-17/D-28 posture without destroy', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('08p'));
  h.clearLogs();
  const result = await h.surface.coordinateKeyRotation({
    ctx: makeCtx('08'),
    authority: makeAuthorityForTest(),
    profile,
    tenantId: 't-1',
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.tenantId, 't-1');
  assert.equal(result.value.keyId, 'k-1');
  assert.equal(result.value.repositoryKeyId, 'rk-1');
  assert.equal(result.value.repositoryKeySource, 'client_owned');
  assert.equal(result.value.keyState, 'active');
  assert.equal(result.value.keyHierarchy.hierarchy, 'per_wiki_repository_key_hierarchy');
  assert.equal(result.value.retentionWindowDays, 30);
  assert.equal(result.value.retentionWindowConfigurable, true);
  assert.equal(result.value.rotationTiming, 'after_retention_window');
  assert.deepEqual(result.value.rotationSequence, [
    'hard_delete',
    'key_rotation',
    'repository_rotation',
  ]);
  assert.equal(result.value.destroyRequested, false);
  assert.equal(h.keyCustody.calls.destroyWikiKey.length, 0);
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-09 runLicenceLint is deterministic across manifest order and build gate passes', async () => {
  const h = makeHarness();
  const first = await h.surface.runLicenceLint({ ctx: makeCtx('09a') });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.value.deterministic, true);
  assert.equal(first.value.status, 'passed');
  assert.equal(first.value.checkedDependencies, 2);
  assert.equal(first.value.engineSeam, 'separate_unmodified_process');
  assert.equal(first.value.noticePresent, true);
  assert.equal(first.value.sourceOfferPresent, true);
  assert.equal(first.value.moduleGraphDigest, 'g-open-01');
  assert.equal(first.value.processLaunchDigest, 'p-open-01');
  assert.ok(first.value.censusDigest.length > 0);
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0]?.event, 'licence_lint_passed');
  assert.deepEqual(h.records[0]?.detail, { stage: 'lint', checkedDependencies: 2 });

  const reversed = new FixtureLicenceEvidenceSource({
    manifests: [
      {
        dependencyId: 'beta',
        version: '2.3.0',
        licenceId: 'MIT',
        licenceClass: 'open',
        manifestId: 'manifest-b',
      },
      {
        dependencyId: 'alpha',
        version: '1.0.0',
        licenceId: 'Apache-2.0',
        licenceClass: 'open',
        manifestId: 'manifest-a',
      },
    ],
  });
  const h2 = makeHarness({ evidence: reversed });
  const second = await h2.surface.runLicenceLint({ ctx: makeCtx('09b') });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.value.censusDigest, first.value.censusDigest);
  const gate = new LicenceBuildGate(new LicenceLint({ evidence: reversed }));
  const gateResult = await gate.run({ ctx: makeCtx('09gate') });
  assert.equal(gateResult.exitCode, 0);
  assert.equal(gateResult.report?.status, 'passed');
});

test('DEP-UT-10 auditProcessSeam passes independent clean inspections', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('10p'));
  h.clearLogs();
  const result = await h.surface.auditProcessSeam({
    ctx: makeCtx('10'),
    profile,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.engine, 'gnosis');
  assert.equal(result.value.seam, 'separate_unmodified_process');
  assert.equal(result.value.linkedImport, false);
  assert.equal(result.value.wireContractOnly, true);
  assert.equal(result.value.moduleGraphDigest, 'g-open-01');
  assert.equal(result.value.processLaunchDigest, 'p-open-01');
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-11 getDeletionRotationPosture accepted D-17/D-28/D-29 posture and proof only on deleted', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('11p'));
  const ctx = makeCtx('11');
  const authority = makeAuthorityForTest();
  const requested = await h.surface.getDeletionRotationPosture({
    ctx,
    authority,
    profile,
    tenantId: 't-1',
  });
  assert.equal(requested.ok, true);
  if (!requested.ok) return;
  assert.equal(requested.value.tenantId, 't-1');
  assert.equal(requested.value.tenantState, 'active');
  assert.equal(requested.value.deletionProof, 'drop_tenant_database');
  assert.equal(requested.value.databaseDropProvable, false);
  assert.equal(requested.value.retentionWindowDays, 30);
  assert.equal(requested.value.retentionWindowConfigurable, true);
  assert.equal(requested.value.softDeleteWindow, 'retention_window_days');
  assert.equal(requested.value.hardDeleteTiming, 'after_retention_window');
  assert.equal(requested.value.keyRotationTiming, 'after_retention_window');
  assert.equal(requested.value.backupGenerationSweepTiming, 'after_retention_window');
  assert.equal(requested.value.repositoryRotationTiming, 'after_retention_window');
  assert.deepEqual(requested.value.rotationSequence, [
    'hard_delete',
    'key_rotation',
    'repository_rotation',
  ]);
  assert.equal(
    requested.value.sweepCompletionSemantics,
    'publication_owned_tombstone_propagation',
  );
  assert.equal(requested.value.tombstoneEvidence, 'publication_owned');
  assert.equal(requested.value.keyHierarchy.masterKey, 'deployment_repository_master');
  assert.deepEqual(requested.value.sweepTargets, [
    'catalog_projections',
    'indexes',
    'caches',
    'solomon_advertisements',
    'interlinks',
    'backup_generations',
  ]);

  const existingTenant = h.identity.tenants.get('t-1');
  assert.ok(existingTenant !== undefined);
  h.identity.tenants.set('t-1', { ...existingTenant, state: 'deleted' });
  const deleted = await h.surface.getDeletionRotationPosture({
    ctx,
    authority,
    profile,
    tenantId: 't-1',
  });
  assert.equal(deleted.ok, true);
  if (!deleted.ok) return;
  assert.equal(deleted.value.tenantState, 'deleted');
  assert.equal(deleted.value.databaseDropProvable, true);
  assert.equal(h.identity.calls.finalizeTenantDeletion.length, 0);
  assert.equal(h.keyCustody.calls.destroyWikiKey.length, 0);
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-12 coordinateTenantDeletionRequest with publication-derived gate delegates once', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('12p'));
  h.clearLogs();
  const result = await h.surface.coordinateTenantDeletionRequest({
    ctx: makeCtx('12'),
    authority: makeAuthorityForTest(),
    profile,
    tenantId: 't-1',
    deletionGate: validGate(),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.tenant.state, 'deletion_requested');
  assert.equal(result.value.posture.databaseDropProvable, false);
  assert.equal(result.value.posture.retentionWindowDays, 30);
  assert.equal(result.value.posture.tombstoneEvidence, 'publication_owned');
  assert.equal(h.identity.calls.requestTenantDeletion.length, 1);
  assert.equal(h.identity.calls.finalizeTenantDeletion.length, 0);
  assert.equal(h.keyCustody.calls.destroyWikiKey.length, 0);
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-13 auditDiscoveryEvidence handles published, deleted-withdrawn and opt-out controls', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('13p'));
  const ctx = makeCtx('13');
  const published = await h.surface.auditDiscoveryEvidence({
    ctx,
    profile,
    evidence: {
      wikiId: 'w-1',
      publicationState: 'published',
      advertised: true,
      publicationFlagConsulted: true,
      localOptOut: false,
      withdrawn: false,
      evidenceRef: 'advert-1',
    },
  });
  assert.deepEqual(published, {
    ok: true,
    value: {
      wikiId: 'w-1',
      gating: 'publication_flag',
      advertised: true,
      withdrawalRecorded: false,
    },
  });
  const deleted = await h.surface.auditDiscoveryEvidence({
    ctx,
    profile,
    evidence: {
      wikiId: 'w-1',
      publicationState: 'deleted',
      advertised: false,
      publicationFlagConsulted: true,
      localOptOut: false,
      withdrawn: true,
      evidenceRef: 'withdraw-1',
    },
  });
  assert.equal(deleted.ok, true);
  if (deleted.ok) assert.equal(deleted.value.withdrawalRecorded, true);
  const optOut = await h.surface.auditDiscoveryEvidence({
    ctx,
    profile,
    evidence: {
      wikiId: 'w-1',
      publicationState: 'published',
      advertised: false,
      publicationFlagConsulted: true,
      localOptOut: true,
      withdrawn: false,
      evidenceRef: 'optout-1',
    },
  });
  assert.equal(optOut.ok, true);
  if (optOut.ok) assert.equal(optOut.value.advertised, false);
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-14 redactStructuredLog returns allowlist-only fresh record', async () => {
  const h = makeHarness();
  const ctx = makeCtx('14');
  const detail = { stage: 'parity' };
  const input: StructuredLogInput = {
    level: 'error',
    event: 'deployment_profile_rejected',
    operation: 'validateDeploymentProfile',
    refusal: 'validation_error',
    field: 'parity[0].selfInstantiated',
    subject: 'remote_search',
    detail,
  };
  const result = await h.surface.redactStructuredLog({ ctx, record: input });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.subsystem, 'deployment-licence');
  assert.equal(result.value.level, 'error');
  assert.equal(result.value.event, 'deployment_profile_rejected');
  assert.equal(result.value.operation, 'validateDeploymentProfile');
  assert.equal(result.value.refusal, 'validation_error');
  assert.equal(result.value.correlationId, ctx.correlationId);
  assert.equal(result.value.requestId, ctx.requestId);
  assert.equal(result.value.subject, 'remote_search');
  assert.equal(result.value.field, 'parity[0].selfInstantiated');
  assert.deepEqual(result.value.detail, { stage: 'parity' });
  assert.notEqual(result.value.detail, detail);
  assert.equal(h.records.length, 1);
  assert.deepEqual(h.records[0], result.value);
});

function makeAuthorityForTest() {
  return {
    authorityRef: 'auth-1',
    principalId: 'acct-1',
    tenantId: 't-1',
    wikiId: 'w-1',
    role: 'owner' as const,
    encryptionLevel: 'client_escrow_wrapped' as const,
    authMethod: 'local_password' as const,
    issuedAt: '2026-12-23T00:00:00.000Z',
    expiresAt: '2027-12-23T00:00:00.000Z',
  };
}
