import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import {
  createServiceHarness,
  okOutcome,
  ownerAuthority,
  refusalOutcome,
  WIKI_A,
} from './harness.ts';
import * as serviceApiIndex from '../../src/service-api/index.ts';
import {
  ServiceApiStartupError,
  createMcpStdioServer,
  type ServiceApi,
  type McpStdioServerHandle,
} from '../../src/service-api/index.ts';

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

interface StdioHarness {
  readonly harness: ReturnType<typeof createServiceHarness>;
  readonly api: ServiceApi;
  readonly input: PassThrough;
  readonly output: PassThrough;
  readonly server: McpStdioServerHandle;
  readonly rawOutput: () => string;
  readonly lines: () => string[];
  readonly send: (message: unknown) => void;
  readonly sendRaw: (text: string) => void;
  readonly waitForLines: (count: number, timeoutMs?: number) => Promise<void>;
}

function createStdioHarness(
  apiOptions: Parameters<ReturnType<typeof createServiceHarness>['createApi']>[0] = {},
  serverOptions: { readonly shutdownGraceMs?: number } = {},
): StdioHarness {
  const harness = createServiceHarness();
  const api = harness.createApi(apiOptions);
  const input = new PassThrough();
  const output = new PassThrough();
  let raw = '';
  let pending = '';
  const collected: string[] = [];
  output.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    raw += text;
    pending += text;
    let idx = pending.indexOf('\n');
    while (idx >= 0) {
      collected.push(pending.slice(0, idx));
      pending = pending.slice(idx + 1);
      idx = pending.indexOf('\n');
    }
  });
  const server = createMcpStdioServer(api, { input, output, ...serverOptions });
  const sendRaw = (text: string): void => {
    input.write(text);
  };
  const send = (message: unknown): void => {
    sendRaw(`${JSON.stringify(message)}\n`);
  };
  const waitForLines = async (count: number, timeoutMs = 2000): Promise<void> => {
    const started = Date.now();
    while (collected.length < count) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(`timed out waiting for ${count} lines, got ${collected.length}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return {
    harness,
    api,
    input,
    output,
    server,
    rawOutput: () => raw,
    lines: () => [...collected],
    send,
    sendRaw,
    waitForLines,
  };
}

function parseLine(line: string): Record<string, unknown> {
  return JSON.parse(line) as Record<string, unknown>;
}

test('MCP stdio initialize, ping, exact 49 tools/list, and silent notifications', async () => {
  const h = createStdioHarness();
  try {
    const started = await h.server.start();
    assert.equal(started, h.server);
    assert.equal(h.server.protocol, 'mcp-stdio');
    assert.equal(h.server.transport, 'stdio');
    assert.equal(h.server.closed, false);

    h.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    await h.waitForLines(1);
    const init = parseLine(h.lines()[0] as string);
    assert.equal(init.jsonrpc, '2.0');
    assert.equal(init.id, 1);
    const initResult = init.result as Record<string, unknown>;
    assert.equal(initResult.protocolVersion, '2025-06-18');
    assert.deepEqual(initResult.capabilities, { tools: { listChanged: false } });
    assert.deepEqual(initResult.serverInfo, { name: 'zodiac-service-api', version: '0.1.0' });

    // Notification receives no reply and never invokes a tool.
    const logsBefore = h.harness.logSink.records.length;
    const backupCallsBefore = h.harness.callsFor('backup', 'writeSnapshot').length;
    h.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    h.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    await h.waitForLines(2);
    const ping = parseLine(h.lines()[1] as string);
    assert.deepEqual(ping, { jsonrpc: '2.0', id: 2, result: {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.lines().length, 2);
    assert.equal(h.harness.logSink.records.length, logsBefore);
    assert.equal(h.harness.callsFor('backup', 'writeSnapshot').length, backupCallsBefore);

    h.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    await h.waitForLines(3);
    const list = parseLine(h.lines()[2] as string);
    const tools = (list.result as { tools: Array<Record<string, unknown>> }).tools;
    assert.equal(tools.length, 49);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      [...EXPOSED_TOOLS],
    );
    for (const tool of tools) {
      assert.ok((tool.description as string).startsWith(`${tool.name as string}(input: `));
      const schema = tool.inputSchema as Record<string, unknown>;
      assert.equal(schema.type, 'object');
      assert.equal(schema.additionalProperties, false);
      assert.equal(typeof schema.properties, 'object');
    }
  } finally {
    await h.server.close();
  }
});

test('MCP stdio tools/call success, validation refusal, carve-out, and unknown tool', async () => {
  const h = createStdioHarness();
  try {
    h.send({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'backup.snapshot.write',
        arguments: {
          wikiId: WIKI_A,
          posture: 'direct',
          credential: { kind: 'device_token', token: 'secret-device-token' },
        },
      },
    });
    await h.waitForLines(1);
    const success = parseLine(h.lines()[0] as string);
    assert.equal(success.jsonrpc, '2.0');
    assert.equal(success.id, 10);
    const result = success.result as Record<string, unknown>;
    assert.equal(result.isError, false);
    const content = result.content as Array<Record<string, unknown>>;
    assert.equal(content.length, 1);
    assert.equal(content[0]?.type, 'text');
    const structured = result.structuredContent as Record<string, unknown>;
    assert.deepEqual(JSON.parse(content[0]?.text as string), structured);
    assert.equal(structured.ok, true);
    assert.equal((structured.value as Record<string, unknown>).status, 'written');
    assert.ok(typeof structured.correlationId === 'string');
    assert.ok(typeof structured.requestId === 'string');
    assert.equal(h.harness.callsFor('backup', 'writeSnapshot').length, 1);

    assert.equal(h.rawOutput().includes('secret-device-token'), false);

    // Validation refusal from the adapter.
    const logsBefore = h.harness.logSink.records.length;
    h.send({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'backup.snapshot.write',
        arguments: {
          wikiId: WIKI_A,
          credential: { kind: 'device_token', token: 'secret-device-token' },
        },
      },
    });
    await h.waitForLines(2);
    const refused = parseLine(h.lines()[1] as string);
    assert.equal(refused.id, 11);
    const refusedError = refused.error as Record<string, unknown>;
    assert.equal(refusedError.code, -32602);
    assert.equal(refusedError.message, 'validation_error');
    const refusedData = refusedError.data as Record<string, unknown>;
    assert.equal(refusedData.refusal, 'validation_error');
    assert.equal(refusedData.field, 'posture');
    assert.equal(refusedData.httpStatus, 400);
    assert.ok(h.harness.logSink.records.length > logsBefore);

    // Security carve-out refuses before any port call with mcp_not_available.
    const callsBeforeCarve = h.harness.callsFor('identity', 'createLocalAccount').length;
    h.send({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'composeCreateLocalAccount', arguments: {} },
    });
    await h.waitForLines(3);
    const carve = parseLine(h.lines()[2] as string);
    const carveError = carve.error as Record<string, unknown>;
    assert.equal(carveError.code, -32003);
    assert.equal(carveError.message, 'mcp_not_available');
    const carveData = carveError.data as Record<string, unknown>;
    assert.equal(carveData.refusal, 'mcp_not_available');
    assert.equal(carveData.httpStatus, 403);
    assert.equal(carveData.subject, 'mcp.security_configuration');
    assert.equal(h.harness.callsFor('identity', 'createLocalAccount').length, callsBeforeCarve);

    // Unknown tool returns route_not_found / method not found.
    h.send({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'removed.tool', arguments: {} },
    });
    await h.waitForLines(4);
    const unknown = parseLine(h.lines()[3] as string);
    const unknownError = unknown.error as Record<string, unknown>;
    assert.equal(unknownError.code, -32601);
    assert.equal(unknownError.message, 'route_not_found');
    const unknownData = unknownError.data as Record<string, unknown>;
    assert.equal(unknownData.refusal, 'route_not_found');
    assert.equal(unknownData.field, 'operation');
    assert.equal(unknownData.httpStatus, 404);
  } finally {
    await h.server.close();
  }
});

test('MCP stdio malformed JSON, oversize line, deep args, partial chunks, and multiple messages', async () => {
  const h = createStdioHarness();
  try {
    // Malformed line -> parse error.
    h.sendRaw('{\n');
    await h.waitForLines(1);
    const malformed = parseLine(h.lines()[0] as string);
    assert.equal(malformed.id, null);
    const malformedError = malformed.error as Record<string, unknown>;
    assert.equal(malformedError.code, -32700);
    assert.equal((malformedError.data as Record<string, unknown>).refusal, 'validation_error');
    assert.equal((malformedError.data as Record<string, unknown>).field, 'body');

    // Oversize streamed line (crosses limit before newline) is rejected once and
    // discarded until newline; subsequent messages still work.
    const max = h.api.limits.bodyBytesMax();
    h.sendRaw('x'.repeat(max + 16));
    await h.waitForLines(2);
    const oversize = parseLine(h.lines()[1] as string);
    const oversizeError = oversize.error as Record<string, unknown>;
    assert.equal(oversizeError.code, -32001);
    assert.equal(oversizeError.message, 'payload_too_large');
    const oversizeData = oversizeError.data as Record<string, unknown>;
    assert.equal(oversizeData.refusal, 'payload_too_large');
    assert.equal(oversizeData.field, 'body');
    assert.equal(oversizeData.httpStatus, 413);
    // Rest of oversized line before newline is discarded, not parsed.
    h.sendRaw(`${'y'.repeat(100)}\n`);
    h.send({ jsonrpc: '2.0', id: 20, method: 'ping' });
    await h.waitForLines(3);
    const afterOversize = parseLine(h.lines()[2] as string);
    assert.equal(afterOversize.id, 20);
    assert.deepEqual(afterOversize.result, {});

    // Deep arguments -> invalid request (-32600), echoing id.
    let deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 300; i += 1) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }
    h.send({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'health.get', arguments: deep },
    });
    await h.waitForLines(4);
    const deepResponse = parseLine(h.lines()[3] as string);
    assert.equal(deepResponse.id, 21);
    const deepError = deepResponse.error as Record<string, unknown>;
    assert.equal(deepError.code, -32600);
    assert.equal((deepError.data as Record<string, unknown>).refusal, 'validation_error');
    assert.equal((deepError.data as Record<string, unknown>).field, 'body');

    // Partial chunks across a newline boundary with CRLF.
    const pingLine = JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' });
    const split = Math.floor(pingLine.length / 2);
    h.sendRaw(pingLine.slice(0, split));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.lines().length, 4);
    h.sendRaw(`${pingLine.slice(split)}\r\n`);
    await h.waitForLines(5);
    const partial = parseLine(h.lines()[4] as string);
    assert.equal(partial.id, 22);
    assert.deepEqual(partial.result, {});

    // Multiple newline-delimited messages in one chunk are processed in order.
    const multi =
      `${JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', id: 24, method: 'ping' })}\n`;
    h.sendRaw(multi);
    await h.waitForLines(7);
    assert.equal(parseLine(h.lines()[5] as string).id, 23);
    assert.equal(parseLine(h.lines()[6] as string).id, 24);

    // Blank lines are ignored.
    h.sendRaw('\n\r\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.lines().length, 7);
  } finally {
    await h.server.close();
  }
});

test('MCP stdio EOF flushes trailing line, cleans up, and keeps stdout protocol-only', async () => {
  const h = createStdioHarness();
  try {
    h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'ping' }));
    h.input.end();
    await h.waitForLines(1);
    const response = parseLine(h.lines()[0] as string);
    assert.deepEqual(response, { jsonrpc: '2.0', id: 30, result: {} });
    // EOF closes the session handle and output stream.
    const deadline = Date.now() + 2000;
    while (!h.server.closed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(h.server.closed, true);
    assert.equal(h.output.writableEnded, true);

    // After close, writes are ignored and close is idempotent.
    h.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'ping' })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.lines().length, 1);
    await h.server.close();
    await h.server.close();
  } finally {
    await h.server.close();
  }
});

