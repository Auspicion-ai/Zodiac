import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FixtureLicenceEvidenceSource,
  type OperationContext,
  type Outcome,
  type ResolvedAuthority,
} from '../../src/deployment-licence/index.ts';
import {
  FakeIdentityPort,
  FakeKeyCustodyPort,
  assertNoLeak,
  assertNoRefusalLogs,
  assertRefusal,
  assertRefusalLog,
  makeAuthority,
  makeCtx,
  makeHarness,
  makeKeyRecord,
  makeTenantRecord,
  managedProfileInput,
  profileInput,
  validGate,
  validatedProfile,
} from './helpers.ts';

async function setupProfileAndPlacement(
  h = makeHarness(),
  requestedRegion: string | undefined = 'eu-west-1',
) {
  const profile = await validatedProfile(h.surface, makeCtx('setup-p'));
  const placement = await h.surface.resolveTenantPlacement({
    ctx: makeCtx('setup-pl'),
    profile,
    ...(requestedRegion !== undefined ? { requestedRegion } : {}),
  });
  assert.equal(placement.ok, true);
  if (!placement.ok) throw new Error('placement setup failed');
  return { profile, placement: placement.value };
}

test('DEP-UT-21 resolveTenantPlacement refuses disallowed or malformed requestedRegion', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('21p'));
  h.clearLogs();
  const disallowed = await h.surface.resolveTenantPlacement({
    ctx: makeCtx('21a'),
    profile,
    requestedRegion: 'us-east-1',
  });
  assertRefusal(disallowed, { refusal: 'validation_error', field: 'region' });
  assertRefusalLog(h.records, {
    event: 'tenant_placement_rejected',
    operation: 'resolveTenantPlacement',
    refusal: 'validation_error',
    field: 'region',
    detail: { stage: 'region' },
  });
  for (const bad of ['', 7, '/var/secret/eu', '%2Fvar', 'eu\nwest', 'a'.repeat(33)]) {
    h.clearLogs();
    const result = await h.surface.resolveTenantPlacement({
      ctx: makeCtx('21b'),
      profile,
      requestedRegion: bad as never,
    });
    assertRefusal(result, { refusal: 'validation_error', field: 'requestedRegion' });
    assertRefusalLog(h.records, {
      event: 'tenant_placement_rejected',
      operation: 'resolveTenantPlacement',
      refusal: 'validation_error',
      field: 'requestedRegion',
      detail: { stage: 'shape' },
    });
    if (String(bad).length > 0) {
      assertNoLeak(result, [String(bad)]);
      assertNoLeak(h.records, [String(bad)]);
    }
  }
});

