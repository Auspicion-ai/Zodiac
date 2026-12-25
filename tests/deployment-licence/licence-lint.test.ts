import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FixtureLicenceEvidenceSource,
  InjectedLicenceEvidenceSource,
  LicenceBuildGate,
  LicenceLint,
  assertProductionEvidenceSource,
  createProductionDeploymentLicenceSurface,
  type LicenceEvidenceSource,
  type LicenceLintReport,
  type Outcome,
} from '../../src/deployment-licence/index.ts';
import {
  assertNoLeak,
  assertNoRefusalLogs,
  assertRefusal,
  assertRefusalLog,
  makeCtx,
  makeHarness,
  profileInput,
  validatedProfile,
} from './helpers.ts';

function manifest(
  dependencyId: string,
  version: string,
  licenceId: string,
  licenceClass: 'open' | 'non_open' = 'open',
  manifestId = `manifest-${dependencyId}`,
) {
  return { dependencyId, version, licenceId, licenceClass, manifestId };
}

test('DEP-UT-36 non-open dependency in actual manifests fails lint deterministically and blocks build', async () => {
  const manifests = [
    manifest('alpha', '1.0.0', 'Apache-2.0'),
    manifest('zeta', '9.9.9', 'Proprietary-1.0', 'non_open'),
  ];
  for (const ordered of [manifests, [...manifests].reverse()]) {
    const evidence = new FixtureLicenceEvidenceSource({ manifests: ordered });
    const h = makeHarness({ evidence });
    const result = await h.surface.runLicenceLint({ ctx: makeCtx('36') });
    assertRefusal(result, {
      refusal: 'licence_boundary_violation',
      field: 'dependencies[1].licenceClass',
      subject: 'zeta',
    });
    assertRefusalLog(h.records, {
      event: 'licence_lint_failed',
      operation: 'runLicenceLint',
      refusal: 'licence_boundary_violation',
      field: 'dependencies[1].licenceClass',
      subject: 'zeta',
      detail: { stage: 'dependencies', dependencyId: 'zeta', licenceClass: 'non_open' },
    });
    assertNoLeak(h.records, ['manifest-zeta', 'Proprietary-1.0']);
    const gate = new LicenceBuildGate(new LicenceLint({ evidence }));
    const gateResult = await gate.run({ ctx: makeCtx('36g') });
    assert.equal(gateResult.exitCode, 2);
    assert.equal(gateResult.refusal, 'licence_boundary_violation');
  }
});

test('DEP-UT-37 missing notice/source offer and wrong evidence licence fail lint', async () => {
  const cases: Array<{
    readonly evidence: FixtureLicenceEvidenceSource;
    readonly field: string;
    readonly stage: 'notice' | 'sourceOffer' | 'productLicence';
  }> = [
    {
      evidence: new FixtureLicenceEvidenceSource({ notice: { noticePresent: false } }),
      field: 'notice',
      stage: 'notice',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ notice: { sourceOfferPresent: false } }),
      field: 'sourceOffer',
      stage: 'sourceOffer',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ notice: { licence: 'MIT' } }),
      field: 'licence',
      stage: 'productLicence',
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness({ evidence: testCase.evidence });
    const result = await h.surface.runLicenceLint({ ctx: makeCtx('37') });
    assertRefusal(result, {
      refusal: 'licence_boundary_violation',
      field: testCase.field,
    });
    assertRefusalLog(h.records, {
      event: 'licence_lint_failed',
      operation: 'runLicenceLint',
      refusal: 'licence_boundary_violation',
      field: testCase.field,
      detail: { stage: testCase.stage },
    });
  }
});

