import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FakeIdentityPort,
  assertNoLeak,
  assertNoRefusalLogs,
  assertRefusal,
  assertRefusalLog,
  forgeGate,
  makeAuthority,
  makeCtx,
  makeHarness,
  makeTenantRecord,
  profileInput,
  validGate,
} from './helpers.ts';
import { validatedProfile } from './helpers.ts';
import { verifyPublicationDeletionGate } from '../../src/publication/ports/publication-port.ts';

test('DEP-UT-43 getDeletionRotationPosture malformed inputs', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('43p'));
  const authority = makeAuthority();
  const cases: Array<{ readonly input: unknown; readonly field: string; readonly subject?: string; readonly canary?: string }> = [
    {
      input: { ctx: makeCtx('43a'), authority, profile },
      field: 'tenantId',
    },
    {
      input: { ctx: makeCtx('43b'), authority, profile, tenantId: '/var/secret/t' },
      field: 'tenantId',
      canary: '/var/secret/t',
    },
    {
      input: { ctx: makeCtx('43c'), authority, profile, tenantId: 'a'.repeat(65) },
      field: 'tenantId',
      canary: 'a'.repeat(65),
    },
    {
      input: { ctx: makeCtx('43d'), authority, profile, tenantId: '%2Ft' },
      field: 'tenantId',
      canary: '%2Ft',
    },
    {
      input: {
        ctx: makeCtx('43e'),
        authority,
        profile: { __brand: 'x' },
        tenantId: 't-1',
      },
      field: 'profile',
      subject: 't-1',
    },
    {
      input: { ctx: makeCtx('43f'), authority: {}, profile, tenantId: 't-1' },
      field: 'authority',
      subject: 't-1',
    },
    {
      input: { ctx: { surface: 'internal' }, authority, profile, tenantId: 't-1' },
      field: 'ctx',
    },
  ];
  for (const testCase of cases) {
    h.clearLogs();
    const result = await h.surface.getDeletionRotationPosture(testCase.input as never);
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
    });
    assertRefusalLog(h.records, {
      event: 'deletion_posture_rejected',
      operation: 'getDeletionRotationPosture',
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
      detail: { stage: 'shape' },
    });
    if (testCase.canary !== undefined) {
      assertNoLeak(result, [testCase.canary]);
      assertNoLeak(h.records, [testCase.canary]);
    }
  }
});

test('DEP-UT-44 getDeletionRotationPosture invisible tenant and propagated forbidden', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('44p'));
  h.clearLogs();
  const invisible = await h.surface.getDeletionRotationPosture({
    ctx: makeCtx('44a'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-2',
  });
  assertRefusal(invisible, { refusal: 'wiki_not_found', subject: 't-2' });
  assertRefusalLog(h.records, {
    event: 'deletion_posture_rejected',
    operation: 'getDeletionRotationPosture',
    refusal: 'wiki_not_found',
    subject: 't-2',
    detail: { stage: 'authority' },
  });
  assert.equal(h.identity.calls.getTenantRecord.length, 0);
  assertNoLeak(invisible, ['opaque-db-1']);

  const forbiddenStub = new FakeIdentityPort();
  forbiddenStub.authorizeHandler = () => ({
    ok: false,
    refusal: 'forbidden',
    field: 'authority',
  });
  const h2 = makeHarness({ identity: forbiddenStub });
  const p2 = await validatedProfile(h2.surface, makeCtx('44b-p'));
  h2.clearLogs();
  const forbidden = await h2.surface.getDeletionRotationPosture({
    ctx: makeCtx('44b'),
    authority: makeAuthority(),
    profile: p2,
    tenantId: 't-1',
  });
  assertRefusal(forbidden, { refusal: 'forbidden', subject: 't-1', field: 'authority' });
  assertRefusalLog(h2.records, {
    event: 'deletion_posture_rejected',
    operation: 'getDeletionRotationPosture',
    refusal: 'forbidden',
    field: 'authority',
    subject: 't-1',
    detail: { stage: 'authority' },
  });
  assertNoLeak(h2.records, ['opaque-db-1']);
});

