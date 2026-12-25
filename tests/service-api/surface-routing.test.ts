import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceHarness,
  httpCtx,
  ownerAuth,
  parsedRequest,
  WIKI_A,
  WIKI_B,
} from './harness.ts';
import {
  ServiceSurfaceController,
  RouteRegistry,
  SecurityCarveoutClassifier,
  McpAdapter,
  HttpJsonAdapter,
  RequestBounds,
  LimitsAdapter,
  createServiceApi,
  ServiceApiStartupError,
} from '../../src/service-api/index.ts';
import type { D4ParityEntry } from '../../src/service-api/index.ts';
import { readFileSync } from 'node:fs';

test('route registry enumerates final HTTP routes and MCP tools exactly', () => {
  const registry = new RouteRegistry();
  const entries = registry.entries();
  assert.equal(entries.length, 79);
  assert.equal(entries.filter((e) => e.mcpForm === 'exposed').length, 49);
  assert.equal(entries.filter((e) => e.mcpForm === 'not_available_security_carve_out').length, 30);
  const internal = entries.filter((e) => e.externalBinding === 'internal_build_operator');
  assert.deepEqual(internal.map((e) => e.operationClass), ['composeDeploymentChecks']);
  assert.equal(internal[0]?.httpRoute, undefined);
  assert.equal(internal[0]?.mcpForm, 'not_available_security_carve_out');
  assert.equal(internal[0]?.refusal, 'mcp_not_available');
  for (const entry of entries) {
    assert.equal(entry.availability, 'managed_and_self_instantiated');
    assert.equal(entry.parityClass, 'P1-PARITY');
    if (entry.mcpForm === 'exposed') {
      assert.ok(entry.mcpTool);
      assert.equal(entry.refusal, undefined);
      const resolved = registry.resolveMcpTool(entry.mcpTool);
      assert.equal(resolved.ok, true);
      if (resolved.ok) {
        assert.equal(resolved.value.operation, entry.operationClass);
        assert.equal(resolved.value.securityConfiguration, false);
      }
    } else {
      assert.equal(entry.refusal, 'mcp_not_available');
      assert.equal(entry.mcpTool, undefined);
    }
    if (entry.externalBinding === 'http_json') {
      assert.ok(entry.httpMethod);
      assert.ok(entry.httpRoute);
      const route = entry.httpRoute
        .replace(/\{[^}]+\}/g, 'sample-id');
      const resolved = registry.resolveHttp(entry.httpMethod as never, route);
      assert.equal(resolved.ok, true, `route ${entry.httpMethod} ${entry.httpRoute}`);
      if (resolved.ok) {
        assert.equal(resolved.value.operation, entry.operationClass);
      }
    }
  }
  const wrongMethod = registry.resolveHttp('PATCH', `/v1/wikis/${WIKI_A}/snapshots`);
  assert.equal(wrongMethod.ok, false);
  if (!wrongMethod.ok) {
    assert.equal(wrongMethod.refusal, 'method_not_allowed');
    assert.equal(wrongMethod.field, 'method');
  }
  const unknown = registry.resolveMcpTool('unknown.tool');
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.equal(unknown.refusal, 'route_not_found');
    assert.equal(unknown.field, 'operation');
  }
  const unknownRoute = registry.resolveHttp('GET', '/v1/unknown');
  assert.equal(unknownRoute.ok, false);
  if (!unknownRoute.ok) {
    assert.equal(unknownRoute.refusal, 'route_not_found');
    assert.equal(unknownRoute.field, 'route');
  }
  const internalHttp = registry.resolveOperation('composeDeploymentChecks', 'http');
  assert.equal(internalHttp.ok, false);
  if (!internalHttp.ok) assert.equal(internalHttp.refusal, 'route_not_found');
  const securityMcp = registry.resolveOperation('composeCreateLocalAccount', 'mcp');
  assert.equal(securityMcp.ok, true);
  if (securityMcp.ok) assert.equal(securityMcp.value.securityConfiguration, true);
});