test('DEP-UT-38 engine linked import and process seam violations fail lint', async () => {
  const cases: Array<{
    readonly evidence: FixtureLicenceEvidenceSource;
    readonly field: string;
    readonly canary?: string;
  }> = [
    {
      evidence: new FixtureLicenceEvidenceSource({ moduleGraph: { linkedImport: true } }),
      field: 'engine.linkedImport',
      canary: 'gnosis-core',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({
        moduleGraph: { linkedImport: false, importedModuleIds: ['gnosis-core'] },
      }),
      field: 'engine.importedModuleIds',
      canary: 'gnosis-core',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ processLaunch: { separateProcess: false } }),
      field: 'engine.separateProcess',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ processLaunch: { unmodified: false } }),
      field: 'engine.unmodified',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ processLaunch: { wireContractOnly: false } }),
      field: 'engine.wireContractOnly',
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness({ evidence: testCase.evidence });
    const result = await h.surface.runLicenceLint({ ctx: makeCtx('38') });
    assertRefusal(result, {
      refusal: 'licence_boundary_violation',
      field: testCase.field,
      subject: 'gnosis',
    });
    assertRefusalLog(h.records, {
      event: 'licence_lint_failed',
      operation: 'runLicenceLint',
      refusal: 'licence_boundary_violation',
      field: testCase.field,
      subject: 'gnosis',
      detail: { stage: 'engine' },
    });
    if (testCase.canary !== undefined) {
      assertNoLeak(h.records, [testCase.canary]);
    }
  }
});