test('MCP stdio output lines are pure JSON-RPC, logs go to the API sink, and options validate', async () => {
  const h = createStdioHarness();
  try {
    h.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    h.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} });
    h.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'health.get',
        arguments: { credential: { kind: 'device_token', token: 'secret-device-token' } },
      },
    });
    await h.waitForLines(3);
    assert.ok(h.harness.logSink.records.length > 0);
    for (const line of h.lines()) {
      assert.equal(line.includes('\n'), false);
      const parsed = parseLine(line);
      assert.equal(parsed.jsonrpc, '2.0');
      for (const key of Object.keys(parsed)) {
        assert.ok(
          key === 'jsonrpc' || key === 'id' || key === 'result' || key === 'error',
          `unexpected stdout key ${key}`,
        );
      }
      const raw = JSON.stringify(parsed);
      assert.equal(raw.includes('secret-device-token'), false);
      assert.equal(raw.includes('"subsystem"'), false);
      assert.equal(raw.includes('"level"'), false);
    }
    assert.equal(h.rawOutput().includes('secret-device-token'), false);
    assert.equal(h.rawOutput().includes('request.refused'), false);
  } finally {
    await h.server.close();
  }

  const harness = createServiceHarness();
  const api = harness.createApi();
  assert.throws(
    () => createMcpStdioServer(api, { input: {} as never }),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'validation_error' &&
      err.field === 'input',
  );
  assert.throws(
    () => createMcpStdioServer(api, { output: {} as never }),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'validation_error' &&
      err.field === 'output',
  );
  assert.throws(
    () => createMcpStdioServer(api, { clientKey: 42 as never }),
    (err: unknown) =>
      err instanceof ServiceApiStartupError &&
      err.refusal === 'validation_error' &&
      err.field === 'clientKey',
  );
  for (const badGrace of [0, -1, 1.5, Number.NaN, '50']) {
    assert.throws(
      () => createMcpStdioServer(api, { shutdownGraceMs: badGrace as never }),
      (err: unknown) =>
        err instanceof ServiceApiStartupError &&
        err.refusal === 'validation_error' &&
        err.field === 'shutdownGraceMs',
    );
  }
});


