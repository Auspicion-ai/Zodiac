import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHarness,
  httpCtx,
  ownerAuth,
  sessionAuth,
  validatedProfile,
  okOutcome,
  refusalOutcome,
  WIKI_A,
  WIKI_B,
  TENANT_A,
  TENANT_B,
} from './harness.ts';
import {
  createServiceApi,
  createServiceApiAsync,
  createServiceIdGenerator,
  LimitsAdapter,
  RateLimiter,
  ServiceApiStartupError,
} from '../../src/service-api/index.ts';
import { parsedRequest } from './harness.ts';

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

function validPlacement(profile = validatedProfile()) {
  return {
    __brand: 'TenantPlacement',
    region: 'us-east',
    regionPolicyDigest: profile.regionPolicy.policyDigest,
    databaseIsolation: 'one_database_per_tenant_shared_cluster',
    instanceRevisitPolicy: profile.instanceRevisitPolicy,
  } as never;
}

function depsFor(harness: ReturnType<typeof createServiceHarness>, extra: Record<string, unknown> = {}) {
  return {
    identity: harness.identity,
    keyCustody: harness.keyCustody,
    gnosis: harness.gnosis,
    backup: harness.backup,
    catalog: harness.catalog,
    publication: harness.publication,
    discovery: harness.discovery,
    interlink: harness.interlink,
    crossInstance: harness.crossInstance,
    deployment: harness.deployment,
    clock: { now: () => '2026-01-01T00:00:00.000Z' },
    ids: createServiceIdGenerator(),
    logSink: harness.logSink,
    ...extra,
  };
}