test('DEP-UT-22 resolveTenantPlacement malformed profile/ctx/input', async () => {
  const forged = { __brand: 'ValidatedDeploymentProfile' } as never;
  const cases: Array<{ readonly input: unknown; readonly field: string; readonly stage: 'shape' | 'profile' }> = [
    {
      input: { ctx: makeCtx('22a'), profile: forged },
      field: 'profile',
      stage: 'profile',
    },
    {
      input: { ctx: { surface: 'internal' }, profile: forged },
      field: 'ctx',
      stage: 'shape',
    },
    {
      input: { ctx: makeCtx('22c'), profile: forged, requestedRegion: {} },
      field: 'profile',
      stage: 'profile',
    },
    {
      input: null,
      field: 'ctx',
      stage: 'shape',
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness();
    const result = await h.surface.resolveTenantPlacement(testCase.input as never);
    assertRefusal(result, { refusal: 'validation_error', field: testCase.field });
    assertRefusalLog(h.records, {
      event: 'tenant_placement_rejected',
      operation: 'resolveTenantPlacement',
      refusal: 'validation_error',
      field: testCase.field,
      detail: { stage: testCase.stage },
    });
  }
});

test('DEP-UT-23 verifyTenantProvisioning refuses non-active tenant states', async () => {
  for (const state of ['provisioning', 'deletion_requested', 'deleted'] as const) {
    const identity = new FakeIdentityPort([makeTenantRecord({ state })]);
    const h = makeHarness({ identity });
    const { profile, placement } = await setupProfileAndPlacement(h);
    h.clearLogs();
    const result = await h.surface.verifyTenantProvisioning({
      ctx: makeCtx('23'),
      authority: makeAuthority(),
      profile,
      placement,
      tenantId: 't-1',
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: 'tenantState',
      subject: 't-1',
    });
    assertRefusalLog(h.records, {
      event: 'tenant_provisioning_rejected',
      operation: 'verifyTenantProvisioning',
      refusal: 'validation_error',
      field: 'tenantState',
      subject: 't-1',
      detail: { stage: 'tenantState' },
    });
    assert.equal(identity.tenants.get('t-1')?.state, state);
  }
});

test('DEP-UT-24 verifyTenantProvisioning refuses region mismatch against immutable placement', async () => {
  const identity = new FakeIdentityPort([makeTenantRecord({ region: 'us-east-1' })]);
  const h = makeHarness({ identity });
  const { profile, placement } = await setupProfileAndPlacement(h);
  h.clearLogs();
  const result = await h.surface.verifyTenantProvisioning({
    ctx: makeCtx('24'),
    authority: makeAuthority(),
    profile,
    placement,
    tenantId: 't-1',
  });
  assertRefusal(result, {
    refusal: 'validation_error',
    field: 'region',
    subject: 't-1',
  });
  assertRefusalLog(h.records, {
    event: 'tenant_provisioning_rejected',
    operation: 'verifyTenantProvisioning',
    refusal: 'validation_error',
    field: 'region',
    subject: 't-1',
    detail: { stage: 'region' },
  });
});

test('DEP-UT-25 cross-tenant and missing-ACL verify propagate wiki_not_found without oracle', async () => {
  const h = makeHarness();
  const { profile, placement } = await setupProfileAndPlacement(h);
  h.clearLogs();
  const crossTenant = await h.surface.verifyTenantProvisioning({
    ctx: makeCtx('25a'),
    authority: makeAuthority(),
    profile,
    placement,
    tenantId: 't-2',
  });
  assertRefusal(crossTenant, { refusal: 'wiki_not_found', subject: 't-2' });
  assertRefusalLog(h.records, {
    event: 'tenant_provisioning_rejected',
    operation: 'verifyTenantProvisioning',
    refusal: 'wiki_not_found',
    subject: 't-2',
    detail: { stage: 'authority' },
  });
  assert.equal(h.identity.calls.getTenantRecord.length, 0);
  h.clearLogs();
  const missingAcl = makeHarness({
    identity: new FakeIdentityPort(),
  });
  missingAcl.identity.authorizeHandler = () => ({
    ok: false,
    refusal: 'wiki_not_found',
    field: 'authority',
    subject: 't-1',
  });
  const { profile: p2, placement: pl2 } = await setupProfileAndPlacement(missingAcl);
  missingAcl.clearLogs();
  const result = await missingAcl.surface.verifyTenantProvisioning({
    ctx: makeCtx('25b'),
    authority: makeAuthority(),
    profile: p2,
    placement: pl2,
    tenantId: 't-1',
  });
  assertRefusal(result, { refusal: 'wiki_not_found', subject: 't-1', field: 'authority' });
  assertRefusalLog(missingAcl.records, {
    event: 'tenant_provisioning_rejected',
    operation: 'verifyTenantProvisioning',
    refusal: 'wiki_not_found',
    subject: 't-1',
    field: 'authority',
    detail: { stage: 'authority' },
  });
  assertNoLeak(result, ['opaque-db-1']);
  assertNoLeak(missingAcl.records, ['opaque-db-1']);
});

test('DEP-UT-26 verifyTenantProvisioning refuses missing/unusable key metadata', async () => {
  const missingKeyCustody = new FakeKeyCustodyPort();
  missingKeyCustody.keyRecord = undefined;
  const missingKey = makeHarness({ keyCustody: missingKeyCustody });
  const setup1 = await setupProfileAndPlacement(missingKey);
  missingKey.clearLogs();
  const result1 = await missingKey.surface.verifyTenantProvisioning({
    ctx: makeCtx('26a'),
    authority: makeAuthority(),
    profile: setup1.profile,
    placement: setup1.placement,
    tenantId: 't-1',
  });
  assertRefusal(result1, { refusal: 'key_unavailable', subject: 'w-1' });
  assertRefusalLog(missingKey.records, {
    event: 'tenant_provisioning_rejected',
    operation: 'verifyTenantProvisioning',
    refusal: 'key_unavailable',
    subject: 'w-1',
    detail: { stage: 'key' },
  });

  const destroyed = makeHarness({
    keyCustody: new FakeKeyCustodyPort(makeKeyRecord({ state: 'destroyed' })),
  });
  const setup2 = await setupProfileAndPlacement(destroyed);
  destroyed.clearLogs();
  const result2 = await destroyed.surface.verifyTenantProvisioning({
    ctx: makeCtx('26b'),
    authority: makeAuthority(),
    profile: setup2.profile,
    placement: setup2.placement,
    tenantId: 't-1',
  });
  assertRefusal(result2, { refusal: 'key_unavailable', subject: 'k-1' });
  assertRefusalLog(destroyed.records, {
    event: 'tenant_provisioning_rejected',
    operation: 'verifyTenantProvisioning',
    refusal: 'key_unavailable',
    subject: 'k-1',
    detail: { stage: 'key' },
  });
});

test('DEP-27 malformed verifyTenantProvisioning identifiers, profile, placement digest and authority', async () => {
  const h = makeHarness();
  const { profile, placement } = await setupProfileAndPlacement(h);
  const base = {
    ctx: makeCtx('27'),
    authority: makeAuthority(),
    profile,
    placement,
    tenantId: 't-1',
  };
  const cases: Array<{ readonly input: unknown; readonly field: string; readonly subject?: string }> = [
    { input: { ...base, tenantId: '/var/secret' }, field: 'tenantId' },
    { input: { ...base, tenantId: 'a'.repeat(65) }, field: 'tenantId' },
    { input: { ...base, tenantId: '%2Fid' }, field: 'tenantId' },
    {
      input: { ...base, profile: { __brand: 'ValidatedDeploymentProfile' } },
      field: 'profile',
      subject: 't-1',
    },
    {
      input: { ...base, authority: { authorityRef: 'a' } },
      field: 'authority',
      subject: 't-1',
    },
  ];
  for (const testCase of cases) {
    h.clearLogs();
    const result = await h.surface.verifyTenantProvisioning(testCase.input as never);
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
    });
    assertRefusalLog(h.records, {
      event: 'tenant_provisioning_rejected',
      operation: 'verifyTenantProvisioning',
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
      detail: { stage: 'shape' },
    });
    if (testCase.field === 'tenantId') {
      assertNoLeak(result, ['/var/secret', '%2Fid']);
    }
  }
  const managedHarness = makeHarness();
  const managedProfile = await validatedProfile(
    managedHarness.surface,
    makeCtx('27m'),
    managedProfileInput(),
  );
  const managedPlacement = await managedHarness.surface.resolveTenantPlacement({
    ctx: makeCtx('27mp'),
    profile: managedProfile,
    requestedRegion: 'eu-west-1',
  });
  assert.equal(managedPlacement.ok, true);
  if (managedPlacement.ok) {
    h.clearLogs();
    const mismatch = await h.surface.verifyTenantProvisioning({
      ctx: makeCtx('27mm'),
      authority: makeAuthority(),
      profile,
      placement: managedPlacement.value,
      tenantId: 't-1',
    });
    assertRefusal(mismatch, {
      refusal: 'validation_error',
      field: 'placement',
      subject: 't-1',
    });
    assertRefusalLog(h.records, {
      event: 'tenant_provisioning_rejected',
      operation: 'verifyTenantProvisioning',
      refusal: 'validation_error',
      field: 'placement',
      subject: 't-1',
      detail: { stage: 'shape' },
    });
  }
});

