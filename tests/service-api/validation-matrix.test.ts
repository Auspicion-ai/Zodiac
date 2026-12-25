import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHarness,
  httpCtx,
  ownerAuth,
  parsedRequest,
  refusalOutcome,
  WIKI_A,
  DUMMY_CANARIES,
} from './harness.ts';
import {
  LimitsAdapter,
  RedactedLogEmitter,
  InMemoryServiceLogSink,
  RefusalMapper,
} from '../../src/service-api/index.ts';
import { assertNoSecretLeak } from '../../src/shared/logging.ts';

test('malformed HTTP envelope shapes, keys, types, and enums refuse exact fields with logs', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const cases: Array<{
    readonly body: Record<string, unknown>;
    readonly method: string;
    readonly path: string;
    readonly field: string;
    readonly operation: string;
  }> = [
    {
      body: { credential: { kind: 'device_token', token: 'secret-device-token' } },
      method: 'POST',
      path: `/v1/wikis/${WIKI_A}/snapshots`,
      field: 'posture',
      operation: 'composeBackupSnapshot',
    },
    {
      body: {
        credential: { kind: 'device_token', token: 'secret-device-token' },
        posture: 'direct',
        unknownKey: true,
      },
      method: 'POST',
      path: `/v1/wikis/${WIKI_A}/snapshots`,
      field: 'unknownKey',
      operation: 'composeBackupSnapshot',
    },
    {
      body: {
        credential: { kind: 'device_token', token: 'secret-device-token' },
        limit: '50',
      },
      method: 'GET',
      path: `/v1/wikis/${WIKI_A}/snapshots`,
      field: 'limit',
      operation: 'composeListSnapshots',
    },
    {
      body: {
        credential: { kind: 'device_token', token: 'secret-device-token' },
        query: { text: 'x', extraNested: true },
      },
      method: 'POST',
      path: `/v1/wikis/${WIKI_A}/catalog/query/private`,
      field: 'query',
      operation: 'composeQueryPrivate',
    },
    {
      body: {
        credential: { kind: 'device_token', token: 'secret-device-token' },
        advertiseVectors: 'yes',
      },
      method: 'POST',
      path: `/v1/wikis/${WIKI_A}/discovery/advertise`,
      field: 'advertiseVectors',
      operation: 'composeAdvertiseWiki',
    },
    {
      body: {
        credential: { kind: 'device_token', token: 'secret-device-token' },
        to: 'archived',
        step: 'request',
      },
      method: 'POST',
      path: `/v1/wikis/${WIKI_A}/publication/transition`,
      field: 'to',
      operation: 'composeTransitionPublication',
    },
  ];
  for (const c of cases) {
    const env = await api.httpAdapter.handle({
      bytes: new TextEncoder().encode(JSON.stringify(c.body)),
      headers: { method: c.method, path: c.path },
    });
    assert.equal(env.ok, false);
    if (!env.ok) {
      assert.equal(env.refusal, 'validation_error');
      assert.equal(env.httpStatus, 400);
      assert.equal(env.field, c.field);
      assert.ok(env.requestId && env.correlationId);
    }
    const log = harness.logSink.records.at(-1);
    assert.equal(log?.level, 'warn');
    assert.equal(log?.subsystem, 'service-api');
    assert.equal(log?.event, 'request.refused');
    assert.equal(log?.operation, c.operation);
    assert.equal(log?.refusal, 'validation_error');
    assert.equal(log?.field, c.field);
    assert.ok(log?.requestId && log?.correlationId);
  }
});