test('DEP-39 malformed and oversize licence evidence is refused without leaking raw values', async () => {
  const cases: Array<{
    readonly evidence: FixtureLicenceEvidenceSource;
    readonly refusal: 'validation_error' | 'payload_too_large';
    readonly field: string;
    readonly subject?: string;
    readonly canary?: string;
  }> = [
    {
      evidence: new FixtureLicenceEvidenceSource({
        manifests: [manifest('/var/secret/lib', '1.0.0', 'MIT')],
      }),
      refusal: 'validation_error',
      field: 'dependencies[0].dependencyId',
      canary: '/var/secret/lib',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({
        manifests: [
          manifest('alpha', '1.0.0', 'MIT'),
          manifest('alpha', '1.0.0', 'MIT'),
        ],
      }),
      refusal: 'validation_error',
      field: 'dependencies[1]',
      subject: 'alpha',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({
        manifests: [manifest('alpha', '', 'MIT')],
      }),
      refusal: 'validation_error',
      field: 'dependencies[0].version',
      subject: 'alpha',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({
        manifests: [manifest('alpha', '1.0.0', '')],
      }),
      refusal: 'validation_error',
      field: 'dependencies[0].licenceId',
      subject: 'alpha',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({
        manifests: [manifest('alpha', '1.0.0', 'MIT', 'unknown' as never)],
      }),
      refusal: 'validation_error',
      field: 'dependencies[0].licenceClass',
      subject: 'alpha',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({
        moduleGraph: { importedModuleIds: ['/var/secret/module'] },
      }),
      refusal: 'validation_error',
      field: 'evidence.importedModuleIds[0]',
      canary: '/var/secret/module',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({
        manifestsOutcome: {
          ok: false,
          refusal: 'payload_too_large',
          field: 'evidence',
        },
      }),
      refusal: 'payload_too_large',
      field: 'evidence',
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness({ evidence: testCase.evidence });
    const result = await h.surface.runLicenceLint({ ctx: makeCtx('39') });
    assertRefusal(result, {
      refusal: testCase.refusal,
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
    });
    assertRefusalLog(h.records, {
      event: 'licence_lint_failed',
      operation: 'runLicenceLint',
      refusal: testCase.refusal,
      field: testCase.field,
      ...(testCase.subject !== undefined ? { subject: testCase.subject } : {}),
      detail: { stage: 'census' },
    });
    if (testCase.canary !== undefined) {
      assertNoLeak(h.records, [testCase.canary]);
    }
  }
});

test('DEP-UT-40 fault.deployment.licence_lint fails closed and blocks build', async () => {
  const evidence = new FixtureLicenceEvidenceSource({
    faults: ['fault.deployment.licence_lint'],
  });
  const h = makeHarness({ evidence });
  const result = await h.surface.runLicenceLint({ ctx: makeCtx('40') });
  assertRefusal(result, { refusal: 'internal_error' });
  assertRefusalLog(h.records, {
    event: 'licence_lint_failed',
    operation: 'runLicenceLint',
    refusal: 'internal_error',
    detail: { stage: 'lint' },
  });
  const gate = new LicenceBuildGate(new LicenceLint({ evidence }));
  const gateResult = await gate.run({ ctx: makeCtx('40g') });
  assert.equal(gateResult.exitCode, 2);
  assert.equal(gateResult.refusal, 'internal_error');
  assert.equal(gateResult.report, undefined);

  const h2 = makeHarness({ faults: ['fault.deployment.licence_lint'] });
  const result2 = await h2.surface.runLicenceLint({ ctx: makeCtx('40b') });
  assertRefusal(result2, { refusal: 'internal_error' });
});

test('DEP-UT-41 auditProcessSeam refuses independent linked/imported/non-separate/modified/mismatch postures', async () => {
  const baseHarness = makeHarness();
  const profile = await validatedProfile(baseHarness.surface, makeCtx('41p'));
  const cases: Array<{
    readonly evidence: FixtureLicenceEvidenceSource;
    readonly field: string;
    readonly stage: 'moduleGraph' | 'processInspection' | 'launch';
  }> = [
    {
      evidence: new FixtureLicenceEvidenceSource({ moduleGraph: { linkedImport: true } }),
      field: 'launch.linkedImport',
      stage: 'moduleGraph',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({
        moduleGraph: { linkedImport: false, importedModuleIds: ['gnosis-core'] },
      }),
      field: 'launch.importedModuleIds',
      stage: 'moduleGraph',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ processLaunch: { separateProcess: false } }),
      field: 'launch.separateProcess',
      stage: 'processInspection',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ processLaunch: { unmodified: false } }),
      field: 'launch.unmodified',
      stage: 'processInspection',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ processLaunch: { wireContractOnly: false } }),
      field: 'launch.wireContractOnly',
      stage: 'processInspection',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ processLaunch: { linkedImport: true } }),
      field: 'launch.linkedImport',
      stage: 'processInspection',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({
        processLaunch: { linkedImport: false, importedModuleIds: ['gnosis-core'] },
      }),
      field: 'launch.importedModuleIds',
      stage: 'processInspection',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ moduleGraph: { enginePackage: 'other' } }),
      field: 'launch.engine',
      stage: 'moduleGraph',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ processLaunch: { engine: 'other' } }),
      field: 'launch.engine',
      stage: 'processInspection',
    },
    {
      evidence: new FixtureLicenceEvidenceSource({ moduleGraph: { graphDigest: 'g-other' } }),
      field: 'launch',
      stage: 'launch',
    },
  ];
  for (const testCase of cases) {
    const h = makeHarness({ evidence: testCase.evidence });
    const result = await h.surface.auditProcessSeam({ ctx: makeCtx('41'), profile });
    assertRefusal(result, {
      refusal: 'licence_boundary_violation',
      field: testCase.field,
      subject: 'gnosis',
    });
    assertRefusalLog(h.records, {
      event: 'process_seam_rejected',
      operation: 'auditProcessSeam',
      refusal: 'licence_boundary_violation',
      field: testCase.field,
      subject: 'gnosis',
      detail: { stage: testCase.stage },
    });
  }
  const control = makeHarness();
  const passed = await control.surface.auditProcessSeam({ ctx: makeCtx('41c'), profile });
  assert.equal(passed.ok, true);
  assertNoRefusalLogs(control.records);
});

test('DEP-UT-42 auditProcessSeam malformed profile, ctx, evidence and extra launch input', async () => {
  const baseHarness = makeHarness();
  const profile = await validatedProfile(baseHarness.surface, makeCtx('42p'));
  const cases: Array<{
    readonly input: unknown;
    readonly field: string;
  }> = [
    {
      input: { ctx: makeCtx('42a'), profile: { __brand: 'ValidatedDeploymentProfile' } },
      field: 'profile',
    },
    {
      input: { ctx: { surface: 'internal' }, profile },
      field: 'ctx',
    },
    {
      input: { ctx: makeCtx('42c'), profile },
      field: 'evidence',
    },
    {
      input: { ctx: makeCtx('42d'), profile, launch: 'caller-claim' },
      field: 'launch',
    },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const evidence =
      i === 2
        ? new FixtureLicenceEvidenceSource({
            moduleGraphOutcome: {
              ok: true,
              value: { __brand: 'ModuleGraphInspection' } as never,
            },
          })
        : new FixtureLicenceEvidenceSource();
    const h = makeHarness({ evidence });
    const result = await h.surface.auditProcessSeam(cases[i]!.input as never);
    assertRefusal(result, { refusal: 'validation_error', field: cases[i]!.field });
    assertRefusalLog(h.records, {
      event: 'process_seam_rejected',
      operation: 'auditProcessSeam',
      refusal: 'validation_error',
      field: cases[i]!.field,
      detail: { stage: 'shape' },
    });
  }
});

