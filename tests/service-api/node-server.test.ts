import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import { createServer as createNetServer } from 'node:net';
import {
  createServiceHarness,
  validatedProfile,
  WIKI_A,
} from './harness.ts';
import {
  ServiceApiStartupError,
  createServiceHttpServer,
  startServiceHttpServer,
} from '../../src/service-api/index.ts';
import type { ServiceApi, ServiceLogRecord } from '../../src/service-api/index.ts';

const HOST = '127.0.0.1';

const EXPOSED_TOOLS = [
  'health.get',
  'readiness.get',
  'parity.get',
  'backup.snapshot.write',
  'backup.snapshot.list',
  'backup.snapshot.verify',
  'backup.snapshot.prune',
  'restore.store',
  'restore.status',
  'restore.reconcile',
  'restore.quarantine',
  'catalog.rebuild',
  'catalog.sync',
  'catalog.state',
  'catalog.query.private',
  'catalog.query.public',
  'export.snapshot',
  'settings.read',
  'publication.state',
  'publication.transition',
  'publication.reproject',
  'publication.gate',
  'publication.public.factSheet',
  'publication.public.citationGate',
  'publication.public.gate',
  'publication.changes.pull',
  'publication.changes.resync',
  'publication.notifications.pull',
  'deletion.request',
  'deletion.sweep.run',
  'deletion.finalize',
  'deletion.tombstonePropagation.record',
  'deletion.status',
  'interlink.revalidate',
  'interlink.liveLink.create',
  'interlink.copy.create',
  'interlink.copy.continue',
  'interlink.reference.resolve',
  'interlink.capabilityLink.resolve',
  'interlink.liveUpdate.pull',
  'interlink.liveLink.resync',
  'interlink.liveLink.revoke',
  'interlink.reference.list',
  'crossInstance.published.catalogPage',
  'crossInstance.published.changes',
  'crossInstance.published.gate',
  'discovery.advertise',
  'discovery.withdraw',
  'discovery.get',
] as const;

const SECURITY_CARVEOUT_NAMES = [
  'composeCreateLocalAccount',
  'composeAuthenticateLocalAccount',
  'composeAuthenticateOidcCallback',
  'composeLinkOidcSubject',
  'composeEnrollDevice',
  'composeRevokeDevice',
  'composeEnrollSecondFactor',
  'composeRevokeSecondFactor',
  'composeGetTenantRecord',
  'composeSetWikiAclRow',
  'composeRevokeWikiAclRow',
  'composeGetAclRow',
  'composeIssueCapabilityGrant',
  'composeRevokeCapabilityGrant',
  'composeGetKeyRecord',
  'composeRecoverEscrowKey',
  'composeIssueRepositoryKeyCapability',
  'composeLiftWikiEncryption',
  'composeIssueCrossTenantCapabilityBinding',
  'composeVerifyCrossTenantCapabilityBinding',
  'composeRevokeCrossTenantCapabilityBinding',
  'composeProvisionTenantWiki',
  'composeCoordinateTenantDeletion',
  'composeReplaceSetting',
  'composeRetireSetting',
  'composeIssueCapabilityLinkGrant',
  'composeRevokeCapabilityLinkGrant',
  'composeListCapabilityLinkGrants',
  'composeFetchTargetAuthority',
  'composeDeploymentChecks',
] as const;

interface StartedTestServer {
  readonly api: ServiceApi;
  readonly baseUrl: string;
  readonly port: number;
  close(): Promise<void>;
}

async function startTestServer(
  harness: ReturnType<typeof createServiceHarness>,
  apiOptions: Parameters<ReturnType<typeof createServiceHarness>['createApi']>[0] = {},
  serverOptions: Parameters<typeof startServiceHttpServer>[1] = {},
): Promise<StartedTestServer> {
  const api = harness.createApi(apiOptions);
  const handle = await startServiceHttpServer(api, {
    host: HOST,
    port: 0,
    mcpPath: '/mcp',
    ...serverOptions,
  });
  return { api, baseUrl: handle.baseUrl, port: handle.port, close: handle.close };
}

function httpCall(
  port: number,
  options: {
    readonly method?: string;
    readonly path?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string | Buffer;
  },
): Promise<{ readonly status: number; readonly headers: IncomingHttpHeaders; readonly text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: HOST,
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.end(options.body);
    else req.end();
  });
}

function parseRawHttp(text: string): {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
} {
  const separator = text.indexOf('\r\n\r\n');
  if (separator < 0) throw new Error(`raw response has no header terminator: ${text.slice(0, 200)}`);
  const head = text.slice(0, separator);
  const body = text.slice(separator + 4);
  const lines = head.split('\r\n');
  const statusText = lines[0] ?? '';
  const parts = statusText.split(' ');
  const status = Number(parts[1]);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  return { status, headers, body };
}

function rawRequest(
  port: number,
  requestText: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 3000;
  return new Promise((resolve, reject) => {
    const socket = connect({ host: HOST, port });
    let data = '';
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(data);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      reject(new Error(`raw request timeout after ${timeoutMs}ms; received: ${data.slice(0, 200)}`));
    }, timeoutMs);
    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf8');
    });
    socket.on('error', () => finish());
    socket.on('end', () => finish());
    socket.on('close', () => finish());
    socket.on('connect', () => {
      socket.write(requestText);
    });
  });
}

