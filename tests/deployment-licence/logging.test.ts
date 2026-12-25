import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FixtureLicenceEvidenceSource,
  LOG_DETAIL_BYTES_MAX,
  type StructuredLogInput,
} from '../../src/deployment-licence/index.ts';
import {
  assertLogRecordShape,
  assertNoLeak,
  assertNoRefusalLogs,
  assertRefusal,
  assertRefusalLog,
  makeAuthority,
  makeCtx,
  makeHarness,
  profileInput,
  validatedProfile,
} from './helpers.ts';

function validRecord(overrides: Partial<StructuredLogInput> = {}): StructuredLogInput {
  return {
    level: 'error',
    event: 'deployment_profile_rejected',
    operation: 'validateDeploymentProfile',
    refusal: 'validation_error',
    field: 'parity[0].selfInstantiated',
    subject: 'remote_search',
    detail: { stage: 'parity' },
    ...overrides,
  };
}

test('DEP-UT-50 oversize log detail refused before allowlist validation', async () => {
  for (const detail of [
    { stage: 'parity', extra: 'x'.repeat(5000) },
    { body: 'x'.repeat(5000) },
  ]) {
    const h = makeHarness();
    const result = await h.surface.redactStructuredLog({
      ctx: makeCtx('50'),
      record: validRecord({ detail }),
    });
    assertRefusal(result, {
      refusal: 'payload_too_large',
      field: 'detail',
    });
    assertRefusalLog(h.records, {
      event: 'log_record_rejected',
      operation: 'redactStructuredLog',
      refusal: 'payload_too_large',
      field: 'detail',
      detail: { stage: 'size' },
    });
    assertNoLeak(result, ['xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx']);
    assertNoLeak(h.records, ['xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx']);
  }
});

test('DEP-UT-51 log detail allowlist rejects unknown/cross-event/nested/encoded/benign-key values', async () => {
  const cases: Array<{ readonly detail: unknown; readonly canaries: readonly string[] }> = [
    { detail: { stage: 'parity', note: 'synthetic-token-17' }, canaries: ['synthetic-token-17'] },
    {
      detail: { stage: 'parity', dependencyId: 'alpha' },
      canaries: ['alpha'],
    },
    { detail: { stage: 'parity', nested: { token: 'secret-51' } }, canaries: ['secret-51'] },
    { detail: { stage: 'parity', arr: ['x'] }, canaries: [] },
    { detail: { stage: 'parity', fn: () => 1 }, canaries: [] },
    { detail: { stage: 'parity', [Symbol('s')]: 'secret-symbol' }, canaries: ['secret-symbol'] },
    { detail: { stage: '/var/secret' }, canaries: ['/var/secret'] },
    {
      detail: { stage: 'dependencies', dependencyId: '%2Fsecret' },
      canaries: ['%2Fsecret'],
    },
    {
      detail: { stage: 'dependencies', dependencyId: 'c2VjcmV0' },
      canaries: ['c2VjcmV0'],
    },
    {
      detail: { stage: 'dependencies', dependencyId: 'a..b' },
      canaries: ['a..b'],
    },
    { detail: 'not-an-object', canaries: ['not-an-object'] },
    { detail: ['parity'], canaries: [] },
  ];
  for (const testCase of cases) {
    const h = makeHarness();
    const event =
      testCase.detail !== null &&
      typeof testCase.detail === 'object' &&
      Array.isArray((testCase.detail as { stage?: unknown }).stage) === false &&
      typeof (testCase.detail as { stage?: unknown }).stage === 'string' &&
      (testCase.detail as { stage: string }).stage === 'dependencies'
        ? 'licence_lint_failed'
        : 'deployment_profile_rejected';
    const record = validRecord({
      event,
      operation: event === 'licence_lint_failed' ? 'runLicenceLint' : 'validateDeploymentProfile',
      detail: testCase.detail,
    });
    const result = await h.surface.redactStructuredLog({
      ctx: makeCtx('51'),
      record,
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: 'detail',
    });
    assertRefusalLog(h.records, {
      event: 'log_record_rejected',
      operation: 'redactStructuredLog',
      refusal: 'validation_error',
      field: 'detail',
      detail: { stage: 'detail' },
    });
    assertNoLeak(result, testCase.canaries);
    assertNoLeak(h.records, testCase.canaries);
  }
});

