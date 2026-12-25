import test from 'node:test';
import assert from 'node:assert/strict';
import { FixtureLicenceEvidenceSource } from '../../src/deployment-licence/index.ts';
import {
  assertNoLeak,
  assertNoRefusalLogs,
  assertRefusal,
  assertRefusalLog,
  makeCtx,
  makeHarness,
  managedProfileInput,
  parityEntries,
  profileInput,
  validatedProfile,
} from './helpers.ts';

function assertSingleProfileRefusal(
  records: Parameters<typeof assertRefusalLog>[0],
  expected: Parameters<typeof assertRefusalLog>[1],
): void {
  assertRefusalLog(records, expected);
}

test('DEP-UT-15 malformed profile shape and unsafe identifiers', async () => {
  const cases: Array<{
    readonly name: string;
    readonly input: unknown;
    readonly field: string;
    readonly subject?: string;
    readonly canaries?: string[];
  }> = [
    {
      name: 'missing regionPolicy',
      input: { ctx: makeCtx('15a'), profile: profileInput({ regionPolicy: undefined }) },
      field: 'regionPolicy',
      subject: 'prof-self-1',
    },
    {
      name: 'extra hostedOnlyFeature',
      input: {
        ctx: makeCtx('15b'),
        profile: profileInput({ hostedOnlyFeature: 'x' }),
      },
      field: 'hostedOnlyFeature',
      subject: 'prof-self-1',
    },
    {
      name: 'wrong type mode',
      input: { ctx: makeCtx('15c'), profile: profileInput({ mode: 7 }) },
      field: 'mode',
      subject: 'prof-self-1',
    },
    {
      name: 'non-object profile',
      input: { ctx: makeCtx('15d'), profile: 'not-an-object' },
      field: 'profile',
    },
    {
      name: 'path-like profileId',
      input: {
        ctx: makeCtx('15e'),
        profile: profileInput({ profileId: '/var/secret/prof' }),
      },
      field: 'profileId',
      canaries: ['/var/secret/prof'],
    },
    {
      name: 'encoded profileId',
      input: { ctx: makeCtx('15f'), profile: profileInput({ profileId: '%2Fid' }) },
      field: 'profileId',
      canaries: ['%2Fid'],
    },
    {
      name: 'control profileId',
      input: {
        ctx: makeCtx('15g'),
        profile: profileInput({ profileId: 'prof\ncontrol' }),
      },
      field: 'profileId',
      canaries: ['prof\ncontrol'],
    },
    {
      name: 'overlong profileId',
      input: {
        ctx: makeCtx('15h'),
        profile: profileInput({ profileId: 'a'.repeat(65) }),
      },
      field: 'profileId',
      canaries: ['a'.repeat(65)],
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness();
    const snapshot = JSON.stringify(testCase.input);
    const result = await h.surface.validateDeploymentProfile(testCase.input as never);
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
    });
    assertSingleProfileRefusal(h.records, {
      event: 'deployment_profile_rejected',
      operation: 'validateDeploymentProfile',
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
      detail: { stage: 'shape' },
    });
    assertNoLeak(result, testCase.canaries ?? []);
    assertNoLeak(h.records, testCase.canaries ?? []);
    assert.equal(JSON.stringify(testCase.input), snapshot);
  }
});

test('DEP-UT-16 missing notice/source offer, wrong product licence and evidence licence', async () => {
  const fixtures: Array<{
    readonly name: string;
    readonly evidence: FixtureLicenceEvidenceSource;
    readonly input: unknown;
    readonly field: string;
    readonly stage: 'notice' | 'sourceOffer' | 'licence';
  }> = [
    {
      name: 'missing notice',
      evidence: new FixtureLicenceEvidenceSource({ notice: { noticePresent: false } }),
      input: { ctx: makeCtx('16a'), profile: profileInput() },
      field: 'notice',
      stage: 'notice',
    },
    {
      name: 'missing source offer',
      evidence: new FixtureLicenceEvidenceSource({
        notice: { sourceOfferPresent: false },
      }),
      input: { ctx: makeCtx('16b'), profile: profileInput() },
      field: 'sourceOffer',
      stage: 'sourceOffer',
    },
    {
      name: 'wrong evidence licence',
      evidence: new FixtureLicenceEvidenceSource({ notice: { licence: 'MIT' } }),
      input: { ctx: makeCtx('16c'), profile: profileInput() },
      field: 'licence',
      stage: 'licence',
    },
    {
      name: 'wrong input licence',
      evidence: new FixtureLicenceEvidenceSource(),
      input: { ctx: makeCtx('16d'), profile: profileInput({ licence: 'MIT' }) },
      field: 'licence',
      stage: 'licence',
    },
  ];
  for (const fixture of fixtures) {
    const h = makeHarness({ evidence: fixture.evidence });
    const result = await h.surface.validateDeploymentProfile(fixture.input as never);
    assertRefusal(result, {
      refusal: 'licence_boundary_violation',
      field: fixture.field,
      subject: 'prof-self-1',
    });
    assertSingleProfileRefusal(h.records, {
      event: 'deployment_profile_rejected',
      operation: 'validateDeploymentProfile',
      refusal: 'licence_boundary_violation',
      field: fixture.field,
      subject: 'prof-self-1',
      detail: { stage: fixture.stage },
    });
  }
});