function jsonBody(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

function expectEnvelopeHeaders(headers: IncomingHttpHeaders, bodyText?: string): void {
  assert.equal(headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.ok(typeof headers['content-length'] === 'string');
  if (bodyText !== undefined) {
    assert.equal(headers['content-length'], String(Buffer.byteLength(bodyText, 'utf8')));
  }
}

function expectOneLog(
  harness: ReturnType<typeof createServiceHarness>,
  before: number,
  expected: {
    readonly level: 'warn' | 'error' | 'info' | 'debug';
    readonly event: string;
    readonly operation: string;
    readonly refusal?: string;
    readonly field?: string;
    readonly subject?: string;
    readonly detail?: Record<string, unknown>;
  },
): ServiceLogRecord {
  const records = harness.logSink.records.slice(before);
  assert.equal(
    records.length,
    1,
    `expected exactly one log record, got ${records.length}: ${JSON.stringify(records)}`,
  );
  const record = records[0] as ServiceLogRecord;
  assert.equal(record.level, expected.level);
  assert.equal(record.event, expected.event);
  assert.equal(record.operation, expected.operation);
  if (expected.refusal === undefined) assert.equal(record.refusal, undefined);
  else assert.equal(record.refusal, expected.refusal);
  if (expected.field === undefined) assert.equal(record.field, undefined);
  else assert.equal(record.field, expected.field);
  if (expected.subject === undefined) assert.equal(record.subject, undefined);
  else assert.equal(record.subject, expected.subject);
  if (expected.detail !== undefined) assert.deepEqual(record.detail, expected.detail);
  assert.ok(typeof record.correlationId === 'string' && record.correlationId.length > 0);
  assert.ok(typeof record.requestId === 'string' && record.requestId.length > 0);
  return record;
}

function expectMcpError(
  body: Record<string, unknown>,
  expected: {
    readonly code: number;
    readonly refusal: string;
    readonly httpStatus: number;
    readonly id?: string | number | null;
    readonly field?: string;
    readonly subject?: string;
  },
): Record<string, unknown> {
  assert.equal(body.jsonrpc, '2.0');
  if (expected.id !== undefined) assert.equal(body.id, expected.id);
  const error = body.error as Record<string, unknown>;
  assert.equal(error?.code, expected.code);
  assert.equal(error.message, expected.refusal);
  const data = error.data as Record<string, unknown>;
  assert.equal(data.refusal, expected.refusal);
  assert.equal(data.httpStatus, expected.httpStatus);
  if (expected.field !== undefined) assert.equal(data.field, expected.field);
  if (expected.subject !== undefined) assert.equal(data.subject, expected.subject);
  assert.ok(typeof data.correlationId === 'string' && data.correlationId.length > 0);
  assert.ok(typeof data.requestId === 'string' && data.requestId.length > 0);
  return data;
}

test('HTTP routes serve exact envelopes/headers with correlation, auth happy path and refusal logging', async () => {
  const harness = createServiceHarness();
  const server = await startTestServer(harness);
  try {
    const health = await httpCall(server.port, {
      path: '/v1/health',
      headers: { 'x-correlation-id': 'corr-http-health-1' },
    });
    assert.equal(health.status, 200);
    expectEnvelopeHeaders(health.headers, health.text);
    const healthEnv = jsonBody(health.text);
    assert.equal(healthEnv.ok, true);
    assert.equal(healthEnv.correlationId, 'corr-http-health-1');
    assert.ok(typeof healthEnv.requestId === 'string' && healthEnv.requestId.length > 0);
    assert.equal((healthEnv.value as Record<string, unknown>).status, 'ok');
    assert.equal((healthEnv.value as Record<string, unknown>).parityClass, 'P1-PARITY');
    assert.equal(harness.logSink.records.length, 0);

    const readiness = await httpCall(server.port, { path: '/v1/readiness' });
    assert.equal(readiness.status, 200);
    expectEnvelopeHeaders(readiness.headers);
    const readinessEnv = jsonBody(readiness.text);
    assert.equal(readinessEnv.ok, true);
    assert.equal((readinessEnv.value as Record<string, unknown>).ready, true);
    assert.equal(
      (readinessEnv.value as Record<string, unknown>).processSeam,
      'separate_unmodified_process',
    );

    const parity = await httpCall(server.port, { path: '/v1/parity' });
    assert.equal(parity.status, 200);
    const parityEnv = jsonBody(parity.text);
    assert.equal(parityEnv.ok, true);
    const parityValue = parityEnv.value as Record<string, unknown>;
    assert.equal(parityValue.externalSurfaceStatus, 'enumerated_final');
    assert.equal(parityValue.securityCarveOutRefusal, 'mcp_not_available');
    assert.equal((parityValue.d4 as unknown[]).length, 79);

    const happy = await httpCall(server.port, {
      method: 'POST',
      path: `/v1/wikis/${WIKI_A}/snapshots`,
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-device-token',
        'x-correlation-id': 'corr-http-auth-1',
      },
      body: JSON.stringify({ posture: 'direct' }),
    });
    assert.equal(happy.status, 200);
    expectEnvelopeHeaders(happy.headers, happy.text);
    const happyEnv = jsonBody(happy.text);
    assert.equal(happyEnv.ok, true);
    assert.equal(happyEnv.correlationId, 'corr-http-auth-1');
    assert.equal((happyEnv.value as Record<string, unknown>).status, 'written');
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 1);
    assert.equal(happy.text.includes('secret-device-token'), false);
    assert.equal(harness.logSink.records.length, 0);

    const logBeforeUnauth = harness.logSink.records.length;
    const unauth = await httpCall(server.port, {
      method: 'POST',
      path: `/v1/wikis/${WIKI_A}/snapshots`,
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': 'corr-http-unauth-1',
      },
      body: JSON.stringify({ posture: 'direct' }),
    });
    assert.equal(unauth.status, 401);
    expectEnvelopeHeaders(unauth.headers, unauth.text);
    const unauthEnv = jsonBody(unauth.text);
    assert.equal(unauthEnv.ok, false);
    assert.equal(unauthEnv.refusal, 'unauthenticated');
    assert.equal(unauthEnv.httpStatus, 401);
    assert.equal(unauthEnv.field, 'credential');
    assert.equal(unauthEnv.correlationId, 'corr-http-unauth-1');
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 1);
    const unauthLog = expectOneLog(harness, logBeforeUnauth, {
      level: 'warn',
      event: 'request.refused',
      operation: 'composeBackupSnapshot',
      refusal: 'unauthenticated',
      field: 'credential',
    });
    assert.equal(unauthLog.correlationId, 'corr-http-unauth-1');
    assert.equal(unauthLog.requestId, unauthEnv.requestId);
    assert.equal(JSON.stringify(harness.logSink.records).includes('secret-device-token'), false);
  } finally {
    await server.close();
  }
});