test('DEP-UT-65 forged/dropped-evidence profile refused downstream and no caller census/launch accepted', async () => {
  const forged = {
    __brand: 'ValidatedDeploymentProfile',
    profileId: 'prof-self-1',
    mode: 'self_instantiated',
    licence: 'AGPL-3.0-only',
    backupBackend: 'garage',
    regionPolicy: { allowedRegions: ['eu-west-1'], policyDigest: 'rp-forged' },
    parityManifest: [],
    restorePosture: {},
    discoveryPosture: {},
    instanceRevisitPolicy: {},
    encryptionCapability: {},
    repositoryKeyHierarchy: {},
    notice: { present: true, evidenceDigest: 'n' },
    sourceOffer: { present: true, evidenceDigest: 'o' },
    gnosisProcess: {
      posture: 'separate_unmodified_process',
      linkedImport: false,
      wireContractOnly: true,
      moduleGraphDigest: 'g',
      processLaunchDigest: 'p',
    },
    evidenceDigest: 'd',
  } as never;
  const h = makeHarness();
  const placement = await h.surface.resolveTenantPlacement({
    ctx: makeCtx('65a'),
    profile: forged,
  });
  assertRefusal(placement, { refusal: 'validation_error', field: 'profile' });
  assertRefusalLog(h.records, {
    event: 'tenant_placement_rejected',
    operation: 'resolveTenantPlacement',
    refusal: 'validation_error',
    field: 'profile',
    detail: { stage: 'profile' },
  });
  h.clearLogs();
  const seam = await h.surface.auditProcessSeam({ ctx: makeCtx('65b'), profile: forged });
  assertRefusal(seam, { refusal: 'validation_error', field: 'profile' });
  h.clearLogs();
  const lintExtra = await h.surface.runLicenceLint({
    ctx: makeCtx('65c'),
    census: [],
  } as never);
  assertRefusal(lintExtra, { refusal: 'validation_error', field: 'census' });
  assertRefusalLog(h.records, {
    event: 'licence_lint_failed',
    operation: 'runLicenceLint',
    refusal: 'validation_error',
    field: 'census',
    detail: { stage: 'census' },
  });
});