test('DEP-UT-45 coordinateTenantDeletionRequest authority refusals before identity mutation', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('45p'));
  for (const role of ['editor', 'viewer'] as const) {
    h.clearLogs();
    h.identity.calls.authorizeAction.length = 0;
    h.identity.calls.requestTenantDeletion.length = 0;
    const result = await h.surface.coordinateTenantDeletionRequest({
      ctx: makeCtx('45a'),
      authority: makeAuthority(role),
      profile,
      tenantId: 't-1',
      deletionGate: validGate(),
    });
    assertRefusal(result, {
      refusal: 'forbidden',
      field: 'authority.role',
      subject: 't-1',
    });
    assertRefusalLog(h.records, {
      event: 'deletion_request_rejected',
      operation: 'coordinateTenantDeletionRequest',
      refusal: 'forbidden',
      field: 'authority.role',
      subject: 't-1',
      detail: { stage: 'authority' },
    });
    assert.equal(h.identity.calls.authorizeAction.length, 0);
    assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
  }
  for (const refusal of ['forbidden', 'wiki_not_found'] as const) {
    const stub = new FakeIdentityPort();
    stub.authorizeHandler = () => ({ ok: false, refusal });
    const h2 = makeHarness({ identity: stub });
    const p2 = await validatedProfile(h2.surface, makeCtx('45p2'));
    h2.clearLogs();
    const result = await h2.surface.coordinateTenantDeletionRequest({
      ctx: makeCtx('45b'),
      authority: makeAuthority(),
      profile: p2,
      tenantId: 't-1',
      deletionGate: validGate(),
    });
    assertRefusal(result, { refusal, subject: 't-1' });
    assertRefusalLog(h2.records, {
      event: 'deletion_request_rejected',
      operation: 'coordinateTenantDeletionRequest',
      refusal,
      subject: 't-1',
      detail: { stage: 'authority' },
    });
    assert.equal(stub.calls.requestTenantDeletion.length, 0);
    assert.equal(h2.identity.tenants.get('t-1')?.state, 'active');
  }
});

test('DEP-UT-46 coordinateTenantDeletionRequest malformed inputs do not call identity request', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('46p'));
  const authority = makeAuthority();
  const base = {
    ctx: makeCtx('46'),
    authority,
    profile,
    tenantId: 't-1',
    deletionGate: validGate(),
  };
  const cases: Array<{ readonly input: unknown; readonly field: string; readonly stage: 'shape' | 'publicationGate'; readonly subject?: string }> = [
    {
      input: { ...base, tenantId: undefined },
      field: 'tenantId',
      stage: 'shape',
    },
    {
      input: { ...base, tenantId: '/var/secret' },
      field: 'tenantId',
      stage: 'shape',
    },
    {
      input: { ...base, profile: { __brand: 'x' } },
      field: 'profile',
      stage: 'shape',
      subject: 't-1',
    },
    {
      input: { ...base, authority: {} },
      field: 'authority',
      stage: 'shape',
      subject: 't-1',
    },
    {
      input: { ...base, ctx: { surface: 'internal' } },
      field: 'ctx',
      stage: 'shape',
    },
    {
      input: { ...base, deletionGate: 'malformed' },
      field: 'deletionGate',
      stage: 'publicationGate',
      subject: 't-1',
    },
  ];
  for (const testCase of cases) {
    h.clearLogs();
    h.identity.calls.requestTenantDeletion.length = 0;
    const input = { ...(testCase.input as Record<string, unknown>) };
    if (input.tenantId === undefined) delete input.tenantId;
    const result = await h.surface.coordinateTenantDeletionRequest(input as never);
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
    });
    assertRefusalLog(h.records, {
      event: 'deletion_request_rejected',
      operation: 'coordinateTenantDeletionRequest',
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
      detail: { stage: testCase.stage },
    });
    assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
    assert.equal(h.identity.tenants.get('t-1')?.state, 'active');
  }
});