test('REV2-01 quarantine retry requires restoreRef, rejects caller evidence, and requires durable authorization/result', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  const cred = { kind: 'device_token', token: 'secret-device-token' };

  const missingRef = await api.composition.composeQuarantineWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(missingRef.ok, false);
  if (!missingRef.ok) {
    assert.equal(missingRef.refusal, 'validation_error');
    assert.equal(missingRef.field, 'restoreRef');
  }
  assert.equal(harness.callsFor('backup', 'getRestoreStatus').length, 0);

  const extraEvidence = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        credential: cred,
        restoreRef: 'restore-1',
        restoreAuthorization: {
          restoreAuthorityId: 'forged',
          restoreId: 'restore-1',
          affectedWikiIds: [WIKI_A],
          authorityKind: 'system_operator',
          issuedAt: '2026-01-01T00:00:00.000Z',
          expiresAt: '2099-01-01T00:00:00.000Z',
          state: 'active',
        },
      }),
    ),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/quarantine` },
  });
  assert.equal(extraEvidence.ok, false);
  if (!extraEvidence.ok) {
    assert.equal(extraEvidence.refusal, 'validation_error');
    assert.equal(extraEvidence.field, 'restoreAuthorization');
  }
  assert.equal(harness.callsFor('backup', 'getRestoreStatus').length, 0);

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
  const baseAuthorization = {
    restoreAuthorityId: 'restore-authority-1',
    restoreId: 'restore-1',
    affectedWikiIds: [WIKI_A],
    authorityKind: 'system_operator' as const,
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    state: 'active' as const,
  };
  const baseStatus = (overrides: Record<string, unknown> = {}) => ({
    restoreId: 'restore-1',
    snapshotId: 'snap-1',
    wikiId: WIKI_A,
    affectedWikiIds: [WIKI_A],
    quarantinedWikiIds: [WIKI_A],
    reconciledWikiIds: [],
    quarantine: baseQuarantine,
    restoreAuthorization: baseAuthorization,
    restoreResult: baseResult,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  // Missing durable authorization -> validation_error restore.quarantine, barrier retained, no catalog apply.
  const noAuthHarness = createServiceHarness();
  noAuthHarness.override('backup.getRestoreStatus', () => {
    const status = baseStatus();
    delete (status as Record<string, unknown>).restoreAuthorization;
    return okOutcome(status);
  });
  const noAuthApi = noAuthHarness.createApi();
  const noAuth = await noAuthApi.composition.composeQuarantineWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreRef: 'restore-1',
  });
  assert.equal(noAuth.ok, false);
  if (!noAuth.ok) {
    assert.equal(noAuth.refusal, 'validation_error');
    assert.equal(noAuth.field, 'restore.quarantine');
  }
  assert.equal(noAuthHarness.callsFor('catalog', 'applyRestoreQuarantineDirective').length, 0);
  assert.equal(noAuthApi.barrier.isBlocked(WIKI_A), true);

  // Wrong kind/state/expiry/restoreId/coverage -> forbidden restore.authority, barrier retained.
  const forbiddenCases: Array<[string, Record<string, unknown>]> = [
    ['expired', { restoreAuthorization: { ...baseAuthorization, expiresAt: '2000-01-01T00:00:00.000Z' } }],
    ['wrong-kind', { restoreAuthorization: { ...baseAuthorization, authorityKind: 'tenant_owner' } }],
    ['wrong-state', { restoreAuthorization: { ...baseAuthorization, state: 'revoked' } }],
    ['wrong-restoreId', { restoreAuthorization: { ...baseAuthorization, restoreId: 'restore-other' } }],
    ['wrong-coverage', { restoreAuthorization: { ...baseAuthorization, affectedWikiIds: [WIKI_B] } }],
  ];
  for (const [label, overrides] of forbiddenCases) {
    const forbiddenHarness = createServiceHarness();
    forbiddenHarness.override('backup.getRestoreStatus', () => okOutcome(baseStatus(overrides)));
    const forbiddenApi = forbiddenHarness.createApi();
    const forbidden = await forbiddenApi.composition.composeQuarantineWiki({
      ctx,
      auth: ownerAuth(),
      wikiId: WIKI_A,
      restoreRef: 'restore-1',
    });
    assert.equal(forbidden.ok, false, label);
    if (!forbidden.ok) {
      assert.equal(forbidden.refusal, 'forbidden', label);
      assert.equal(forbidden.subject, 'restore.authority', label);
    }
    assert.equal(forbiddenHarness.callsFor('catalog', 'applyRestoreQuarantineDirective').length, 0, label);
    assert.equal(forbiddenApi.barrier.isBlocked(WIKI_A), true, label);
  }

  // Gap/malformed shape (result coverage mismatch) -> validation_error restore.quarantine.
  const gapResultHarness = createServiceHarness();
  gapResultHarness.override('backup.getRestoreStatus', () =>
    okOutcome(baseStatus({ restoreResult: { ...baseResult, affectedWikiIds: [WIKI_B] } })),
  );
  const gapResultApi = gapResultHarness.createApi();
  const gapResult = await gapResultApi.composition.composeQuarantineWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreRef: 'restore-1',
  });
  assert.equal(gapResult.ok, false);
  if (!gapResult.ok) {
    assert.equal(gapResult.refusal, 'validation_error');
    assert.equal(gapResult.field, 'restore.quarantine');
  }
  assert.equal(gapResultHarness.callsFor('catalog', 'applyRestoreQuarantineDirective').length, 0);
  assert.equal(gapResultApi.barrier.isBlocked(WIKI_A), true);

  // Forged restoreResult provenance -> validation_error restore.quarantine.
  const forgedResultHarness = createServiceHarness();
  forgedResultHarness.override('backup.getRestoreStatus', () =>
    okOutcome(
      baseStatus({
        restoreResult: {
          ...baseResult,
          provenance: { ...baseResult.provenance, watermark: '' },
        },
      }),
    ),
  );
  const forgedResultApi = forgedResultHarness.createApi();
  const forgedResult = await forgedResultApi.composition.composeQuarantineWiki({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreRef: 'restore-1',
  });
  assert.equal(forgedResult.ok, false);
  if (!forgedResult.ok) {
    assert.equal(forgedResult.refusal, 'validation_error');
    assert.equal(forgedResult.field, 'restore.quarantine');
  }
  assert.equal(forgedResultHarness.callsFor('catalog', 'applyRestoreQuarantineDirective').length, 0);
  assert.equal(forgedResultApi.barrier.isBlocked(WIKI_A), true);
});

test('REV2-02 startup validates every path, ignores caller seamAudit, and fails closed on forged/null profiles', async () => {
  const forged = { __brand: 'ValidatedDeploymentProfile' };
  const forgedHarness = createServiceHarness();
  await assert.rejects(
    () => createServiceApiAsync(depsFor(forgedHarness, { profile: forged as never })),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'validation_error' &&
      err.field === 'profile',
  );
  assert.equal(forgedHarness.callsFor('deployment', 'validateDeploymentProfile').length, 1);
  assert.equal(forgedHarness.callsFor('deployment', 'auditProcessSeam').length, 0);
  assert.equal(forgedHarness.logSink.records.at(-1)?.operation, 'startup.compose');
  assert.equal(forgedHarness.logSink.records.at(-1)?.field, 'profile');

  const nullHarness = createServiceHarness();
  await assert.rejects(
    () => createServiceApiAsync(depsFor(nullHarness, { profile: null })),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'validation_error' &&
      err.field === 'profile',
  );
  assert.equal(nullHarness.callsFor('deployment', 'validateDeploymentProfile').length, 0);
  assert.equal(nullHarness.logSink.records.at(-1)?.field, 'profile');

  const syncHarness = createServiceHarness();
  const api = createServiceApi(depsFor(syncHarness, { profile: validatedProfile() }));
  await api;
  assert.equal(syncHarness.callsFor('deployment', 'validateDeploymentProfile').length, 1);
  assert.equal(syncHarness.callsFor('deployment', 'auditProcessSeam').length, 1);
  assert.equal(syncHarness.callsFor('deployment', 'runLicenceLint').length, 1);
  const health = await api.serviceSurface.getHealth({ ctx: httpCtx() });
  assert.equal(health.ok, true);
  if (health.ok) assert.equal(health.value.status, 'ok');

  const rawProfileHarness = createServiceHarness();
  const rawApi = await createServiceApiAsync(
    depsFor(rawProfileHarness, { profile: validProfileInput() as never }),
  );
  assert.equal(rawProfileHarness.callsFor('deployment', 'validateDeploymentProfile').length, 1);
  assert.equal(rawProfileHarness.callsFor('deployment', 'auditProcessSeam').length, 1);
  assert.equal(rawProfileHarness.callsFor('deployment', 'runLicenceLint').length, 1);
  assert.equal(await rawApi.serviceSurface.getReadiness({ ctx: httpCtx() }).then((e) => e.ok), true);

  const seamHarness = createServiceHarness();
  const seamApi = await createServiceApiAsync(
    depsFor(seamHarness, {
      profile: validatedProfile(),
      seamAudit: { seam: 'invalid' } as never,
    }),
  );
  assert.equal(seamHarness.callsFor('deployment', 'auditProcessSeam').length, 1);
  assert.equal(await seamApi.serviceSurface.getReadiness({ ctx: httpCtx() }).then((e) => e.ok), true);
});

test('REV2-03 localWikiId is validated before authentication and never falls back to targetWikiId', async () => {
  const harness = createServiceHarness();
  const resolved: string[] = [];
  harness.override('identity.resolveAuthority', (input) => {
    const rec = input as Record<string, unknown>;
    const wiki = typeof rec.wikiId === 'string' ? rec.wikiId : '';
    resolved.push(wiki);
    return okOutcome(ownerAuth({ wikiId: wiki, tenantId: TENANT_A }).authority);
  });
  const api = harness.createApi();
  const credential = { kind: 'device_token', token: 'secret-device-token' };
  for (const localWikiId of [undefined, '', '../remote', 123]) {
    const body: Record<string, unknown> = {
      credential,
      targetWikiId: 'remote-unknown',
      path: 'searchability',
    };
    if (localWikiId !== undefined) body.localWikiId = localWikiId;
    const env = await api.httpAdapter.handle({
      bytes: new TextEncoder().encode(JSON.stringify(body)),
      headers: { method: 'POST', path: '/v1/cross-instance/published/remote-unknown/gate' },
    });
    assert.equal(env.ok, false);
    if (!env.ok) {
      assert.equal(env.refusal, 'validation_error');
      assert.equal(env.httpStatus, 400);
      assert.equal(env.field, 'localWikiId');
    }
  }
  assert.equal(resolved.length, 0);
  assert.equal(harness.callsFor('identity', 'authenticateDeviceToken').length, 0);
  assert.equal(harness.logSink.records.at(-1)?.operation, 'composeCrossInstancePublicGate');
  assert.equal(harness.logSink.records.at(-1)?.field, 'localWikiId');

  const okEnv = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        credential,
        localWikiId: WIKI_A,
        targetWikiId: 'remote-unknown',
        path: 'searchability',
      }),
    ),
    headers: { method: 'POST', path: '/v1/cross-instance/published/remote-unknown/gate' },
  });
  assert.equal(okEnv.ok, true);
  assert.deepEqual(resolved, [WIKI_A]);
});

test('REV2-04 databaseId is one-time via identity durable state with no service-api ledger', async () => {
  const harness = createServiceHarness();
  const api1 = harness.createApi();
  const api2 = harness.createApi();
  const ctx = httpCtx();
  const auth = ownerAuth();
  const first = await api1.composition.composeGetTenantRecord({
    ctx,
    auth,
    command: { tenantId: TENANT_A },
    localWikiId: WIKI_A,
  });
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.value.databaseId, 'db-locator-secret-one-time');
  const second = await api2.composition.composeGetTenantRecord({
    ctx,
    auth,
    command: { tenantId: TENANT_A },
    localWikiId: WIKI_A,
  });
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal('databaseId' in (second.value as unknown as Record<string, unknown>), false);
  }
  assert.equal(harness.callsFor('identity', 'getTenantRecord').length, 2);
  assert.equal(JSON.stringify(harness.logSink.records).includes('db-locator-secret-one-time'), false);
});

test('REV2-05 backup timeout propagates explicit signal, aborts, and never classifies unproven additive timeout as deferred', async () => {
  const harness = createServiceHarness();
  const signals: AbortSignal[] = [];
  let commits = 0;
  harness.override('backup.writeSnapshot', (input) => {
    const s = (input as { signal?: AbortSignal }).signal;
    if (s) signals.push(s);
    return new Promise((resolve) => {
      setTimeout(() => {
        if (signals.at(-1)?.aborted) {
          resolve(refusalOutcome('upstream_unavailable'));
          return;
        }
        commits += 1;
        resolve(
          okOutcome({
            status: 'written',
            snapshot: {
              snapshotId: 'snap-1',
              repositoryId: 'repo-1',
              manifest: {
                manifestVersion: 1,
                repositoryId: 'repo-1',
                wikiId: WIKI_A,
                tenantId: TENANT_A,
                provenance: {},
                previousSnapshotId: null,
                createdAt: '2026-01-01T00:00:00.000Z',
              },
              repositoryFormat: 'restic',
              chunking: 'content-defined',
              encryption: 'client-side',
              artifactDigest: 'digest',
            },
          }),
        );
      }, 80);
    });
  });
  const api = harness.createApi({ limits: { overrides: { requestTimeoutSeconds: 0.02 } } });
  const ctx = httpCtx();
  for (const posture of ['direct', 'additive'] as const) {
    commits = 0;
    signals.length = 0;
    const result = await api.composition.composeBackupSnapshot({
      ctx,
      auth: ownerAuth(),
      wikiId: WIKI_A,
      posture,
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      const value = result.value as unknown as Record<string, unknown>;
      assert.equal(value.ambiguous, true);
      assert.equal(value.timedOut, true);
      assert.notEqual(value.status, 'deferred');
    }
    const signal = signals[0];
    if (!signal) throw new Error('signal missing');
    assert.equal(signal.aborted, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(commits, 0);
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, posture === 'direct' ? 1 : 2);
  }

  // Quick port refusal on additive still proves no commit -> deferred.
  const quickHarness = createServiceHarness();
  quickHarness.override('backup.writeSnapshot', () => refusalOutcome('upstream_unavailable'));
  const quickApi = quickHarness.createApi();
  const deferred = await quickApi.composition.composeBackupSnapshot({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    posture: 'additive',
  });
  assert.equal(deferred.ok, true);
  if (deferred.ok) {
    assert.equal((deferred.value as unknown as Record<string, unknown>).status, 'deferred');
  }
});

test('REV2-06 rate limit derives from parsed body credential, ignores forged flag, and maps policy errors correctly', async () => {
  const httpHarness = createServiceHarness();
  const httpApi = httpHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 1 } });
  const callHttp = (token: string, clientKey: string) =>
    httpApi.httpAdapter.handle({
      bytes: new TextEncoder().encode(
        JSON.stringify({
          credential: { kind: 'device_token', token },
          query: { text: 'x' },
        }),
      ),
      clientKey,
      headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/catalog/query/private` },
    });
  assert.equal((await callHttp('token-a', 'client-a')).ok, true);
  assert.equal((await callHttp('token-b', 'client-b')).ok, true);
  // A new caller class presenting the already-used credential hits the credential bucket.
  const limitedHttp = await callHttp('token-a', 'client-c');
  assert.equal(limitedHttp.ok, false);
  if (!limitedHttp.ok) assert.equal(limitedHttp.refusal, 'rate_limited');
  assert.equal(httpHarness.callsFor('identity', 'authenticateDeviceToken').length, 2);

  const mcpHarness = createServiceHarness();
  const mcpApi = mcpHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 1 } });
  const callMcp = (token: string, clientKey: string) =>
    mcpApi.mcpAdapter.handle({
      bytes: new TextEncoder().encode('{}'),
      clientKey,
      toolName: 'backup.snapshot.list',
      arguments: {
        wikiId: WIKI_A,
        credential: { kind: 'device_token', token },
      },
    });
  assert.equal((await callMcp('mcp-token-a', 'mcp-client-a')).ok, true);
  assert.equal((await callMcp('mcp-token-b', 'mcp-client-b')).ok, true);
  const limitedMcp = await callMcp('mcp-token-a', 'mcp-client-c');
  assert.equal(limitedMcp.ok, false);
  if (!limitedMcp.ok) assert.equal(limitedMcp.refusal, 'rate_limited');
  assert.equal(mcpHarness.callsFor('identity', 'authenticateDeviceToken').length, 2);

  // Caller-supplied rateLimitChecked flag is ignored (module-private proof only).
  const forgedHarness = createServiceHarness();
  const forgedApi = forgedHarness.createApi({ rateLimitPolicy: { requestsPerMinute: 1 } });
  const request = {
    ...parsedRequest({
      operation: 'composeQueryPublic',
      params: { wikiId: WIKI_A, query: { text: 'x' } },
    }),
    ctx: { ...httpCtx(), clientKey: 'forged-client' },
    rateLimitChecked: true,
  };
  const proof = { rawBytes: 2, maxBytes: forgedApi.limits.bodyBytesMax(), bounded: true as const, parsed: true as const };
  assert.equal((await forgedApi.pipeline.handleRequest({ request: request as never, rawProof: proof })).ok, true);
  const forged = await forgedApi.pipeline.handleRequest({ request: request as never, rawProof: proof });
  assert.equal(forged.ok, false);
  if (!forged.ok) assert.equal(forged.refusal, 'rate_limited');

  const badLimiter = new RateLimiter(
    new LimitsAdapter(),
    { requestsPerMinute: 0 },
    { now: () => '2026-01-01T00:00:00.000Z' },
    createServiceIdGenerator(),
  );
  const bad = badLimiter.check({ key: 'k', surface: 'http', operation: 'composeQueryPublic' });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.refusal, 'validation_error');
    assert.equal(bad.subject, 'rate_limit.requests_per_minute');
  }
});

