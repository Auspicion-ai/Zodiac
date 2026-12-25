import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHarness,
  httpCtx,
  ownerAuth,
  ownerAuthority,
  viewerAuth,
  editorAuth,
  sessionAuth,
  validatedProfile,
  okOutcome,
  refusalOutcome,
  MemorySink,
  WIKI_A,
  WIKI_B,
  TENANT_A,
  TENANT_B,
} from './harness.ts';
import {
  LimitsAdapter,
  RateLimiter,
  RedactedLogEmitter,
  createServiceIdGenerator,
  ServiceApiStartupError,
} from '../../src/service-api/index.ts';
import { verifyPublicationDeletionGate } from '../../src/publication/ports/publication-port.ts';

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

test('REV-01 cross-instance resolves and authorizes local caller wiki only; fetch authority has no wiki action', async () => {
  const harness = createServiceHarness();
  const resolvedWikis: string[] = [];
  const authorizedCalls: Array<{ action: string; wikiId: string }> = [];
  harness.override('identity.resolveAuthority', (input) => {
    const rec = input as Record<string, unknown>;
    const wiki = typeof rec.wikiId === 'string' ? rec.wikiId : '';
    resolvedWikis.push(wiki);
    return okOutcome(ownerAuthority({ wikiId: wiki, tenantId: TENANT_A }));
  });
  harness.override('identity.authorizeAction', (input) => {
    const rec = input as Record<string, unknown>;
    const authority = rec.authority as Record<string, unknown>;
    authorizedCalls.push({ action: String(rec.action), wikiId: String(authority.wikiId) });
    return okOutcome({
      allowed: true,
      action: rec.action,
      tenantId: authority.tenantId,
      wikiId: authority.wikiId,
    });
  });
  const api = harness.createApi();
  const remote = 'remote-unknown-wiki';

  const gate = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        credential: { kind: 'device_token', token: 'secret-device-token' },
        localWikiId: WIKI_A,
        targetWikiId: remote,
        path: 'searchability',
      }),
    ),
    headers: { method: 'POST', path: `/v1/cross-instance/published/${remote}/gate` },
  });
  assert.equal(gate.ok, true, JSON.stringify(gate));
  assert.ok(resolvedWikis.length > 0);
  assert.equal(resolvedWikis.every((w) => w === WIKI_A), true);
  assert.equal(resolvedWikis.includes(remote), false);
  assert.ok(authorizedCalls.length > 0);
  assert.equal(authorizedCalls.every((c) => c.wikiId === WIKI_A && c.action === 'wiki.read'), true);
  const transportCall = harness.callsFor('crossInstance', 'checkPublicGate').at(-1) as Record<string, unknown>;
  assert.equal(transportCall.targetWikiId, remote);
  assert.equal(transportCall.path, 'searchability');

  const callsBeforeFetch = authorizedCalls.length;
  const fetch = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        credential: { kind: 'device_token', token: 'secret-device-token' },
        localWikiId: WIKI_A,
        targetWikiId: remote,
        targetTenantId: 'remote-tenant',
        targetReference: 'ref-literal',
        capabilityToken: 'remote-cap-token',
        bindingScope: 'interlink.reference',
      }),
    ),
    headers: { method: 'POST', path: `/v1/cross-instance/published/${remote}/authority` },
  });
  assert.equal(fetch.ok, true, JSON.stringify(fetch));
  assert.equal(authorizedCalls.length, callsBeforeFetch);
  assert.equal(resolvedWikis.at(-1), WIKI_A);
  const authorityCall = harness.callsFor('crossInstance', 'fetchTargetAuthority').at(-1) as Record<string, unknown>;
  assert.equal(authorityCall.targetWikiId, remote);
  assert.equal(authorityCall.targetTenantId, 'remote-tenant');
  assert.equal(authorityCall.targetReference, 'ref-literal');

  const missingRef = await api.composition.composeCrossInstanceChanges({
    ctx: httpCtx(),
    auth: ownerAuth(),
    localWikiId: WIKI_A,
    targetWikiId: WIKI_B,
    targetAccess: { mode: 'capability', capabilityToken: 'cap-token-valid' },
  });
  assert.equal(missingRef.ok, false);
  if (!missingRef.ok) {
    assert.equal(missingRef.refusal, 'validation_error');
    assert.equal(missingRef.field, 'targetReference');
  }
  const changes = await api.composition.composeCrossInstanceChanges({
    ctx: httpCtx(),
    auth: ownerAuth(),
    localWikiId: WIKI_A,
    targetWikiId: WIKI_B,
    targetAccess: { mode: 'capability', capabilityToken: 'cap-token-valid' },
    targetReference: 'ref-literal',
    targetTenantId: TENANT_B,
    bindingScope: 'interlink.live_pull',
  });
  assert.equal(changes.ok, true);
  const changeCall = harness.callsFor('crossInstance', 'fetchPublishedChanges').at(-1) as Record<string, unknown>;
  assert.equal(changeCall.targetReference, 'ref-literal');
  assert.equal(changeCall.targetTenantId, TENANT_B);
  assert.equal(changeCall.bindingScope, 'interlink.live_pull');
});