test('DEP-28/29 getKeyEscrowPosture malformed input and key_unavailable refusals', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('28p'));
  const authority = makeAuthority();
  const malformed: Array<{ input: unknown; field: string }> = [
    {
      input: { ctx: makeCtx('28a'), authority, profile: { __brand: 'x' } },
      field: 'profile',
    },
    {
      input: { ctx: makeCtx('28b'), authority: { authorityRef: 'a' }, profile },
      field: 'authority',
    },
    {
      input: { ctx: { surface: 'internal' }, authority, profile },
      field: 'ctx',
    },
    {
      input: { ctx: makeCtx('28d'), authority, profile, extra: 'x' },
      field: 'extra',
    },
  ];
  for (const testCase of malformed) {
    h.clearLogs();
    const result = await h.surface.getKeyEscrowPosture(testCase.input as never);
    assertRefusal(result, { refusal: 'validation_error', field: testCase.field });
    assertRefusalLog(h.records, {
      event: 'key_posture_rejected',
      operation: 'getKeyEscrowPosture',
      refusal: 'validation_error',
      field: testCase.field,
      detail: { stage: 'shape' },
    });
  }
  h.clearLogs();
  h.keyCustody.keyRecord = undefined;
  const missing = await h.surface.getKeyEscrowPosture({
    ctx: makeCtx('29a'),
    authority,
    profile,
  });
  assertRefusal(missing, { refusal: 'key_unavailable', subject: 'w-1' });
  assertRefusalLog(h.records, {
    event: 'key_posture_rejected',
    operation: 'getKeyEscrowPosture',
    refusal: 'key_unavailable',
    subject: 'w-1',
    detail: { stage: 'key' },
  });
  h.clearLogs();
  h.keyCustody.keyRecord = makeKeyRecord({ state: 'destroyed' });
  const destroyed = await h.surface.getKeyEscrowPosture({
    ctx: makeCtx('29b'),
    authority,
    profile,
  });
  assertRefusal(destroyed, { refusal: 'key_unavailable', subject: 'k-1' });
  assertRefusalLog(h.records, {
    event: 'key_posture_rejected',
    operation: 'getKeyEscrowPosture',
    refusal: 'key_unavailable',
    subject: 'k-1',
    detail: { stage: 'key' },
  });
});