test('REV2-07 read-only timeout classification returns upstream_unavailable 503 for tenant/key/ACL/verify observation', async () => {
  const harness = createServiceHarness();
  harness.override('identity.getTenantRecord', () => new Promise(() => {}));
  harness.override('identity.getAclRow', () => new Promise(() => {}));
  harness.override('keyCustody.getKeyRecord', () => new Promise(() => {}));
  harness.override('deployment.verifyTenantProvisioning', () => new Promise(() => {}));
  const api = harness.createApi({ limits: { overrides: { requestTimeoutSeconds: 0.02 } } });
  const ctx = httpCtx();
  const auth = ownerAuth();
  const tenant = await api.composition.composeGetTenantRecord({
    ctx,
    auth,
    command: { tenantId: TENANT_A },
    localWikiId: WIKI_A,
  });
  assert.equal(tenant.ok, false);
  if (!tenant.ok) assert.equal(tenant.refusal, 'upstream_unavailable');
  const acl = await api.composition.composeGetAclRow({
    ctx,
    auth,
    command: { wikiId: WIKI_A, accountId: 'acct-owner' },
  });
  assert.equal(acl.ok, false);
  if (!acl.ok) assert.equal(acl.refusal, 'upstream_unavailable');
  const key = await api.composition.composeGetKeyRecord({
    ctx,
    auth,
    command: {},
  });
  assert.equal(key.ok, false);
  if (!key.ok) assert.equal(key.refusal, 'upstream_unavailable');
  const verify = await api.composition.composeVerifyTenantProvisioning({
    ctx: { ...ctx, surface: 'internal' as never },
    auth,
    profile: validatedProfile(),
    placement: validPlacement(),
    tenantId: TENANT_A,
  });
  assert.equal(verify.ok, false);
  if (!verify.ok) assert.equal(verify.refusal, 'upstream_unavailable');

  const httpHarness = createServiceHarness();
  httpHarness.override('identity.getTenantRecord', () => new Promise(() => {}));
  const httpApi = httpHarness.createApi({ limits: { overrides: { requestTimeoutSeconds: 0.02 } } });
  const env = await httpApi.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        credential: { kind: 'device_token', token: 'secret-device-token' },
        command: { tenantId: TENANT_A },
        localWikiId: WIKI_A,
      }),
    ),
    headers: { method: 'GET', path: `/v1/tenants/${TENANT_A}` },
  });
  assert.equal(env.ok, false);
  if (!env.ok) {
    assert.equal(env.refusal, 'upstream_unavailable');
    assert.equal(env.httpStatus, 503);
  }
});