test('REV-02 anonymous stable rate limit, bounded buckets, and pre-parse/carveout/direct surface flood', async () => {
  const limits = new LimitsAdapter();
  const ids = createServiceIdGenerator();
  const limiter = new RateLimiter(
    limits,
    { requestsPerMinute: 100 },
    { now: () => '2026-01-01T00:00:00.000Z' },
    ids,
    3,
  );
  for (const key of ['k1', 'k2', 'k3', 'k4', 'k5']) {
    assert.equal(limiter.check({ key, surface: 'http', operation: 'composeQueryPublic' }).ok, true);
  }
  assert.ok(limiter.bucketCount() <= 3);
  assert.equal(limiter.bucketCount(), 3);

  // Anonymous threshold stable across request ids and client key identity.
  const harness = createServiceHarness();
  const api = harness.createApi({ rateLimitPolicy: { requestsPerMinute: 2 } });
  const health = () =>
    api.httpAdapter.handle({
      bytes: new Uint8Array(0),
      clientKey: 'anon-client-a',
      headers: { method: 'GET', path: '/v1/health' },
    });
  assert.equal((await health()).ok, true);
  assert.equal((await health()).ok, true);
  const limited = await health();
  assert.equal(limited.ok, false);
  if (!limited.ok) {
    assert.equal(limited.refusal, 'rate_limited');
    assert.equal(limited.httpStatus, 429);
  }
  const log = harness.logSink.records.at(-1);
  assert.equal(log?.event, 'request.rate_limited');
  assert.equal(log?.operation, 'transport.preparse');
  assert.deepEqual(log?.detail, { httpStatus: 429 });
  const otherClient = await api.httpAdapter.handle({
    bytes: new Uint8Array(0),
    clientKey: 'anon-client-b',
    headers: { method: 'GET', path: '/v1/health' },
  });
  assert.equal(otherClient.ok, true);

  // Pre-parse flood: malformed JSON first reaches validation, second is rate limited before parse.
  const malformedHarness = createServiceHarness();
  const malformedApi = malformedHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 1 } });
  const malformedCall = () =>
    malformedApi.httpAdapter.handle({
      bytes: new TextEncoder().encode('{'),
      clientKey: 'flood-client',
      headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/snapshots` },
    });
  const firstMalformed = await malformedCall();
  assert.equal(firstMalformed.ok, false);
  if (!firstMalformed.ok) {
    assert.equal(firstMalformed.refusal, 'validation_error');
    assert.equal(firstMalformed.field, 'body');
  }
  const secondMalformed = await malformedCall();
  assert.equal(secondMalformed.ok, false);
  if (!secondMalformed.ok) {
    assert.equal(secondMalformed.refusal, 'rate_limited');
    assert.equal(secondMalformed.httpStatus, 429);
  }
  assert.equal(malformedHarness.logSink.records.at(-1)?.operation, 'transport.preparse');
  assert.equal(malformedHarness.logSink.records.at(-1)?.event, 'request.rate_limited');

  // Unknown-route flood rate limited before route resolution.
  const routeHarness = createServiceHarness();
  const routeApi = routeHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 1 } });
  const firstUnknown = await routeApi.httpAdapter.handle({
    bytes: new Uint8Array(0),
    clientKey: 'route-flood',
    headers: { method: 'GET', path: '/v1/unknown' },
  });
  assert.equal(firstUnknown.ok, false);
  if (!firstUnknown.ok) assert.equal(firstUnknown.refusal, 'route_not_found');
  const secondUnknown = await routeApi.httpAdapter.handle({
    bytes: new Uint8Array(0),
    clientKey: 'route-flood',
    headers: { method: 'GET', path: '/v1/unknown' },
  });
  assert.equal(secondUnknown.ok, false);
  if (!secondUnknown.ok) assert.equal(secondUnknown.refusal, 'rate_limited');

  // MCP carveout flood rate limited before carveout.
  const mcpHarness = createServiceHarness();
  const mcpApi = mcpHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 1 } });
  const firstCarve = await mcpApi.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    clientKey: 'mcp-flood',
    toolName: 'composeCreateLocalAccount',
    arguments: {},
  });
  assert.equal(firstCarve.ok, false);
  if (!firstCarve.ok) assert.equal(firstCarve.refusal, 'mcp_not_available');
  const secondCarve = await mcpApi.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    clientKey: 'mcp-flood',
    toolName: 'composeCreateLocalAccount',
    arguments: {},
  });
  assert.equal(secondCarve.ok, false);
  if (!secondCarve.ok) assert.equal(secondCarve.refusal, 'rate_limited');

  // Direct ServiceSurfaceController operation flood.
  const surfaceHarness = createServiceHarness();
  const surfaceApi = surfaceHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 1 } });
  const ctx = { ...httpCtx(), clientKey: 'surface-flood' };
  const firstHealth = await surfaceApi.serviceSurface.getHealth({ ctx });
  assert.equal(firstHealth.ok, true);
  const secondHealth = await surfaceApi.serviceSurface.getHealth({ ctx });
  assert.equal(secondHealth.ok, false);
  if (!secondHealth.ok) {
    assert.equal(secondHealth.refusal, 'rate_limited');
    assert.equal(secondHealth.httpStatus, 429);
  }
  assert.equal(surfaceHarness.logSink.records.at(-1)?.event, 'request.rate_limited');
  assert.equal(surfaceHarness.logSink.records.at(-1)?.operation, 'getHealth');
});

test('REV-03 timed-out mutation is ambiguous/partial, aborts signal, and stops continuation', async () => {
  const harness = createServiceHarness();
  let capturedSignal: AbortSignal | undefined;
  harness.override('backup.verifySnapshot', (input) => {
    capturedSignal = (input as { signal?: AbortSignal }).signal;
    return new Promise((resolve) => {
      setTimeout(() => {
        resolve(
          okOutcome({
            snapshotId: 'snap-1',
            verified: true,
            repositoryFormat: 'restic',
            manifest: {
              manifestVersion: 1,
              repositoryId: 'repo-1',
              wikiId: WIKI_A,
              tenantId: TENANT_A,
              provenance: {},
              affectedWikiIds: [WIKI_A],
              previousSnapshotId: null,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
            checkedAt: '2026-01-01T00:00:00.000Z',
          }),
        );
      }, 80);
    });
  });
  const api = harness.createApi({ limits: { overrides: { requestTimeoutSeconds: 0.02 } } });
  const ctx = httpCtx();
  const timedOut = await api.composition.composeRestoreStore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId: 'restore-1' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sessionAuth(ctx),
  });
  assert.equal(timedOut.ok, true);
  if (timedOut.ok) {
    const value = timedOut.value as unknown as Record<string, unknown>;
    assert.equal(value.ambiguous, true);
    assert.equal(value.timedOut, true);
    assert.equal(value.complete, false);
  }
  assert.ok(capturedSignal);
  assert.equal(capturedSignal?.aborted, true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(harness.callsFor('identity', 'authorizeSystemRestore').length, 0);
  assert.equal(harness.callsFor('publication', 'closePublicGatesForRestore').length, 0);
  assert.equal(harness.callsFor('backup', 'restoreStore').length, 0);
  assert.equal(harness.callsFor('catalog', 'applyRestoreQuarantineDirective').length, 0);

  // Gate closure resolving after timeout must not continue into restoreStore and must block the wiki.
  const gateHarness = createServiceHarness();
  gateHarness.override('publication.closePublicGatesForRestore', () =>
    new Promise((resolve) => {
      setTimeout(() => {
        resolve(
          okOutcome({
            directiveId: 'gate-1',
            restoreId: 'restore-1',
            affectedWikiIds: [WIKI_A],
            closedWikiIds: [WIKI_A],
            pendingWikiIds: [],
            complete: true,
            persistedAt: '2026-01-01T00:00:00.000Z',
          }),
        );
      }, 80);
    }),
  );
  const gateApi = gateHarness.createApi({ limits: { overrides: { requestTimeoutSeconds: 0.02 } } });
  const gateTimeout = await gateApi.composition.composeRestoreStore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId: 'restore-1' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sessionAuth(ctx),
  });
  assert.equal(gateTimeout.ok, true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(gateHarness.callsFor('backup', 'restoreStore').length, 0);
  assert.equal(gateApi.barrier.isBlocked(WIKI_A), true);
  const blocked = await gateApi.composition.composeQueryPublic({
    ctx,
    wikiId: WIKI_A,
    query: { text: 'x' },
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.refusal, 'quarantined');
});

test('REV-04 startup composition validates profile, process seam, and licence lint fail-closed', async () => {
  const invalidProfileHarness = createServiceHarness();
  invalidProfileHarness.override('deployment.validateDeploymentProfile', () =>
    refusalOutcome('licence_boundary_violation', undefined, 'dependencies'),
  );
  await assert.rejects(
    () => invalidProfileHarness.createApiAsync({ profileInput: validProfileInput() }),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'licence_boundary_violation' &&
      err.subject === 'dependencies',
  );
  assert.equal(invalidProfileHarness.callsFor('deployment', 'auditProcessSeam').length, 0);
  assert.equal(invalidProfileHarness.callsFor('deployment', 'runLicenceLint').length, 0);
  assert.equal(invalidProfileHarness.logSink.records.at(-1)?.operation, 'startup.compose');

  const invalidSeamHarness = createServiceHarness();
  invalidSeamHarness.override('deployment.auditProcessSeam', () =>
    refusalOutcome('licence_boundary_violation', 'process', undefined),
  );
  await assert.rejects(
    () => invalidSeamHarness.createApiAsync({ profileInput: validProfileInput() }),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'licence_boundary_violation' &&
      err.field === 'process',
  );
  assert.equal(invalidSeamHarness.callsFor('deployment', 'runLicenceLint').length, 0);

  const invalidEvidenceHarness = createServiceHarness();
  invalidEvidenceHarness.override('deployment.runLicenceLint', () =>
    refusalOutcome('validation_error', undefined, 'sourceOffer'),
  );
  await assert.rejects(
    () => invalidEvidenceHarness.createApiAsync({ profileInput: validProfileInput() }),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'validation_error' &&
      err.subject === 'sourceOffer',
  );

  const order: string[] = [];
  const validHarness = createServiceHarness();
  validHarness.override('deployment.validateDeploymentProfile', () => {
    order.push('validate');
    return okOutcome(validatedProfile());
  });
  validHarness.override('deployment.auditProcessSeam', () => {
    order.push('audit');
    return okOutcome({
      engine: 'gnosis',
      seam: 'separate_unmodified_process',
      linkedImport: false,
      wireContractOnly: true,
      moduleGraphDigest: 'module-digest',
      processLaunchDigest: 'launch-digest',
    });
  });
  validHarness.override('deployment.runLicenceLint', () => {
    order.push('lint');
    return okOutcome({
      deterministic: true,
      status: 'passed',
      censusDigest: 'census-digest',
      checkedDependencies: 3,
      engineSeam: 'separate_unmodified_process',
      noticePresent: true,
      sourceOfferPresent: true,
      moduleGraphDigest: 'module-digest',
      processLaunchDigest: 'launch-digest',
    });
  });
  const validApi = await validHarness.createApiAsync({ profileInput: validProfileInput() });
  assert.deepEqual(order, ['validate', 'audit', 'lint']);
  const readiness = await validApi.serviceSurface.getReadiness({ ctx: httpCtx() });
  assert.equal(readiness.ok, true);
  if (readiness.ok) assert.equal(readiness.value.ready, true);
});

test('REV-05 D-27 gate refusal and partial closure return ok partial with barrier and pending log', async () => {
  const refusalHarness = createServiceHarness();
  refusalHarness.override('publication.closePublicGatesForRestore', () =>
    refusalOutcome('upstream_unavailable'),
  );
  const refusalApi = refusalHarness.createApi();
  const ctx = httpCtx();
  const refusedGate = await refusalApi.composition.composeRestoreStore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId: 'restore-1' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sessionAuth(ctx),
  });
  assert.equal(refusedGate.ok, true, JSON.stringify(refusedGate));
  if (refusedGate.ok) {
    assert.equal(refusedGate.value.complete, false);
    assert.equal(refusedGate.value.restore, undefined);
    assert.deepEqual(refusedGate.value.blockedWikiIds, [WIKI_A]);
    assert.equal(refusedGate.value.quarantine[0]?.publicExposureBlocked, true);
    assert.equal(refusedGate.value.quarantine[0]?.state, 'refused');
  }
  assert.equal(refusalHarness.callsFor('backup', 'restoreStore').length, 0);
  const log = refusalHarness.logSink.records.at(-1);
  assert.equal(log?.event, 'restore.quarantine_pending');
  assert.equal(log?.operation, 'composeRestoreStore');
  assert.equal(log?.refusal, 'upstream_unavailable');
  const blocked = await refusalApi.composition.composeQueryPublic({
    ctx,
    wikiId: WIKI_A,
    query: { text: 'x' },
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.refusal, 'quarantined');

  const partialHarness = createServiceHarness();
  partialHarness.override('publication.closePublicGatesForRestore', () =>
    okOutcome({
      directiveId: 'gate-partial',
      restoreId: 'restore-1',
      affectedWikiIds: [WIKI_A],
      closedWikiIds: [],
      pendingWikiIds: [WIKI_A],
      complete: false,
      persistedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
  const partialApi = partialHarness.createApi();
  const partial = await partialApi.composition.composeRestoreStore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId: 'restore-1' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sessionAuth(ctx),
  });
  assert.equal(partial.ok, true);
  if (partial.ok) {
    assert.equal(partial.value.complete, false);
    assert.deepEqual(partial.value.blockedWikiIds, [WIKI_A]);
    assert.equal(partial.value.quarantine[0]?.publicExposureBlocked, true);
  }
  assert.equal(partialHarness.callsFor('backup', 'restoreStore').length, 0);
  assert.equal(partialApi.barrier.isBlocked(WIKI_A), true);
});

test('REV-06 validation order authenticates and authorizes before operation shape; MCP no pre-pipeline validation', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const malformedPath = `/v1/wikis/${WIKI_A}/snapshots`;
  const noAuth = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(JSON.stringify({ posture: 'direct' })),
    headers: { method: 'POST', path: malformedPath },
  });
  assert.equal(noAuth.ok, false);
  if (!noAuth.ok) {
    assert.equal(noAuth.refusal, 'unauthenticated');
    assert.equal(noAuth.httpStatus, 401);
  }
  assert.equal(harness.logSink.records.at(-1)?.refusal, 'unauthenticated');

  const forbiddenHarness = createServiceHarness();
  forbiddenHarness.override('identity.resolveAuthority', (input) => {
    const rec = input as Record<string, unknown>;
    const wiki = typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A;
    return okOutcome(ownerAuthority({ wikiId: wiki, role: 'viewer', principalId: 'acct-viewer', authorityRef: 'auth-viewer' }));
  });
  forbiddenHarness.override('identity.authorizeAction', () =>
    refusalOutcome('forbidden', undefined, 'wikiId'),
  );
  const forbiddenApi = forbiddenHarness.createApi();
  const unauthorizedMalformed = await forbiddenApi.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        credential: { kind: 'device_token', token: 'secret-device-token' },
      }),
    ),
    headers: { method: 'POST', path: malformedPath },
  });
  assert.equal(unauthorizedMalformed.ok, false);
  if (!unauthorizedMalformed.ok) {
    assert.equal(unauthorizedMalformed.refusal, 'forbidden');
    assert.equal(unauthorizedMalformed.httpStatus, 403);
  }
  assert.equal(forbiddenHarness.callsFor('backup', 'writeSnapshot').length, 0);
  assert.equal(forbiddenHarness.logSink.records.at(-1)?.refusal, 'forbidden');

  // MCP malformed tool args without credential are unauthenticated, not schema errors.
  const mcp = await api.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    toolName: 'backup.snapshot.write',
    arguments: {},
  });
  assert.equal(mcp.ok, false);
  if (!mcp.ok) {
    assert.equal(mcp.refusal, 'unauthenticated');
    assert.equal(mcp.httpStatus, 401);
  }
  // With authenticated authorization failure, MCP malformed args are forbidden rather than schema errors.
  const mcpForbidden = await forbiddenApi.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    toolName: 'backup.snapshot.write',
    arguments: { credential: { kind: 'device_token', token: 'secret-device-token' }, wikiId: WIKI_A },
  });
  assert.equal(mcpForbidden.ok, false);
  if (!mcpForbidden.ok) assert.equal(mcpForbidden.refusal, 'forbidden');
});

test('REV-07 databaseId is one-time only and excluded from coordination and observation', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  const auth = ownerAuth();
  const first = await api.composition.composeGetTenantRecord({
    ctx,
    auth,
    command: { tenantId: TENANT_A },
    localWikiId: WIKI_A,
  });
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.value.databaseId, 'db-locator-secret-one-time');
  const second = await api.composition.composeGetTenantRecord({
    ctx,
    auth,
    command: { tenantId: TENANT_A },
    localWikiId: WIKI_A,
  });
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal('databaseId' in (second.value as unknown as Record<string, unknown>), false);
  }
  const coordination = await api.composition.composeCoordinateTenantDeletion({
    ctx,
    auth,
    profile: validatedProfile(),
    wikiId: WIKI_A,
  });
  assert.equal(coordination.ok, true);
  if (coordination.ok) {
    assert.equal(coordination.value.state, 'coordinated');
    assert.equal(coordination.value.complete, true);
    assert.ok(coordination.value.tenant);
    assert.equal(
      'databaseId' in (coordination.value.tenant as unknown as Record<string, unknown>),
      false,
    );
  }
  assert.equal(JSON.stringify(harness.logSink.records).includes('db-locator-secret-one-time'), false);

  const observeHarness = createServiceHarness();
  observeHarness.override('deployment.verifyTenantProvisioning', () =>
    okOutcome({
      tenantId: TENANT_A,
      wikiId: WIKI_A,
      tenantState: 'active',
      region: 'us-east',
      regionPolicyDigest: 'region-digest',
      databaseLocatorPresent: true,
      databaseId: 'db-locator-secret-one-time',
      encryptionLevel: 'client_escrow_wrapped',
      keyState: 'active',
      escrowPresent: true,
      deletionProof: 'drop_tenant_database',
      instanceRevisitPolicy: validatedProfile().instanceRevisitPolicy,
      backupOnly: false,
      publicationEligible: false,
    }),
  );
  const observeApi = observeHarness.createApi();
  const placement = {
    __brand: 'TenantPlacement',
    region: 'us-east',
    regionPolicyDigest: 'region-digest',
    databaseIsolation: 'one_database_per_tenant_shared_cluster',
    instanceRevisitPolicy: validatedProfile().instanceRevisitPolicy,
  } as never;
  const ownerResult = await observeApi.composition.composeVerifyTenantProvisioning({
    ctx: { ...httpCtx(), surface: 'internal' as never },
    auth: ownerAuth(),
    profile: validatedProfile(),
    placement,
    tenantId: TENANT_A,
  });
  assert.equal(ownerResult.ok, true);
  if (ownerResult.ok) {
    assert.equal('databaseId' in (ownerResult.value as unknown as Record<string, unknown>), false);
  }
  const editorResult = await observeApi.composition.composeVerifyTenantProvisioning({
    ctx: { ...httpCtx(), surface: 'internal' as never },
    auth: editorAuth(),
    profile: validatedProfile(),
    placement,
    tenantId: TENANT_A,
  });
  assert.equal(editorResult.ok, false);
  if (!editorResult.ok) assert.equal(editorResult.refusal, 'forbidden');
  const viewerResult = await observeApi.composition.composeVerifyTenantProvisioning({
    ctx: { ...httpCtx(), surface: 'internal' as never },
    auth: viewerAuth(),
    profile: validatedProfile(),
    placement,
    tenantId: TENANT_A,
  });
  assert.equal(viewerResult.ok, false);
  if (!viewerResult.ok) assert.equal(viewerResult.refusal, 'forbidden');
});

test('REV-08 MCP arguments are byte/depth bounded even when raw bytes are present', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const tooLarge = {
    wikiId: WIKI_A,
    posture: 'direct',
    padding: 'x'.repeat(api.limits.bodyBytesMax() + 10),
  };
  const oversize = await api.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    toolName: 'backup.snapshot.write',
    arguments: tooLarge,
  });
  assert.equal(oversize.ok, false);
  if (!oversize.ok) {
    assert.equal(oversize.refusal, 'payload_too_large');
    assert.equal(oversize.field, 'body');
  }
  const deep: Record<string, unknown> = {};
  let cursor = deep;
  for (let i = 0; i < 300; i += 1) {
    const next: Record<string, unknown> = {};
    cursor.child = next;
    cursor = next;
  }
  const deepResult = await api.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    toolName: 'backup.snapshot.write',
    arguments: deep,
  });
  assert.equal(deepResult.ok, false);
  if (!deepResult.ok) {
    assert.equal(deepResult.refusal, 'validation_error');
    assert.equal(deepResult.field, 'body');
  }
});

test('REV-09 path binding authoritative; conflicts/undeclared targets rejected; tenant route requires local metadata', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const cred = { kind: 'device_token', token: 'secret-device-token' };

  const conflictingWiki = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(JSON.stringify({ credential: cred, posture: 'direct', wikiId: WIKI_B })),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/snapshots` },
  });
  assert.equal(conflictingWiki.ok, false);
  if (!conflictingWiki.ok) {
    assert.equal(conflictingWiki.refusal, 'validation_error');
    assert.equal(conflictingWiki.field, 'wikiId');
  }
  assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 0);
  assert.equal(harness.logSink.records.at(-1)?.operation, 'composeBackupSnapshot');
  assert.equal(harness.logSink.records.at(-1)?.field, 'wikiId');

  const undeclaredTarget = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({ credential: cred, posture: 'direct', targetWikiId: WIKI_B }),
    ),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/snapshots` },
  });
  assert.equal(undeclaredTarget.ok, false);
  if (!undeclaredTarget.ok) {
    assert.equal(undeclaredTarget.refusal, 'validation_error');
    assert.equal(undeclaredTarget.field, 'targetWikiId');
  }
  const conflictingLocal = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({ credential: cred, posture: 'direct', localWikiId: WIKI_B }),
    ),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/snapshots` },
  });
  assert.equal(conflictingLocal.ok, false);
  if (!conflictingLocal.ok) {
    assert.equal(conflictingLocal.refusal, 'validation_error');
    assert.equal(conflictingLocal.field, 'localWikiId');
  }

  const tenantNoMeta = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(JSON.stringify({ credential: cred, command: { tenantId: TENANT_A } })),
    headers: { method: 'GET', path: `/v1/tenants/${TENANT_A}` },
  });
  assert.equal(tenantNoMeta.ok, false);
  if (!tenantNoMeta.ok) {
    assert.equal(tenantNoMeta.refusal, 'validation_error');
    assert.equal(tenantNoMeta.field, 'localWikiId');
  }
  const tenantWithMeta = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({ credential: cred, command: { tenantId: TENANT_A }, localWikiId: WIKI_A }),
    ),
    headers: { method: 'GET', path: `/v1/tenants/${TENANT_A}` },
  });
  assert.equal(tenantWithMeta.ok, true, JSON.stringify(tenantWithMeta));

  const mcpUndeclared = await api.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    toolName: 'backup.snapshot.write',
    arguments: {
      credential: cred,
      wikiId: WIKI_A,
      posture: 'direct',
      targetWikiId: WIKI_B,
    },
  });
  assert.equal(mcpUndeclared.ok, false);
  if (!mcpUndeclared.ok) {
    assert.equal(mcpUndeclared.refusal, 'validation_error');
    assert.equal(mcpUndeclared.field, 'targetWikiId');
  }
});