test('DEP-UT-52 invalid log schema fields refused with exact field names', async () => {
  const cases: Array<{
    readonly ctx?: unknown;
    readonly record: Record<string, unknown>;
    readonly field: string;
    readonly canary?: string;
  }> = [
    { record: { ...validRecord(), level: 'fatal' }, field: 'level' },
    { record: { ...validRecord(), event: 'custom_event' }, field: 'event' },
    { record: { ...validRecord(), operation: 'badOperation' }, field: 'operation' },
    { record: { ...validRecord(), refusal: 'TraceUnavailable' }, field: 'refusal' },
    {
      record: { ...validRecord(), subject: '/var/secret' },
      field: 'subject',
      canary: '/var/secret',
    },
    {
      record: { ...validRecord(), field: '/var/secret' },
      field: 'field',
      canary: '/var/secret',
    },
    {
      ctx: { requestId: 'req-52', correlationId: '', surface: 'internal' },
      record: { ...validRecord() },
      field: 'correlationId',
    },
    {
      ctx: {
        requestId: 'req-52',
        correlationId: 'c'.repeat(129),
        surface: 'internal',
      },
      record: { ...validRecord() },
      field: 'correlationId',
      canary: 'c'.repeat(129),
    },
    {
      ctx: { requestId: '', correlationId: 'corr-52', surface: 'internal' },
      record: { ...validRecord() },
      field: 'requestId',
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness();
    const result = await h.surface.redactStructuredLog({
      ctx: (testCase.ctx ?? makeCtx('52')) as never,
      record: testCase.record as never,
    });
    assertRefusal(result, {
      refusal: 'validation_error',
      field: testCase.field,
    });
    assertRefusalLog(h.records, {
      event: 'log_record_rejected',
      operation: 'redactStructuredLog',
      refusal: 'validation_error',
      field: testCase.field,
      detail: { stage: 'schema' },
    });
    if (testCase.canary !== undefined) {
      assertNoLeak(result, [testCase.canary]);
      assertNoLeak(h.records, [testCase.canary]);
    }
  }
});

test('DEP-UT-67 allowlist detail negative matrix including benign keys and oversize allowed key payloads', async () => {
  const cases: Array<{ readonly record: StructuredLogInput; readonly refusal: string; readonly stage: string }> = [
    {
      record: validRecord({ detail: { stage: 'parity', comment: '/var/secret/file' } }),
      refusal: 'validation_error',
      stage: 'detail',
    },
    {
      record: validRecord({ detail: { stage: 'parity', userValue: 'synthetic-token-67' } }),
      refusal: 'validation_error',
      stage: 'detail',
    },
    {
      record: {
        level: 'error',
        event: 'licence_lint_failed',
        operation: 'runLicenceLint',
        refusal: 'licence_boundary_violation',
        detail: {
          stage: 'dependencies',
          dependencyId: 'c2VjcmV0',
          licenceClass: 'non_open',
        },
      },
      refusal: 'validation_error',
      stage: 'detail',
    },
    {
      record: {
        level: 'info',
        event: 'licence_lint_passed',
        operation: 'runLicenceLint',
        detail: {
          stage: 'lint',
          checkedDependencies: 1,
          pad: 'x'.repeat(5000),
        },
      },
      refusal: 'payload_too_large',
      stage: 'size',
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness();
    const result = await h.surface.redactStructuredLog({
      ctx: makeCtx('67'),
      record: testCase.record,
    });
    assertRefusal(result, { refusal: testCase.refusal, field: 'detail' });
    assertRefusalLog(h.records, {
      event: 'log_record_rejected',
      operation: 'redactStructuredLog',
      refusal: testCase.refusal,
      field: 'detail',
      detail: { stage: testCase.stage },
    });
    assertNoLeak(h.records, ['synthetic-token-67', '/var/secret/file', 'xxxxxxxxxx']);
  }
});

test('DEP-UT-69 correlation/request id, detail and proof boundary controls', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('69p'));
  const authority = makeAuthority();
  const ctx128 = {
    requestId: 'r'.repeat(128),
    correlationId: 'c'.repeat(128),
    surface: 'internal' as const,
  };
  const accepted = await h.surface.redactStructuredLog({
    ctx: ctx128,
    record: validRecord(),
  });
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.equal(accepted.value.requestId.length, 128);
    assert.equal(accepted.value.correlationId.length, 128);
  }
  for (const bad of [
    { requestId: 'r'.repeat(129), correlationId: 'c'.repeat(128), surface: 'internal' },
    { requestId: 'r'.repeat(128), correlationId: 'c'.repeat(129), surface: 'internal' },
  ]) {
    h.clearLogs();
    const result = await h.surface.redactStructuredLog({
      ctx: bad as never,
      record: validRecord(),
    });
    const field = bad.requestId.length === 129 ? 'requestId' : 'correlationId';
    assertRefusal(result, { refusal: 'validation_error', field });
    assertRefusalLog(h.records, {
      event: 'log_record_rejected',
      operation: 'redactStructuredLog',
      refusal: 'validation_error',
      field,
      detail: { stage: 'schema' },
    });
  }
  const proofBoundary = 'p'.repeat(65536);
  h.clearLogs();
  const acceptedProof = await h.surface.recoverEscrowKey({
    ctx: makeCtx('69proof'),
    authority,
    profile,
    secondFactor: { method: 'totp', proof: proofBoundary },
  });
  assert.equal(acceptedProof.ok, true);
  assertNoLeak(h.records, [proofBoundary.slice(0, 32)]);
  assertNoRefusalLogs(h.records);
  h.clearLogs();
  h.keyCustody.calls.releaseEscrowKey.length = 0;
  h.keyCustody.calls.getKeyRecord.length = 0;
  const oversizeProof = await h.surface.recoverEscrowKey({
    ctx: makeCtx('69proof2'),
    authority,
    profile,
    secondFactor: { method: 'totp', proof: 'p'.repeat(65537) },
  });
  assertRefusal(oversizeProof, {
    refusal: 'payload_too_large',
    field: 'secondFactor.proof',
    subject: 'w-1',
  });
  assertRefusalLog(h.records, {
    event: 'escrow_recovery_rejected',
    operation: 'recoverEscrowKey',
    refusal: 'payload_too_large',
    field: 'secondFactor.proof',
    subject: 'w-1',
    detail: { stage: 'shape' },
  });
  assert.equal(h.keyCustody.calls.releaseEscrowKey.length, 0);
  assert.equal(h.keyCustody.calls.getKeyRecord.length, 0);
  h.clearLogs();
  const oversizeDetail = await h.surface.redactStructuredLog({
    ctx: makeCtx('69d'),
    record: validRecord({ detail: { stage: 'parity', pad: 'd'.repeat(LOG_DETAIL_BYTES_MAX + 10) } }),
  });
  assertRefusal(oversizeDetail, { refusal: 'payload_too_large', field: 'detail' });
});