test('REV2-08 service-api rejects publication-owned retention/cadence/event-log overrides and reports canonical values', () => {
  const limits = new LimitsAdapter();
  assert.equal(limits.retentionWindowDays(), 30);
  assert.equal(limits.publicationConfirmDelaySeconds(), 86400);
  assert.equal(limits.notificationBatchDelaySeconds(), 300);
  assert.equal(limits.publicationEventLogRowsMax(), 10000);
  assert.equal(limits.publicationEventLogBytesMax(), 67108864);
  const overrides: Array<[string, Record<string, number>]> = [
    ['retention_window_days', { retentionWindowDays: 60 }],
    ['publication_confirm_delay_seconds', { publicationConfirmDelaySeconds: 10 }],
    ['notification_batch_delay_seconds', { notificationBatchDelaySeconds: 600 }],
    ['publication_event_log_rows_max', { publicationEventLogRowsMax: 20000 }],
    ['publication_event_log_bytes_max', { publicationEventLogBytesMax: 1024 }],
  ];
  for (const [subject, override] of overrides) {
    const adapter = new LimitsAdapter({ overrides: override });
    const check = adapter.validateConfig();
    assert.equal(check.ok, false);
    if (!check.ok) {
      assert.equal(check.refusal, 'validation_error');
      assert.equal(check.subject, subject);
    }
    const harness = createServiceHarness();
    assert.throws(
      () => harness.createApi({ limits: { overrides: override } }),
      (err: unknown) =>
        err instanceof ServiceApiStartupError &&
        err.refusal === 'validation_error' &&
        err.subject === subject,
    );
  }
  // Allowed service-api overrides still work.
  const allowed = new LimitsAdapter({ overrides: { requestTimeoutSeconds: 5, rateLimitRequestsPerMinute: 100 } });
  assert.equal(allowed.validateConfig().ok, true);
  assert.equal(allowed.requestTimeoutSeconds(), 5);
  assert.equal(allowed.rateLimitRequestsPerMinute(), 100);
});