test('DEP-UT-17 parity manifest mismatch, duplicates, omitted and unknown/embedding features', async () => {
  const unavailable = parityEntries();
  unavailable[1] = {
    feature: 'remote_search',
    managed: 'available',
    selfInstantiated: 'unavailable' as never,
  };
  const duplicate = parityEntries();
  duplicate[1] = { ...duplicate[0]! };
  const omitted = parityEntries().filter((entry) => entry.feature !== 'discovery');
  const unknownMcp = parityEntries();
  unknownMcp[0] = {
    feature: 'mcp_security_config' as never,
    managed: 'available',
    selfInstantiated: 'available',
  };
  const embedding = parityEntries();
  embedding[4] = {
    feature: 'embedding_comparison' as never,
    managed: 'available',
    selfInstantiated: 'available',
  };
  const cases: Array<{
    readonly name: string;
    readonly parity: unknown;
    readonly field: string;
    readonly subject?: string;
  }> = [
    {
      name: 'selfInstantiated unavailable',
      parity: unavailable,
      field: 'parity[1].selfInstantiated',
      subject: 'remote_search',
    },
    { name: 'duplicate feature', parity: duplicate, field: 'parity[1]', subject: 'backup' },
    { name: 'omitted feature', parity: omitted, field: 'parity', subject: 'discovery' },
    {
      name: 'unknown mcp feature',
      parity: unknownMcp,
      field: 'parity[0].feature',
      subject: 'mcp_security_config',
    },
    {
      name: 'embedding comparison absent',
      parity: embedding,
      field: 'parity[4].feature',
      subject: 'embedding_comparison',
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness();
    const result = await h.surface.validateDeploymentProfile({
      ctx: makeCtx('17'),
      profile: profileInput({ parity: testCase.parity }),
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
    });
    assertSingleProfileRefusal(h.records, {
      event: 'deployment_profile_rejected',
      operation: 'validateDeploymentProfile',
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
      detail: { stage: 'parity' },
    });
  }
});

test('DEP-UT-18 posture/backend/region declaration validation', async () => {
  const cases: Array<{
    readonly name: string;
    readonly input: Record<string, unknown>;
    readonly field: string;
    readonly stage: 'restore' | 'discovery' | 'backend' | 'region';
    readonly subject?: string;
  }> = [
    {
      name: 'restore scope',
      input: {
        restorePosture: {
          scope: 'per_wiki_import',
          quarantineOnRestore: true,
          missingAclReads: 'private',
        },
      },
      field: 'restorePosture.scope',
      stage: 'restore',
      subject: 'prof-self-1',
    },
    {
      name: 'quarantine false',
      input: {
        restorePosture: {
          scope: 'whole_store_only',
          quarantineOnRestore: false,
          missingAclReads: 'private',
        },
      },
      field: 'restorePosture.quarantineOnRestore',
      stage: 'restore',
      subject: 'prof-self-1',
    },
    {
      name: 'missing ACL public',
      input: {
        restorePosture: {
          scope: 'whole_store_only',
          quarantineOnRestore: true,
          missingAclReads: 'public',
        },
      },
      field: 'restorePosture.missingAclReads',
      stage: 'restore',
      subject: 'prof-self-1',
    },
    {
      name: 'discovery withdraw false',
      input: {
        discoveryPosture: {
          consultPublicationFlag: true,
          withdrawOnDeletion: false,
          localOptOutSupported: true,
        },
      },
      field: 'discoveryPosture.withdrawOnDeletion',
      stage: 'discovery',
      subject: 'prof-self-1',
    },
    {
      name: 'ruled-out backend',
      input: { backupBackend: 'minio' },
      field: 'backupBackend',
      stage: 'backend',
      subject: 'prof-self-1',
    },
    {
      name: 'empty allowed regions',
      input: { regionPolicy: { allowedRegions: [] } },
      field: 'regionPolicy.allowedRegions',
      stage: 'region',
    },
    {
      name: 'default outside allowed',
      input: {
        regionPolicy: {
          defaultRegion: 'us-east-1',
          allowedRegions: ['eu-west-1'],
        },
      },
      field: 'regionPolicy.defaultRegion',
      stage: 'region',
    },
    {
      name: 'unsafe region grammar',
      input: {
        regionPolicy: {
          defaultRegion: '/var/secret/eu',
          allowedRegions: ['/var/secret/eu'],
        },
      },
      field: 'regionPolicy.allowedRegions',
      stage: 'region',
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness();
    const result = await h.surface.validateDeploymentProfile({
      ctx: makeCtx('18'),
      profile: profileInput(testCase.input),
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
    });
    assertSingleProfileRefusal(h.records, {
      event: 'deployment_profile_rejected',
      operation: 'validateDeploymentProfile',
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
      detail: { stage: testCase.stage },
    });
    assertNoLeak(result, ['/var/secret']);
    assertNoLeak(h.records, ['/var/secret']);
  }
});

test('DEP-UT-19 false separate-process declaration refused from independent module graph', async () => {
  const evidence = new FixtureLicenceEvidenceSource({
    moduleGraph: { linkedImport: true, importedModuleIds: ['gnosis-core'] },
    processLaunch: { linkedImport: true, importedModuleIds: ['gnosis-core'] },
  });
  const h = makeHarness({ evidence });
  const result = await h.surface.validateDeploymentProfile({
    ctx: makeCtx('19'),
    profile: profileInput(),
  });
  assertRefusal(result, {
    refusal: 'licence_boundary_violation',
    field: 'gnosisProcess.linkedImport',
    subject: 'gnosis',
  });
  assertSingleProfileRefusal(h.records, {
    event: 'deployment_profile_rejected',
    operation: 'validateDeploymentProfile',
    refusal: 'licence_boundary_violation',
    field: 'gnosisProcess.linkedImport',
    subject: 'gnosis',
    detail: { stage: 'process' },
  });
  assertNoLeak(h.records, ['gnosis-core']);
});

test('DEP-UT-20 MCP security configuration key refused on deployment profile', async () => {
  const h = makeHarness();
  const result = await h.surface.validateDeploymentProfile({
    ctx: makeCtx('20'),
    profile: profileInput({ mcpSecurityConfiguration: 'enabled' }),
  });
  assertRefusal(result, {
    refusal: 'validation_error',
    field: 'mcpSecurityConfiguration',
    subject: 'prof-self-1',
  });
  assertSingleProfileRefusal(h.records, {
    event: 'deployment_profile_rejected',
    operation: 'validateDeploymentProfile',
    refusal: 'validation_error',
    field: 'mcpSecurityConfiguration',
    subject: 'prof-self-1',
    detail: { stage: 'shape' },
  });
});

test('DEP-UT-68 sourceOfferRef validation rule and retained source-offer evidence', async () => {
  const malformedRefs = [
    '/var/secret/offer',
    'https://host/offer',
    '%2Foffer',
    'a..b',
    'offer\ncontrol',
    'o'.repeat(129),
  ];
  for (const ref of malformedRefs) {
    const h = makeHarness();
    const result = await h.surface.validateDeploymentProfile({
      ctx: makeCtx('68'),
      profile: profileInput({ sourceOfferRef: ref }),
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: 'sourceOfferRef',
      subject: 'prof-self-1',
    });
    assertSingleProfileRefusal(h.records, {
      event: 'deployment_profile_rejected',
      operation: 'validateDeploymentProfile',
      refusal: 'validation_error',
      field: 'sourceOfferRef',
      subject: 'prof-self-1',
      detail: { stage: 'sourceOffer' },
    });
    assertNoLeak(result, [ref]);
    assertNoLeak(h.records, [ref]);
  }
  const h = makeHarness();
  const okProfile = await validatedProfile(
    h.surface,
    makeCtx('68ok'),
    profileInput({ sourceOfferRef: 'offer-valid-1' }),
  );
  assert.equal(okProfile.sourceOffer.ref, 'offer-valid-1');
  assert.ok(okProfile.sourceOffer.evidenceDigest.length > 0);
  assert.ok(okProfile.notice.evidenceDigest.length > 0);

  const missingOffer = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({
      notice: { sourceOfferPresent: false },
    }),
  });
  const offerResult = await missingOffer.surface.validateDeploymentProfile({
    ctx: makeCtx('68b'),
    profile: profileInput(),
  });
  assertRefusal(offerResult, {
    refusal: 'licence_boundary_violation',
    field: 'sourceOffer',
    subject: 'prof-self-1',
  });

  const missingNotice = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({ notice: { noticePresent: false } }),
  });
  const noticeResult = await missingNotice.surface.validateDeploymentProfile({
    ctx: makeCtx('68c'),
    profile: profileInput(),
  });
  assertRefusal(noticeResult, {
    refusal: 'licence_boundary_violation',
    field: 'notice',
    subject: 'prof-self-1',
  });
});