test('cursor, resync, capability, and authority canonical refusals propagate inertly', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();

  harness.override('backup.listSnapshots', () => refusalOutcome('cursor_invalid'));
  const badCursor = await api.composition.composeListSnapshots({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    cursor: 'tampered' as never,
  });
  assert.equal(badCursor.ok, false);
  if (!badCursor.ok) {
    assert.equal(badCursor.refusal, 'cursor_invalid');
    assert.equal(badCursor.subject, 'cursor');
  }
  const cursorLog = harness.logSink.records.at(-1);
  assert.equal(cursorLog?.operation, 'composeListSnapshots');
  assert.equal(cursorLog?.refusal, 'cursor_invalid');
  assert.equal(cursorLog?.subject, 'cursor');
  assert.equal(JSON.stringify(cursorLog).includes('tampered'), false);

  harness.override('catalog.syncCatalogChanges', () => refusalOutcome('resync_required'));
  const resync = await api.composition.composeSyncCatalog({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    since: 'old-cursor' as never,
  });
  assert.equal(resync.ok, false);
  if (!resync.ok) {
    assert.equal(resync.refusal, 'resync_required');
    assert.equal(resync.subject, 'cursor');
  }
  const syncLog = harness.logSink.records.at(-1);
  assert.equal(syncLog?.operation, 'composeSyncCatalog');
  assert.equal(syncLog?.refusal, 'resync_required');

  const oversizeCapability = 'c'.repeat(api.limits.capabilityTokenBytesMax() + 1);
  const capability = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        sharedWikiId: WIKI_A,
        referenceId: 'ref-1',
        capabilityToken: oversizeCapability,
      }),
    ),
    headers: { method: 'POST', path: '/v1/interlink/capability-links/resolve' },
  });
  assert.equal(capability.ok, false);
  if (!capability.ok) {
    assert.equal(capability.refusal, 'capability_invalid');
    assert.equal(capability.field, 'capabilityToken');
  }
  assert.equal(JSON.stringify(harness.logSink.records).includes(oversizeCapability), false);

  harness.override('identity.authorizeAction', () =>
    refusalOutcome('forbidden', undefined, 'wikiId'),
  );
  const catalogBefore = harness.callsFor('catalog', 'queryCatalogPrivate').length;
  const forbidden = await api.composition.composeQueryPrivate({
    ctx,
    auth: ownerAuth(),
    wikiId: WIKI_A,
    query: { text: 'x' },
  });
  assert.equal(forbidden.ok, false);
  if (!forbidden.ok) {
    assert.equal(forbidden.refusal, 'forbidden');
    assert.equal(forbidden.subject, 'wikiId');
  }
  assert.equal(harness.callsFor('catalog', 'queryCatalogPrivate').length, catalogBefore);
  assert.equal(harness.logSink.records.at(-1)?.operation, 'composeQueryPrivate');
});

test('auth bounds, internal surface, route/method/operation resolution, and deep JSON', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const oversizeDeviceToken = 'd'.repeat(api.limits.deviceTokenBytesMax() + 1);
  const beforeAuth = harness.callsFor('identity', 'authenticateDeviceToken').length;
  const tokenEnv = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        credential: { kind: 'device_token', token: oversizeDeviceToken },
        query: { text: 'x' },
      }),
    ),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/catalog/query/private` },
  });
  assert.equal(tokenEnv.ok, false);
  if (!tokenEnv.ok) {
    assert.equal(tokenEnv.refusal, 'unauthenticated');
    assert.equal(tokenEnv.httpStatus, 401);
    assert.equal(tokenEnv.field, 'token');
  }
  assert.equal(harness.callsFor('identity', 'authenticateDeviceToken').length, beforeAuth);
  assert.equal(JSON.stringify(harness.logSink.records).includes(oversizeDeviceToken), false);

  const internal = await api.pipeline.handleRequest({
    request: parsedRequest({
      operation: 'composeQueryPublic',
      surface: 'internal' as never,
      params: { wikiId: WIKI_A, query: {} },
    }),
    rawProof: { rawBytes: 2, maxBytes: api.limits.bodyBytesMax(), bounded: true, parsed: true },
  });
  assert.equal(internal.ok, false);
  if (!internal.ok) {
    assert.equal(internal.refusal, 'validation_error');
    assert.equal(internal.field, 'surface');
  }
  assert.equal(harness.logSink.records.at(-1)?.operation, 'transport.preparse');

  const wrongMethod = await api.httpAdapter.handle({
    bytes: new Uint8Array(0),
    headers: { method: 'PATCH', path: `/v1/wikis/${WIKI_A}/snapshots` },
  });
  assert.equal(wrongMethod.ok, false);
  if (!wrongMethod.ok) {
    assert.equal(wrongMethod.refusal, 'method_not_allowed');
    assert.equal(wrongMethod.httpStatus, 405);
    assert.equal(wrongMethod.field, 'method');
  }
  assert.equal(harness.logSink.records.at(-1)?.operation, 'route.resolve');

  const unknownRoute = await api.httpAdapter.handle({
    bytes: new Uint8Array(0),
    headers: { method: 'GET', path: '/v1/does-not-exist' },
  });
  assert.equal(unknownRoute.ok, false);
  if (!unknownRoute.ok) {
    assert.equal(unknownRoute.refusal, 'route_not_found');
    assert.equal(unknownRoute.httpStatus, 404);
    assert.equal(unknownRoute.field, 'route');
  }
  const unknownOperation = await api.pipeline.handleRequest({
    request: parsedRequest({ operation: 'composeEmbeddingCompare' as never }),
    rawProof: { rawBytes: 2, maxBytes: api.limits.bodyBytesMax(), bounded: true, parsed: true },
  });
  assert.equal(unknownOperation.ok, false);
  if (!unknownOperation.ok) {
    assert.equal(unknownOperation.refusal, 'route_not_found');
    assert.equal(unknownOperation.field, 'operation');
  }

  // Deeply nested JSON is rejected without stack overflow.
  const deepObj: Record<string, unknown> = {};
  let cursor = deepObj;
  for (let i = 0; i < 300; i += 1) {
    const next: Record<string, unknown> = {};
    cursor.child = next;
    cursor = next;
  }
  const deepEnv = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(JSON.stringify(deepObj)),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/snapshots` },
  });
  assert.equal(deepEnv.ok, false);
  if (!deepEnv.ok) {
    assert.equal(deepEnv.refusal, 'validation_error');
    assert.equal(deepEnv.field, 'body');
  }
});