test('DEP-47/48/49/56 discovery evidence shape, gating and withdrawal matrix', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('47p'));
  const ctx = makeCtx('47');
  const violations: Array<{
    readonly evidence: Record<string, unknown>;
    readonly field: string;
    readonly stage:
      | 'advertisement'
      | 'withdrawal'
      | 'flagConsultation'
      | 'localOptOut'
      | 'shape';
    readonly subject?: string;
  }> = [
    {
      evidence: {
        wikiId: 'w-1',
        publicationState: 'private',
        advertised: true,
        publicationFlagConsulted: true,
        localOptOut: false,
        withdrawn: false,
        evidenceRef: 'advert-1',
      },
      field: 'evidence.advertised',
      stage: 'advertisement',
      subject: 'w-1',
    },
    {
      evidence: {
        wikiId: 'w-1',
        publicationState: 'deleted',
        advertised: true,
        publicationFlagConsulted: true,
        localOptOut: false,
        withdrawn: true,
        evidenceRef: 'advert-1',
      },
      field: 'evidence.advertised',
      stage: 'advertisement',
      subject: 'w-1',
    },
    {
      evidence: {
        wikiId: 'w-1',
        publicationState: 'deleted',
        advertised: false,
        publicationFlagConsulted: true,
        localOptOut: false,
        withdrawn: false,
        evidenceRef: 'withdraw-1',
      },
      field: 'evidence.withdrawn',
      stage: 'withdrawal',
      subject: 'w-1',
    },
    {
      evidence: {
        wikiId: 'w-1',
        publicationState: 'published',
        advertised: true,
        publicationFlagConsulted: false,
        localOptOut: false,
        withdrawn: false,
        evidenceRef: 'advert-1',
      },
      field: 'evidence.publicationFlagConsulted',
      stage: 'flagConsultation',
      subject: 'w-1',
    },
    {
      evidence: {
        wikiId: 'w-1',
        publicationState: 'published',
        advertised: true,
        publicationFlagConsulted: true,
        localOptOut: true,
        withdrawn: false,
        evidenceRef: 'advert-1',
      },
      field: 'evidence.localOptOut',
      stage: 'localOptOut',
      subject: 'w-1',
    },
  ];
  for (const testCase of violations) {
    h.clearLogs();
    const result = await h.surface.auditDiscoveryEvidence({
      ctx,
      profile,
      evidence: testCase.evidence as never,
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      subject: testCase.subject,
    });
    assertRefusalLog(h.records, {
      event: 'discovery_evidence_rejected',
      operation: 'auditDiscoveryEvidence',
      refusal: 'validation_error',
      field: testCase.field,
      subject: testCase.subject,
      detail: { stage: testCase.stage },
    });
  }

  const malformed: Array<{
    readonly evidence: Record<string, unknown>;
    readonly field: string;
    readonly subject?: string;
    readonly canary?: string;
  }> = [
    {
      evidence: {
        wikiId: '/var/secret',
        publicationState: 'published',
        advertised: false,
        publicationFlagConsulted: true,
        localOptOut: false,
        withdrawn: false,
        evidenceRef: 'advert-1',
      },
      field: 'evidence.wikiId',
      canary: '/var/secret',
    },
    {
      evidence: {
        wikiId: '%2Fvar',
        publicationState: 'published',
        advertised: false,
        publicationFlagConsulted: true,
        localOptOut: false,
        withdrawn: false,
        evidenceRef: 'advert-1',
      },
      field: 'evidence.wikiId',
      canary: '%2Fvar',
    },
    {
      evidence: {
        wikiId: 'c2VjcmV0',
        publicationState: 'published',
        advertised: false,
        publicationFlagConsulted: true,
        localOptOut: false,
        withdrawn: false,
        evidenceRef: 'advert-1',
      },
      field: 'evidence.wikiId',
      canary: 'c2VjcmV0',
    },
    {
      evidence: {
        wikiId: 'w-1',
        publicationState: 'archived',
        advertised: false,
        publicationFlagConsulted: true,
        localOptOut: false,
        withdrawn: false,
        evidenceRef: 'advert-1',
      },
      field: 'evidence.publicationState',
      subject: 'w-1',
    },
    {
      evidence: {
        wikiId: 'w-1',
        publicationState: 'published',
        advertised: false,
        publicationFlagConsulted: true,
        localOptOut: false,
        withdrawn: false,
        evidenceRef: '/var/secret/advert',
      },
      field: 'evidence.evidenceRef',
      subject: 'w-1',
      canary: '/var/secret/advert',
    },
    {
      evidence: {
        wikiId: 'w-1',
        publicationState: 'published',
        advertised: 'yes',
        publicationFlagConsulted: true,
        localOptOut: false,
        withdrawn: false,
        evidenceRef: 'advert-1',
      },
      field: 'evidence.advertised',
      subject: 'w-1',
    },
  ];
  for (const testCase of malformed) {
    h.clearLogs();
    const result = await h.surface.auditDiscoveryEvidence({
      ctx,
      profile,
      evidence: testCase.evidence as never,
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
    });
    assertRefusalLog(h.records, {
      event: 'discovery_evidence_rejected',
      operation: 'auditDiscoveryEvidence',
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
      detail: { stage: 'shape' },
    });
    if (testCase.canary !== undefined) assertNoLeak(h.records, [testCase.canary]);
  }
});

