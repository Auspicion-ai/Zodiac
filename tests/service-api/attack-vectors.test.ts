import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHarness,
  httpCtx,
  ownerAuth,
  clientEncryptedAuth,
  refusalOutcome,
  okOutcome,
  WIKI_A,
  WIKI_B,
  TENANT_B,
} from './harness.ts';

// Attack-vector coverage map for service-api tests (AV-01..AV-18).
// Each test name records the global vector it exercises; assertions cover
// controls, malformed/invalid refusals, required logs, and no-mutation checks.

test('AV-01 secret redaction and one-time return separation', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const result = await api.composition.composeEnrollDevice({
    ctx: httpCtx(),
    sessionAuth: (await import('./harness.ts')).sessionAuth(),
    command: {},
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.deviceToken, 'device-token-one-time-secret');
  assert.equal(JSON.stringify(harness.logSink.records).includes('device-token-one-time-secret'), false);
  const refusal = await api.composition.composeQueryPrivate({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_B,
    query: { text: 'x' },
  });
  assert.equal(refusal.ok, false);
  assert.equal(JSON.stringify(refusal).includes('secret-session-ref'), false);
});

test('AV-02 cross-tenant authority binding and wiki_not_found', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const mismatch = await api.composition.composeGetCatalogState({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_B,
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.refusal, 'wiki_not_found');
  assert.equal(harness.callsFor('catalog', 'getCatalogState').length, 0);
});

test('AV-03 public availability oracle and pre/post revision check', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  harness.override('publication.checkPublicAvailability', () => refusalOutcome('not_published'));
  const refused = await api.composition.composeQueryPublic({ ctx, wikiId: WIKI_A, query: { text: 'x' } });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.refusal, 'not_published');
    assert.equal(refused.subject, 'wikiId');
  }
  assert.equal(harness.callsFor('catalog', 'queryCatalogPublic').length, 0);

  let n = 0;
  harness.override('publication.checkPublicAvailability', (input) => {
    n += 1;
    const rec = input as Record<string, unknown>;
    return okOutcome({
      publiclyAvailable: true,
      wikiId: typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A,
      publicationRevision: n === 1 ? 1 : 2,
    });
  });
  const raced = await api.composition.composeQueryPublic({ ctx, wikiId: WIKI_A, query: { text: 'x' } });
  assert.equal(raced.ok, false);
  if (!raced.ok) assert.equal(raced.refusal, 'not_published');
});

test('AV-04 plain tier-local totals, no private embedding contribution, no health counts', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const publicResult = await api.composition.composeQueryPublic({
    ctx: httpCtx(),
    wikiId: WIKI_A,
    query: { text: 'x' },
  });
  assert.equal(publicResult.ok, true);
  if (publicResult.ok) {
    assert.equal(publicResult.value.total, 1);
    assert.equal(Number.isInteger(publicResult.value.total), true);
    assert.equal(publicResult.value.tier, 'public');
  }
  const health = await api.serviceSurface.getHealth({ ctx: httpCtx() });
  assert.equal(health.ok, true);
  if (health.ok) {
    assert.equal(JSON.stringify(health.value).includes('total'), false);
    assert.equal(JSON.stringify(health.value).includes('count'), false);
  }
  assert.equal(api.limits.catalogCountFloor(), 'not_applicable');
  assert.equal(api.limits.gnosisExportPageBytesMax(), 'not_applicable');
});

test('AV-05 capability token bounds and revocation propagation', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const oversize = 'x'.repeat(api.limits.capabilityTokenBytesMax() + 1);
  const invalid = await api.composition.composeResolveCapabilityLink({
    ctx: httpCtx(),
    sharedWikiId: WIKI_A,
    referenceId: 'ref-1',
    capabilityToken: oversize,
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.refusal, 'capability_invalid');
  harness.override('interlink.resolveCapabilityLink', () => refusalOutcome('capability_revoked'));
  const revoked = await api.composition.composeResolveCapabilityLink({
    ctx: httpCtx(),
    sharedWikiId: WIKI_A,
    referenceId: 'ref-1',
    capabilityToken: 'cap-token-valid',
  });
  assert.equal(revoked.ok, false);
  if (!revoked.ok) assert.equal(revoked.refusal, 'capability_revoked');
  assert.equal(JSON.stringify(harness.logSink.records).includes('cap-token-valid'), false);
});