test('DEP-UT-53/AV-01 redaction canaries never leak through logs or refusal outputs', async () => {
  const canaries = [
    'synthetic-token-53',
    'fx-factor-53',
    'synthetic-wrapped-key-01',
    'synthetic-secret-key',
    '%2Fvar',
    'c2VjcmV0',
    '/var/secret',
  ];
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('53p'), profileInput());
  const ctx = makeCtx('53');
  const authority = makeAuthority();

  // Profile sourceOfferRef path-like canary
  h.clearLogs();
  const profileAttempt = await h.surface.validateDeploymentProfile({
    ctx,
    profile: profileInput({ sourceOfferRef: '/var/secret/offer' }),
  });
  assertRefusal(profileAttempt, {
    refusal: 'validation_error',
    field: 'sourceOfferRef',
    subject: 'prof-self-1',
  });
  assertNoLeak(profileAttempt, canaries);
  assertNoLeak(h.records, canaries);

  // Proof canary is not echoed in refusal/success/logs
  h.clearLogs();
  const wrongProof = await h.surface.recoverEscrowKey({
    ctx,
    authority,
    profile,
    secondFactor: { method: 'totp', proof: 'wrong-factor-001' },
  });
  assertRefusal(wrongProof, {
    refusal: 'escrow_factor_required',
    field: 'secondFactor',
    subject: 'k-1',
  });
  assertNoLeak(wrongProof, canaries);
  assertNoLeak(h.records, canaries);

  h.clearLogs();
  const okRecover = await h.surface.recoverEscrowKey({
    ctx,
    authority,
    profile,
    secondFactor: { method: 'totp', proof: 'fx-factor-53' },
  });
  assert.equal(okRecover.ok, true);
  assertNoLeak(h.records, canaries);
  assertNoLeak(okRecover, ['fx-factor-53']);
  assertNoLeak(okRecover, ['synthetic-token-53']);

  // Discovery evidence ref canary
  h.clearLogs();
  const discovery = await h.surface.auditDiscoveryEvidence({
    ctx,
    profile,
    evidence: {
      wikiId: 'w-1',
      publicationState: 'published',
      advertised: false,
      publicationFlagConsulted: true,
      localOptOut: false,
      withdrawn: false,
      evidenceRef: '/var/secret/advert',
    },
  });
  assertRefusal(discovery, {
    refusal: 'validation_error',
    field: 'evidence.evidenceRef',
    subject: 'w-1',
  });
  assertNoLeak(discovery, canaries);
  assertNoLeak(h.records, canaries);

  // Log detail benign-key encoded values and oversize body
  for (const detail of [
    { stage: 'dependencies', dependencyId: 'c2VjcmV0' },
    { stage: 'parity', note: 'synthetic-token-53' },
    { body: 'x'.repeat(5000) },
  ]) {
    h.clearLogs();
    const event =
      'stage' in detail && detail.stage === 'dependencies'
        ? 'licence_lint_failed'
        : 'deployment_profile_rejected';
    const record = validRecord({
      event,
      operation: event === 'licence_lint_failed' ? 'runLicenceLint' : 'validateDeploymentProfile',
      detail,
    });
    const result = await h.surface.redactStructuredLog({ ctx, record });
    assert.equal(result.ok, false);
    assertNoLeak(result, canaries);
    assertNoLeak(h.records, canaries);
  }
});