test('HTTP rejects declared/chunked oversize bodies immediately and handles aborted requests distinctly', async () => {
  const harness = createServiceHarness();
  const server = await startTestServer(harness);
  try {
    const max = server.api.limits.bodyBytesMax();

    // Declared Content-Length > max with no body at all must return immediately.
    const logBeforeDeclared = harness.logSink.records.length;
    const declaredStarted = Date.now();
    const declaredRaw = await rawRequest(
      server.port,
      `POST /v1/wikis/${WIKI_A}/snapshots HTTP/1.1\r\n` +
        `Host: ${HOST}:${server.port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${max + 100}\r\n` +
        `Authorization: Bearer secret-device-token\r\n` +
        `Connection: close\r\n\r\n`,
      { timeoutMs: 1500 },
    );
    const declaredElapsed = Date.now() - declaredStarted;
    const declared = parseRawHttp(declaredRaw);
    assert.equal(declared.status, 413);
    assert.equal(declared.headers.connection, 'close');
    assert.ok(declaredElapsed < 1000, `declared oversize waited ${declaredElapsed}ms`);
    const declaredEnv = jsonBody(declared.body);
    assert.equal(declaredEnv.ok, false);
    assert.equal(declaredEnv.refusal, 'payload_too_large');
    assert.equal(declaredEnv.httpStatus, 413);
    assert.equal(declaredEnv.field, 'body');
    expectOneLog(harness, logBeforeDeclared, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'payload_too_large',
      field: 'body',
    });

    // Chunked oversize is rejected as soon as accumulated bytes exceed max,
    // without waiting for the terminating zero chunk.
    const logBeforeChunked = harness.logSink.records.length;
    const chunk = 'x'.repeat(max + 10);
    const chunkedStarted = Date.now();
    const chunkedRaw = await rawRequest(
      server.port,
      `POST /v1/wikis/${WIKI_A}/snapshots HTTP/1.1\r\n` +
        `Host: ${HOST}:${server.port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Transfer-Encoding: chunked\r\n` +
        `Authorization: Bearer secret-device-token\r\n` +
        `Connection: close\r\n\r\n` +
        `${chunk.length.toString(16)}\r\n${chunk}\r\n`,
      { timeoutMs: 1500 },
    );
    const chunkedElapsed = Date.now() - chunkedStarted;
    const chunked = parseRawHttp(chunkedRaw);
    assert.equal(chunked.status, 413);
    assert.equal(chunked.headers.connection, 'close');
    assert.ok(chunkedElapsed < 1000, `chunked oversize waited ${chunkedElapsed}ms`);
    const chunkedEnv = jsonBody(chunked.body);
    assert.equal(chunkedEnv.refusal, 'payload_too_large');
    assert.equal(chunkedEnv.field, 'body');
    expectOneLog(harness, logBeforeChunked, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'payload_too_large',
      field: 'body',
    });

    // Aborted partial body: distinct warn event, no internal_error, no crash.
    const logBeforeAborted = harness.logSink.records.length;
    await new Promise<void>((resolve) => {
      const socket = connect({ host: HOST, port: server.port });
      socket.on('error', () => resolve());
      socket.on('close', () => resolve());
      socket.on('connect', () => {
        socket.write(
          `POST /v1/wikis/${WIKI_A}/snapshots HTTP/1.1\r\n` +
            `Host: ${HOST}:${server.port}\r\n` +
            `Content-Type: application/json\r\n` +
            `Content-Length: 100\r\n` +
            `Authorization: Bearer secret-device-token\r\n\r\n` +
            `{"posture":`,
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 20);
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const abortedRecords = harness.logSink.records.slice(logBeforeAborted);
    assert.equal(abortedRecords.length, 1);
    const abortedRecord = abortedRecords[0] as ServiceLogRecord;
    assert.equal(abortedRecord.level, 'warn');
    assert.equal(abortedRecord.event, 'request.aborted');
    assert.equal(abortedRecord.operation, 'transport.preparse');
    assert.equal(abortedRecord.refusal, undefined);
    assert.equal(
      harness.logSink.records.some((r) => r.event === 'request.internal_error'),
      false,
    );

    const stillHealthy = await httpCall(server.port, { path: '/v1/health' });
    assert.equal(stillHealthy.status, 200);
  } finally {
    await server.close();
  }
});

test('HTTP content-type/CSRF/Origin/Host and cookie-auth hardening with exact logging', async () => {
  const harness = createServiceHarness();
  const server = await startTestServer(harness);
  try {
    const validBody = JSON.stringify({ posture: 'direct' });

    const variants: ReadonlyArray<{
      readonly name: string;
      readonly headers: Record<string, string>;
    }> = [
      {
        name: 'text-plain',
        headers: { authorization: 'Bearer secret-device-token', 'content-type': 'text/plain' },
      },
      {
        name: 'missing',
        headers: { authorization: 'Bearer secret-device-token' },
      },
      {
        name: 'wrong',
        headers: { authorization: 'Bearer secret-device-token', 'content-type': 'application/vnd.api+json' },
      },
    ];
    for (const variant of variants) {
      const before = harness.logSink.records.length;
      const res = await httpCall(server.port, {
        method: 'POST',
        path: `/v1/wikis/${WIKI_A}/snapshots`,
        headers: { ...variant.headers, 'x-correlation-id': `corr-ct-${variant.name}` },
        body: validBody,
      });
      assert.equal(res.status, 400, variant.name);
      expectEnvelopeHeaders(res.headers);
      const env = jsonBody(res.text);
      assert.equal(env.ok, false);
      assert.equal(env.refusal, 'validation_error');
      assert.equal(env.field, 'content-type');
      assert.equal(env.httpStatus, 400);
      assert.equal(env.correlationId, `corr-ct-${variant.name}`);
      const log = expectOneLog(harness, before, {
        level: 'warn',
        event: 'request.refused',
        operation: 'transport.preparse',
        refusal: 'validation_error',
        field: 'content-type',
      });
      assert.equal(log.correlationId, env.correlationId);
    }
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 0);

    // MCP POST requires application/json as well.
    const mcpCtBefore = harness.logSink.records.length;
    const mcpCt = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'text/plain', 'x-correlation-id': 'corr-mcp-ct' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(mcpCt.status, 400);
    const mcpCtenv = jsonBody(mcpCt.text);
    expectMcpError(mcpCtenv, {
      code: -32600,
      refusal: 'validation_error',
      httpStatus: 400,
      id: null,
      field: 'content-type',
    });
    expectOneLog(harness, mcpCtBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'validation_error',
      field: 'content-type',
    });

    const mcpMissingCtBefore = harness.logSink.records.length;
    const mcpMissingCt = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'x-correlation-id': 'corr-mcp-missing-ct' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(mcpMissingCt.status, 400);
    expectMcpError(jsonBody(mcpMissingCt.text), {
      code: -32600,
      refusal: 'validation_error',
      httpStatus: 400,
      id: null,
      field: 'content-type',
    });
    expectOneLog(harness, mcpMissingCtBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'validation_error',
      field: 'content-type',
    });

    // Cross-origin Origin rejected; same-origin allowed.
    const originBefore = harness.logSink.records.length;
    const crossOrigin = await httpCall(server.port, {
      path: '/v1/health',
      headers: { origin: 'https://evil.example', 'x-correlation-id': 'corr-origin-bad' },
    });
    assert.equal(crossOrigin.status, 403);
    const crossEnv = jsonBody(crossOrigin.text);
    assert.equal(crossEnv.refusal, 'forbidden');
    assert.equal(crossEnv.subject, 'origin');
    assert.equal(crossEnv.httpStatus, 403);
    assert.equal(crossEnv.correlationId, 'corr-origin-bad');
    expectOneLog(harness, originBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'forbidden',
      subject: 'origin',
    });
    const sameOrigin = await httpCall(server.port, {
      path: '/v1/health',
      headers: { origin: `http://${HOST}:${server.port}` },
    });
    assert.equal(sameOrigin.status, 200);

    // Trusted origin configuration.
    const trustedHarness = createServiceHarness();
    const trusted = await startTestServer(trustedHarness, {}, {
      allowedOrigins: ['https://trusted.example'],
    });
    try {
      const trustedRes = await httpCall(trusted.port, {
        path: '/v1/health',
        headers: { origin: 'https://trusted.example' },
      });
      assert.equal(trustedRes.status, 200);
      const badTrusted = await httpCall(trusted.port, {
        path: '/v1/health',
        headers: { origin: 'https://other.example' },
      });
      assert.equal(badTrusted.status, 403);
    } finally {
      await trusted.close();
    }

    // Ambient cookie credentials are stripped: cookie-only auth is unauthenticated.
    const identityBefore = harness.calls.identity?.length ?? 0;
    const cookieBefore = harness.logSink.records.length;
    const cookieCanary = 'cookie-session-secret-canary';
    const cookieRes = await httpCall(server.port, {
      method: 'POST',
      path: `/v1/wikis/${WIKI_A}/snapshots`,
      headers: {
        'content-type': 'application/json',
        cookie: `session=${cookieCanary}`,
        'x-correlation-id': 'corr-cookie-1',
      },
      body: validBody,
    });
    assert.equal(cookieRes.status, 401);
    const cookieEnv = jsonBody(cookieRes.text);
    assert.equal(cookieEnv.refusal, 'unauthenticated');
    assert.equal(cookieEnv.field, 'credential');
    assert.equal(cookieEnv.correlationId, 'corr-cookie-1');
    assert.equal(harness.calls.identity?.length ?? 0, identityBefore);
    expectOneLog(harness, cookieBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'composeBackupSnapshot',
      refusal: 'unauthenticated',
      field: 'credential',
    });
    assert.equal(cookieRes.text.includes(cookieCanary), false);
    assert.equal(JSON.stringify(harness.logSink.records).includes(cookieCanary), false);

    // Host mismatch rejected; configured Host allowlist accepted.
    const hostBefore = harness.logSink.records.length;
    const badHostRaw = await rawRequest(
      server.port,
      `GET /v1/health HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
    );
    const badHost = parseRawHttp(badHostRaw);
    assert.equal(badHost.status, 400);
    const badHostEnv = jsonBody(badHost.body);
    assert.equal(badHostEnv.refusal, 'validation_error');
    assert.equal(badHostEnv.field, 'host');
    expectOneLog(harness, hostBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'validation_error',
      field: 'host',
    });

    const hostHarness = createServiceHarness();
    const hostServer = await startTestServer(hostHarness, {}, {
      allowedHosts: ['trusted.example:9999'],
    });
    try {
      const okHostRaw = await rawRequest(
        hostServer.port,
        `GET /v1/health HTTP/1.1\r\nHost: trusted.example:9999\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(parseRawHttp(okHostRaw).status, 200);
    } finally {
      await hostServer.close();
    }
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 0);
  } finally {
    await server.close();
  }
});

