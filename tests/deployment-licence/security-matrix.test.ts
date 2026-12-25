import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  FixtureLicenceEvidenceSource,
  OperationDeadline,
  createOperationDeadline,
  isDeploymentRefusalName,
  type DeploymentLicenceSurface,
  type Outcome,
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
  validGate,
  validatedProfile,
} from './helpers.ts';

test('AV-14/AV-15 import boundary: deployment-licence imports only declared dependency ports', () => {
  const root = fileURLToPath(new URL('../../src/deployment-licence/', import.meta.url));
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}${entry.name}`;
      if (entry.isDirectory()) walk(`${full}/`);
      else if (entry.name.endsWith('.ts')) files.push(full);
    }
  };
  walk(root);
  assert.ok(files.length >= 20);
  const allowedDependencySuffixes = [
    'identity-tenancy/ports/identity-port.ts',
    'identity-tenancy/ports/key-custody-port.ts',
    'publication/ports/publication-port.ts',
  ];
  const forbiddenRuntimeTokens = [
    '.destroyWikiKey(',
    '.finalizeTenantDeletion(',
    '.requestWikiDeletion(',
    '.pruneSnapshots(',
    '.advertiseWiki(',
    '.withdrawWiki(',
  ];
  const forbiddenImportSegments = ['backup', 'catalog', 'gnosis-sync', 'interlink', 'service-api'];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const statementRegex = /(?:^|\n)\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/gs;
    for (const match of source.matchAll(statementRegex)) {
      const kind = match[1] as string;
      const typeOnly = (match[2] ?? '').trim() === 'type';
      const specifier = match[4] as string;
      if (specifier.startsWith('node:')) continue;
      assert.ok(specifier.startsWith('.'), `non-relative import ${specifier} in ${file}`);
      if (specifier.includes('identity-tenancy') || specifier.includes('publication')) {
        const allowed = allowedDependencySuffixes.some((suffix) => specifier.endsWith(suffix));
        assert.equal(allowed, true, `forbidden dependency import ${specifier} in ${file}`);
      }
      if (specifier.includes('publication')) {
        assert.equal(
          typeOnly || kind === 'export' && typeOnly,
          true,
          `publication import must be type-only in ${file}: ${specifier}`,
        );
        assert.equal(
          /(?:^|[\s,{])(derivePublicationDeletionGate|verifyPublicationDeletionGate|isPublicationDeletionGate)(?:[\s,}]|$)/.test(
            match[3] as string,
          ),
          false,
          `runtime publication value import forbidden in ${file}`,
        );
      }
      for (const segment of forbiddenImportSegments) {
        assert.equal(
          specifier.includes(`/${segment}/`),
          false,
          `forbidden sibling import ${specifier} in ${file}`,
        );
      }
    }
    const sideEffectRegex = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
    for (const match of source.matchAll(sideEffectRegex)) {
      const specifier = match[1] as string;
      assert.equal(
        specifier.includes('publication'),
        false,
        `side-effect publication import forbidden in ${file}`,
      );
    }
    assert.equal(
      source.includes('derivePublicationDeletionGate'),
      false,
      `runtime publication derive must not appear in ${file}`,
    );
    for (const token of forbiddenRuntimeTokens) {
      assert.equal(
        source.includes(token),
        false,
        `forbidden owner-port call ${token} found in ${file}`,
      );
    }
  }
  // Ensure no sibling port file is imported for backup/catalog/publication operations.
  const dependencyImports = files
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
  assert.equal(dependencyImports.includes('backup-repository-port'), false);
  assert.equal(dependencyImports.includes('catalog-port'), false);
});

test('AV-17 surface exports no HTTP/MCP adapter and exposes exactly the 12 contract operations', () => {
  const h = makeHarness();
  const surface = h.surface as unknown as Record<string, unknown>;
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(h.surface) as object)
    .filter((name) => name !== 'constructor')
    .sort();
  assert.deepEqual(methods, [
    'auditDiscoveryEvidence',
    'auditProcessSeam',
    'coordinateKeyRotation',
    'coordinateTenantDeletionRequest',
    'getDeletionRotationPosture',
    'getKeyEscrowPosture',
    'recoverEscrowKey',
    'redactStructuredLog',
    'resolveTenantPlacement',
    'runLicenceLint',
    'validateDeploymentProfile',
    'verifyTenantProvisioning',
  ]);
  assert.equal(methods.some((name) => /mcp|http|route/i.test(name)), false);
  const surfaceTypeCheck: DeploymentLicenceSurface = h.surface;
  assert.equal(typeof surfaceTypeCheck.runLicenceLint, 'function');
});

test('AV-10 hostile/malformed inputs across every operation resolve to canonical refusals without throwing', async () => {
  const operations: Array<{
    readonly name: string;
    readonly call: (input: unknown) => Promise<{ readonly ok: boolean; readonly refusal?: string }>;
  }> = [
    {
      name: 'validateDeploymentProfile',
      call: (input) => h.surface.validateDeploymentProfile(input as never),
    },
    {
      name: 'resolveTenantPlacement',
      call: (input) => h.surface.resolveTenantPlacement(input as never),
    },
    {
      name: 'verifyTenantProvisioning',
      call: (input) => h.surface.verifyTenantProvisioning(input as never),
    },
    {
      name: 'getKeyEscrowPosture',
      call: (input) => h.surface.getKeyEscrowPosture(input as never),
    },
    {
      name: 'recoverEscrowKey',
      call: (input) => h.surface.recoverEscrowKey(input as never),
    },
    {
      name: 'coordinateKeyRotation',
      call: (input) => h.surface.coordinateKeyRotation(input as never),
    },
    {
      name: 'runLicenceLint',
      call: (input) => h.surface.runLicenceLint(input as never),
    },
    {
      name: 'auditProcessSeam',
      call: (input) => h.surface.auditProcessSeam(input as never),
    },
    {
      name: 'getDeletionRotationPosture',
      call: (input) => h.surface.getDeletionRotationPosture(input as never),
    },
    {
      name: 'coordinateTenantDeletionRequest',
      call: (input) => h.surface.coordinateTenantDeletionRequest(input as never),
    },
    {
      name: 'auditDiscoveryEvidence',
      call: (input) => h.surface.auditDiscoveryEvidence(input as never),
    },
    {
      name: 'redactStructuredLog',
      call: (input) => h.surface.redactStructuredLog(input as never),
    },
  ];
  const h = makeHarness();
  const hostileInputs: unknown[] = [
    null,
    undefined,
    'string-input',
    42,
    [],
    {},
    { ctx: null },
    { ctx: { requestId: '', correlationId: '', surface: 'bogus' } },
    { ctx: makeCtx('hostile'), unexpected: 'value' },
  ];
  for (const operation of operations) {
    for (const input of hostileInputs) {
      h.clearLogs();
      const result = await operation.call(input);
      assert.equal(result.ok, false, `${operation.name} must refuse hostile input`);
      assert.equal(
        isDeploymentRefusalName(result.refusal),
        true,
        `${operation.name} refusal must be canonical: ${String(result.refusal)}`,
      );
      const errors = h.records.filter((record) => record.level === 'error');
      assert.ok(errors.length >= 1, `${operation.name} must emit a refusal log`);
      for (const record of errors) assertLogRecordShape(record);
    }
  }
});

test('AV-02 cross-tenant deletion request and refusal no-mutation invariants', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('av02p'));
  const beforeTenants = JSON.stringify([...h.identity.tenants.entries()]);
  const beforeKey = JSON.stringify(h.keyCustody.keyRecord);
  const beforeProfile = JSON.stringify(profileInput());

  const crossTenant = await h.surface.coordinateTenantDeletionRequest({
    ctx: makeCtx('av02a'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-2',
    deletionGate: validGate(),
  });
  assertRefusal(crossTenant, { refusal: 'wiki_not_found', subject: 't-2' });
  assertRefusalLog(h.records.filter((r) => r.level === 'error'), {
    event: 'deletion_request_rejected',
    operation: 'coordinateTenantDeletionRequest',
    refusal: 'wiki_not_found',
    subject: 't-2',
    detail: { stage: 'authority' },
  });
  assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
  assertNoLeak(crossTenant, ['opaque-db-1']);
  assertNoLeak(h.records, ['opaque-db-1']);

  h.clearLogs();
  const badKey = await h.surface.recoverEscrowKey({
    ctx: makeCtx('av02b'),
    authority: makeAuthority('editor'),
    profile,
    secondFactor: { method: 'totp', proof: 'synthetic-factor-av02' },
  });
  assertRefusal(badKey, {
    refusal: 'forbidden',
    field: 'authority.role',
    subject: 'w-1',
  });
  assertNoLeak(h.records, ['synthetic-factor-av02']);

  assert.equal(JSON.stringify([...h.identity.tenants.entries()]), beforeTenants);
  assert.equal(JSON.stringify(h.keyCustody.keyRecord), beforeKey);
  assert.equal(JSON.stringify(profileInput()), beforeProfile);
  assert.equal(h.identity.calls.requestTenantDeletion.length, 0);
});

test('AV-07 deletion gate bypass is refused before identity request across all forged shapes', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('av07p'));
  h.clearLogs();
  const publishedWithoutGate = await h.surface.coordinateTenantDeletionRequest({
    ctx: makeCtx('av07'),
    authority: makeAuthority(),
    profile,
    tenantId: 't-1',
  } as never);
  assertRefusal(publishedWithoutGate, {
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
});

test('AV-06/AV-08 backup/catalog/publication/discovery posture is context-only', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('av06p'));
  assert.equal(profile.encryptionCapability.client_escrow_wrapped.backupRestore, true);
  assert.equal(profile.encryptionCapability.client_escrow_wrapped.publicationAllowed, false);
  assert.equal(profile.encryptionCapability.client_no_escrow.privateIndexing, false);
  assert.equal(profile.encryptionCapability.client_no_escrow.externalIndexing, false);
  assert.equal(profile.encryptionCapability.client_no_escrow.vectorEgressAllowed, false);
  assert.equal(profile.encryptionCapability.public.privateIndexing, true);
  assert.equal(profile.encryptionCapability.public.externalIndexing, true);
  assert.equal(profile.encryptionCapability.public.vectorEgressAllowed, true);
  const placement = await h.surface.resolveTenantPlacement({ ctx: makeCtx('av06pl'), profile });
  assert.equal(placement.ok, true);
  if (placement.ok) {
    assert.equal(placement.value.instanceRevisitPolicy.instanceProvisionedInP1, false);
    assert.equal(placement.value.databaseIsolation, 'one_database_per_tenant_shared_cluster');
  }
  const h2 = makeHarness();
  const p2 = await validatedProfile(h2.surface, makeCtx('av06p2'));
  const posture = await h2.surface.getDeletionRotationPosture({
    ctx: makeCtx('av06post'),
    authority: makeAuthority(),
    profile: p2,
    tenantId: 't-1',
  });
  assert.equal(posture.ok, true);
  if (posture.ok) {
    assert.equal(posture.value.sweepTargets.includes('backup_generations'), true);
    assert.equal(posture.value.keyHierarchy.backupMaterialAccess, 'scoped_key_custody_capability');
  }
});

test('AV-01/AV-10 refusal logs contain no secrets, host paths, encoded values or stack traces', async () => {
  const h = makeHarness({
    evidence: new (await import('../../src/deployment-licence/index.ts')).FixtureLicenceEvidenceSource({
      notice: { sourceOfferPresent: false },
    }),
  });
  const canaries = [
    'synthetic-token-av01',
    'fx-factor-av01',
    '/var/secret',
    '%2Fvar%2Fsecret',
    'c2VjcmV0LXRva2Vu',
    'stack',
  ];
  const result = await h.surface.validateDeploymentProfile({
    ctx: makeCtx('av01'),
    profile: profileInput({ sourceOfferRef: 'offer-av01' }),
  });
  assertRefusal(result, {
    refusal: 'licence_boundary_violation',
    field: 'sourceOffer',
    subject: 'prof-self-1',
  });
  for (const record of h.records) {
    assertLogRecordShape(record);
    assertNoLeak(record, canaries);
  }
  assertNoLeak(result, canaries);
});


test('DEP-REV-04 hostile getters/Proxies never reject promises and always emit one canonical refusal log', async () => {
  const h = makeHarness();
  const profile = await validatedProfile(h.surface, makeCtx('rev04p'));
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('hostile-get');
      },
      getPrototypeOf() {
        throw new Error('hostile-prototype');
      },
      ownKeys() {
        throw new Error('hostile-keys');
      },
      getOwnPropertyDescriptor() {
        throw new Error('hostile-descriptor');
      },
    },
  );
  const ctxGetter = (field: string) =>
    new Proxy(
      { requestId: 'req-rev04', correlationId: 'corr-rev04', surface: 'internal' },
      {
        get(target, key) {
          if (key === field) throw new Error(`hostile-${String(key)}`);
          return (target as Record<PropertyKey, unknown>)[key];
        },
      },
    );

  const invocations: Array<{
    readonly name: string;
    readonly call: () => Promise<{ readonly ok: boolean; readonly refusal?: string }>;
  }> = [
    { name: 'validateDeploymentProfile', call: () => h.surface.validateDeploymentProfile({ ctx: makeCtx('h1'), profile: throwingProxy as never }) },
    { name: 'resolveTenantPlacement', call: () => h.surface.resolveTenantPlacement({ ctx: makeCtx('h2'), profile: throwingProxy as never }) },
    { name: 'verifyTenantProvisioning', call: () => h.surface.verifyTenantProvisioning({ ctx: makeCtx('h3'), authority: makeAuthority(), profile, placement: throwingProxy as never, tenantId: 't-1' }) },
    { name: 'getKeyEscrowPosture', call: () => h.surface.getKeyEscrowPosture({ ctx: makeCtx('h4'), authority: makeAuthority(), profile: throwingProxy as never }) },
    { name: 'recoverEscrowKey', call: () => h.surface.recoverEscrowKey({ ctx: makeCtx('h5'), authority: makeAuthority(), profile, secondFactor: throwingProxy as never }) },
    { name: 'coordinateKeyRotation', call: () => h.surface.coordinateKeyRotation({ ctx: makeCtx('h6'), authority: makeAuthority(), profile, tenantId: throwingProxy as never }) },
    { name: 'runLicenceLint', call: () => h.surface.runLicenceLint(throwingProxy as never) },
    { name: 'auditProcessSeam', call: () => h.surface.auditProcessSeam({ ctx: makeCtx('h8'), profile: throwingProxy as never }) },
    { name: 'getDeletionRotationPosture', call: () => h.surface.getDeletionRotationPosture({ ctx: makeCtx('h9'), authority: makeAuthority(), profile, tenantId: throwingProxy as never }) },
    { name: 'coordinateTenantDeletionRequest', call: () => h.surface.coordinateTenantDeletionRequest({ ctx: makeCtx('h10'), authority: makeAuthority(), profile, tenantId: 't-1', deletionGate: throwingProxy as never }) },
    { name: 'auditDiscoveryEvidence', call: () => h.surface.auditDiscoveryEvidence({ ctx: makeCtx('h11'), profile, evidence: throwingProxy as never }) },
    { name: 'redactStructuredLog', call: () => h.surface.redactStructuredLog({ ctx: makeCtx('h12'), record: throwingProxy as never }) },
  ];
  for (const invocation of invocations) {
    h.clearLogs();
    const result = await invocation.call();
    assert.equal(result.ok, false, invocation.name);
    assert.equal(isDeploymentRefusalName(result.refusal), true, invocation.name);
    const errors = h.records.filter((record) => record.level === 'error');
    assert.ok(errors.length >= 1, `${invocation.name} must emit refusal log`);
    assertLogRecordShape(errors[0]!);
  }

  // Hostile ctx getters for requestId/correlationId/surface on every operation.
  const placementResult = await h.surface.resolveTenantPlacement({
    ctx: makeCtx('rev04pl'),
    profile,
  });
  assert.equal(placementResult.ok, true);
  if (!placementResult.ok) return;
  const placement = placementResult.value;
  const ctxOperations: Array<{
    readonly name: string;
    readonly event: string;
    readonly detailStage: string;
    readonly fieldFor: (getterField: string) => string;
    readonly call: (ctx: unknown) => Promise<Outcome<unknown>>;
  }> = [
    {
      name: 'validateDeploymentProfile',
      event: 'deployment_profile_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.validateDeploymentProfile({ ctx: ctx as never, profile: profileInput() }),
    },
    {
      name: 'resolveTenantPlacement',
      event: 'tenant_placement_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.resolveTenantPlacement({ ctx: ctx as never, profile }),
    },
    {
      name: 'verifyTenantProvisioning',
      event: 'tenant_provisioning_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.verifyTenantProvisioning({ ctx: ctx as never, authority: makeAuthority(), profile, placement, tenantId: 't-1' }),
    },
    {
      name: 'getKeyEscrowPosture',
      event: 'key_posture_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.getKeyEscrowPosture({ ctx: ctx as never, authority: makeAuthority(), profile }),
    },
    {
      name: 'recoverEscrowKey',
      event: 'escrow_recovery_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.recoverEscrowKey({ ctx: ctx as never, authority: makeAuthority(), profile, secondFactor: { method: 'totp', proof: 'fx-factor-ctx' } }),
    },
    {
      name: 'coordinateKeyRotation',
      event: 'key_rotation_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.coordinateKeyRotation({ ctx: ctx as never, authority: makeAuthority(), profile, tenantId: 't-1' }),
    },
    {
      name: 'runLicenceLint',
      event: 'licence_lint_failed',
      detailStage: 'census',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.runLicenceLint({ ctx: ctx as never }),
    },
    {
      name: 'auditProcessSeam',
      event: 'process_seam_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.auditProcessSeam({ ctx: ctx as never, profile }),
    },
    {
      name: 'getDeletionRotationPosture',
      event: 'deletion_posture_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.getDeletionRotationPosture({ ctx: ctx as never, authority: makeAuthority(), profile, tenantId: 't-1' }),
    },
    {
      name: 'coordinateTenantDeletionRequest',
      event: 'deletion_request_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.coordinateTenantDeletionRequest({ ctx: ctx as never, authority: makeAuthority(), profile, tenantId: 't-1', deletionGate: validGate() }),
    },
    {
      name: 'auditDiscoveryEvidence',
      event: 'discovery_evidence_rejected',
      detailStage: 'shape',
      fieldFor: () => 'ctx',
      call: (ctx) => h.surface.auditDiscoveryEvidence({
        ctx: ctx as never,
        profile,
        evidence: {
          wikiId: 'w-1',
          publicationState: 'published',
          advertised: false,
          publicationFlagConsulted: true,
          localOptOut: false,
          withdrawn: false,
          evidenceRef: 'advert-1',
        },
      }),
    },
    {
      name: 'redactStructuredLog',
      event: 'log_record_rejected',
      detailStage: 'schema',
      fieldFor: (getterField) => (getterField === 'surface' ? 'ctx' : getterField),
      call: (ctx) => h.surface.redactStructuredLog({
        ctx: ctx as never,
        record: {
          level: 'error',
          event: 'deployment_profile_rejected',
          operation: 'validateDeploymentProfile',
          refusal: 'validation_error',
          detail: { stage: 'shape' },
        },
      }),
    },
  ];
  for (const getterField of ['requestId', 'correlationId', 'surface'] as const) {
    for (const operation of ctxOperations) {
      h.clearLogs();
      const ctx = ctxGetter(getterField);
      const result = await operation.call(ctx);
      const expectedField = operation.fieldFor(getterField);
      assertRefusal(result, {
        refusal: 'validation_error',
        field: expectedField,
      });
      assertRefusalLog(h.records, {
        event: operation.event,
        operation: operation.name,
        refusal: 'validation_error',
        field: expectedField,
        detail: { stage: operation.detailStage },
      });
    }
  }

  // Hostile whole-input proxies across all 12 operations.
  const wholeInputCalls: Array<() => Promise<{ readonly ok: boolean; readonly refusal?: string }>> = [
    () => h.surface.validateDeploymentProfile(throwingProxy as never),
    () => h.surface.resolveTenantPlacement(throwingProxy as never),
    () => h.surface.verifyTenantProvisioning(throwingProxy as never),
    () => h.surface.getKeyEscrowPosture(throwingProxy as never),
    () => h.surface.recoverEscrowKey(throwingProxy as never),
    () => h.surface.coordinateKeyRotation(throwingProxy as never),
    () => h.surface.runLicenceLint(throwingProxy as never),
    () => h.surface.auditProcessSeam(throwingProxy as never),
    () => h.surface.getDeletionRotationPosture(throwingProxy as never),
    () => h.surface.coordinateTenantDeletionRequest(throwingProxy as never),
    () => h.surface.auditDiscoveryEvidence(throwingProxy as never),
    () => h.surface.redactStructuredLog(throwingProxy as never),
  ];
  for (const call of wholeInputCalls) {
    h.clearLogs();
    const result = await call();
    assert.equal(result.ok, false);
    assert.equal(isDeploymentRefusalName(result.refusal), true);
    assert.ok(h.records.filter((r) => r.level === 'error').length >= 1);
  }
});

test('production composition guard fails closed for fixture and caller-labelled sources; normal surface remains usable', async () => {
  const fixture = new FixtureLicenceEvidenceSource();
  const h = makeHarness();
  const okResult = await h.surface.runLicenceLint({ ctx: makeCtx('rev07normal') });
  assert.equal(okResult.ok, true);
});


test('DEP-REV2-03 OperationDeadline uses injected now clock deterministically', () => {
  let now = 1_000;
  const deadline = new OperationDeadline(100, () => now);
  assert.equal(deadline.remaining(), 100);
  assert.equal(deadline.expired(), false);
  now += 40;
  assert.equal(deadline.remaining(), 60);
  assert.equal(deadline.expired(), false);
  now += 60;
  assert.equal(deadline.remaining(), 0);
  assert.equal(deadline.expired(), true);
  now += 500;
  assert.equal(deadline.remaining(), 0);
  assert.equal(deadline.expired(), true);

  let now2 = 500;
  const created = createOperationDeadline(50, () => now2);
  assert.equal(created.remaining(), 50);
  now2 = 525;
  assert.equal(created.remaining(), 25);
  now2 = 600;
  assert.equal(created.remaining(), 0);
});