test('DEP-UT-64 safe subject/identifier matrix omits unsafe raw values from outcomes and logs', async () => {
  const unsafeIds = [
    '/var/secret',
    '%2Fvar%2Fsecret',
    'https://host/id',
    'c2VjcmV0',
    'has space',
    'line\ncontrol',
    'a'.repeat(65),
  ];
  for (const unsafe of unsafeIds) {
    const h = makeHarness();
    const profileAttempt = await h.surface.validateDeploymentProfile({
      ctx: makeCtx('64a'),
      profile: profileInput({ profileId: unsafe }),
    });
    assertRefusal(profileAttempt, { refusal: 'validation_error', field: 'profileId' });
    assertNoLeak(profileAttempt, [unsafe]);
    assertNoLeak(h.records, [unsafe]);

    h.clearLogs();
    const redactSubject = await h.surface.redactStructuredLog({
      ctx: makeCtx('64b'),
      record: validRecord({ subject: unsafe }),
    });
    assertRefusal(redactSubject, { refusal: 'validation_error', field: 'subject' });
    assertNoLeak(redactSubject, [unsafe]);
    assertNoLeak(h.records, [unsafe]);

    h.clearLogs();
    const fieldUnsafe = unsafe === 'a'.repeat(65) ? 'a'.repeat(129) : unsafe;
    const redactField = await h.surface.redactStructuredLog({
      ctx: makeCtx('64c'),
      record: validRecord({ field: fieldUnsafe }),
    });
    assertRefusal(redactField, { refusal: 'validation_error', field: 'field' });
    assertNoLeak(redactField, [fieldUnsafe]);
    assertNoLeak(h.records, [fieldUnsafe]);
  }
});