test('parity surface reports final enumeration and security carve-out entries', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const env = await api.serviceSurface.getParitySurface({ ctx: httpCtx() });
  assert.equal(env.ok, true);
  if (!env.ok) return;
  assert.equal(env.value.licence, 'AGPL-3.0-only');
  assert.equal(env.value.externalSurfaceStatus, 'enumerated_final');
  assert.equal(env.value.securityCarveOutRule, 'security_configuration_has_no_mcp_form');
  assert.equal(env.value.securityCarveOutRefusal, 'mcp_not_available');
  assert.equal(env.value.deploymentMode, 'managed');
  assert.ok(env.value.featureParity.length >= 5);
  const d4: readonly D4ParityEntry[] = env.value.d4;
  assert.equal(d4.length, 79);
  const createAccount = d4.find((e) => e.operationClass === 'composeCreateLocalAccount');
  assert.equal(createAccount?.mcpForm, 'not_available_security_carve_out');
  assert.equal(createAccount?.httpRoute, '/v1/auth/local-accounts');
  const backup = d4.find((e) => e.operationClass === 'composeBackupSnapshot');
  assert.equal(backup?.mcpTool, 'backup.snapshot.write');
  assert.equal(backup?.httpRoute, '/v1/wikis/{wikiId}/snapshots');
  const deployment = d4.find((e) => e.operationClass === 'composeDeploymentChecks');
  assert.equal(deployment?.externalBinding, 'internal_build_operator');
  const health = await api.serviceSurface.getHealth({ ctx: httpCtx() });
  assert.equal(health.ok, true);
  if (health.ok) {
    assert.equal(health.value.status, 'ok');
    assert.equal(health.value.parityClass, 'P1-PARITY');
  }
  const readiness = await api.serviceSurface.getReadiness({ ctx: httpCtx() });
  assert.equal(readiness.ok, true);
  if (readiness.ok) {
    assert.equal(readiness.value.ready, true);
    assert.equal(readiness.value.processSeam, 'separate_unmodified_process');
  }
});

test('health/readiness/parity work over HTTP JSON and MCP exact tools', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  for (const path of ['/v1/health', '/v1/readiness', '/v1/parity']) {
    const env = await api.httpAdapter.handle({
      bytes: new Uint8Array(0),
      headers: { method: 'GET', path },
    });
    assert.equal(env.ok, true, path);
  }
  for (const tool of ['health.get', 'readiness.get', 'parity.get']) {
    const env = await api.mcpAdapter.handle({
      bytes: new TextEncoder().encode('{}'),
      toolName: tool,
      arguments: {},
    });
    assert.equal(env.ok, true, tool);
  }
});

test('MCP security carve-out refuses before auth/port and unknown tools are route_not_found', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const securityRefusals = await Promise.all([
    api.mcpAdapter.handle({ bytes: new TextEncoder().encode('{}'), toolName: 'composeCreateLocalAccount', arguments: {} }),
    api.mcpAdapter.handle({ bytes: new TextEncoder().encode('{}'), toolName: 'composeEnrollDevice', arguments: {} }),
    api.mcpAdapter.handle({ bytes: new TextEncoder().encode('{}'), toolName: 'composeReplaceSetting', arguments: {} }),
    api.mcpAdapter.handle({ bytes: new TextEncoder().encode('{}'), toolName: 'composeRecoverEscrowKey', arguments: {} }),
    api.mcpAdapter.handle({ bytes: new TextEncoder().encode('{}'), toolName: 'composeDeploymentChecks', arguments: {} }),
  ]);
  for (const env of securityRefusals) {
    assert.equal(env.ok, false);
    if (!env.ok) {
      assert.equal(env.refusal, 'mcp_not_available');
      assert.equal(env.httpStatus, 403);
      assert.equal(env.subject, 'mcp.security_configuration');
    }
  }
  assert.equal(harness.calls.identity?.length ?? 0, 0);
  const unknown = await api.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    toolName: 'removed.tool',
    arguments: {},
  });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.equal(unknown.refusal, 'route_not_found');
    assert.equal(unknown.httpStatus, 404);
  }
  const log = harness.logSink.records.find(
    (r) => r.operation === 'composeCreateLocalAccount' && r.refusal === 'mcp_not_available',
  );
  assert.ok(log);
});