function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await sleep(5);
  }
}

class GatedWritable extends Writable {
  readonly chunks: string[] = [];
  readonly pending: Array<(error?: Error | null) => void> = [];
  constructor() {
    super({ highWaterMark: 1 });
  }
  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    this.pending.push(callback);
  }
  releaseOne(): void {
    const callback = this.pending.shift();
    if (callback) callback();
  }
  releaseAll(): void {
    while (this.pending.length > 0) this.releaseOne();
  }
}

const CARVEOUT_NAMES = [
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

test('MCP stdio permanent error guards handle EPIPE after EOF and close-time output errors', async () => {
  // EOF/teardown then late errors on both streams must not throw.
  const h = createStdioHarness({}, { shutdownGraceMs: 100 });
  try {
    h.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    h.input.end();
    await h.waitForLines(1);
    await waitUntil(() => h.server.closed, 2000, 'stdio close after EOF');
    assert.doesNotThrow(() => h.output.emit('error', new Error('EPIPE')));
    assert.doesNotThrow(() => h.input.emit('error', new Error('EPIPE')));
    await h.server.close();
  } finally {
    await h.server.close();
  }

  // A broken pipe during normal writes emits 'error' asynchronously; the
  // permanent output guard must absorb it and close must still resolve.
  const harness = createServiceHarness();
  const api = harness.createApi();
  const input = new PassThrough();
  const broken = new Writable({
    write(_chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      callback(new Error('EPIPE'));
    },
  });
  const server = createMcpStdioServer(api, { input, output: broken, shutdownGraceMs: 50 });
  try {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    await waitUntil(() => broken.destroyed, 2000, 'broken output destroy');
    const closing = server.close();
    broken.emit('error', new Error('EPIPE'));
    await closing;
    assert.equal(server.closed, true);
  } finally {
    await server.close();
  }

  // Close while an output error arrives mid-shutdown must also resolve.
  const h2 = createStdioHarness({}, { shutdownGraceMs: 50 });
  try {
    h2.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    const closing = h2.server.close();
    assert.doesNotThrow(() => h2.output.emit('error', new Error('EPIPE')));
    await closing;
    assert.equal(h2.server.closed, true);
  } finally {
    await h2.server.close();
  }
});

test('MCP stdio charges caller-class rate limit for normal, malformed, oversize lines and tools/call once', async () => {
  // Normal line.
  {
    const h = createStdioHarness({ rateLimitPolicy: { requestsPerMinute: 1 } });
    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
      await h.waitForLines(1);
      assert.equal(parseLine(h.lines()[0] as string).id, 1);
      h.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
      await h.waitForLines(2);
      const second = parseLine(h.lines()[1] as string);
      const err = second.error as Record<string, unknown>;
      assert.equal(err.code, -32002);
      assert.equal(err.message, 'rate_limited');
      assert.equal((err.data as Record<string, unknown>).httpStatus, 429);
      assert.ok(
        h.harness.logSink.records.some(
          (r) => r.event === 'request.rate_limited' && r.refusal === 'rate_limited',
        ),
      );
    } finally {
      await h.server.close();
    }
  }

  // Malformed line.
  {
    const h = createStdioHarness({ rateLimitPolicy: { requestsPerMinute: 1 } });
    try {
      h.sendRaw('{\n');
      await h.waitForLines(1);
      assert.equal(
        ((parseLine(h.lines()[0] as string).error as Record<string, unknown>).code),
        -32700,
      );
      h.sendRaw('{\n');
      await h.waitForLines(2);
      const err = parseLine(h.lines()[1] as string).error as Record<string, unknown>;
      assert.equal(err.code, -32002);
      assert.equal(err.message, 'rate_limited');
    } finally {
      await h.server.close();
    }
  }

  // Oversize line: first charges and rejects payload_too_large; second is
  // rate-limited instead of bypassing the caller-class bucket.
  {
    const h = createStdioHarness({ rateLimitPolicy: { requestsPerMinute: 1 } });
    try {
      const max = h.api.limits.bodyBytesMax();
      h.sendRaw('x'.repeat(max + 16));
      await h.waitForLines(1);
      const firstErr = parseLine(h.lines()[0] as string).error as Record<string, unknown>;
      assert.equal(firstErr.code, -32001);
      assert.equal(firstErr.message, 'payload_too_large');
      h.sendRaw('\n');
      h.sendRaw('x'.repeat(max + 16));
      await h.waitForLines(2);
      const secondErr = parseLine(h.lines()[1] as string).error as Record<string, unknown>;
      assert.equal(secondErr.code, -32002);
      assert.equal(secondErr.message, 'rate_limited');
      h.sendRaw('\n');
    } finally {
      await h.server.close();
    }
  }

  // tools/call is charged once (not once by boundary and again by pipeline).
  {
    const h = createStdioHarness({ rateLimitPolicy: { requestsPerMinute: 1 } });
    try {
      const call = (id: number) => ({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name: 'backup.snapshot.write',
          arguments: {
            wikiId: WIKI_A,
            posture: 'direct',
            credential: { kind: 'device_token', token: 'secret-device-token' },
          },
        },
      });
      h.send(call(1));
      await h.waitForLines(1);
      const ok = parseLine(h.lines()[0] as string);
      assert.equal(
        ((ok.result as Record<string, unknown>).structuredContent as Record<string, unknown>).ok,
        true,
      );
      assert.equal(h.harness.callsFor('backup', 'writeSnapshot').length, 1);
      h.send(call(2));
      await h.waitForLines(2);
      const err = parseLine(h.lines()[1] as string).error as Record<string, unknown>;
      assert.equal(err.code, -32002);
      assert.equal(err.message, 'rate_limited');
      assert.equal(h.harness.callsFor('backup', 'writeSnapshot').length, 1);
    } finally {
      await h.server.close();
    }
  }
});