test('REV-10 composeQuarantineWiki retry reads durable status, validates directive mapping, and rejects gaps', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  const happy = await api.composition.composeQuarantineWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreRef: 'restore-1',
  });
  assert.equal(happy.ok, true, JSON.stringify(happy));
  if (happy.ok) assert.equal(happy.value.state, 'quarantined');
  assert.equal(harness.callsFor('backup', 'getRestoreStatus').length, 1);
  const applyInput = harness.callsFor('catalog', 'applyRestoreQuarantineDirective').at(-1) as Record<string, unknown>;
  const directive = applyInput.directive as Record<string, unknown>;
  assert.equal(directive.restoreId, 'restore-1');
  assert.deepEqual(directive.affectedWikiIds, [WIKI_A]);
  assert.equal(directive.issuedAt, '2026-01-01T00:00:00.000Z');
  assert.equal((applyInput.authorization as Record<string, unknown>).restoreId, 'restore-1');

  const pathLike = await api.composition.composeQuarantineWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreRef: '../etc/passwd',
  });
  assert.equal(pathLike.ok, false);
  if (!pathLike.ok) {
    assert.equal(pathLike.refusal, 'validation_error');
    assert.equal(pathLike.field, 'restoreRef');
  }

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
  const baseStatus = (overrides: Record<string, unknown> = {}) => ({
    restoreId: 'restore-1',
    snapshotId: 'snap-1',
    wikiId: WIKI_A,
    affectedWikiIds: [WIKI_A],
    quarantinedWikiIds: [WIKI_A],
    reconciledWikiIds: [],
    quarantine: baseQuarantine,
    restoreAuthorization: {
      restoreAuthorityId: 'restore-authority-1',
      restoreId: 'restore-1',
      affectedWikiIds: [WIKI_A],
      authorityKind: 'system_operator',
      issuedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      state: 'active',
    },
    restoreResult: {
      restoreId: 'restore-1',
      repositoryId: 'repo-1',
      snapshotId: 'snap-1',
      wikiId: WIKI_A,
      affectedWikiIds: [WIKI_A],
      scope: 'whole_store',
      state: 'quarantined',
      quarantine: baseQuarantine,
      provenance: {
        wikiId: WIKI_A,
        wikiName: 'Test Wiki',
        watermark: 'wm-restored',
        format: 'provident-graph/1',
        formatVersion: 1,
        perItemRevisions: [],
        counts: { documents: 1, facts: 0, ignoredUnknown: 0 },
        capturedAt: '2026-01-01T00:00:00.000Z',
      },
      restoredAt: '2026-01-01T00:00:00.000Z',
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
  const gapHarness = createServiceHarness();
  const gapApi = gapHarness.createApi();
  gapHarness.override('backup.getRestoreStatus', (input) => {
    const rec = input as Record<string, unknown>;
    void rec;
    return okOutcome(
      baseStatus({
        quarantine: {
          ...baseQuarantine,
          durable: false,
        },
      }),
    );
  });
  const gap = await gapApi.composition.composeQuarantineWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreRef: 'restore-1',
  });
  assert.equal(gap.ok, false);
  if (!gap.ok) {
    assert.equal(gap.refusal, 'validation_error');
    assert.equal(gap.field, 'restore.quarantine');
  }
  assert.equal(gapHarness.callsFor('catalog', 'applyRestoreQuarantineDirective').length, 0);
  assert.equal(gapApi.barrier.isBlocked(WIKI_A), true);

  const mismatchHarness = createServiceHarness();
  mismatchHarness.override('backup.getRestoreStatus', () =>
    okOutcome(
      baseStatus({
        quarantine: { ...baseQuarantine, affectedWikiIds: [WIKI_B] },
      }),
    ),
  );
  const mismatchApi = mismatchHarness.createApi();
  const mismatch = await mismatchApi.composition.composeQuarantineWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreRef: 'restore-1',
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) {
    assert.equal(mismatch.refusal, 'validation_error');
    assert.equal(mismatch.field, 'restore.quarantine');
  }
  assert.equal(mismatchHarness.callsFor('catalog', 'applyRestoreQuarantineDirective').length, 0);
});