test('REV2-09 composeVerifyTenantProvisioning requires internal ctx and full placement/profile validation', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const auth = ownerAuth();
  const profile = validatedProfile();
  const internalCtx = { ...httpCtx(), surface: 'internal' as never };
  for (const surface of ['http', 'mcp'] as const) {
    const external = await api.composition.composeVerifyTenantProvisioning({
      ctx: { ...httpCtx(), surface } as never,
      auth,
      profile,
      placement: validPlacement(profile),
      tenantId: TENANT_A,
    });
    assert.equal(external.ok, false);
    if (!external.ok) {
      assert.equal(external.refusal, 'validation_error');
      assert.equal(external.field, 'surface');
    }
  }
  assert.equal(harness.callsFor('deployment', 'verifyTenantProvisioning').length, 0);

  const badPlacements: unknown[] = [
    { ...(validPlacement(profile) as Record<string, unknown>), regionPolicyDigest: 'wrong-digest' },
    { ...(validPlacement(profile) as Record<string, unknown>), databaseIsolation: 'shared_database' },
    {
      ...(validPlacement(profile) as Record<string, unknown>),
      instanceRevisitPolicy: { ...profile.instanceRevisitPolicy, instanceProvisionedInP1: true },
    },
    { ...(validPlacement(profile) as Record<string, unknown>), extra: true },
    { ...(validPlacement(profile) as Record<string, unknown>), region: 'mars-1' },
  ];
  for (const placement of badPlacements) {
    const bad = await api.composition.composeVerifyTenantProvisioning({
      ctx: internalCtx,
      auth,
      profile,
      placement: placement as never,
      tenantId: TENANT_A,
    });
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.equal(bad.refusal, 'validation_error');
      assert.equal(bad.field, 'placement');
    }
  }
  const badProfile = await api.composition.composeVerifyTenantProvisioning({
    ctx: internalCtx,
    auth,
    profile: { ...profile, encryptionCapability: undefined } as never,
    placement: validPlacement(profile),
    tenantId: TENANT_A,
  });
  assert.equal(badProfile.ok, false);
  if (!badProfile.ok) {
    assert.equal(badProfile.refusal, 'validation_error');
    assert.equal(badProfile.field, 'profile');
  }
  assert.equal(harness.callsFor('deployment', 'verifyTenantProvisioning').length, 0);

  const valid = await api.composition.composeVerifyTenantProvisioning({
    ctx: internalCtx,
    auth,
    profile,
    placement: validPlacement(profile),
    tenantId: TENANT_A,
  });
  assert.equal(valid.ok, true);
  assert.equal(harness.callsFor('deployment', 'verifyTenantProvisioning').length, 1);
});