test('DEP-UT-30/31 recoverEscrowKey factor refusals and malformed/oversize proof shape', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('30p'));
  const authority = makeAuthority();
  const ctx = makeCtx('30');

  h.clearLogs();
  const missing = await h.surface.recoverEscrowKey({ ctx, authority, profile });
  assertRefusal(missing, {
    refusal: 'escrow_factor_required',
    field: 'secondFactor',
    subject: 'k-1',
  });
  assertRefusalLog(h.records, {
    event: 'escrow_recovery_rejected',
    operation: 'recoverEscrowKey',
    refusal: 'escrow_factor_required',
    field: 'secondFactor',
    subject: 'k-1',
    detail: { stage: 'factor' },
  });
  h.clearLogs();
  const wrong = await h.surface.recoverEscrowKey({
    ctx,
    authority,
    profile,
    secondFactor: { method: 'totp', proof: 'wrong-factor-001' },
  });
  assertRefusal(wrong, {
    refusal: 'escrow_factor_required',
    field: 'secondFactor',
    subject: 'k-1',
  });
  assertRefusalLog(h.records, {
    event: 'escrow_recovery_rejected',
    operation: 'recoverEscrowKey',
    refusal: 'escrow_factor_required',
    field: 'secondFactor',
    subject: 'k-1',
    detail: { stage: 'factor' },
  });
  assertNoLeak(h.records, ['wrong-factor-001']);

  const proofCases: Array<{
    readonly proof: unknown;
    readonly refusal: 'validation_error' | 'payload_too_large';
    readonly field: string;
    readonly canary?: string;
  }> = [
    {
      proof: { method: 'sms', proof: '123456' },
      refusal: 'validation_error',
      field: 'secondFactor.method',
    },
    {
      proof: { method: 'totp', proof: '' },
      refusal: 'validation_error',
      field: 'secondFactor.proof',
    },
    {
      proof: { method: 'totp', proof: 123 },
      refusal: 'validation_error',
      field: 'secondFactor.proof',
    },
    {
      proof: { method: 'totp', proof: 'x'.repeat(70000) },
      refusal: 'payload_too_large',
      field: 'secondFactor.proof',
      canary: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    },
  ];
  for (const testCase of proofCases) {
    h.clearLogs();
    h.keyCustody.calls.releaseEscrowKey.length = 0;
    h.keyCustody.calls.getKeyRecord.length = 0;
    const result = await h.surface.recoverEscrowKey({
      ctx,
      authority,
      profile,
      secondFactor: testCase.proof as never,
    });
    assertRefusal(result, {
      refusal: testCase.refusal,
      field: testCase.field,
      subject: 'w-1',
    });
    assertRefusalLog(h.records, {
      event: 'escrow_recovery_rejected',
      operation: 'recoverEscrowKey',
      refusal: testCase.refusal,
      field: testCase.field,
      subject: 'w-1',
      detail: { stage: 'shape' },
    });
    assert.equal(h.keyCustody.calls.releaseEscrowKey.length, 0);
    assert.equal(h.keyCustody.calls.getKeyRecord.length, 0);
    if (testCase.canary !== undefined) assertNoLeak(h.records, [testCase.canary]);
  }
});