test('DEP-UT-55 deletion proof and retention matrix across tenant states', async () => {
  for (const state of ['active', 'deletion_requested', 'deleted'] as const) {
    const identity = new FakeIdentityPort([makeTenantRecord({ state })]);
    const h = makeHarness({ identity });
    const profile = await validatedProfile(h.surface, makeCtx('55p'));
    h.clearLogs();
    const result = await h.surface.getDeletionRotationPosture({
      ctx: makeCtx('55'),
      authority: makeAuthority(),
      profile,
      tenantId: 't-1',
    });
    assert.equal(result.ok, true);
    if (!result.ok) continue;
    assert.equal(result.value.databaseDropProvable, state === 'deleted');
    assert.equal(result.value.retentionWindowDays, 30);
    assert.equal(result.value.retentionWindowConfigurable, true);
    assert.equal(result.value.hardDeleteTiming, 'after_retention_window');
    assert.equal(result.value.keyRotationTiming, 'after_retention_window');
    assert.equal(result.value.backupGenerationSweepTiming, 'after_retention_window');
    assert.equal(result.value.repositoryRotationTiming, 'after_retention_window');
    assert.equal(result.value.sweepCompletionSemantics, 'publication_owned_tombstone_propagation');
    assert.equal(result.value.tombstoneEvidence, 'publication_owned');
    assert.equal(result.value.keyHierarchy.publicLevel, 'public_managed_explicit');
    assert.equal(result.value.sweepTargets.includes('backup_generations'), true);
    assert.equal(identity.calls.finalizeTenantDeletion.length, 0);
    assertNoRefusalLogs(h.records);
    assertNoLeak(h.records, ['opaque-db-1']);
  }
});