test('origin-form target validation, MCP path collision checks, and custom MCP path', async () => {
  const harness = createServiceHarness();
  const server = await startTestServer(harness);
  try {
    for (const [name, line] of [
      ['leading-double-slash', 'GET //v1/health HTTP/1.1'],
      ['absolute-form', 'GET http://evil.example/v1/health HTTP/1.1'],
    ] as const) {
      const before = harness.logSink.records.length;
      const raw = await rawRequest(
        server.port,
        `${line}\r\nHost: ${HOST}:${server.port}\r\nConnection: close\r\n\r\n`,
      );
      const parsed = parseRawHttp(raw);
      assert.equal(parsed.status, 400, name);
      const env = jsonBody(parsed.body);
      assert.equal(env.refusal, 'validation_error');
      assert.equal(env.field, 'route');
      assert.equal(env.httpStatus, 400);
      expectOneLog(harness, before, {
        level: 'warn',
        event: 'request.refused',
        operation: 'transport.preparse',
        refusal: 'validation_error',
        field: 'route',
      });
    }

    // Missing Host is rejected consistently (HTTP/1.0 reaches the handler).
    const missingHostRaw = await rawRequest(
      server.port,
      `GET /v1/health HTTP/1.0\r\nConnection: close\r\n\r\n`,
    );
    const missingHost = parseRawHttp(missingHostRaw);
    assert.equal(missingHost.status, 400);
    assert.equal(jsonBody(missingHost.body).refusal, 'validation_error');
    assert.equal(jsonBody(missingHost.body).field, 'host');

    // Control characters in the request target are rejected without crashing.
    const controlRaw = await rawRequest(
      server.port,
      `GET /v1/health\x01 HTTP/1.1\r\nHost: ${HOST}:${server.port}\r\nConnection: close\r\n\r\n`,
    );
    assert.ok(controlRaw.startsWith('HTTP/1.1 400'));
    const healthy = await httpCall(server.port, { path: '/v1/health' });
    assert.equal(healthy.status, 200);
  } finally {
    await server.close();
  }

  const configHarness = createServiceHarness();
  const api = configHarness.createApi();
  for (const badPath of ['mcp', '/mcp?x=1', '//mcp', '/bad path', '/../mcp', '/v1', '/v1/health', '/v1/wikis/wiki-a/snapshots', '/v1/reserved']) {
    assert.throws(
      () => createServiceHttpServer(api, { host: HOST, port: 0, mcpPath: badPath }),
      (err: unknown) =>
        err instanceof ServiceApiStartupError &&
        err.refusal === 'validation_error' &&
        err.field === 'mcpPath',
      `mcpPath ${badPath}`,
    );
  }

  const custom = createServiceHttpServer(api, { host: HOST, port: 0, mcpPath: '/mcp-rpc' });
  const handle = await custom.start();
  try {
    const init = await httpCall(handle.port, {
      method: 'POST',
      path: '/mcp-rpc',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2099-01-01' },
      }),
    });
    assert.equal(init.status, 200);
    const initEnv = jsonBody(init.text);
    assert.equal((initEnv.result as Record<string, unknown>).protocolVersion, '2025-06-18');

    const oldPath = await httpCall(handle.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(oldPath.status, 404);
    assert.equal(jsonBody(oldPath.text).refusal, 'route_not_found');
  } finally {
    await handle.close();
  }
});

test('plain-HTTP non-loopback bind is refused unless explicitly allowed', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  for (const host of ['0.0.0.0', '::', '192.0.2.1']) {
    assert.throws(
      () => createServiceHttpServer(api, { host, port: 0 }),
      (err: unknown) =>
        err instanceof ServiceApiStartupError &&
        err.refusal === 'validation_error' &&
        err.field === 'host' &&
        err.subject === 'transport.insecure_bind',
      host,
    );
  }
  assert.throws(
    () => createServiceHttpServer(api, { host: HOST, port: 70000 }),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'validation_error' &&
      err.field === 'port',
  );
  assert.throws(
    () => createServiceHttpServer(api, { host: HOST, port: 0, shutdownGraceMs: 0 }),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'validation_error' &&
      err.field === 'shutdownGraceMs',
  );
  const controller = createServiceHttpServer(api, {
    host: '0.0.0.0',
    port: 0,
    allowInsecureNonLoopback: true,
  });
  assert.equal(controller.mcpPath, '/mcp');
  assert.equal(controller.server.listening, false);
  await controller.close();
});