test('DEP-UT-32/33 no-escrow key loss and key_unwrap fault produce exact key_unavailable', async () => {
  const h = makeHarness({
    keyCustody: new FakeKeyCustodyPort(
      makeKeyRecord({ keyId: 'k-no-escrow-1', level: 'client_no_escrow', escrowPresent: false }),
    ),
  });
  const profile = await validatedProfile(h.surface, makeCtx('32p'));
  h.clearLogs();
  const noEscrow = await h.surface.recoverEscrowKey({
    ctx: makeCtx('32'),
    authority: makeAuthority('owner', { encryptionLevel: 'client_no_escrow' }),
    profile,
    secondFactor: { method: 'totp', proof: 'synthetic-factor-15' },
  });
  assertRefusal(noEscrow, { refusal: 'key_unavailable', subject: 'k-no-escrow-1' });
  assertRefusalLog(h.records, {
    event: 'escrow_recovery_rejected',
    operation: 'recoverEscrowKey',
    refusal: 'key_unavailable',
    subject: 'k-no-escrow-1',
    detail: { stage: 'key' },
  });
  assertNoLeak(h.records, ['synthetic-factor-15']);

  const faulted = makeHarness();
  const profile2 = await validatedProfile(faulted.surface, makeCtx('33p'));
  faulted.keyCustody.unwrapFault = true;
  faulted.clearLogs();
  const result = await faulted.surface.recoverEscrowKey({
    ctx: makeCtx('33'),
    authority: makeAuthority(),
    profile: profile2,
    secondFactor: { method: 'totp', proof: 'synthetic-factor-20' },
  });
  assertRefusal(result, { refusal: 'key_unavailable', subject: 'k-1' });
  assertRefusalLog(faulted.records, {
    event: 'escrow_recovery_rejected',
    operation: 'recoverEscrowKey',
    refusal: 'key_unavailable',
    subject: 'k-1',
    detail: { stage: 'unwrap' },
  });
  assertNoLeak(result, ['synthetic-wrapped-key-01', 'synthetic-factor-20']);
  assertNoLeak(faulted.records, ['synthetic-wrapped-key-01', 'synthetic-factor-20']);
  faulted.keyCustody.unwrapFault = false;
  const cleared = await faulted.surface.recoverEscrowKey({
    ctx: makeCtx('33c'),
    authority: makeAuthority(),
    profile: profile2,
    secondFactor: { method: 'totp', proof: 'synthetic-factor-20' },
  });
  assert.equal(cleared.ok, true);
});