test('DEP-UT-63 publication-derived deletion gate brand/field matrix blocks identity request on refusal', async () => {
  const profileHarness = makeHarness();
  const profile = await validatedProfile(profileHarness.surface, makeCtx('63p'));
  const gateCases: Array<{
    readonly name: string;
    readonly input: Record<string, unknown>;
    readonly field: string;
  }> = [
    { name: 'omitted gate', input: { omitGate: true }, field: 'deletionGate' },
    { name: 'null gate', input: { gate: null }, field: 'deletionGate' },
    { name: 'malformed object', input: { gate: {} }, field: 'deletionGate' },
    {
      name: 'bad brand',
      input: { gate: forgeGate({ __brand: 'OtherGate' }) },
      field: 'deletionGate.__brand',
    },
    {
      name: 'bad source',
      input: { gate: forgeGate({ source: 'caller_claim' }) },
      field: 'deletionGate.source',
    },
    {
      name: 'foreign wiki',
      input: { gate: forgeGate({ wikiId: 'w-other' }) },
      field: 'deletionGate.wikiId',
    },
    {
      name: 'foreign tenant',
      input: { gate: forgeGate({ tenantId: 't-other' }) },
      field: 'deletionGate.tenantId',
    },
    {
      name: 'not deletion pending',
      input: { gate: forgeGate({ publicationState: 'private' }) },
      field: 'deletionGate.publicationState',
    },
    {
      name: 'gate not closed',
      input: { gate: forgeGate({ gateClosed: false }) },
      field: 'deletionGate.gateClosed',
    },
    {
      name: 'sweep not initialized',
      input: { gate: forgeGate({ sweepInitialized: false }) },
      field: 'deletionGate.sweepInitialized',
    },
    {
      name: 'unsafe sweepId',
      input: { gate: forgeGate({ sweepId: '/var/secret' }) },
      field: 'deletionGate.sweepId',
    },
  ];
  for (const testCase of gateCases) {
    const h = makeHarness();
    const p = await validatedProfile(h.surface, makeCtx('63x'));
    h.clearLogs();
    const base: Record<string, unknown> = {
      ctx: makeCtx('63'),
      authority: makeAuthority(),
      profile: p,
      tenantId: 't-1',
    };
    if (!testCase.input.omitGate) base.deletionGate = testCase.input.gate;
    const result = await h.surface.coordinateTenantDeletionRequest(base as never);
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      subject: 't-1',
    });
    assertRefusalLog(h.records, {
      event: 'deletion_request_rejected',
      operation: 'coordinateTenantDeletionRequest',
      refusal: 'validation_error',
      field: testCase.field,
      subject: 't-1',
      detail: { stage: 'publicationGate' },
    });
    assert.equal(h.identity.calls.authorizeAction.length, 0);
    assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
    assert.equal(h.identity.tenants.get('t-1')?.state, 'active');
    assertNoLeak(result, ['/var/secret']);
    assertNoLeak(h.records, ['/var/secret']);
  }

  for (const gate of [validGate(), validGate({ wikiId: 'w-1', tenantId: 't-1' })]) {
    const h = makeHarness();
    const p = await validatedProfile(h.surface, makeCtx('63ok'));
    h.clearLogs();
    const result = await h.surface.coordinateTenantDeletionRequest({
      ctx: makeCtx('63okc'),
      authority: makeAuthority(),
      profile: p,
      tenantId: 't-1',
      deletionGate: gate,
    });
    assert.equal(result.ok, true);
    assert.equal(h.identity.calls.requestTenantDeletion.length, 1);
    assert.equal(h.identity.tenants.get('t-1')?.state, 'deletion_requested');
    assertNoRefusalLogs(h.records);
  }
  assert.ok(profile.profileId);
});