test('MCP JSON-RPC core is not exported from the public service-api barrel', () => {
  assert.equal(Object.hasOwn(serviceApiIndex, 'handleMcpJsonRpcBytes'), false);
  assert.equal('handleMcpJsonRpcBytes' in serviceApiIndex, false);
  assert.equal(typeof serviceApiIndex.createMcpStdioServer, 'function');
  assert.equal(typeof serviceApiIndex.startMcpStdioServer, 'function');
});

test('MCP stdio honors output backpressure, pauses input, and bounds pending work', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const input = new PassThrough();
  const output = new GatedWritable();
  const server = createMcpStdioServer(api, { input, output, shutdownGraceMs: 100 });
  try {
    const messages = Array.from(
      { length: 40 },
      (_, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'ping' }),
    ).join('\n') + '\n';
    input.write(messages);
    await waitUntil(() => output.chunks.length === 1, 2000, 'first gated write');
    assert.equal(input.isPaused(), true);
    assert.equal(output.chunks.length, 1);
    assert.equal(output.pending.length, 1);

    let previous = 1;
    for (let i = 0; i < 39; i += 1) {
      output.releaseOne();
      await waitUntil(() => output.chunks.length > previous, 2000, `write ${i + 2}`);
      previous = output.chunks.length;
    }
    const ids = output.chunks.map((line) => (JSON.parse(line) as { id: number }).id);
    assert.deepEqual(
      ids,
      Array.from({ length: 40 }, (_, i) => i + 1),
    );
    output.releaseAll();
    await waitUntil(() => output.pending.length === 0, 2000, 'pending drains');
    await server.close();
  } finally {
    output.releaseAll();
    await server.close();
  }
});