test('DEP-UT-34/35 coordinateKeyRotation malformed inputs and authority refusals', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('34p'));
  const authority = makeAuthority();
  const badInputs: Array<{ input: unknown; field: string; subject?: string }> = [
    {
      input: { ctx: makeCtx('34a'), authority, profile },
      field: 'tenantId',
    },
    {
      input: { ctx: makeCtx('34b'), authority, profile, tenantId: '/var/secret' },
      field: 'tenantId',
    },
    {
      input: { ctx: makeCtx('34c'), authority, profile: { __brand: 'x' }, tenantId: 't-1' },
      field: 'profile',
      subject: 't-1',
    },
    {
      input: { ctx: makeCtx('34d'), authority: {}, profile, tenantId: 't-1' },
      field: 'authority',
      subject: 't-1',
    },
    {
      input: { ctx: { surface: 'internal' }, authority, profile, tenantId: 't-1' },
      field: 'ctx',
    },
  ];
  for (const testCase of badInputs) {
    h.clearLogs();
    const result = await h.surface.coordinateKeyRotation(testCase.input as never);
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
    });
    assertRefusalLog(h.records, {
      event: 'key_rotation_rejected',
      operation: 'coordinateKeyRotation',
      refusal: 'validation_error',
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
      detail: { stage: 'shape' },
    });
    assertNoLeak(result, ['/var/secret']);
  }
  for (const role of ['editor', 'viewer'] as const) {
    h.clearLogs();
    h.identity.calls.authorizeAction.length = 0;
    const result = await h.surface.coordinateKeyRotation({
      ctx: makeCtx('35'),
      authority: makeAuthority(role),
      profile,
      tenantId: 't-1',
    });
    assertRefusal(result, {
      refusal: 'forbidden',
      field: 'authority.role',
      subject: 't-1',
    });
    assertRefusalLog(h.records, {
      event: 'key_rotation_rejected',
      operation: 'coordinateKeyRotation',
      refusal: 'forbidden',
      field: 'authority.role',
      subject: 't-1',
      detail: { stage: 'authority' },
    });
    assert.equal(h.identity.calls.authorizeAction.length, 0);
  }
  for (const refusal of ['forbidden', 'wiki_not_found'] as const) {
    const stub = new FakeIdentityPort();
    stub.authorizeHandler = () => ({ ok: false, refusal });
    const harness = makeHarness({ identity: stub });
    const p = await validatedProfile(harness.surface, makeCtx('35p'));
    harness.clearLogs();
    const result = await harness.surface.coordinateKeyRotation({
      ctx: makeCtx('35b'),
      authority: makeAuthority(),
      profile: p,
      tenantId: 't-1',
    });
    assertRefusal(result, { refusal, subject: 't-1' });
    assertRefusalLog(harness.records, {
      event: 'key_rotation_rejected',
      operation: 'coordinateKeyRotation',
      refusal,
      subject: 't-1',
      detail: { stage: 'authority' },
    });
    assert.equal(harness.keyCustody.calls.destroyWikiKey.length, 0);
  }
});