test('adapters enforce bounds, surface rejection, ids, and pre-parse logs', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  // malformed JSON
  const malformed = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode('{'),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/snapshots` },
  });
  assert.equal(malformed.ok, false);
  if (!malformed.ok) {
    assert.equal(malformed.refusal, 'validation_error');
    assert.equal(malformed.field, 'body');
  }
  const log1 = harness.logSink.records.at(-1);
  assert.equal(log1?.operation, 'transport.preparse');
  assert.equal(log1?.refusal, 'validation_error');
  assert.equal(log1?.field, 'body');
  assert.ok(log1?.requestId && log1?.correlationId);

  // oversize body before parse
  const max = api.limits.bodyBytesMax();
  const huge = new Uint8Array(max + 1);
  huge.fill(123);
  const oversize = await api.httpAdapter.handle({
    bytes: huge,
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/snapshots` },
  });
  assert.equal(oversize.ok, false);
  if (!oversize.ok) {
    assert.equal(oversize.refusal, 'payload_too_large');
    assert.equal(oversize.httpStatus, 413);
    assert.equal(oversize.field, 'body');
  }
  // declared oversize
  const declared = api.mcpAdapter.handle({
    bytes: new TextEncoder().encode('{}'),
    declaredLength: max + 1,
    toolName: 'health.get',
    arguments: {},
  });
  const declaredEnv = await declared;
  assert.equal(declaredEnv.ok, false);
  if (!declaredEnv.ok) assert.equal(declaredEnv.refusal, 'payload_too_large');

  // surface key rejection
  const surfaceKey = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(JSON.stringify({ surface: 'internal', posture: 'direct' })),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/snapshots` },
  });
  assert.equal(surfaceKey.ok, false);
  if (!surfaceKey.ok) {
    assert.equal(surfaceKey.refusal, 'validation_error');
    assert.equal(surfaceKey.field, 'surface');
  }

  // invalid/oversize inbound correlation is replaced, never logged raw
  const rawCorrelation = 'x'.repeat(api.limits.correlationIdBytesMax() + 20);
  const corr = await api.httpAdapter.handle({
    bytes: new Uint8Array(0),
    inboundCorrelationId: rawCorrelation,
    headers: { method: 'GET', path: '/v1/health' },
  });
  assert.equal(corr.ok, true);
  if (corr.ok) {
    assert.notEqual(corr.correlationId, rawCorrelation);
    assert.ok(Buffer.byteLength(corr.correlationId) <= api.limits.correlationIdBytesMax());
  }
  assert.equal(JSON.stringify(harness.logSink.records).includes(rawCorrelation), false);
});

test('pipeline rejects forged raw proof, unknown route/method, and internal surface', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const forged = await api.pipeline.handleRequest({
    request: parsedRequest({ operation: 'composeQueryPublic', params: { wikiId: WIKI_A, query: { text: 'x' } } }),
    rawProof: { rawBytes: 1, maxBytes: 1, bounded: true, parsed: true },
  });
  assert.equal(forged.ok, false);
  if (!forged.ok) {
    assert.equal(forged.refusal, 'validation_error');
    assert.equal(forged.field, 'rawProof');
  }
  const classifier = new SecurityCarveoutClassifier();
  assert.equal(classifier.rejectInternalSurface('internal').ok, false);
  const reject = classifier.rejectInternalSurface('internal');
  if (!reject.ok) {
    assert.equal(reject.refusal, 'validation_error');
    assert.equal(reject.field, 'surface');
  }
  const route = new RouteRegistry().resolveHttp('DELETE', '/v1/wikis/w/acl/a');
  assert.equal(route.ok, true);
});

test('auth, capability, cross-tenant binding and rate limiting refusal behavior', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi({ rateLimitPolicy: { requestsPerMinute: 2 } });
  const missingAuth = await api.httpAdapter.handle({
    bytes: new TextEncoder().encode(JSON.stringify({ query: { text: 'x' } })),
    headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/catalog/query/private` },
  });
  assert.equal(missingAuth.ok, false);
  if (!missingAuth.ok) {
    assert.equal(missingAuth.refusal, 'unauthenticated');
    assert.equal(missingAuth.httpStatus, 401);
  }
  // rate limit: third call same caller credential
  const body = new TextEncoder().encode(
    JSON.stringify({ credential: { kind: 'device_token', token: 'secret-device-token' }, query: { text: 'x' } }),
  );
  const call = () =>
    api.httpAdapter.handle({
      bytes: body,
      clientKey: 'client-rate-1',
      headers: { method: 'POST', path: `/v1/wikis/${WIKI_A}/catalog/query/private` },
    });
  const first = await call();
  const second = await call();
  const third = await call();
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(third.ok, false);
  if (!third.ok) {
    assert.equal(third.refusal, 'rate_limited');
    assert.equal(third.httpStatus, 429);
  }
  const rateLog = harness.logSink.records.find((r) => r.event === 'request.rate_limited');
  assert.ok(rateLog);
  assert.deepEqual(rateLog?.detail, { httpStatus: 429 });

  // capability token oversize -> capability_invalid
  const oversizeToken = 'c'.repeat(api.limits.capabilityTokenBytesMax() + 1);
  const badCap = await api.composition.composeResolveCapabilityLink({
    ctx: httpCtx(),
    sharedWikiId: WIKI_A,
    referenceId: 'ref-1',
    capabilityToken: oversizeToken,
  });
  assert.equal(badCap.ok, false);
  if (!badCap.ok) {
    assert.equal(badCap.refusal, 'capability_invalid');
    assert.equal(badCap.field, 'capabilityToken');
  }

  // cross-tenant mismatch via facade
  const mismatch = await api.composition.composeQueryPrivate({
    ctx: httpCtx(),
    auth: ownerAuth(),
    wikiId: WIKI_B,
    query: { text: 'x' },
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) {
    assert.equal(mismatch.refusal, 'wiki_not_found');
  }
});