test('injected evidence seam, production guard and fail-closed timeout', async () => {
  const fixture = new FixtureLicenceEvidenceSource();
  const injected = new InjectedLicenceEvidenceSource(
    {
      enumerateDependencyManifests: (ctx) => fixture.enumerateDependencyManifests(ctx),
      inspectModuleGraph: (ctx) => fixture.inspectModuleGraph(ctx),
      inspectProcessLaunch: (ctx) => fixture.inspectProcessLaunch(ctx),
      verifyNoticeAndSourceOffer: (ctx, input) => fixture.verifyNoticeAndSourceOffer(ctx, input),
    },
    'filesystem_process',
  );
  const h = makeHarness({ evidence: injected });
  const report = await h.surface.runLicenceLint({ ctx: makeCtx('inj') });
  assert.equal(report.ok, true);
  const guard = assertProductionEvidenceSource(fixture);
  assertRefusal(guard, { refusal: 'internal_error', field: 'evidence' });
  // Caller-labelled injected sources are not trusted either; no sealed
  // production adapter is registered, so production composition fails closed.
  const labelledInjected = new InjectedLicenceEvidenceSource(
    {
      enumerateDependencyManifests: (ctx) => fixture.enumerateDependencyManifests(ctx),
      inspectModuleGraph: (ctx) => fixture.inspectModuleGraph(ctx),
      inspectProcessLaunch: (ctx) => fixture.inspectProcessLaunch(ctx),
      verifyNoticeAndSourceOffer: (ctx, input) => fixture.verifyNoticeAndSourceOffer(ctx, input),
    },
    'filesystem_process',
  );
  assertRefusal(assertProductionEvidenceSource(labelledInjected), {
    refusal: 'internal_error',
    field: 'evidence',
  });
  const production = createProductionDeploymentLicenceSurface({
    identity: {} as never,
    keyCustody: {} as never,
    evidence: fixture,
    verifyPublicationDeletionGate: () => false,
    logSink: () => {},
  });
  assertRefusal(production, { refusal: 'internal_error', field: 'evidence' });
  const productionLabelled = createProductionDeploymentLicenceSurface({
    identity: {} as never,
    keyCustody: {} as never,
    evidence: labelledInjected,
    verifyPublicationDeletionGate: () => false,
    logSink: () => {},
  });
  assertRefusal(productionLabelled, { refusal: 'internal_error', field: 'evidence' });

  const hanging = new InjectedLicenceEvidenceSource(
    {
      enumerateDependencyManifests: () =>
        new Promise<Outcome<readonly never[]>>(() => {
          /* intentionally unresolved */
        }),
      inspectModuleGraph: (ctx) => fixture.inspectModuleGraph(ctx),
      inspectProcessLaunch: (ctx) => fixture.inspectProcessLaunch(ctx),
      verifyNoticeAndSourceOffer: (ctx, input) => fixture.verifyNoticeAndSourceOffer(ctx, input),
    },
    'filesystem_process',
  );
  const hTimeout = makeHarness({ evidence: hanging, timeoutMs: 5 });
  const timedOut = await hTimeout.surface.runLicenceLint({ ctx: makeCtx('timeout') });
  assertRefusal(timedOut, { refusal: 'internal_error', field: 'evidence' });
  assertRefusalLog(hTimeout.records, {
    event: 'licence_lint_failed',
    operation: 'runLicenceLint',
    refusal: 'internal_error',
    field: 'evidence',
    detail: { stage: 'census' },
  });
});

test('DEP-UT-60/66 MCP/operator surface refusal on internal-only checks', async () => {
  for (const surface of ['http', 'mcp'] as const) {
    const h = makeHarness();
    const result = await h.surface.validateDeploymentProfile({
      ctx: makeCtx(`surface-${surface}`, surface),
      profile: profileInput(),
    });
    assertRefusal(result, {
      refusal: 'forbidden',
      field: 'ctx.surface',
    });
    assertRefusalLog(h.records, {
      event: 'operator_surface_rejected',
      operation: 'validateDeploymentProfile',
      refusal: 'forbidden',
      field: 'ctx.surface',
      detail: { stage: 'surface' },
    });
    const profile = await validatedProfile(
      makeHarness().surface,
      makeCtx(`surface-${surface}-p`),
    );
    h.clearLogs();
    const placement = await h.surface.resolveTenantPlacement({
      ctx: makeCtx(`surface-${surface}-pl`, surface),
      profile,
    });
    assertRefusal(placement, { refusal: 'forbidden', field: 'ctx.surface' });
    assertRefusalLog(h.records, {
      event: 'operator_surface_rejected',
      operation: 'resolveTenantPlacement',
      refusal: 'forbidden',
      field: 'ctx.surface',
      detail: { stage: 'surface' },
    });
    h.clearLogs();
    const lint = await h.surface.runLicenceLint({
      ctx: makeCtx(`surface-${surface}-lint`, surface),
    });
    assertRefusal(lint, { refusal: 'forbidden', field: 'ctx.surface' });
    assertRefusalLog(h.records, {
      event: 'operator_surface_rejected',
      operation: 'runLicenceLint',
      refusal: 'forbidden',
      field: 'ctx.surface',
      detail: { stage: 'surface' },
    });
    h.clearLogs();
    const seam = await h.surface.auditProcessSeam({
      ctx: makeCtx(`surface-${surface}-seam`, surface),
      profile,
    });
    assertRefusal(seam, { refusal: 'forbidden', field: 'ctx.surface' });
    assertRefusalLog(h.records, {
      event: 'operator_surface_rejected',
      operation: 'auditProcessSeam',
      refusal: 'forbidden',
      field: 'ctx.surface',
      detail: { stage: 'surface' },
    });
    h.clearLogs();
    const redacted = await h.surface.redactStructuredLog({
      ctx: makeCtx(`surface-${surface}-log`, surface),
      record: {
        level: 'error',
        event: 'deployment_profile_rejected',
        operation: 'validateDeploymentProfile',
        refusal: 'validation_error',
        detail: { stage: 'shape' },
      },
    });
    assertRefusal(redacted, { refusal: 'forbidden', field: 'ctx.surface' });
    assertRefusalLog(h.records, {
      event: 'operator_surface_rejected',
      operation: 'redactStructuredLog',
      refusal: 'forbidden',
      field: 'ctx.surface',
      detail: { stage: 'surface' },
    });
  }
});