test('DEP-UT-19 concurrent verifyTenantProvisioning refuses provisioning then succeeds active', async () => {
  const identity = new FakeIdentityPort([makeTenantRecord({ state: 'provisioning' })]);
  const h = makeHarness({ identity });
  const { profile, placement } = await setupProfileAndPlacement(h);
  h.clearLogs();
  const before = await Promise.all([
    h.surface.verifyTenantProvisioning({
      ctx: makeCtx('19a'),
      authority: makeAuthority(),
      profile,
      placement,
      tenantId: 't-1',
    }),
    h.surface.verifyTenantProvisioning({
      ctx: makeCtx('19b'),
      authority: makeAuthority(),
      profile,
      placement,
      tenantId: 't-1',
    }),
  ]);
  for (const result of before) {
    assertRefusal(result, {
      refusal: 'validation_error',
      field: 'tenantState',
      subject: 't-1',
    });
  }
  assert.equal(h.identity.tenants.get('t-1')?.state, 'provisioning');
  assert.equal(h.identity.tenants.get('t-1')?.databaseId, 'opaque-db-1');
  assertRefusalLog(h.records.filter((r) => r.level === 'error').slice(0, 1), {
    event: 'tenant_provisioning_rejected',
    operation: 'verifyTenantProvisioning',
    refusal: 'validation_error',
    field: 'tenantState',
    subject: 't-1',
    detail: { stage: 'tenantState' },
  });
  const errors = h.records.filter((r) => r.level === 'error');
  assert.equal(errors.length, 2);
  identity.tenants.set('t-1', makeTenantRecord({ state: 'active' }));
  const after = await Promise.all([
    h.surface.verifyTenantProvisioning({
      ctx: makeCtx('19c'),
      authority: makeAuthority(),
      profile,
      placement,
      tenantId: 't-1',
    }),
    h.surface.verifyTenantProvisioning({
      ctx: makeCtx('19d'),
      authority: makeAuthority(),
      profile,
      placement,
      tenantId: 't-1',
    }),
  ]);
  for (const result of after) {
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.backupOnly, true);
      assert.equal(result.value.publicationEligible, false);
    }
  }
});

test('DEP-UT-54/62 tenant isolation and owner-only authority matrix', async () => {
  const h = makeHarness();
  const { profile, placement } = await setupProfileAndPlacement(h);
  const ctx = makeCtx('62');
  const owner = makeAuthority('owner');
  const refusals: Array<{
    operation: string;
    event: string;
    invoke: (authority: ResolvedAuthority) => Promise<Outcome<unknown>>;
    subject: string;
  }> = [
    {
      operation: 'verifyTenantProvisioning',
      event: 'tenant_provisioning_rejected',
      invoke: (authority) =>
        h.surface.verifyTenantProvisioning({
          ctx,
          authority,
          profile,
          placement,
          tenantId: 't-1',
        }),
      subject: 't-1',
    },
    {
      operation: 'getKeyEscrowPosture',
      event: 'key_posture_rejected',
      invoke: (authority) => h.surface.getKeyEscrowPosture({ ctx, authority, profile }),
      subject: 'w-1',
    },
    {
      operation: 'recoverEscrowKey',
      event: 'escrow_recovery_rejected',
      invoke: (authority) =>
        h.surface.recoverEscrowKey({
          ctx,
          authority,
          profile,
          secondFactor: { method: 'totp', proof: 'fx-factor-62' },
        }),
      subject: 'w-1',
    },
    {
      operation: 'coordinateKeyRotation',
      event: 'key_rotation_rejected',
      invoke: (authority) =>
        h.surface.coordinateKeyRotation({
          ctx,
          authority,
          profile,
          tenantId: 't-1',
        }),
      subject: 't-1',
    },
    {
      operation: 'getDeletionRotationPosture',
      event: 'deletion_posture_rejected',
      invoke: (authority) =>
        h.surface.getDeletionRotationPosture({
          ctx,
          authority,
          profile,
          tenantId: 't-1',
        }),
      subject: 't-1',
    },
    {
      operation: 'coordinateTenantDeletionRequest',
      event: 'deletion_request_rejected',
      invoke: (authority) =>
        h.surface.coordinateTenantDeletionRequest({
          ctx,
          authority,
          profile,
          tenantId: 't-1',
          deletionGate: validGate(),
        }),
      subject: 't-1',
    },
  ];
  for (const item of refusals) {
    for (const role of ['editor', 'viewer'] as const) {
      h.clearLogs();
      h.identity.calls.authorizeAction.length = 0;
      h.identity.calls.getTenantRecord.length = 0;
      h.identity.calls.requestTenantDeletion.length = 0;
      h.keyCustody.calls.getKeyRecord.length = 0;
      h.keyCustody.calls.releaseEscrowKey.length = 0;
      const result = await item.invoke(makeAuthority(role));
      assertRefusal(result, {
        refusal: 'forbidden',
        field: 'authority.role',
        subject: item.subject,
      });
      assertRefusalLog(h.records, {
        event: item.event,
        operation: item.operation,
        refusal: 'forbidden',
        field: 'authority.role',
        subject: item.subject,
        detail: { stage: 'authority' },
      });
      assert.equal(h.identity.calls.authorizeAction.length, 0);
      assert.equal(h.identity.calls.getTenantRecord.length, 0);
      assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
      assert.equal(h.keyCustody.calls.getKeyRecord.length, 0);
      assert.equal(h.keyCustody.calls.releaseEscrowKey.length, 0);
    }
  }
  h.clearLogs();
  for (const item of refusals) {
    const result = await item.invoke(owner);
    assert.equal(result.ok, true, item.operation);
  }
  assertNoRefusalLogs(h.records);
});