test('node-boundary rate limiting covers every HTTP/MCP bypass path and counts once', async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly mcpPost: boolean;
    readonly request: (
      port: number,
      baseUrl: string,
      correlation: string,
    ) => Promise<{ readonly status: number; readonly text: string }>;
    readonly expectedFirstStatus: number;
  }> = [
    {
      name: 'http-health',
      mcpPost: false,
      expectedFirstStatus: 200,
      request: async (port, _baseUrl, correlation) => {
        const res = await httpCall(port, {
          path: '/v1/health',
          headers: { 'x-correlation-id': correlation },
        });
        return { status: res.status, text: res.text };
      },
    },
    {
      name: 'http-malformed-json',
      mcpPost: false,
      expectedFirstStatus: 400,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: `/v1/wikis/${WIKI_A}/snapshots`,
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer secret-device-token',
            'x-correlation-id': correlation,
          },
          body: '{',
        }),
    },
    {
      name: 'http-oversize',
      mcpPost: false,
      expectedFirstStatus: 413,
      request: async (port, _baseUrl, correlation) => {
        const max = 65536;
        const raw = await rawRequest(
          port,
          `POST /v1/wikis/${WIKI_A}/snapshots HTTP/1.1\r\n` +
            `Host: ${HOST}:${port}\r\nContent-Type: application/json\r\n` +
            `Content-Length: ${max + 100}\r\n` +
            `Authorization: Bearer secret-device-token\r\n` +
            `x-correlation-id: ${correlation}\r\nConnection: close\r\n\r\n`,
        );
        const parsed = parseRawHttp(raw);
        return { status: parsed.status, text: parsed.body };
      },
    },
    {
      name: 'http-unknown-route',
      mcpPost: false,
      expectedFirstStatus: 404,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          path: '/v1/unknown',
          headers: { 'x-correlation-id': correlation },
        }),
    },
    {
      name: 'http-authenticated-route',
      mcpPost: false,
      expectedFirstStatus: 200,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: `/v1/wikis/${WIKI_A}/snapshots`,
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer secret-device-token',
            'x-correlation-id': correlation,
          },
          body: JSON.stringify({ posture: 'direct' }),
        }),
    },
    {
      name: 'mcp-405',
      mcpPost: false,
      expectedFirstStatus: 405,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'GET',
          path: '/mcp',
          headers: { 'x-correlation-id': correlation },
        }),
    },
    {
      name: 'mcp-malformed-json',
      mcpPost: true,
      expectedFirstStatus: 400,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          body: '{',
        }),
    },
    {
      name: 'mcp-oversize',
      mcpPost: true,
      expectedFirstStatus: 413,
      request: async (port, _baseUrl, correlation) => {
        const max = 65536;
        const raw = await rawRequest(
          port,
          `POST /mcp HTTP/1.1\r\nHost: ${HOST}:${port}\r\n` +
            `Content-Type: application/json\r\nContent-Length: ${max + 100}\r\n` +
            `x-correlation-id: ${correlation}\r\nConnection: close\r\n\r\n`,
        );
        const parsed = parseRawHttp(raw);
        return { status: parsed.status, text: parsed.body };
      },
    },
    {
      name: 'mcp-initialize',
      mcpPost: true,
      expectedFirstStatus: 200,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18' },
          }),
        }),
    },
    {
      name: 'mcp-ping',
      mcpPost: true,
      expectedFirstStatus: 200,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
        }),
    },
    {
      name: 'mcp-tools-list',
      mcpPost: true,
      expectedFirstStatus: 200,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
        }),
    },
    {
      name: 'mcp-notification',
      mcpPost: true,
      expectedFirstStatus: 202,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        }),
    },
    {
      name: 'mcp-unknown-method',
      mcpPost: true,
      expectedFirstStatus: 404,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'unknown/method' }),
        }),
    },
    {
      name: 'mcp-tools-call-preadapter',
      mcpPost: true,
      expectedFirstStatus: 400,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: {},
          }),
        }),
    },
    {
      name: 'mcp-tools-call-unknown-tool',
      mcpPost: true,
      expectedFirstStatus: 404,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/call',
            params: { name: 'removed.tool', arguments: {} },
          }),
        }),
    },
    {
      name: 'mcp-tools-call-success',
      mcpPost: true,
      expectedFirstStatus: 200,
      request: async (port, _baseUrl, correlation) =>
        httpCall(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: {
              name: 'backup.snapshot.write',
              arguments: {
                wikiId: WIKI_A,
                posture: 'direct',
                credential: { kind: 'device_token', token: 'secret-device-token' },
              },
            },
          }),
        }),
    },
  ];

  for (const bypass of cases) {
    const harness = createServiceHarness();
    const server = await startTestServer(harness, {
      rateLimitPolicy: { requestsPerMinute: 1 },
    });
    try {
      const first = await bypass.request(
        server.port,
        server.baseUrl,
        `corr-rate-${bypass.name}-1`,
      );
      assert.equal(first.status, bypass.expectedFirstStatus, `${bypass.name} first`);
      assert.equal(
        first.text.includes('"rate_limited"'),
        false,
        `${bypass.name} first must not be rate limited`,
      );
      if (bypass.name === 'mcp-tools-call-success') {
        const parsed = jsonBody(first.text);
        assert.equal(
          ((parsed.result as Record<string, unknown>).structuredContent as Record<string, unknown>).ok,
          true,
        );
        assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 1);
      }

      const logsBeforeSecond = harness.logSink.records.length;
      const second = await bypass.request(
        server.port,
        server.baseUrl,
        `corr-rate-${bypass.name}-2`,
      );
      assert.equal(second.status, 429, `${bypass.name} second`);
      const secondBody = jsonBody(second.text);
      if (bypass.mcpPost) {
        const data = expectMcpError(secondBody, {
          code: -32002,
          refusal: 'rate_limited',
          httpStatus: 429,
          id: null,
        });
        assert.equal(data.correlationId, `corr-rate-${bypass.name}-2`);
      } else {
        assert.equal(secondBody.ok, false);
        assert.equal(secondBody.refusal, 'rate_limited');
        assert.equal(secondBody.httpStatus, 429);
        assert.equal(secondBody.correlationId, `corr-rate-${bypass.name}-2`);
      }
      const rateLog = expectOneLog(harness, logsBeforeSecond, {
        level: 'warn',
        event: 'request.rate_limited',
        operation: 'transport.preparse',
        refusal: 'rate_limited',
        detail: { httpStatus: 429 },
      });
      assert.equal(rateLog.correlationId, `corr-rate-${bypass.name}-2`);
      if (bypass.name === 'http-authenticated-route') {
        assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 1);
      }
    } finally {
      await server.close();
    }
  }
});