test('MCP stdio bounds EOF/close flush deadline, stops input, and resolves deterministically', async () => {
  // Close with in-flight handler resolves at the grace deadline.
  {
    const h = createStdioHarness({}, { shutdownGraceMs: 30 });
    h.harness.override('gnosis.readWikiSettings', async () => {
      await sleep(400);
      return okOutcome({ keys: [] });
    });
    h.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'settings.read',
        arguments: {
          wikiId: WIKI_A,
          credential: { kind: 'device_token', token: 'secret-device-token' },
        },
      },
    });
    await sleep(10);
    const started = Date.now();
    await h.server.close();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `close should respect grace deadline, took ${elapsed}ms`);
    assert.equal(h.server.closed, true);
    assert.equal(h.output.writableEnded, true);
    await sleep(450);
    assert.equal(h.lines().length, 0);
  }

  // Close flushes trailing partial line and buffered complete line within grace.
  {
    const h = createStdioHarness({}, { shutdownGraceMs: 200 });
    h.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }));
    h.sendRaw(`\n${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' })}`);
    await h.server.close();
    assert.equal(h.server.closed, true);
    const lines = h.lines().map(parseLine);
    assert.deepEqual(
      lines.map((line) => line.id),
      [10, 11],
    );
    for (const line of lines) assert.deepEqual(line.result, {});
  }

  // Close while output backpressure never drains still resolves at the deadline.
  {
    const harness = createServiceHarness();
    const api = harness.createApi();
    const input = new PassThrough();
    const output = new GatedWritable();
    const server = createMcpStdioServer(api, { input, output, shutdownGraceMs: 30 });
    try {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' })}\n`);
      await waitUntil(() => output.chunks.length === 1, 2000, 'gated write');
      const started = Date.now();
      await server.close();
      assert.ok(Date.now() - started < 5000);
      assert.equal(server.closed, true);
      output.releaseAll();
    } finally {
      output.releaseAll();
      await server.close();
    }
  }
});