test('REV-13 nested keyAuthorities and targetAccess.authority are strictly validated before ports', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  const malformedAuthority = {
    authorityRef: 'auth-1',
    principalId: 'acct-owner',
    tenantId: TENANT_A,
    wikiId: WIKI_A,
    role: 'editor',
    encryptionLevel: 'public',
    authMethod: 'local_password',
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  const badShape = await api.composition.composeRestoreStore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId: 'restore-1' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sessionAuth(ctx),
    keyAuthorities: [{ ...malformedAuthority, extraKey: true } as never],
  });
  assert.equal(badShape.ok, false);
  if (!badShape.ok) {
    assert.equal(badShape.refusal, 'validation_error');
    assert.equal(badShape.field, 'keyAuthorities');
  }
  const badRole = await api.composition.composeRestoreStore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId: 'restore-1' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sessionAuth(ctx),
    keyAuthorities: [malformedAuthority as never],
  });
  assert.equal(badRole.ok, false);
  if (!badRole.ok) {
    assert.equal(badRole.refusal, 'validation_error');
    assert.equal(badRole.field, 'keyAuthorities');
  }
  const foreign = await api.composition.composeRestoreStore({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId: 'restore-1' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: sessionAuth(ctx),
    keyAuthorities: [{ ...malformedAuthority, wikiId: WIKI_B, role: 'owner' } as never],
  });
  assert.equal(foreign.ok, false);
  if (!foreign.ok) {
    assert.equal(foreign.field, 'keyAuthorities');
  }
  assert.equal(harness.callsFor('backup', 'verifySnapshot').length, 0);
  assert.equal(harness.callsFor('backup', 'restoreStore').length, 0);

  const badTargetAuthority = await api.composition.composeCreateLiveLink({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    command: {
      sourceWikiId: WIKI_A,
      targetWikiId: WIKI_B,
      direction: 'local_to_remote',
      targetAccess: {
        mode: 'authority',
        authority: { ...malformedAuthority, wikiId: WIKI_B, role: 'owner', extra: true },
      } as never,
    },
  });
  assert.equal(badTargetAuthority.ok, false);
  if (!badTargetAuthority.ok) {
    assert.equal(badTargetAuthority.refusal, 'validation_error');
    assert.equal(badTargetAuthority.field, 'targetAccess');
  }
  const wrongTargetAuthority = await api.composition.composeCreateLiveLink({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    command: {
      sourceWikiId: WIKI_A,
      targetWikiId: WIKI_B,
      direction: 'local_to_remote',
      targetAccess: {
        mode: 'authority',
        authority: { ...malformedAuthority, wikiId: WIKI_A, role: 'owner' },
      } as never,
    },
  });
  assert.equal(wrongTargetAuthority.ok, false);
  if (!wrongTargetAuthority.ok) {
    assert.equal(wrongTargetAuthority.refusal, 'validation_error');
    assert.equal(wrongTargetAuthority.field, 'targetAccess');
  }
  assert.equal(harness.callsFor('interlink', 'createLiveLink').length, 0);
});