test('DEP-UT-58 profile parity self/managed controls plus false declaration', async () => {
  const self = await validatedProfile(makeHarness().surface, makeCtx('58a'), profileInput());
  const managed = await validatedProfile(
    makeHarness().surface,
    makeCtx('58b'),
    managedProfileInput(),
  );
  assert.deepEqual(self.parityManifest, managed.parityManifest);
  assert.deepEqual(self.encryptionCapability, managed.encryptionCapability);
  const h = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({
      moduleGraph: { enginePackage: 'gnosis', linkedImport: false },
      processLaunch: { separateProcess: false },
    }),
  });
  const result = await h.surface.validateDeploymentProfile({
    ctx: makeCtx('58c'),
    profile: profileInput(),
  });
  assertRefusal(result, {
    refusal: 'licence_boundary_violation',
    field: 'gnosisProcess',
    subject: 'gnosis',
  });
  assertSingleProfileRefusal(h.records, {
    event: 'deployment_profile_rejected',
    operation: 'validateDeploymentProfile',
    refusal: 'licence_boundary_violation',
    field: 'gnosisProcess',
    subject: 'gnosis',
    detail: { stage: 'process' },
  });
});

test('DEP-REV-01/13 nested ValidatedDeploymentProfile structures are deep-frozen and immutable', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('rev01'));
  const nestedObjects = [
    profile.regionPolicy,
    profile.regionPolicy.allowedRegions,
    profile.parityManifest,
    profile.parityManifest[0],
    profile.restorePosture,
    profile.discoveryPosture,
    profile.instanceRevisitPolicy,
    profile.encryptionCapability,
    profile.encryptionCapability.client_no_escrow,
    profile.repositoryKeyHierarchy,
    profile.notice,
    profile.sourceOffer,
    profile.gnosisProcess,
  ];
  for (const value of nestedObjects) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() => {
    (profile.regionPolicy.allowedRegions as unknown as string[]).push('us-east-1');
  });
  assert.throws(() => {
    (profile.parityManifest as unknown as { feature: string }[])[0]!.feature = 'other';
  });
  assert.throws(() => {
    (profile.encryptionCapability.client_no_escrow as { publicationAllowed: boolean }).publicationAllowed = true;
  });
  assert.throws(() => {
    (profile.repositoryKeyHierarchy as { masterKey: string }).masterKey = 'other';
  });
  assert.throws(() => {
    (profile.sourceOffer as { present: boolean }).present = false;
  });
  assert.equal(profile.regionPolicy.allowedRegions[0], 'eu-west-1');
  assert.equal(profile.parityManifest[0]?.feature, 'backup');
  assert.equal(profile.encryptionCapability.client_no_escrow.publicationAllowed, false);
  assert.equal(profile.repositoryKeyHierarchy.masterKey, 'deployment_repository_master');
  assert.equal(profile.sourceOffer.present, true);

  // Deep-frozen profile remains usable for placement after mutation attempts.
  const placement = await h.surface.resolveTenantPlacement({
    ctx: makeCtx('rev01pl'),
    profile,
    requestedRegion: 'eu-west-1',
  });
  assert.equal(placement.ok, true);
  if (placement.ok) {
    assert.equal(Object.isFrozen(placement.value), true);
    assert.equal(Object.isFrozen(placement.value.instanceRevisitPolicy), true);
  }
});

test('DEP-REV-13 malformed noticeRef is refused with safe field/subject/no echo', async () => {
  for (const noticeRef of ['/var/secret/notice', '%2Fnotice', 'notice\ncontrol', 'a'.repeat(129)]) {
    const h = makeHarness();
    const result = await h.surface.validateDeploymentProfile({
      ctx: makeCtx('noticeRef'),
      profile: profileInput({ noticeRef }),
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: 'noticeRef',
      subject: 'prof-self-1',
    });
    assertSingleProfileRefusal(h.records, {
      event: 'deployment_profile_rejected',
      operation: 'validateDeploymentProfile',
      refusal: 'validation_error',
      field: 'noticeRef',
      subject: 'prof-self-1',
      detail: { stage: 'notice' },
    });
    assertNoLeak(result, [noticeRef]);
    assertNoLeak(h.records, [noticeRef]);
  }
});