test('DEP-UT-70 accepted posture across key rotation and deletion request', async () => {
  const h = makeHarness();
  const { profile } = await setupProfileAndPlacement(h);
  const rotation = await h.surface.coordinateKeyRotation({
    ctx: makeCtx('70a'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
  });
  assert.equal(rotation.ok, true);
  if (rotation.ok) {
    assert.equal(rotation.value.retentionWindowDays, 30);
    assert.equal(rotation.value.retentionWindowConfigurable, true);
    assert.equal(rotation.value.rotationTiming, 'after_retention_window');
    assert.equal(rotation.value.keyHierarchy.escrowWrappedRelease, 'owner_second_factor');
    assert.equal(rotation.value.keyHierarchy.backupMaterialAccess, 'scoped_key_custody_capability');
  }
  const coordinated = await h.surface.coordinateTenantDeletionRequest({
    ctx: makeCtx('70b'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
    deletionGate: validGate(),
  });
  assert.equal(coordinated.ok, true);
  if (coordinated.ok) {
    assert.equal(coordinated.value.posture.retentionWindowDays, 30);
    assert.equal(coordinated.value.posture.retentionWindowConfigurable, true);
    assert.equal(coordinated.value.posture.backupGenerationSweepTiming, 'after_retention_window');
    assert.equal(coordinated.value.posture.tombstoneEvidence, 'publication_owned');
    assert.equal(coordinated.value.posture.keyHierarchy.hierarchy, 'per_wiki_repository_key_hierarchy');
  }
});



test('DEP-REV-09 key rotation returns per-call frozen rotationSequence and keyHierarchy', async () => {
  const h = makeHarness();
  const { profile } = await setupProfileAndPlacement(h);
  const first = await h.surface.coordinateKeyRotation({
    ctx: makeCtx('rev09k1'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
  });
  const second = await h.surface.coordinateKeyRotation({
    ctx: makeCtx('rev09k2'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(Object.isFrozen(first.value.rotationSequence), true);
  assert.equal(Object.isFrozen(first.value.keyHierarchy), true);
  assert.notEqual(first.value.rotationSequence, second.value.rotationSequence);
  assert.notEqual(first.value.keyHierarchy, second.value.keyHierarchy);
  assert.throws(() => {
    (first.value.rotationSequence as unknown as string[]).push('other');
  });
  assert.deepEqual(second.value.rotationSequence, [
    'hard_delete',
    'key_rotation',
    'repository_rotation',
  ]);
});