test('MCP stdio handles split multibyte UTF-8, invalid UTF-8, and EOF while discarding', async () => {
  const h = createStdioHarness();
  try {
    const unicodeLine = Buffer.from(
      `${JSON.stringify({ jsonrpc: '2.0', id: 40, method: 'ünknown/方法' })}\n`,
      'utf8',
    );
    // Split inside the first 2-byte UTF-8 sequence.
    const firstC3 = unicodeLine.indexOf(0xc3);
    assert.ok(firstC3 >= 0);
    h.input.write(unicodeLine.subarray(0, firstC3 + 1));
    await sleep(15);
    assert.equal(h.lines().length, 0);
    h.input.write(unicodeLine.subarray(firstC3 + 1));
    await h.waitForLines(1);
    const unicode = parseLine(h.lines()[0] as string);
    assert.equal(unicode.id, 40);
    const unicodeErr = unicode.error as Record<string, unknown>;
    assert.equal(unicodeErr.code, -32601);
    assert.equal(unicodeErr.message, 'route_not_found');

    // Invalid UTF-8 bytes fail fatal decode with parse error.
    h.input.write(Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","id":41,"method":"'),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('"}\n'),
    ]));
    await h.waitForLines(2);
    const invalid = parseLine(h.lines()[1] as string);
    assert.equal(invalid.id, null);
    const invalidErr = invalid.error as Record<string, unknown>;
    assert.equal(invalidErr.code, -32700);
    assert.equal((invalidErr.data as Record<string, unknown>).field, 'body');

    // Oversize line with no newline then EOF while discarding: one oversize
    // error and no spurious trailing parse error.
    const max = h.api.limits.bodyBytesMax();
    h.sendRaw('z'.repeat(max + 32));
    await h.waitForLines(3);
    const oversize = parseLine(h.lines()[2] as string).error as Record<string, unknown>;
    assert.equal(oversize.code, -32001);
    h.input.end();
    await waitUntil(() => h.server.closed, 2000, 'EOF while discarding');
    assert.equal(h.lines().length, 3);
  } finally {
    await h.server.close();
  }
});