test('DEP-REV-02 complete forged plain PublicationDeletionGate is refused before any identity call', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('rev02p'));
  const forged = forgeGate();
  h.clearLogs();
  const result = await h.surface.coordinateTenantDeletionRequest({
    ctx: makeCtx('rev02'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
    deletionGate: forged,
  });
  assertRefusal(result, {
    refusal: 'validation_error',
    field: 'deletionGate',
    subject: 't-1',
  });
  assertRefusalLog(h.records, {
    event: 'deletion_request_rejected',
    operation: 'coordinateTenantDeletionRequest',
    refusal: 'validation_error',
    field: 'deletionGate',
    subject: 't-1',
    detail: { stage: 'publicationGate' },
  });
  assert.equal(h.identity.calls.authorizeAction.length, 0);
  assert.equal(h.identity.calls.getTenantRecord.length, 0);
  assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
  assert.equal(h.identity.tenants.get('t-1')?.state, 'active');

  // A gate that fails publication's runtime provenance seam is refused even
  // when every visible field matches the expected shape.
  const rejecting = makeHarness({ verifyPublicationDeletionGate: () => false });
  const p2 = await validatedProfile(rejecting.surface, makeCtx('rev02p2'));
  rejecting.clearLogs();
  const unproven = await rejecting.surface.coordinateTenantDeletionRequest({
    ctx: makeCtx('rev02b'),
    authority: makeAuthority(),
    profile: p2,
    tenantId: 't-1',
    deletionGate: validGate(),
  });
  assertRefusal(unproven, {
    refusal: 'validation_error',
    field: 'deletionGate',
    subject: 't-1',
  });
  assert.equal(rejecting.identity.calls.authorizeAction.length, 0);
  assert.equal(rejecting.identity.calls.requestTenantDeletion.length, 0);
});