test('MCP profile: fixed version, 202 notifications, closed tool schemas, and all 30 carve-outs', async () => {
  const harness = createServiceHarness();
  const server = await startTestServer(harness);
  try {
    const initBefore = harness.logSink.records.length;
    const init = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2099-01-01',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      }),
    });
    assert.equal(init.status, 200);
    expectEnvelopeHeaders(init.headers);
    const initEnv = jsonBody(init.text);
    assert.equal(initEnv.jsonrpc, '2.0');
    assert.equal(initEnv.id, 1);
    const initResult = initEnv.result as Record<string, unknown>;
    assert.equal(initResult.protocolVersion, '2025-06-18');
    assert.deepEqual(initResult.capabilities, { tools: { listChanged: false } });
    assert.deepEqual(initResult.serverInfo, {
      name: 'zodiac-service-api',
      version: '0.1.0',
    });
    assert.equal(harness.logSink.records.length, initBefore);

    const notif = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notif.status, 202);
    assert.equal(notif.text, '');
    assert.equal(notif.headers['cache-control'], 'no-store');

    const ping = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'p', method: 'ping' }),
    });
    assert.equal(ping.status, 200);
    assert.deepEqual(jsonBody(ping.text), { jsonrpc: '2.0', id: 'p', result: {} });

    const list = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(list.status, 200);
    const listBody = jsonBody(list.text);
    const tools = (listBody.result as { tools: Array<Record<string, unknown>> }).tools;
    assert.equal(tools.length, 49);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      [...EXPOSED_TOOLS],
    );
    const toolNames = new Set(tools.map((tool) => tool.name as string));
    assert.equal(toolNames.size, 49);
    for (const name of SECURITY_CARVEOUT_NAMES) {
      assert.equal(toolNames.has(name), false, `carve-out ${name} exposed`);
    }
    for (const tool of tools) {
      assert.ok(typeof tool.description === 'string');
      assert.ok((tool.description as string).startsWith(`${tool.name as string}(input: `));
      const schema = tool.inputSchema as Record<string, unknown>;
      assert.equal(schema.type, 'object');
      assert.equal(schema.additionalProperties, false);
      assert.equal(typeof schema.properties, 'object');
    }
    const healthTool = tools.find((tool) => tool.name === 'health.get');
    assert.deepEqual(healthTool?.inputSchema, {
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
    const backupTool = tools.find((tool) => tool.name === 'backup.snapshot.write');
    assert.equal(
      backupTool?.description,
      'backup.snapshot.write(input: ToolInput<ComposeBackupSnapshotInput>)',
    );
    const backupSchema = backupTool?.inputSchema as Record<string, unknown>;
    const backupProperties = backupSchema.properties as Record<string, unknown>;
    assert.ok(Object.hasOwn(backupProperties, 'wikiId'));
    assert.ok(Object.hasOwn(backupProperties, 'posture'));
    assert.ok(Object.hasOwn(backupProperties, 'credential'));
    assert.equal(backupSchema.additionalProperties, false);
    assert.deepEqual(backupSchema.required, ['wikiId', 'posture']);

    // Every frozen carve-out name refuses before any port call.
    const identityBefore = harness.calls.identity?.length ?? 0;
    const backupBefore = harness.callsFor('backup', 'writeSnapshot').length;
    const logsBeforeCarve = harness.logSink.records.length;
    for (let i = 0; i < SECURITY_CARVEOUT_NAMES.length; i += 1) {
      const name = SECURITY_CARVEOUT_NAMES[i] as string;
      const response = await httpCall(server.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          'content-type': 'application/json',
          'x-correlation-id': `corr-carve-${i}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: i + 1,
          method: 'tools/call',
          params: { name, arguments: {} },
        }),
      });
      assert.equal(response.status, 403, name);
      const responseBody = jsonBody(response.text);
      const data = expectMcpError(responseBody, {
        code: -32003,
        refusal: 'mcp_not_available',
        httpStatus: 403,
        id: i + 1,
        subject: 'mcp.security_configuration',
      });
      assert.equal(data.correlationId, `corr-carve-${i}`);
    }
    assert.equal(harness.calls.identity?.length ?? 0, identityBefore);
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, backupBefore);
    const carveLogs = harness.logSink.records.slice(logsBeforeCarve);
    assert.equal(carveLogs.length, SECURITY_CARVEOUT_NAMES.length);
    for (let i = 0; i < SECURITY_CARVEOUT_NAMES.length; i += 1) {
      const record = carveLogs[i] as ServiceLogRecord;
      assert.equal(record.level, 'warn');
      assert.equal(record.event, 'request.refused');
      assert.equal(record.operation, SECURITY_CARVEOUT_NAMES[i]);
      assert.equal(record.refusal, 'mcp_not_available');
      assert.equal(record.subject, 'mcp.security_configuration');
      assert.equal(record.correlationId, `corr-carve-${i}`);
    }

    // Invalid params still use -32602.
    const badInitBefore = harness.logSink.records.length;
    const badInit = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params: {} }),
    });
    assert.equal(badInit.status, 400);
    expectMcpError(jsonBody(badInit.text), {
      code: -32602,
      refusal: 'validation_error',
      httpStatus: 400,
      id: 99,
      field: 'protocolVersion',
    });
    expectOneLog(harness, badInitBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'validation_error',
      field: 'protocolVersion',
    });
  } finally {
    await server.close();
  }
});

test('MCP tools/call standard result, unknown tool, malformed/batch/oversize/deep and correlation on pre-adapter errors', async () => {
  const harness = createServiceHarness();
  const server = await startTestServer(harness);
  try {
    const logsBeforeSuccess = harness.logSink.records.length;
    const success = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': 'corr-mcp-call-1',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'backup.snapshot.write',
          arguments: {
            wikiId: WIKI_A,
            posture: 'direct',
            credential: { kind: 'device_token', token: 'secret-device-token' },
          },
        },
      }),
    });
    assert.equal(success.status, 200);
    expectEnvelopeHeaders(success.headers, success.text);
    const successText = success.text;
    assert.equal(successText.includes('secret-device-token'), false);
    const successBody = jsonBody(successText);
    assert.equal(successBody.jsonrpc, '2.0');
    assert.equal(successBody.id, 3);
    const result = successBody.result as Record<string, unknown>;
    assert.equal(result.isError, false);
    const content = result.content as Array<Record<string, unknown>>;
    assert.equal(content.length, 1);
    assert.equal(content[0]?.type, 'text');
    assert.equal(typeof content[0]?.text, 'string');
    const structured = result.structuredContent as Record<string, unknown>;
    assert.deepEqual(jsonBody(content[0]?.text as string), structured);
    assert.equal(structured.ok, true);
    assert.equal((structured.value as Record<string, unknown>).status, 'written');
    assert.equal(structured.correlationId, 'corr-mcp-call-1');
    assert.ok(typeof structured.requestId === 'string' && structured.requestId.length > 0);
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 1);
    assert.equal(harness.logSink.records.length, logsBeforeSuccess);

    // Unknown tool -> route_not_found (-32601), no port call, one log.
    const unknownBefore = harness.logSink.records.length;
    const unknown = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-unknown-1' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'removed.tool', arguments: {} },
      }),
    });
    assert.equal(unknown.status, 404);
    const unknownData = expectMcpError(jsonBody(unknown.text), {
      code: -32601,
      refusal: 'route_not_found',
      httpStatus: 404,
      id: 4,
      field: 'operation',
    });
    assert.equal(unknownData.correlationId, 'corr-unknown-1');
    expectOneLog(harness, unknownBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'route.resolve',
      refusal: 'route_not_found',
      field: 'operation',
    });
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 1);

    // Unknown JSON-RPC method -> -32601 method not found.
    const unknownMethodBefore = harness.logSink.records.length;
    const unknownMethod = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-method-1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'unknown/method' }),
    });
    assert.equal(unknownMethod.status, 404);
    const unknownMethodData = expectMcpError(jsonBody(unknownMethod.text), {
      code: -32601,
      refusal: 'route_not_found',
      httpStatus: 404,
      id: 8,
      field: 'method',
    });
    assert.equal(unknownMethodData.correlationId, 'corr-method-1');
    expectOneLog(harness, unknownMethodBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'route.resolve',
      refusal: 'route_not_found',
      field: 'method',
    });

    // Malformed JSON -> -32700 parse error.
    const malformedBefore = harness.logSink.records.length;
    const malformed = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-malformed-1' },
      body: '{',
    });
    assert.equal(malformed.status, 400);
    const malformedData = expectMcpError(jsonBody(malformed.text), {
      code: -32700,
      refusal: 'validation_error',
      httpStatus: 400,
      id: null,
      field: 'body',
    });
    assert.equal(malformedData.correlationId, 'corr-malformed-1');
    expectOneLog(harness, malformedBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'validation_error',
      field: 'body',
    });

    // Batch arrays rejected as invalid request (-32600).
    const batchBefore = harness.logSink.records.length;
    const batch = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
    });
    assert.equal(batch.status, 400);
    expectMcpError(jsonBody(batch.text), {
      code: -32600,
      refusal: 'validation_error',
      httpStatus: 400,
      id: null,
      field: 'body',
    });
    expectOneLog(harness, batchBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'validation_error',
      field: 'body',
    });

    // Deep arguments -> invalid request (-32600), id echoed.
    const deepBefore = harness.logSink.records.length;
    let deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 300; i += 1) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }
    const deepRes = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-deep-1' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'health.get', arguments: deep },
      }),
    });
    assert.equal(deepRes.status, 400);
    const deepData = expectMcpError(jsonBody(deepRes.text), {
      code: -32600,
      refusal: 'validation_error',
      httpStatus: 400,
      id: 6,
      field: 'body',
    });
    assert.equal(deepData.correlationId, 'corr-deep-1');
    expectOneLog(harness, deepBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'validation_error',
      field: 'body',
    });

    // Oversize MCP body -> 413 payload_too_large (-32001).
    const max = server.api.limits.bodyBytesMax();
    const oversizeBefore = harness.logSink.records.length;
    const oversize = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-oversize-1' },
      body: 'x'.repeat(max + 1),
    });
    assert.equal(oversize.status, 413);
    const oversizeData = expectMcpError(jsonBody(oversize.text), {
      code: -32001,
      refusal: 'payload_too_large',
      httpStatus: 413,
      id: null,
      field: 'body',
    });
    assert.equal(oversizeData.correlationId, 'corr-oversize-1');
    expectOneLog(harness, oversizeBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'payload_too_large',
      field: 'body',
    });

    // Pre-adapter tools/call errors use -32602 and echo valid correlation.
    const preParamsBefore = harness.logSink.records.length;
    const missingParams = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-pre-params' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call' }),
    });
    assert.equal(missingParams.status, 400);
    const missingData = expectMcpError(jsonBody(missingParams.text), {
      code: -32602,
      refusal: 'validation_error',
      httpStatus: 400,
      id: 10,
      field: 'params',
    });
    assert.equal(missingData.correlationId, 'corr-pre-params');
    const missingLog = expectOneLog(harness, preParamsBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'validation_error',
      field: 'params',
    });
    assert.equal(missingLog.correlationId, 'corr-pre-params');

    const missingNameBefore = harness.logSink.records.length;
    const missingName = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-pre-name' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {},
      }),
    });
    assert.equal(missingName.status, 400);
    const missingNameData = expectMcpError(jsonBody(missingName.text), {
      code: -32602,
      refusal: 'validation_error',
      httpStatus: 400,
      id: 11,
      field: 'name',
    });
    assert.equal(missingNameData.correlationId, 'corr-pre-name');
    expectOneLog(harness, missingNameBefore, {
      level: 'warn',
      event: 'request.refused',
      operation: 'transport.preparse',
      refusal: 'validation_error',
      field: 'name',
    });

    // Invalid inbound correlation is replaced and never logged raw.
    const rawInvalidCorrelation = 'bad correlation value!';
    const invalidCorr = await httpCall(server.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': rawInvalidCorrelation,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'health.get', arguments: [] },
      }),
    });
    assert.equal(invalidCorr.status, 400);
    const invalidBody = jsonBody(invalidCorr.text);
    const invalidData = expectMcpError(invalidBody, {
      code: -32602,
      refusal: 'validation_error',
      httpStatus: 400,
      id: 12,
    });
    assert.notEqual(invalidData.correlationId, rawInvalidCorrelation);
    assert.equal(JSON.stringify(harness.logSink.records).includes(rawInvalidCorrelation), false);
    assert.equal(JSON.stringify(harness.logSink.records).includes('secret-body'), false);
  } finally {
    await server.close();
  }
});

test('HTTP and MCP serialization failures log internal_error and return redacted fallback', async () => {
  const harness = createServiceHarness();
  const server = await startTestServer(harness);
  try {
    const circular: Record<string, unknown> = {
      wikiId: WIKI_A,
      marker: 'CIRCULAR-CANARY-SECRET',
    };
    circular.self = circular;
    harness.override('gnosis.readWikiSettings', () => ({ ok: true, value: circular }));

    const httpBefore = harness.logSink.records.length;
    const httpRes = await httpCall(server.port, {
      path: `/v1/wikis/${WIKI_A}/settings`,
      headers: {
        authorization: 'Bearer secret-device-token',
        'x-correlation-id': 'corr-serial-http',
      },
    });
    assert.equal(httpRes.status, 500);
    expectEnvelopeHeaders(httpRes.headers, httpRes.text);
    assert.equal(httpRes.text.includes('CIRCULAR-CANARY-SECRET'), false);
    const httpEnv = jsonBody(httpRes.text);
    assert.equal(httpEnv.ok, false);
    assert.equal(httpEnv.refusal, 'internal_error');
    assert.equal(httpEnv.httpStatus, 500);
    assert.equal(httpEnv.correlationId, 'corr-serial-http');
    assert.ok(typeof httpEnv.requestId === 'string');
    const httpLog = expectOneLog(harness, httpBefore, {
      level: 'error',
      event: 'request.internal_error',
      operation: 'transport.preparse',
      refusal: 'internal_error',
    });
    assert.equal(httpLog.correlationId, httpEnv.correlationId);
    assert.equal(httpLog.requestId, httpEnv.requestId);
    assert.equal(JSON.stringify(harness.logSink.records).includes('CIRCULAR-CANARY-SECRET'), false);
  } finally {
    await server.close();
  }

  const mcpHarness = createServiceHarness();
  const mcpServer = await startTestServer(mcpHarness);
  try {
    mcpHarness.override('gnosis.readWikiSettings', () => ({
      ok: true,
      value: { wikiId: WIKI_A, marker: 'BIGINT-CANARY-SECRET', count: 1n },
    }));
    const mcpBefore = mcpHarness.logSink.records.length;
    const mcpRes = await httpCall(mcpServer.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': 'corr-serial-mcp',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'settings.read',
          arguments: {
            wikiId: WIKI_A,
            credential: { kind: 'device_token', token: 'secret-device-token' },
          },
        },
      }),
    });
    assert.equal(mcpRes.status, 500);
    expectEnvelopeHeaders(mcpRes.headers, mcpRes.text);
    assert.equal(mcpRes.text.includes('BIGINT-CANARY-SECRET'), false);
    const mcpBody = jsonBody(mcpRes.text);
    const mcpData = expectMcpError(mcpBody, {
      code: -32603,
      refusal: 'internal_error',
      httpStatus: 500,
      id: 9,
    });
    assert.equal(mcpData.correlationId, 'corr-serial-mcp');
    const mcpLog = expectOneLog(mcpHarness, mcpBefore, {
      level: 'error',
      event: 'request.internal_error',
      operation: 'transport.preparse',
      refusal: 'internal_error',
    });
    assert.equal(mcpLog.correlationId, mcpData.correlationId);
    assert.equal(mcpLog.requestId, mcpData.requestId);
    assert.equal(
      JSON.stringify(mcpHarness.logSink.records).includes('BIGINT-CANARY-SECRET'),
      false,
    );
  } finally {
    await mcpServer.close();
  }
});

test('lifecycle rejects close-before-start and close-during-start, and allows retry after listen failure', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const beforeStart = createServiceHttpServer(api, { host: HOST, port: 0 });
  await beforeStart.close();
  await assert.rejects(beforeStart.start(), /closed/);
  assert.equal(beforeStart.server.listening, false);

  // Slow startup so close() lands during start.
  const slowHarness = createServiceHarness();
  slowHarness.override('deployment.validateDeploymentProfile', async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { ok: true, value: validatedProfile() };
  });
  const slowApi = slowHarness.createApi();
  const slowController = createServiceHttpServer(slowApi, { host: HOST, port: 0 });
  const startPromise = slowController.start();
  const closePromise = slowController.close();
  await assert.rejects(startPromise, /closed/);
  await closePromise;
  assert.equal(slowController.server.listening, false);

  // Listen failure resets state so the same controller can retry.
  const occupier = createNetServer();
  await new Promise<void>((resolve) => occupier.listen(0, HOST, resolve));
  const address = occupier.address();
  assert.ok(address !== null && typeof address !== 'string');
  const occupiedPort = address.port;
  const retryController = createServiceHttpServer(api, {
    host: HOST,
    port: occupiedPort,
  });
  await assert.rejects(retryController.start());
  await new Promise<void>((resolve) => occupier.close(() => resolve()));
  const handle = await retryController.start();
  try {
    assert.equal(handle.port, occupiedPort);
    const health = await httpCall(handle.port, { path: '/v1/health' });
    assert.equal(health.status, 200);
  } finally {
    await handle.close();
  }
});

test('bounded shutdown grace destroys active connections and resolves close', async () => {
  const harness = createServiceHarness();
  const server = await startTestServer(harness, {}, { shutdownGraceMs: 100 });
  const socket = connect({ host: HOST, port: server.port });
  await new Promise<void>((resolve, reject) => {
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(
        `POST /v1/wikis/${WIKI_A}/snapshots HTTP/1.1\r\n` +
          `Host: ${HOST}:${server.port}\r\n` +
          `Content-Type: application/json\r\n` +
          `Content-Length: 1000\r\n` +
          `Authorization: Bearer secret-device-token\r\n\r\n` +
          `{"posture":`,
      );
      resolve();
    });
  });
  const closed = new Promise<void>((resolve) => {
    socket.on('close', () => resolve());
    socket.on('error', () => resolve());
  });
  const started = Date.now();
  await server.close();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 10_000, `close with active request took ${elapsed}ms`);
  await closed;
});

test('concurrent HTTP requests are isolated with unique ids and server closes cleanly', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const controller = createServiceHttpServer(api, { host: HOST, port: 0 });
  const handle = await controller.start();
  const results = await Promise.all(
    Array.from({ length: 12 }, (_unused, index) =>
      httpCall(handle.port, {
        path: '/v1/health',
        headers: { 'x-correlation-id': `corr-concurrent-${index}` },
      }),
    ),
  );
  const requestIds = new Set<string>();
  for (let i = 0; i < results.length; i += 1) {
    const res = results[i];
    assert.ok(res);
    assert.equal(res.status, 200);
    expectEnvelopeHeaders(res.headers);
    const env = jsonBody(res.text);
    assert.equal(env.ok, true);
    assert.equal(env.correlationId, `corr-concurrent-${i}`);
    assert.ok(typeof env.requestId === 'string');
    requestIds.add(env.requestId as string);
  }
  assert.equal(requestIds.size, 12);
  await handle.close();
  await controller.close();
  await assert.rejects(httpCall(handle.port, { path: '/v1/health' }));
});