test('allowlisted details for all closed events validate and emitted records stay bounded', async () => {
  const h = makeHarness();
  const records: StructuredLogInput[] = [
    { level: 'error', event: 'deployment_profile_rejected', operation: 'validateDeploymentProfile', refusal: 'validation_error', detail: { stage: 'shape' } },
    { level: 'info', event: 'deployment_profile_validated', operation: 'validateDeploymentProfile', detail: { stage: 'profile', parity: 'verified' } },
    { level: 'error', event: 'tenant_placement_rejected', operation: 'resolveTenantPlacement', refusal: 'validation_error', detail: { stage: 'region' } },
    { level: 'error', event: 'tenant_provisioning_rejected', operation: 'verifyTenantProvisioning', refusal: 'validation_error', detail: { stage: 'tenantState' } },
    { level: 'error', event: 'key_posture_rejected', operation: 'getKeyEscrowPosture', refusal: 'key_unavailable', detail: { stage: 'key' } },
    { level: 'error', event: 'escrow_recovery_rejected', operation: 'recoverEscrowKey', refusal: 'escrow_factor_required', detail: { stage: 'factor' } },
    { level: 'error', event: 'key_rotation_rejected', operation: 'coordinateKeyRotation', refusal: 'forbidden', detail: { stage: 'authority' } },
    { level: 'error', event: 'licence_lint_failed', operation: 'runLicenceLint', refusal: 'licence_boundary_violation', detail: { stage: 'dependencies', dependencyId: 'zeta', licenceClass: 'non_open' } },
    { level: 'info', event: 'licence_lint_passed', operation: 'runLicenceLint', detail: { stage: 'lint', checkedDependencies: 2 } },
    { level: 'error', event: 'process_seam_rejected', operation: 'auditProcessSeam', refusal: 'licence_boundary_violation', detail: { stage: 'moduleGraph' } },
    { level: 'error', event: 'deletion_posture_rejected', operation: 'getDeletionRotationPosture', refusal: 'validation_error', detail: { stage: 'authority' } },
    { level: 'error', event: 'deletion_request_rejected', operation: 'coordinateTenantDeletionRequest', refusal: 'validation_error', detail: { stage: 'publicationGate' } },
    { level: 'error', event: 'discovery_evidence_rejected', operation: 'auditDiscoveryEvidence', refusal: 'validation_error', detail: { stage: 'advertisement' } },
    { level: 'error', event: 'log_record_rejected', operation: 'redactStructuredLog', refusal: 'validation_error', detail: { stage: 'detail' } },
    { level: 'error', event: 'operator_surface_rejected', operation: 'runLicenceLint', refusal: 'forbidden', detail: { stage: 'surface' } },
  ];
  for (const record of records) {
    h.clearLogs();
    const result = await h.surface.redactStructuredLog({
      ctx: makeCtx('all-events'),
      record,
    });
    assert.equal(result.ok, true, `${record.event} should validate`);
    if (result.ok) {
      assertLogRecordShape(result.value);
      assert.equal(result.value.event, record.event);
      if (record.event === 'process_seam_rejected') {
        // optional field absent is valid
      }
    }
  }
  const optionalField = await h.surface.redactStructuredLog({
    ctx: makeCtx('all-events-opt'),
    record: {
      level: 'error',
      event: 'process_seam_rejected',
      operation: 'auditProcessSeam',
      refusal: 'licence_boundary_violation',
      detail: { stage: 'launch', field: 'linkedImport' },
    },
  });
  assert.equal(optionalField.ok, true);
});

test('redaction success emits exactly the returned record and hostile detail getters do not throw', async () => {
  const h = makeHarness();
  const ok = await h.surface.redactStructuredLog({
    ctx: makeCtx('emit'),
    record: validRecord(),
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(h.records.length, 1);
    assert.deepEqual(h.records[0], ok.value);
    assert.equal('extra' in (ok.value as object), false);
  }
  h.clearLogs();
  const hostile = {
    stage: 'parity',
    get trap(): string {
      throw new Error('boom');
    },
  };
  const result = await h.surface.redactStructuredLog({
    ctx: makeCtx('hostile'),
    record: validRecord({ detail: hostile }),
  });
  assertRefusal(result, { refusal: 'validation_error', field: 'detail' });
  assertNoLeak(h.records, ['boom']);
  assertRefusalLog(h.records, {
    event: 'log_record_rejected',
    operation: 'redactStructuredLog',
    refusal: 'validation_error',
    field: 'detail',
    detail: { stage: 'detail' },
  });
});


test('DEP-REV-12 optional detail is allowed when absent and schema-validated when present', async () => {
  const h = makeHarness();
  const absent = await h.surface.redactStructuredLog({
    ctx: makeCtx('rev12'),
    record: {
      level: 'info',
      event: 'deployment_profile_validated',
      operation: 'validateDeploymentProfile',
    },
  });
  assert.equal(absent.ok, true);
  if (!absent.ok) return;
  assert.equal(Object.hasOwn(absent.value, 'detail'), false);
  assert.equal(h.records.length, 1);
  assert.equal(Object.hasOwn(h.records[0] as object, 'detail'), false);
  assertLogRecordShape(h.records[0]!);

  h.clearLogs();
  const present = await h.surface.redactStructuredLog({
    ctx: makeCtx('rev12b'),
    record: {
      level: 'info',
      event: 'deployment_profile_validated',
      operation: 'validateDeploymentProfile',
      detail: { stage: 'profile', parity: 'verified' },
    },
  });
  assert.equal(present.ok, true);
  if (present.ok) assert.deepEqual(present.value.detail, { stage: 'profile', parity: 'verified' });

  h.clearLogs();
  const invalid = await h.surface.redactStructuredLog({
    ctx: makeCtx('rev12c'),
    record: {
      level: 'info',
      event: 'deployment_profile_validated',
      operation: 'validateDeploymentProfile',
      detail: { stage: 'profile' },
    },
  });
  assertRefusal(invalid, { refusal: 'validation_error', field: 'detail' });
  assertRefusalLog(h.records, {
    event: 'log_record_rejected',
    operation: 'redactStructuredLog',
    refusal: 'validation_error',
    field: 'detail',
    detail: { stage: 'detail' },
  });
});