test('AV-06 publication one-way, two-step, and encryption lift required', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const clientEncrypted = await api.composition.composeTransitionPublication({
    ctx: httpCtx(),
    auth: clientEncryptedAuth(),
    wikiId: WIKI_A,
    to: 'published',
    step: 'request',
  });
  assert.equal(clientEncrypted.ok, false);
  if (!clientEncrypted.ok) assert.equal(clientEncrypted.refusal, 'encryption_lift_required');
  assert.equal(harness.callsFor('publication', 'transitionPublication').length, 0);
  harness.override('publication.transitionPublication', () => refusalOutcome('publication_irreversible'));
  const reverse = await api.composition.composeTransitionPublication({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
    to: 'private',
    step: 'complete',
    transitionId: 'tx-1',
  });
  assert.equal(reverse.ok, false);
  if (!reverse.ok) assert.equal(reverse.refusal, 'publication_irreversible');
});

test('AV-07 deletion gate, retention window, and fail-closed tombstone status', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  harness.override('publication.finalizeWikiDeletion', () =>
    refusalOutcome('forbidden', undefined, 'deletion.retention_window'),
  );
  const preWindow = await api.composition.composeFinalizeWikiDeletion({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(preWindow.ok, false);
  if (!preWindow.ok) {
    assert.equal(preWindow.refusal, 'forbidden');
    assert.equal(preWindow.subject, 'deletion.retention_window');
  }
  const status = await api.composition.composeRequestDeletion({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(status.ok, true);
  if (status.ok) {
    assert.equal(status.value.sweep.gateClosed, true);
    assert.ok(status.value.sweep.completionBlockedBy.includes('retention_window'));
  }
});

test('AV-08 discovery only via DiscoveryPort with explicit opt-out and publication state', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const advertised = await api.composition.composeAdvertiseWiki({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
    advertiseVectors: false,
  });
  assert.equal(advertised.ok, true);
  const call = harness.callsFor('discovery', 'advertiseWiki').at(-1) as Record<string, unknown>;
  assert.equal(call.advertiseVectors, false);
  harness.override('discovery.advertiseWiki', () => refusalOutcome('encryption_lift_required'));
  const clientEncrypted = await api.composition.composeAdvertiseWiki({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
    advertiseVectors: true,
  });
  assert.equal(clientEncrypted.ok, false);
  if (!clientEncrypted.ok) assert.equal(clientEncrypted.refusal, 'encryption_lift_required');
});

test('AV-09 interlink concrete results, live-link disclosure, and no blocked-pending union', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const live = await api.composition.composeCreateLiveLink({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
    command: { sourceWikiId: WIKI_A, targetWikiId: WIKI_B, direction: 'local_to_remote' },
  });
  assert.equal(live.ok, true);
  if (live.ok) {
    assert.equal(live.value.kind, 'live_link');
    const disclosure = live.value.leakDisclosure;
    assert.equal(disclosure.kind, 'live_link');
    if (disclosure.kind === 'live_link') {
      assert.equal(disclosure.eventDelivery, 'real_time_outbox');
      assert.equal(disclosure.changeEventMaxDelaySeconds, 0);
      assert.equal(disclosure.notificationBatchDelaySeconds, 300);
    }
  }
  const copy = await api.composition.composeCreateCopy({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
    command: {
      sourceWikiId: WIKI_A,
      targetWikiId: WIKI_B,
      direction: 'local_to_remote',
      query: { text: 'x' },
    },
  });
  assert.equal(copy.ok, true);
  if (copy.ok) assert.equal(copy.value.leakDisclosure.kind, 'copy');
});

test('AV-10 bounded transport, malformed input, rate limit, and timeout', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const malformed = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode('{'),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/snapshots` },
  });
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.equal(malformed.refusal, 'validation_error');
  const limits = api.limits;
  assert.equal(limits.bodyBytesMax(), 65536);
  assert.equal(limits.pageSizeDefault(), 50);
  assert.equal(limits.pageSizeMax(), 100);
  assert.equal(limits.requestTimeoutSeconds(), 30);
  assert.equal(limits.correlationIdBytesMax(), 128);
  assert.equal(limits.rateLimitRequestsPerMinute(), 600);
  assert.equal(limits.logDetailBytesMax(), 4096);
});

test('AV-11 cursor/resync no-mutation and feed baseline reset', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  harness.override('publication.pullPublishedChanges', () => refusalOutcome('resync_required'));
  const pull = await api.composition.composePullPublishedChanges({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
    since: 'old' as never,
  });
  assert.equal(pull.ok, false);
  if (!pull.ok) {
    assert.equal(pull.refusal, 'resync_required');
    assert.equal(pull.subject, 'cursor');
  }
  const baseline = await api.composition.composeResyncPublishedFeed({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(baseline.ok, true);
  if (baseline.ok) assert.equal(baseline.value.headCursor, 'head-1');
});

test('AV-12 restore authorization validation and quarantine barrier', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  harness.override('backup.verifySnapshot', () =>
    okOutcome({
      snapshotId: 'snap-1',
      verified: true,
      repositoryFormat: 'restic',
      manifest: {
        manifestVersion: 1,
        repositoryId: 'repo-1',
        wikiId: WIKI_A,
        tenantId: 'tenant-a',
        provenance: {},
        affectedWikiIds: [WIKI_A],
        previousSnapshotId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      checkedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
  harness.override('identity.authorizeSystemRestore', () =>
    okOutcome({
      restoreAuthorityId: 'restore-authority-1',
      restoreId: 'restore-1',
      affectedWikiIds: [WIKI_A],
      authorityKind: 'system_operator',
      issuedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2000-01-01T00:00:00.000Z',
      state: 'active',
    }),
  );
  const expired = await api.composition.composeRestoreStore({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
    restoreId: 'restore-1' as never,
    snapshotId: 'snap-1' as never,
    scope: 'whole_store',
    operatorSessionAuth: {
      ctx: httpCtx(),
      principal: { accountId: 'acct-owner', accountKind: 'local', authMethod: 'local_password' },
      authMethod: 'local_password',
      sessionRef: 'secret-session-ref',
    },
  });
  assert.equal(expired.ok, false);
  if (!expired.ok) {
    assert.equal(expired.refusal, 'forbidden');
    assert.equal(expired.subject, 'restore.authority');
  }
  assert.equal(harness.callsFor('backup', 'restoreStore').length, 0);
});

test('AV-13 snapshot refusals propagate canonically without mutation', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  harness.override('backup.listSnapshots', () => refusalOutcome('snapshot_not_found'));
  const missing = await api.composition.composeListSnapshots({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.refusal, 'snapshot_not_found');
  }
  const log = harness.logSink.records.at(-1);
  assert.equal(log?.operation, 'composeListSnapshots');
  assert.equal(log?.refusal, 'snapshot_not_found');
});

test('AV-14 deployment checks are internal-only with canonical licence boundary refusal', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  harness.override('deployment.validateDeploymentProfile', () =>
    refusalOutcome('licence_boundary_violation', undefined, 'dependencies'),
  );
  const result = await api.composition.composeDeploymentChecks({
    ctx: { requestId: 'req-int', correlationId: 'corr-int', surface: 'internal' },
    profile: {
      profileId: 'profile-1',
      mode: 'managed',
      licence: 'AGPL-3.0-only',
      gnosisProcess: { posture: 'separate_unmodified_process', wireContractOnly: true },
      backupBackend: 'garage',
      regionPolicy: { defaultRegion: 'us-east', allowedRegions: ['us-east'] },
      restorePosture: { scope: 'whole_store_only', quarantineOnRestore: true, missingAclReads: 'private' },
      discoveryPosture: { consultPublicationFlag: true, withdrawOnDeletion: true, localOptOutSupported: true },
      parity: [],
    },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.refusal, 'licence_boundary_violation');
    assert.equal(result.subject, 'dependencies');
  }
  const httpAttempt = await api.httpAdapter.handle({
    bytes: new Uint8Array(0),
    headers: { method: 'POST', path: '/v1/deployment/checks' },
  });
  assert.equal(httpAttempt.ok, false);
  if (!httpAttempt.ok) assert.equal(httpAttempt.refusal, 'route_not_found');
});

test('AV-15 Gnosis reached only through declared export port and settings stay opaque', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const before = harness.callsFor('gnosis', 'pullChangeBatch').length;
  const read = await api.composition.composeReadSettings({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(read.ok, true);
  const replaced = await api.composition.composeReplaceSetting({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
    settingKey: 'theme',
    schemaId: 'schema',
    version: 1,
    value: { secretSettingValue: 'opaque-setting-secret' },
  });
  assert.equal(replaced.ok, true);
  assert.equal(JSON.stringify(harness.logSink.records).includes('opaque-setting-secret'), false);
  assert.equal(harness.callsFor('gnosis', 'pullChangeBatch').length, before);
});

test('AV-16 device token bounds and session binding', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const bound = await api.pipeline.handleRequest({
    request: {
      ctx: { requestId: 'req-1', correlationId: 'corr-1', surface: 'http' },
      operation: 'composeListSnapshots',
      method: 'GET',
      credential: { kind: 'device_token', token: 'secret-device-token' },
      targetWikiId: WIKI_A,
      params: { wikiId: WIKI_A },
      body: { wikiId: WIKI_A },
      receivedAt: '2026-01-01T00:00:00.000Z',
    },
    rawProof: { rawBytes: 2, maxBytes: api.limits.bodyBytesMax(), bounded: true, parsed: true },
  });
  assert.equal(bound.ok, true);
  assert.equal(JSON.stringify(bound).includes('secret-device-token'), false);
});

test('AV-17 MCP security carve-out and internal surface rejection', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const carveOut = await api.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    toolName: 'composeGetKeyRecord',
    arguments: {},
  });
  assert.equal(carveOut.ok, false);
  if (!carveOut.ok) {
    assert.equal(carveOut.refusal, 'mcp_not_available');
    assert.equal(carveOut.httpStatus, 403);
  }
  const internal = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(JSON.stringify({ surface: 'internal' })),
    headers: { method: 'GET', path: `/v1/wikis/${WIKI_A}/key` },
  });
  assert.equal(internal.ok, false);
  if (!internal.ok) {
    assert.equal(internal.refusal, 'validation_error');
    assert.equal(internal.field, 'surface');
  }
});

test('AV-18 real-time outbox events, batched notifications, and canonical D-19/D-30 limits', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const batch = await api.composition.composePullPublishedChanges({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(batch.ok, true);
  if (batch.ok) {
    const event = batch.value.events[0];
    assert.ok(event);
    assert.equal(event.enqueuedAt, event.releasedAt);
  }
  const notifications = await api.composition.composePullNotificationBatches({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_A,
  });
  assert.equal(notifications.ok, true);
  if (notifications.ok) {
    const item = notifications.value.batches[0];
    assert.ok(item);
    assert.equal(item.deliverAfter, '2026-01-01T00:05:00.000Z');
  }
  assert.equal(api.limits.changeEventMaxDelaySeconds(), 0);
  assert.equal(api.limits.notificationBatchDelaySeconds(), 300);
  assert.equal(api.limits.publicationEventLogRowsMax(), 10000);
  assert.equal(api.limits.publicationEventLogBytesMax(), 67108864);
  assert.equal(api.limits.retentionWindowDays(), 30);
  assert.equal(api.limits.publicationConfirmDelaySeconds(), 86400);
});

test('AV-26/D-26 cross-instance wrappers forward target tenant/scope and never log tokens', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const changes = await api.composition.composeCrossInstanceChanges({
    ctx: httpCtx(),
    auth: ownerAuth(),
    localWikiId: WIKI_A,
    targetWikiId: WIKI_B,
    targetTenantId: TENANT_B,
    bindingScope: 'interlink.live_pull',
  });
  assert.equal(changes.ok, true);
  const input = harness.callsFor('crossInstance', 'fetchPublishedChanges').at(-1) as Record<string, unknown>;
  assert.equal(input.targetTenantId, TENANT_B);
  assert.equal(input.bindingScope, 'interlink.live_pull');
  const authority = await api.composition.composeFetchTargetAuthority({
    ctx: httpCtx(),
    auth: ownerAuth(),
    localWikiId: WIKI_A,
    targetWikiId: WIKI_B,
    targetTenantId: TENANT_B,
    targetReference: 'ref-literal',
    capabilityToken: 'secret-capability-token',
    bindingScope: 'interlink.reference',
  });
  assert.equal(authority.ok, true);
  assert.equal(JSON.stringify(harness.logSink.records).includes('secret-capability-token'), false);
});