test('DEP-REV-09 deletion posture returns per-call frozen sweepTargets/rotationSequence', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('rev09p'));
  const first = await h.surface.getDeletionRotationPosture({
    ctx: makeCtx('rev09a'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
  });
  const second = await h.surface.getDeletionRotationPosture({
    ctx: makeCtx('rev09b'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(Object.isFrozen(first.value.sweepTargets), true);
  assert.equal(Object.isFrozen(first.value.rotationSequence), true);
  assert.equal(Object.isFrozen(first.value.keyHierarchy), true);
  assert.notEqual(first.value.sweepTargets, second.value.sweepTargets);
  assert.notEqual(first.value.rotationSequence, second.value.rotationSequence);
  assert.throws(() => {
    (first.value.sweepTargets as unknown as string[]).push('other');
  });
  assert.throws(() => {
    (first.value.rotationSequence as unknown as string[]).push('other');
  });
  assert.deepEqual(second.value.sweepTargets, [
    'catalog_projections',
    'indexes',
    'caches',
    'solomon_advertisements',
    'interlinks',
    'backup_generations',
  ]);
  assert.deepEqual(second.value.rotationSequence, [
    'hard_delete',
    'key_rotation',
    'repository_rotation',
  ]);
});


test('DEP-REV2-02 deletion gate provenance seam rejects fail-open verifier shapes and thrown/non-boolean results', async () => {
  const negativeResults: unknown[] = [
    { ok: false, value: true },
    { ok: true, value: false },
    { valid: true },
    { value: true },
    { ok: true, valid: true },
    { ok: true, refusal: 'forbidden' },
    { ok: true, extra: 'fail-open' },
    'true',
    1,
    null,
    undefined,
    false,
  ];
  for (const verifierResult of negativeResults) {
    const h = makeHarness({
      verifyPublicationDeletionGate: (() => verifierResult) as never,
    });
    const profile = await validatedProfile(h.surface, makeCtx('rev202p'));
    h.clearLogs();
    const result = await h.surface.coordinateTenantDeletionRequest({
      ctx: makeCtx('rev202'),
      authority: makeAuthority(),
      profile,
      tenantId: 't-1',
      deletionGate: validGate(),
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: 'deletionGate',
      subject: 't-1',
    });
    assertRefusalLog(h.records, {
      event: 'deletion_request_rejected',
      operation: 'coordinateTenantDeletionRequest',
      refusal: 'validation_error',
      field: 'deletionGate',
      subject: 't-1',
      detail: { stage: 'publicationGate' },
    });
    assert.equal(h.identity.calls.authorizeAction.length, 0);
    assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
    assert.equal(h.identity.tenants.get('t-1')?.state, 'active');
  }

  const throwing = makeHarness({
    verifyPublicationDeletionGate: (() => {
      throw new Error('verifier failed');
    }) as never,
  });
  const throwingProfile = await validatedProfile(throwing.surface, makeCtx('rev202t'));
  throwing.clearLogs();
  const thrownResult = await throwing.surface.coordinateTenantDeletionRequest({
    ctx: makeCtx('rev202tb'),
    authority: makeAuthority(),
    profile: throwingProfile,
    tenantId: 't-1',
    deletionGate: validGate(),
  });
  assertRefusal(thrownResult, {
    refusal: 'validation_error',
    field: 'deletionGate',
    subject: 't-1',
  });
  assert.equal(throwing.identity.calls.authorizeAction.length, 0);
  assert.equal(throwing.identity.calls.requestTenantDeletion.length, 0);

  for (const positiveVerifier of [
    () => true,
    () => ({ ok: true }),
    () => ({ ok: true, value: undefined }),
  ]) {
    const h = makeHarness({ verifyPublicationDeletionGate: positiveVerifier as never });
    const profile = await validatedProfile(h.surface, makeCtx('rev202ok'));
    h.clearLogs();
    const result = await h.surface.coordinateTenantDeletionRequest({
      ctx: makeCtx('rev202okc'),
      authority: makeAuthority(),
      profile,
      tenantId: 't-1',
      deletionGate: validGate(),
    });
    assert.equal(result.ok, true);
    assert.equal(h.identity.calls.authorizeAction.length, 1);
    assert.equal(h.identity.calls.requestTenantDeletion.length, 1);
  }
});

test('DEP-REV2-06 frozen/tampered publication-derived gate is refused before any identity call', async () => {
  const gate = validGate();
  assert.equal(Object.isFrozen(gate), true);
  assert.equal(verifyPublicationDeletionGate(gate), true);
  assert.throws(() => {
    (gate as unknown as { wikiId: string }).wikiId = 'w-other';
  });
  assert.throws(() => {
    Object.defineProperty(gate, 'gateClosed', { value: false });
  });
  assert.equal(gate.gateClosed, true);

  const clone = { ...gate };
  assert.equal(Object.isFrozen(clone), false);
  assert.equal(verifyPublicationDeletionGate(clone), false);

  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('rev206p'));
  h.clearLogs();
  const cloneResult = await h.surface.coordinateTenantDeletionRequest({
    ctx: makeCtx('rev206a'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
    deletionGate: clone,
  });
  assertRefusal(cloneResult, {
    refusal: 'validation_error',
    field: 'deletionGate',
    subject: 't-1',
  });
  assertRefusalLog(h.records, {
    event: 'deletion_request_rejected',
    operation: 'coordinateTenantDeletionRequest',
    refusal: 'validation_error',
    field: 'deletionGate',
    subject: 't-1',
    detail: { stage: 'publicationGate' },
  });
  assert.equal(h.identity.calls.authorizeAction.length, 0);
  assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
  assert.equal(h.identity.tenants.get('t-1')?.state, 'active');

  const tamperedProxy = new Proxy(gate, {
    get(target, prop, receiver) {
      if (prop === 'wikiId') return 'w-other';
      return Reflect.get(target, prop, receiver);
    },
  });
  h.clearLogs();
  const proxyResult = await h.surface.coordinateTenantDeletionRequest({
    ctx: makeCtx('rev206b'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
    deletionGate: tamperedProxy,
  });
  assertRefusal(proxyResult, {
    refusal: 'validation_error',
    field: 'deletionGate',
    subject: 't-1',
  });
  assertRefusalLog(h.records, {
    event: 'deletion_request_rejected',
    operation: 'coordinateTenantDeletionRequest',
    refusal: 'validation_error',
    field: 'deletionGate',
    subject: 't-1',
    detail: { stage: 'publicationGate' },
  });
  assert.equal(h.identity.calls.authorizeAction.length, 0);
  assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
});