test('DEP-58 build gate returns 0 only for clean pass and 2 for every refusal', async () => {
  const clean = new LicenceBuildGate(new LicenceLint({ evidence: new FixtureLicenceEvidenceSource() }));
  assert.equal((await clean.run({ ctx: makeCtx('58gate') })).exitCode, 0);
  const failing = new LicenceBuildGate(
    new LicenceLint({
      evidence: new FixtureLicenceEvidenceSource({
        manifests: [manifest('zeta', '9.9.9', 'Proprietary-1.0', 'non_open')],
      }),
    }),
  );
  assert.equal((await failing.run({ ctx: makeCtx('58fail') })).exitCode, 2);
  const surfaceForbidden = new LicenceBuildGate(
    new LicenceLint({ evidence: new FixtureLicenceEvidenceSource() }),
  );
  assert.equal(
    (await surfaceForbidden.run({ ctx: makeCtx('58forbid', 'http') })).exitCode,
    2,
  );
});

test('licence lint malformed ctx and source refusal fail closed', async () => {
  const h = makeHarness();
  const badCtx = await h.surface.runLicenceLint({
    ctx: { requestId: '', correlationId: 'corr', surface: 'internal' },
  });
  assertRefusal(badCtx, { refusal: 'validation_error', field: 'ctx' });
  assertRefusalLog(h.records, {
    event: 'licence_lint_failed',
    operation: 'runLicenceLint',
    refusal: 'validation_error',
    field: 'ctx',
    detail: { stage: 'census' },
  });
  h.clearLogs();
  const badSource = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({
      manifestsOutcome: { ok: false, refusal: 'internal_error', field: 'evidence' },
    }),
  });
  const result = await badSource.surface.runLicenceLint({ ctx: makeCtx('srcfault') });
  assertRefusal(result, { refusal: 'internal_error', field: 'evidence' });
});