test('rate limiter policy and limits startup validation refuse invalid config', () => {
  const harness = createServiceHarness();
  harness.override('identity.authorizeAction', () => ({ ok: true, value: { allowed: true } }));
  assert.throws(
    () => harness.createApi({ limits: { overrides: { requestTimeoutSeconds: 0 } } }),
    (err: unknown) => err instanceof ServiceApiStartupError && err.subject === 'transport.timeout',
  );
  assert.throws(
    () => harness.createApi({ rateLimitPolicy: { requestsPerMinute: 0 } }),
    (err: unknown) => err instanceof ServiceApiStartupError && err.subject === 'rate_limit.requests_per_minute',
  );
  assert.throws(
    () => harness.createApi({ limits: { overrides: { requestTimeoutSeconds: 31 } } }),
    (err: unknown) => err instanceof ServiceApiStartupError && err.subject === 'transport.timeout',
  );
  const startupLogs = harness.logSink.records.filter((r) => r.operation === 'startup.compose');
  assert.ok(startupLogs.length >= 3);
  assert.equal(startupLogs[0]?.refusal, 'validation_error');
});

test('production composition guard rejects fixture-marked adapters', () => {
  const harness = createServiceHarness();
  (harness.backup as unknown as Record<string, unknown>).__fixture = true;
  assert.throws(
    () => harness.createApi({ production: true }),
    (err: unknown) => err instanceof ServiceApiStartupError && err.subject === 'configuration.production',
  );
});

test('request bounds and redaction helpers enforce canonical bounds', () => {
  const limits = new LimitsAdapter();
  const bounds = new RequestBounds(limits);
  assert.equal(bounds.validatePageLimit(undefined).ok, true);
  for (const bad of [0, -1, limits.pageSizeMax() + 1, 2.5, '5']) {
    const res = bounds.validatePageLimit(bad);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.refusal, 'validation_error');
      assert.equal(res.field, 'limit');
    }
  }
  const crossPath = bounds.validateCrossInstanceGatePath('discoverability');
  assert.equal(crossPath.ok, false);
  const okPath = bounds.validateCrossInstanceGatePath('vector_egress');
  assert.equal(okPath.ok, true);
  const deep: Record<string, unknown> = {};
  let cursor = deep;
  for (let i = 0; i < 10; i += 1) {
    const next: Record<string, unknown> = { extra: true };
    cursor.child = next;
    cursor = next;
  }
  const deepShape = bounds.validateOperationShape(deep, ['query']);
  assert.equal(deepShape.ok, false);
  if (!deepShape.ok) assert.equal(deepShape.field, 'child');
});

test('hostile getter and proxy input never throw and remain canonical', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error('boom /etc/zodiac/secret-host-path');
      },
      ownKeys() {
        throw new Error('boom');
      },
    },
  );
  const outcome = await api.composition.composeQueryPublic(
    hostile as never,
  );
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.refusal, 'validation_error');
    assert.equal(outcome.field, 'body');
  }
  const parsed = await api.pipeline.handleRequest({
    request: hostile as never,
    rawProof: hostile as never,
  });
  assert.equal(parsed.ok, false);
  if (!parsed.ok) {
    assert.equal(parsed.refusal, 'internal_error');
    assert.equal(JSON.stringify(parsed).includes('/etc/zodiac'), false);
  }
});