test('REV-14 coordinate tenant deletion prevalidates profile and returns explicit partial on post-mutation deployment refusal', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  const forgedProfile = { ...validatedProfile(), regionPolicy: undefined };
  const badProfile = await api.composition.composeCoordinateTenantDeletion({
    ctx,
    auth: ownerAuth(),
    profile: forgedProfile as never,
    wikiId: WIKI_A,
  });
  assert.equal(badProfile.ok, false);
  if (!badProfile.ok) {
    assert.equal(badProfile.refusal, 'validation_error');
    assert.equal(badProfile.field, 'profile');
  }
  assert.equal(harness.callsFor('publication', 'requestWikiDeletion').length, 0);

  harness.override('deployment.coordinateTenantDeletionRequest', () =>
    refusalOutcome('upstream_unavailable'),
  );
  const partial = await api.composition.composeCoordinateTenantDeletion({
    ctx,
    auth: ownerAuth(),
    profile: validatedProfile(),
    wikiId: WIKI_A,
  });
  assert.equal(partial.ok, true, JSON.stringify(partial));
  if (partial.ok) {
    assert.equal(partial.value.state, 'partial');
    assert.equal(partial.value.complete, false);
    assert.equal(partial.value.lastRefusal, 'upstream_unavailable');
    assert.ok(partial.value.sweep);
    assert.equal(verifyPublicationDeletionGate(partial.value.deletionGate), true);
  }
  assert.equal(harness.callsFor('publication', 'requestWikiDeletion').length, 1);
  const log = harness.logSink.records.at(-1);
  assert.equal(log?.event, 'tenant_deletion.partial');
  assert.equal(log?.operation, 'composeCoordinateTenantDeletion');
  assert.equal(log?.refusal, 'upstream_unavailable');
});