test('thrown port exceptions are redacted internal_error without canaries and headers never logged', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const ctx = httpCtx();
  harness.override('catalog.queryCatalogPublic', () => {
    throw new Error('/etc/zodiac/secret-host-path secret-device-token secret-second-factor-proof');
  });
  const env = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(JSON.stringify({ query: { text: 'x' } })),
    headers: {
      method: 'POST',
      path: `/v1/wikis/${WIKI_A}/catalog/query/public`,
      cookie: 'session=secret-cookie-value',
      authorization: 'Bearer secret-authorization-token',
    },
  });
  assert.equal(env.ok, false);
  if (!env.ok) {
    assert.equal(env.refusal, 'internal_error');
    assert.equal(env.httpStatus, 500);
    assert.equal('detail' in env, false);
    assert.equal('stack' in env, false);
  }
  const log = harness.logSink.records.at(-1);
  assert.equal(log?.level, 'error');
  assert.equal(log?.event, 'request.internal_error');
  assert.equal(log?.operation, 'composeQueryPublic');
  assert.equal(log?.refusal, 'internal_error');
  assert.equal(assertNoSecretLeak(env, DUMMY_CANARIES), true);
  assert.equal(JSON.stringify(harness.logSink.records).includes('/etc/zodiac'), false);
  assert.equal(JSON.stringify(harness.logSink.records).includes('secret-cookie-value'), false);
  assert.equal(JSON.stringify(harness.logSink.records).includes('secret-authorization-token'), false);
});

test('redacted log emitter enforces detail allowlist, canonical fields, and one-time return separation', () => {
  const limits = new LimitsAdapter();
  const sink = new InMemoryServiceLogSink();
  const log = new RedactedLogEmitter(sink, limits);
  const oversized = 'x'.repeat(limits.logDetailBytesMax() + 100);
  log.refusal({
    level: 'warn',
    event: 'request.refused',
    operation: 'composeBackupSnapshot',
    refusal: 'validation_error',
    ids: { requestId: 'req-1', correlationId: 'corr-1' },
    field: 'body',
    subject: 'wikiId',
    detail: {
      deferred: true,
      httpStatus: 400,
      secretToken: 'secret-capability-token',
      detail: oversized,
      nested: { path: '/etc/zodiac' } as never,
    },
  });
  const record = sink.records[0];
  assert.ok(record);
  assert.equal(log.assertNeverLogFields(record), true);
  assert.equal(record.detail?.deferred, true);
  assert.equal(record.detail?.httpStatus, 400);
  assert.equal(Object.hasOwn(record.detail ?? {}, 'secretToken'), false);
  assert.equal(Object.hasOwn(record.detail ?? {}, 'nested'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(record.detail ?? {}), 'utf8') <= limits.logDetailBytesMax());

  const mapper = new RefusalMapper();
  const envelope = mapper.successEnvelope({ requestId: 'req-2', correlationId: 'corr-2' }, {
    wrappedKey: 'wrapped-escrow-one-time-secret',
  });
  assert.equal(log.assertOneTimeReturnAbsent(record, envelope), true);
  const leakyRecord = {
    ...record,
    detail: { secret: 'wrapped-escrow-one-time-secret' },
  };
  assert.equal(log.assertOneTimeReturnAbsent(leakyRecord as never, envelope), false);
});

test('MCP surface-key and hostile proxy arguments never throw', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const surfaceKey = await api.mcpAdapter.handle({
    bytes: new TextEncoder().encode(JSON.stringify({ surface: 'internal', wikiId: WIKI_A })),
    toolName: 'backup.snapshot.list',
    arguments: { surface: 'internal', wikiId: WIKI_A },
  });
  assert.equal(surfaceKey.ok, false);
  if (!surfaceKey.ok) {
    assert.equal(surfaceKey.refusal, 'validation_error');
    assert.equal(surfaceKey.field, 'surface');
  }
  const hostileArgs = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('hostile ownKeys /etc/zodiac');
      },
      get() {
        throw new Error('hostile getter');
      },
    },
  );
  const hostile = await api.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    toolName: 'backup.snapshot.list',
    arguments: hostileArgs,
  });
  assert.equal(hostile.ok, false);
  assert.equal(JSON.stringify(hostile).includes('/etc/zodiac'), false);
});
