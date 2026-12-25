import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHarness,
  httpCtx,
  ownerAuth,
  viewerAuth,
  validatedProfile,
  okOutcome,
  refusalOutcome,
  parsedRequest,
  WIKI_A,
} from './harness.ts';
import { ServiceApiStartupError } from '../../src/service-api/index.ts';

function validProfileInput() {
  return {
    profileId: 'profile-1',
    mode: 'managed' as const,
    licence: 'AGPL-3.0-only',
    noticeRef: 'notice-ref',
    sourceOfferRef: 'offer-ref',
    gnosisProcess: { posture: 'separate_unmodified_process' as const, wireContractOnly: true as const },
    backupBackend: 'garage' as const,
    regionPolicy: { defaultRegion: 'us-east', allowedRegions: ['us-east', 'eu-west'] },
    restorePosture: {
      scope: 'whole_store_only' as const,
      quarantineOnRestore: true as const,
      missingAclReads: 'private' as const,
    },
    discoveryPosture: {
      consultPublicationFlag: true as const,
      withdrawOnDeletion: true as const,
      localOptOutSupported: true as const,
    },
    parity: [],
  };
}

test('REV3-01 rotating arbitrary credentials per caller class still hits rate_limited and bounds IdentityPort auth calls (HTTP/MCP)', async () => {
  const httpHarness = createServiceHarness();
  const httpApi = httpHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 3 } });
  const httpAuthCalls: string[] = [];
  httpHarness.override('identity.authenticateDeviceToken', (input) => {
    const token = typeof (input as Record<string, unknown>).token === 'string'
      ? ((input as Record<string, unknown>).token as string)
      : '';
    httpAuthCalls.push(token);
    return refusalOutcome('unauthenticated', 'credential');
  });
  const callHttp = (token: string) =>
    httpApi.httpAdapter.handle({
      bytes: new TextEncoder().encode(
        JSON.stringify({
          credential: { kind: 'device_token', token },
          query: { text: 'x' },
        }),
      ),
      clientKey: 'caller-same',
      headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/catalog/query/private` },
    });
  for (let i = 1; i <= 3; i += 1) {
    const env = await callHttp(`arbitrary-invalid-token-${i}`);
    assert.equal(env.ok, false);
    if (!env.ok) assert.equal(env.refusal, 'unauthenticated');
  }
  const limitedHttp = await callHttp('arbitrary-invalid-token-4');
  assert.equal(limitedHttp.ok, false);
  if (!limitedHttp.ok) {
    assert.equal(limitedHttp.refusal, 'rate_limited');
    assert.equal(limitedHttp.httpStatus, 429);
  }
  assert.equal(httpAuthCalls.length, 3);
  assert.equal(httpHarness.callsFor('identity', 'authenticateDeviceToken').length, 3);

  const mcpHarness = createServiceHarness();
  const mcpApi = mcpHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 3 } });
  const mcpAuthCalls: string[] = [];
  mcpHarness.override('identity.authenticateDeviceToken', (input) => {
    const token = typeof (input as Record<string, unknown>).token === 'string'
      ? ((input as Record<string, unknown>).token as string)
      : '';
    mcpAuthCalls.push(token);
    return refusalOutcome('unauthenticated', 'credential');
  });
  const callMcp = (token: string) =>
    mcpApi.mcpAdapter.handle({
      bytes: new TextEncoder().encode('{}'),
      clientKey: 'mcp-caller-same',
      toolName: 'backup.snapshot.list',
      arguments: {
        wikiId: WIKI_A,
        credential: { kind: 'device_token', token },
      },
    });
  for (let i = 1; i <= 3; i += 1) {
    const env = await callMcp(`mcp-arbitrary-invalid-token-${i}`);
    assert.equal(env.ok, false);
    if (!env.ok) assert.equal(env.refusal, 'unauthenticated');
  }
  const limitedMcp = await callMcp('mcp-arbitrary-invalid-token-4');
  assert.equal(limitedMcp.ok, false);
  if (!limitedMcp.ok) {
    assert.equal(limitedMcp.refusal, 'rate_limited');
    assert.equal(limitedMcp.httpStatus, 429);
  }
  assert.equal(mcpAuthCalls.length, 3);
  assert.equal(mcpHarness.callsFor('identity', 'authenticateDeviceToken').length, 3);

  // Direct pipeline requests also enforce caller class plus credential buckets.
  const pipelineHarness = createServiceHarness();
  pipelineHarness.override('identity.authenticateDeviceToken', () =>
    refusalOutcome('unauthenticated', 'credential'),
  );
  const pipelineApi = pipelineHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 2 } });
  const proof = {
    rawBytes: 2,
    maxBytes: pipelineApi.limits.bodyBytesMax(),
    bounded: true as const,
    parsed: true as const,
  };
  for (let i = 1; i <= 2; i += 1) {
    const request = {
      ...parsedRequest({
        operation: 'composeQueryPrivate',
        params: { wikiId: WIKI_A, query: { text: 'x' } },
        credential: { kind: 'device_token', token: `pipeline-invalid-${i}` },
      }),
      ctx: { ...httpCtx(), clientKey: 'pipeline-caller' },
    };
    const outcome = await pipelineApi.pipeline.handleRequest({ request: request as never, rawProof: proof });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.refusal, 'unauthenticated');
  }
  const request3 = {
    ...parsedRequest({
      operation: 'composeQueryPrivate',
      params: { wikiId: WIKI_A, query: { text: 'x' } },
      credential: { kind: 'device_token', token: 'pipeline-invalid-3' },
    }),
    ctx: { ...httpCtx(), clientKey: 'pipeline-caller' },
  };
  const third = await pipelineApi.pipeline.handleRequest({ request: request3 as never, rawProof: proof });
  assert.equal(third.ok, false);
  if (!third.ok) assert.equal(third.refusal, 'rate_limited');
});

test('REV3-02 startup gating blocks raw orchestrators/health/parity/readiness/routes before validation and after failed startup', async () => {
  // Incomplete startup: validation pending.
  const pendingHarness = createServiceHarness();
  let resolveValidation: ((value: unknown) => void) | undefined;
  pendingHarness.override('deployment.validateDeploymentProfile', () =>
    new Promise((resolve) => {
      resolveValidation = resolve;
    }),
  );
  const pendingApi = pendingHarness.createApi();
  const pendingList = pendingApi.orchestrators.backup.listSnapshots({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingHarness.callsFor('backup', 'listSnapshots').length, 0);
  assert.equal(pendingHarness.callsFor('deployment', 'validateDeploymentProfile').length, 1);

  // Sync exposed entries are refused/blocked while startup is pending.
  const pendingHealth = pendingApi.health.health(httpCtx());
  assert.equal(pendingHealth.ok, false);
  if (!pendingHealth.ok) assert.equal(pendingHealth.refusal, 'upstream_unavailable');
  assert.equal(pendingApi.health.readiness(httpCtx()).ok, false);
  assert.equal(pendingApi.parity.report(httpCtx()).ok, false);
  assert.equal(pendingApi.routes.resolveHttp('GET', '/v1/health').ok, false);
  assert.throws(() => pendingApi.routes.entries(), ServiceApiStartupError);
  assert.throws(() => pendingApi.readiness.snapshot('ready'), ServiceApiStartupError);

  resolveValidation?.(okOutcome(validatedProfile()));
  const resolvedList = await pendingList;
  assert.equal(resolvedList.ok, true);
  assert.equal(pendingHarness.callsFor('backup', 'listSnapshots').length, 1);
  await pendingApi;
  assert.equal(pendingApi.health.health(httpCtx()).ok, true);
  assert.equal(pendingApi.parity.report(httpCtx()).ok, true);
  assert.equal(pendingApi.routes.resolveHttp('GET', '/v1/health').ok, true);

  // Failed startup: every exposed entry is unusable and no port beyond the
  // failing startup validation is touched.
  const failedHarness = createServiceHarness();
  failedHarness.override('deployment.validateDeploymentProfile', () =>
    refusalOutcome('licence_boundary_violation', undefined, 'dependencies'),
  );
  const failedApi = failedHarness.createApi();
  await assert.rejects(
    () => Promise.resolve(failedApi),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'licence_boundary_violation' &&
      err.subject === 'dependencies',
  );
  assert.equal(failedHarness.callsFor('deployment', 'auditProcessSeam').length, 0);
  assert.equal(failedHarness.callsFor('deployment', 'runLicenceLint').length, 0);

  const orch = await failedApi.orchestrators.backup.listSnapshots({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(orch.ok, false);
  if (!orch.ok) {
    assert.equal(orch.refusal, 'licence_boundary_violation');
    assert.equal(orch.subject, 'dependencies');
  }
  assert.equal(failedHarness.callsFor('backup', 'listSnapshots').length, 0);

  const failedHealth = failedApi.health.health(httpCtx());
  assert.equal(failedHealth.ok, false);
  if (!failedHealth.ok) assert.equal(failedHealth.refusal, 'licence_boundary_violation');
  assert.equal(failedApi.health.readiness(httpCtx()).ok, false);
  assert.equal(failedApi.parity.report(httpCtx()).ok, false);
  assert.equal(failedApi.routes.resolveHttp('GET', '/v1/health').ok, false);
  assert.throws(() => failedApi.routes.entries(), ServiceApiStartupError);
  assert.throws(() => failedApi.readiness.snapshot('ready'), ServiceApiStartupError);

  const failedComp = await failedApi.composition.composeListSnapshots({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(failedComp.ok, false);
  if (!failedComp.ok) assert.equal(failedComp.refusal, 'licence_boundary_violation');
  const failedHttp = await failedApi.httpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    headers: { method: 'GET', path: '/v1/health' },
  });
  assert.equal(failedHttp.ok, false);
  if (!failedHttp.ok) assert.equal(failedHttp.refusal, 'licence_boundary_violation');
  const failedMcp = await failedApi.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    toolName: 'health.get',
    arguments: {},
  });
  assert.equal(failedMcp.ok, false);
  if (!failedMcp.ok) assert.equal(failedMcp.refusal, 'licence_boundary_violation');
  const failedSurface = await failedApi.serviceSurface.getHealth({ ctx: httpCtx() as never });
  assert.equal(failedSurface.ok, false);
  if (!failedSurface.ok) assert.equal(failedSurface.refusal, 'licence_boundary_violation');
  const failedPipeline = await failedApi.pipeline.handleRequest({
    request: parsedRequest({ operation: 'composeListSnapshots', params: { wikiId: WIKI_A } }),
    rawProof: { rawBytes: 2, maxBytes: 1024, bounded: true, parsed: true },
  });
  assert.equal(failedPipeline.ok, false);
  if (!failedPipeline.ok) assert.equal(failedPipeline.refusal, 'licence_boundary_violation');
  assert.equal(failedHarness.callsFor('backup', 'listSnapshots').length, 0);
});

test('REV3-03 quarantine retry preserves forbidden restore.authority vs validation_error restore.quarantine and blocks barrier', async () => {
  const baseQuarantine = {
    restoreId: 'restore-1',
    repositoryId: 'repo-1',
    snapshotId: 'snap-1',
    wikiId: WIKI_A,
    affectedWikiIds: [WIKI_A],
    state: 'quarantined' as const,
    durable: true as const,
    persistedAt: '2026-01-01T00:00:00.000Z',
  };
  const baseResult = {
    restoreId: 'restore-1',
    repositoryId: 'repo-1',
    snapshotId: 'snap-1',
    wikiId: WIKI_A,
    affectedWikiIds: [WIKI_A],
    scope: 'whole_store' as const,
    state: 'quarantined' as const,
    quarantine: baseQuarantine,
    provenance: {
      wikiId: WIKI_A,
      wikiName: 'Test Wiki',
      watermark: 'wm-restored',
      format: 'provident-graph/1' as const,
      formatVersion: 1 as const,
      perItemRevisions: [],
      counts: { documents: 1, facts: 0, ignoredUnknown: 0 },
      capturedAt: '2026-01-01T00:00:00.000Z',
    },
    restoredAt: '2026-01-01T00:00:00.000Z',
  };
  const baseAuth = {
    restoreAuthorityId: 'restore-authority-1',
    restoreId: 'restore-1',
    affectedWikiIds: [WIKI_A],
    authorityKind: 'system_operator' as const,
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    state: 'active' as const,
  };
  const status = (overrides: Record<string, unknown>) => ({
    restoreId: 'restore-1',
    snapshotId: 'snap-1',
    wikiId: WIKI_A,
    affectedWikiIds: [WIKI_A],
    quarantinedWikiIds: [WIKI_A],
    reconciledWikiIds: [],
    quarantine: baseQuarantine,
    restoreAuthorization: baseAuth,
    restoreResult: baseResult,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  const cases: Array<{
    label: string;
    overrides: Record<string, unknown>;
    refusal: 'forbidden' | 'validation_error';
    field?: string;
    subject?: string;
  }> = [
    {
      label: 'expired',
      overrides: { restoreAuthorization: { ...baseAuth, expiresAt: '2000-01-01T00:00:00.000Z' } },
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
    {
      label: 'kind',
      overrides: { restoreAuthorization: { ...baseAuth, authorityKind: 'tenant_owner' } },
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
    {
      label: 'state',
      overrides: { restoreAuthorization: { ...baseAuth, state: 'revoked' } },
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
    {
      label: 'restoreId',
      overrides: { restoreAuthorization: { ...baseAuth, restoreId: 'restore-other' } },
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
    {
      label: 'coverage',
      overrides: { restoreAuthorization: { ...baseAuth, affectedWikiIds: ['wiki-other'] } },
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
    {
      label: 'malformed-shape',
      overrides: { restoreAuthorization: { restoreAuthorityId: '' } },
      refusal: 'validation_error',
      field: 'restore.quarantine',
    },
    {
      label: 'result-gap',
      overrides: { restoreResult: { ...baseResult, affectedWikiIds: ['wiki-other'] } },
      refusal: 'validation_error',
      field: 'restore.quarantine',
    },
  ];

  for (const c of cases) {
    const harness = createServiceHarness();
    harness.override('backup.getRestoreStatus', () => okOutcome(status(c.overrides)));
    const api = harness.createApi();
    const outcome = await api.composition.composeQuarantineWiki({
      ctx: httpCtx(),
      auth: ownerAuth(),
      wikiId: WIKI_A,
      restoreRef: 'restore-1',
    });
    assert.equal(outcome.ok, false, c.label);
    if (!outcome.ok) {
      assert.equal(outcome.refusal, c.refusal, c.label);
      if (c.field !== undefined) assert.equal(outcome.field, c.field, c.label);
      if (c.subject !== undefined) assert.equal(outcome.subject, c.subject, c.label);
    }
    assert.equal(harness.callsFor('catalog', 'applyRestoreQuarantineDirective').length, 0, c.label);
    assert.equal(api.barrier.isBlocked(WIKI_A), true, c.label);
  }
});

test('REV3-04 local/OIDC authentication and escrow recovery time out as ambiguous/partial, not read-only', async () => {
  const harness = createServiceHarness();
  harness.override('identity.authenticateLocalAccount', () => new Promise(() => {}));
  harness.override('identity.authenticateOidcCallback', () => new Promise(() => {}));
  harness.override('keyCustody.releaseEscrowKey', () => new Promise(() => {}));
  const api = harness.createApi({ limits: { overrides: { requestTimeoutSeconds: 0.02 } } });
  const ctx = httpCtx();
  const auth = ownerAuth();
  const oidcCallback = { code: 'oidc-code-secret', state: 'state', browserBinding: 'binding' };

  const local = await api.composition.composeAuthenticateLocalAccount({
    ctx,
    command: { login: 'user', password: 'supersecret-password' },
  });
  assert.equal(local.ok, true);
  if (local.ok) {
    const value = local.value as unknown as Record<string, unknown>;
    assert.equal(value.ambiguous, true);
    assert.equal(value.timedOut, true);
    assert.equal(value.partial, true);
    assert.equal(value.status, 'ambiguous');
  }
  const oidc = await api.composition.composeAuthenticateOidcCallback({
    ctx,
    command: { providerId: 'oidc', callback: oidcCallback },
  });
  assert.equal(oidc.ok, true);
  if (oidc.ok) {
    const value = oidc.value as unknown as Record<string, unknown>;
    assert.equal(value.ambiguous, true);
    assert.equal(value.timedOut, true);
    assert.equal(value.partial, true);
  }
  const escrow = await api.composition.composeRecoverEscrowKey({
    ctx,
    auth,
    secondFactor: { method: 'totp', proof: 'secret-second-factor-proof' },
  });
  assert.equal(escrow.ok, true);
  if (escrow.ok) {
    const value = escrow.value as unknown as Record<string, unknown>;
    assert.equal(value.ambiguous, true);
    assert.equal(value.timedOut, true);
    assert.equal(value.partial, true);
  }
  const timedOutLogs = harness.logSink.records.filter((r) => r.event === 'request.timed_out');
  assert.equal(timedOutLogs.length, 3);
  // The timeout path must never leak the secret credentials.
  const logText = JSON.stringify(harness.logSink.records);
  assert.equal(logText.includes('supersecret-password'), false);
  assert.equal(logText.includes('oidc-code-secret'), false);
  assert.equal(logText.includes('secret-second-factor-proof'), false);
});

test('REV3-05 composeGetRestoreStatus exposes only status fields and never durable evidence or provenance', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  const result = await api.composition.composeGetRestoreStatus({
    ctx,
    auth: viewerAuth(),
    wikiId: WIKI_A,
    restoreId: 'restore-1' as never,
  });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error('status failed');
  const view = result.value as unknown as Record<string, unknown>;
  assert.deepEqual(Object.keys(view).sort(), [
    'affectedWikiIds',
    'createdAt',
    'quarantine',
    'quarantinedWikiIds',
    'reconciledWikiIds',
    'restoreId',
    'snapshotId',
    'wikiId',
  ]);
  assert.equal('restoreAuthorization' in view, false);
  assert.equal('restoreResult' in view, false);
  assert.equal('provenance' in view, false);
  const quarantine = view.quarantine as Record<string, unknown>;
  assert.equal('repositoryId' in quarantine, false);
  assert.equal('provenance' in quarantine, false);
  assert.equal(quarantine.state, 'quarantined');
  assert.equal(quarantine.persistedAt, '2026-01-01T00:00:00.000Z');
  const serialized = JSON.stringify(view);
  for (const forbidden of [
    'restoreAuthorization',
    'restoreResult',
    'provenance',
    'wm-restored',
    'restore-authority-1',
    'system_operator',
    'repo-1',
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }

  // Same projection applies to the external HTTP status route.
  const env = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({ credential: { kind: 'device_token', token: 'secret-device-token' } }),
    ),
    headers: { method: 'GET', path: `/v1/wikis/${WIKI_A}/restores/restore-1` },
  });
  assert.equal(env.ok, true);
  if (env.ok) {
    const envelopeView = env.value as unknown as Record<string, unknown>;
    assert.equal('restoreAuthorization' in envelopeView, false);
    assert.equal('restoreResult' in envelopeView, false);
    assert.equal('provenance' in envelopeView, false);
  }
});