test('REV-15 log emitter sanitizes hostile operation/event/refusal/ids and maps step.lastRefusal canonically', async () => {
  const limits = new LimitsAdapter();
  const sink = new MemorySink();
  const log = new RedactedLogEmitter(sink, limits);
  log.refusal({
    level: 'warn',
    event: 'bad/event /etc/zodiac',
    operation: '/etc/zodiac/op' as never,
    refusal: 'TraceUnavailable' as never,
    ids: {
      requestId: '/etc/zodiac/request',
      correlationId: 'c'.repeat(limits.correlationIdBytesMax() + 50),
    },
    field: '/etc/zodiac/field',
    subject: 'bad/subject',
    detail: { secretToken: 'secret-capability-token', deferred: true },
  });
  const record = sink.records[0];
  assert.ok(record);
  assert.equal(record.operation, 'transport.preparse');
  assert.equal(record.event, 'request.internal_error');
  assert.equal(record.refusal, 'internal_error');
  assert.equal(record.level, 'error');
  assert.equal(record.correlationId, 'redacted-correlation');
  assert.equal(record.requestId, 'redacted-request');
  assert.equal(record.field, undefined);
  assert.equal(record.subject, undefined);
  assert.equal(log.assertNeverLogFields(record), true);
  const text = JSON.stringify(record);
  assert.equal(text.includes('/etc/zodiac'), false);
  assert.equal(text.includes('secret-capability-token'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(record.detail ?? {}), 'utf8') <= limits.logDetailBytesMax());

  log.event({
    level: 'warn',
    event: 'valid.event',
    operation: 'composeQueryPublic',
    refusal: 'HopLimitExceeded' as never,
    ids: { requestId: 'req-1', correlationId: 'corr-1' },
    detail: { deferred: true },
  });
  const eventRecord = sink.records[1];
  assert.equal(eventRecord?.refusal, 'internal_error');
  assert.equal(eventRecord?.operation, 'composeQueryPublic');
  assert.equal(log.assertNeverLogFields(eventRecord as never), true);

  const harness = createServiceHarness();
  harness.override('publication.runDeletionSweep', (input) => {
    const rec = input as Record<string, unknown>;
    const wikiId = typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A;
    return okOutcome({
      sweepId: 'sweep-1',
      wikiId,
      tenantId: TENANT_A,
      state: 'in_progress',
      requestedAt: '2026-01-01T00:00:00.000Z',
      retentionWindowDays: 30,
      earliestFinalizeAt: '2026-01-31T00:00:00.000Z',
      gateClosed: true,
      sweepInitialized: true,
      steps: [
        {
          step: 'discovery_withdrawal',
          status: 'failed',
          attempts: 1,
          lastRefusal: 'TraceUnavailable',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      catalogPublicRowsWithdrawn: true,
      privateRowsPurged: false,
      discoveryWithdrawn: false,
      tombstonePropagation: 'pending',
      completionBlockedBy: ['step_failed'],
    });
  });
  const api = harness.createApi();
  const sweep = await api.composition.composeRunDeletionSweep({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(sweep.ok, true);
  const sweepLog = harness.logSink.records.find((r) => r.event === 'sweep.step_failed');
  assert.ok(sweepLog);
  assert.equal(sweepLog?.refusal, 'internal_error');
  assert.equal(sweepLog?.subject, 'discovery_withdrawal');
});


test('REV-16 notification batch delay is publication-owned and separate from real-time feed', async () => {
  const defaultLimits = new LimitsAdapter();
  assert.equal(defaultLimits.notificationBatchDelaySeconds(), 300);
  assert.equal(defaultLimits.changeEventMaxDelaySeconds(), 0);
  assert.equal(defaultLimits.validateConfig().ok, true);
  const configuredLimits = new LimitsAdapter({ overrides: { notificationBatchDelaySeconds: 600 } });
  const invalidOverride = configuredLimits.validateConfig();
  assert.equal(invalidOverride.ok, false);
  if (!invalidOverride.ok) {
    assert.equal(invalidOverride.refusal, 'validation_error');
    assert.equal(invalidOverride.subject, 'notification_batch_delay_seconds');
  }
  assert.equal(configuredLimits.notificationBatchDelaySeconds(), 300);
  const harness = createServiceHarness();
  assert.throws(
    () => harness.createApi({ limits: { overrides: { notificationBatchDelaySeconds: 600 } } }),
    (err: unknown) => err instanceof ServiceApiStartupError && err.subject === 'notification_batch_delay_seconds',
  );
  const api = harness.createApi();
  const changes = await api.composition.composePullPublishedChanges({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(changes.ok, true);
  if (changes.ok) {
    assert.equal(changes.value.events[0]?.enqueuedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(changes.value.events[0]?.releasedAt, '2026-01-01T00:00:00.000Z');
  }
  const notifications = await api.composition.composePullNotificationBatches({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(notifications.ok, true);
  if (notifications.ok) {
    // Publication owns deliverAfter; service-api forwards the canonical/config limit configuration and does not override it.
    assert.equal(notifications.value.batches[0]?.deliverAfter, '2026-01-01T00:05:00.000Z');
  }
  const input = harness.callsFor('publication', 'pullNotificationBatches').at(-1) as Record<string, unknown>;
  assert.equal(input.limit, api.limits.pageSizeDefault());
});