test('DEP-REV-05 actual oversized manifest/module-id evidence payloads fail closed with payload_too_large', async () => {
  const bigManifests: unknown[] = [];
  for (let i = 0; i < 900; i += 1) {
    bigManifests.push(manifest(`dep-${i}`, '1.0.0', 'MIT', 'open', `manifest-${i}`));
  }
  const manifestHarness = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({ manifests: bigManifests }),
  });
  const manifestResult = await manifestHarness.surface.runLicenceLint({ ctx: makeCtx('rev05a') });
  assertRefusal(manifestResult, { refusal: 'payload_too_large', field: 'evidence' });
  assertRefusalLog(manifestHarness.records, {
    event: 'licence_lint_failed',
    operation: 'runLicenceLint',
    refusal: 'payload_too_large',
    field: 'evidence',
    detail: { stage: 'census' },
  });

  const minimalManifests = Array.from({ length: 1025 }, () => ({
    dependencyId: 'a',
    version: '1',
    licenceId: 'MIT',
    licenceClass: 'open',
    manifestId: 'm',
  }));
  const minimalHarness = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({ manifests: minimalManifests }),
  });
  const minimalResult = await minimalHarness.surface.runLicenceLint({ ctx: makeCtx('rev205min') });
  assertRefusal(minimalResult, { refusal: 'payload_too_large', field: 'evidence' });
  assertRefusalLog(minimalHarness.records, {
    event: 'licence_lint_failed',
    operation: 'runLicenceLint',
    refusal: 'payload_too_large',
    field: 'evidence',
    detail: { stage: 'census' },
  });

  const overCountIds = Array.from({ length: 1025 }, () => 'm');
  const countHarness = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({
      moduleGraph: { importedModuleIds: overCountIds },
    }),
  });
  const countResult = await countHarness.surface.runLicenceLint({ ctx: makeCtx('rev05b') });
  assertRefusal(countResult, {
    refusal: 'payload_too_large',
    field: 'evidence.importedModuleIds',
  });
  assertRefusalLog(countHarness.records, {
    event: 'licence_lint_failed',
    operation: 'runLicenceLint',
    refusal: 'payload_too_large',
    field: 'evidence.importedModuleIds',
    detail: { stage: 'census' },
  });

  const overSizeIds = Array.from({ length: 1000 }, () => 'm'.repeat(64));
  const sizeHarness = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({
      processLaunch: { importedModuleIds: overSizeIds },
    }),
  });
  const sizeResult = await sizeHarness.surface.runLicenceLint({ ctx: makeCtx('rev05c') });
  assertRefusal(sizeResult, {
    refusal: 'payload_too_large',
    field: 'evidence.importedModuleIds',
  });

  // DeploymentProfileValidator enforces the same actual size/count bounds.
  const profileHarness = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({
      moduleGraph: { importedModuleIds: overCountIds },
    }),
  });
  const profileResult = await profileHarness.surface.validateDeploymentProfile({
    ctx: makeCtx('rev05d'),
    profile: profileInput(),
  });
  assertRefusal(profileResult, {
    refusal: 'payload_too_large',
    field: 'evidence.importedModuleIds',
  });
  assertRefusalLog(profileHarness.records, {
    event: 'deployment_profile_rejected',
    operation: 'validateDeploymentProfile',
    refusal: 'payload_too_large',
    field: 'evidence.importedModuleIds',
    detail: { stage: 'process' },
  });

  const noticeHarness = makeHarness({
    evidence: new FixtureLicenceEvidenceSource({
      notice: { oversizedPadding: 'z'.repeat(70000) },
    }),
  });
  const noticeResult = await noticeHarness.surface.validateDeploymentProfile({
    ctx: makeCtx('rev05e'),
    profile: profileInput(),
  });
  assertRefusal(noticeResult, {
    refusal: 'payload_too_large',
    field: 'evidence',
  });
});

test('DEP-REV-06 one operation-wide deadline bounds sequential hanging evidence calls', async () => {
  const fixture = new FixtureLicenceEvidenceSource();
  const hanging = new InjectedLicenceEvidenceSource(
    {
      enumerateDependencyManifests: async (ctx) => {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return fixture.enumerateDependencyManifests(ctx);
      },
      inspectModuleGraph: () =>
        new Promise<Outcome<never>>(() => {
          /* never resolves */
        }),
      inspectProcessLaunch: (ctx) => fixture.inspectProcessLaunch(ctx),
      verifyNoticeAndSourceOffer: (ctx, input) => fixture.verifyNoticeAndSourceOffer(ctx, input),
    },
    'filesystem_process',
  );
  const h = makeHarness({ evidence: hanging, timeoutMs: 300 });
  const started = Date.now();
  const result = await h.surface.runLicenceLint({ ctx: makeCtx('rev06') });
  const elapsed = Date.now() - started;
  assertRefusal(result, { refusal: 'internal_error', field: 'evidence' });
  assert.ok(elapsed < 5000, `expected single deadline, elapsed=${elapsed}ms`);
  assertRefusalLog(h.records, {
    event: 'licence_lint_failed',
    operation: 'runLicenceLint',
    refusal: 'internal_error',
    field: 'evidence',
    detail: { stage: 'census' },
  });
});