test('MCP stdio rejects batches, surface keys, bad id types, and unknown methods canonically', async () => {
  const h = createStdioHarness();
  try {
    h.sendRaw(`${JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }])}\n`);
    h.send({
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: { name: 'health.get', arguments: { surface: 'internal' } },
    });
    h.send({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' });
    h.send({ jsonrpc: '2.0', id: 52, method: 'unknown/method' });
    await h.waitForLines(4);

    const batch = parseLine(h.lines()[0] as string);
    assert.equal(batch.id, null);
    assert.equal((batch.error as Record<string, unknown>).code, -32600);
    assert.equal(((batch.error as Record<string, unknown>).data as Record<string, unknown>).field, 'body');

    const surface = parseLine(h.lines()[1] as string);
    assert.equal(surface.id, 50);
    assert.equal((surface.error as Record<string, unknown>).code, -32600);
    assert.equal(((surface.error as Record<string, unknown>).data as Record<string, unknown>).field, 'surface');

    const badId = parseLine(h.lines()[2] as string);
    assert.equal(badId.id, null);
    assert.equal((badId.error as Record<string, unknown>).code, -32600);
    assert.equal(((badId.error as Record<string, unknown>).data as Record<string, unknown>).field, 'id');

    const unknown = parseLine(h.lines()[3] as string);
    assert.equal(unknown.id, 52);
    const err = unknown.error as Record<string, unknown>;
    assert.equal(err.code, -32601);
    assert.equal(err.message, 'route_not_found');
    assert.equal((err.data as Record<string, unknown>).field, 'method');
  } finally {
    await h.server.close();
  }
});

test('MCP stdio refuses all 30 security carve-outs before port calls', async () => {
  const h = createStdioHarness();
  try {
    const identityBefore = h.harness.calls.identity?.length ?? 0;
    for (let i = 0; i < CARVEOUT_NAMES.length; i += 1) {
      h.send({
        jsonrpc: '2.0',
        id: i + 1,
        method: 'tools/call',
        params: { name: CARVEOUT_NAMES[i], arguments: {} },
      });
    }
    await h.waitForLines(CARVEOUT_NAMES.length);
    for (let i = 0; i < CARVEOUT_NAMES.length; i += 1) {
      const line = parseLine(h.lines()[i] as string);
      assert.equal(line.id, i + 1);
      const err = line.error as Record<string, unknown>;
      assert.equal(err.code, -32003, CARVEOUT_NAMES[i]);
      assert.equal(err.message, 'mcp_not_available', CARVEOUT_NAMES[i]);
      const data = err.data as Record<string, unknown>;
      assert.equal(data.refusal, 'mcp_not_available', CARVEOUT_NAMES[i]);
      assert.equal(data.httpStatus, 403, CARVEOUT_NAMES[i]);
      assert.equal(data.subject, 'mcp.security_configuration', CARVEOUT_NAMES[i]);
    }
    assert.equal(h.harness.calls.identity?.length ?? 0, identityBefore);
  } finally {
    await h.server.close();
  }
});

test('MCP stdio keeps protocol output on injected stream only (real stdout/console untouched)', async () => {
  const h = createStdioHarness();
  const originalStdoutWrite = process.stdout.write;
  const originalLog = console.log;
  const stdoutWrites: string[] = [];
  const consoleLogs: unknown[][] = [];
  process.stdout.write = ((chunk: unknown, ...args: unknown[]) => {
    stdoutWrites.push(String(chunk));
    return (originalStdoutWrite as (...writeArgs: unknown[]) => boolean).call(
      process.stdout,
      chunk,
      ...args,
    );
  }) as typeof process.stdout.write;
  console.log = (...args: unknown[]) => {
    consoleLogs.push(args);
  };
  try {
    h.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    h.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'health.get',
        arguments: { credential: { kind: 'device_token', token: 'secret-device-token' } },
      },
    });
    await h.waitForLines(2);
  } finally {
    process.stdout.write = originalStdoutWrite;
    console.log = originalLog;
    await h.server.close();
  }
  // Node's test runner itself writes binary reporter frames to stdout while a
  // test runs; none of the captured writes may contain protocol JSON, logs, or
  // secrets from the stdio server.
  for (const text of stdoutWrites) {
    assert.equal(text.includes('jsonrpc'), false);
    assert.equal(text.includes('secret-device-token'), false);
    assert.equal(text.includes('request.refused'), false);
    assert.equal(text.includes('health.get'), false);
  }
  assert.equal(consoleLogs.length, 0);
  assert.equal(h.rawOutput().includes('secret-device-token'), false);
});


class SlowAutoWritable extends Writable {
  readonly chunks: string[] = [];
  constructor() {
    super({ highWaterMark: 1 });
  }
  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    setImmediate(() => callback());
  }
}

test('MCP stdio drops queued mutations after close deadline and executes only in-flight work', async () => {
  const h = createStdioHarness({}, { shutdownGraceMs: 25 });
  h.harness.override('backup.writeSnapshot', async () => {
    await sleep(160);
    return refusalOutcome('upstream_unavailable');
  });
  const call = (id: number) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'backup.snapshot.write',
      arguments: {
        wikiId: WIKI_A,
        posture: 'direct',
        credential: { kind: 'device_token', token: 'secret-device-token' },
      },
    },
  });
  h.sendRaw(`${JSON.stringify(call(1))}\n${JSON.stringify(call(2))}\n${JSON.stringify(call(3))}\n`);
  await waitUntil(
    () => h.harness.callsFor('backup', 'writeSnapshot').length === 1,
    2000,
    'first mutation in flight',
  );
  const started = Date.now();
  await h.server.close();
  assert.ok(Date.now() - started < 5000);
  assert.equal(h.server.closed, true);
  await sleep(220);
  assert.equal(h.harness.callsFor('backup', 'writeSnapshot').length, 1);
  assert.equal(h.lines().length, 0);
});

test('MCP stdio output error stops input, drops queued dispatch, and finalizes', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const input = new PassThrough();
  const output = new GatedWritable();
  const server = createMcpStdioServer(api, { input, output, shutdownGraceMs: 100 });
  try {
    const mutation = {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'backup.snapshot.write',
        arguments: {
          wikiId: WIKI_A,
          posture: 'direct',
          credential: { kind: 'device_token', token: 'secret-device-token' },
        },
      },
    };
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n` +
        `${JSON.stringify(mutation)}\n`,
    );
    await waitUntil(() => output.chunks.length === 1, 2000, 'first held write');
    output.destroy(new Error('EPIPE'));
    await waitUntil(() => server.closed, 2000, 'closed after output error');
    output.releaseAll();
    await sleep(30);
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 0);
    input.write(`${JSON.stringify(mutation)}\n`);
    await sleep(30);
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 0);
    assert.equal(input.isPaused(), true);
    await server.close();
  } finally {
    output.releaseAll();
    await server.close();
  }
});

test('MCP stdio mid-session input error aborts cleanup and drops queued work', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  const input = new PassThrough();
  const output = new GatedWritable();
  const server = createMcpStdioServer(api, { input, output, shutdownGraceMs: 100 });
  try {
    const mutation = {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'backup.snapshot.write',
        arguments: {
          wikiId: WIKI_A,
          posture: 'direct',
          credential: { kind: 'device_token', token: 'secret-device-token' },
        },
      },
    };
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n` +
        `${JSON.stringify(mutation)}\n`,
    );
    await waitUntil(() => output.chunks.length === 1, 2000, 'first held write');
    assert.doesNotThrow(() => input.emit('error', new Error('EIO')));
    await waitUntil(() => server.closed, 2000, 'closed after input error');
    output.releaseAll();
    await sleep(30);
    assert.equal(server.closed, true);
    assert.equal(input.isPaused(), true);
    assert.equal(harness.callsFor('backup', 'writeSnapshot').length, 0);
    assert.doesNotThrow(() => input.emit('error', new Error('EIO-late')));
    await server.close();
  } finally {
    output.releaseAll();
    await server.close();
  }
});

test('MCP stdio handles a large multi-line chunk under backpressure', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi({ rateLimitPolicy: { requestsPerMinute: 5000 } });
  const input = new PassThrough();
  const output = new SlowAutoWritable();
  const server = createMcpStdioServer(api, { input, output, shutdownGraceMs: 500 });
  try {
    const count = 1000;
    const messages =
      Array.from(
        { length: count },
        (_, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'ping' }),
      ).join('\n') + '\n';
    input.write(messages);
    await waitUntil(
      () => output.chunks.length >= count,
      5000,
      'large backpressured chunk responses',
    );
    assert.equal(output.chunks.length, count);
    for (let i = 0; i < count; i += 1) {
      const parsed = JSON.parse(output.chunks[i] as string) as {
        id: number;
        result: unknown;
      };
      assert.equal(parsed.id, i + 1);
      assert.deepEqual(parsed.result, {});
    }
    await server.close();
  } finally {
    await server.close();
  }
});
