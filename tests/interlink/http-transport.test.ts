import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import {
  HTTP_CROSS_INSTANCE_DEFAULT_PATHS,
  HTTP_PEER_AUTH_HEADER,
  HTTP_PEER_CONTRACT_VERSION,
  HTTP_PEER_CONTRACT_VERSION_HEADER,
  HttpCrossInstanceTransportAdapter,
  createHttpCrossInstanceTransportAdapter,
  createInterlinkComposition,
  type HttpCrossInstanceTransportOptions,
} from '../../src/interlink/index.ts';
import type { IdentityPort } from '../../src/identity-tenancy/ports/identity-port.ts';
import type { PublicationPort } from '../../src/publication/ports/publication-port.ts';
import type { CatalogPort } from '../../src/catalog/ports/catalog-port.ts';
import type { Outcome } from '../../src/interlink/ports/interlink-port.ts';
import { InMemoryInterlinkLogSink } from '../../src/interlink/logging/redacted-events.ts';
import { InMemoryTimeoutSeam } from '../../src/interlink/bounds/runtime.ts';
import {
  FakeCatalog,
  FakeIdentity,
  FakePublication,
  TEST_CURSOR_KEY,
  authorityB,
  makeContext,
  makeEvent,
  makeItem,
} from './fixtures.ts';
import { expectOk, expectRefusal } from './helpers.ts';

interface StubRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
  readonly json: unknown;
}

type StubHandler = (request: StubRequest, response: ServerResponse) => void | Promise<void>;

interface StubServer {
  readonly baseUrl: string;
  readonly requests: StubRequest[];
  setHandler(handler: StubHandler): void;
  close(): Promise<void>;
}

async function startStub(initialHandler?: StubHandler): Promise<StubServer> {
  let handler: StubHandler =
    initialHandler ??
    ((_request, response) => {
      response.statusCode = 404;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ ok: false, refusal: 'wiki_not_found' }));
    });
  const requests: StubRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('error', () => {});
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json: unknown;
      if (body.length > 0) {
        try {
          json = JSON.parse(body) as unknown;
        } catch {
          json = undefined;
        }
      }
      const record: StubRequest = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body,
        json,
      };
      requests.push(record);
      Promise.resolve()
        .then(() => handler(record, response))
        .catch(() => {
          if (!response.headersSent) response.statusCode = 500;
          if (!response.writableEnded) response.end();
        });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    setHandler(next: StubHandler) {
      handler = next;
    },
    close() {
      return new Promise<void>((resolve) => {
        try {
          const maybe = server as Server & { closeAllConnections?: () => void };
          maybe.closeAllConnections?.();
        } catch {
          // best effort
        }
        server.close(() => resolve());
      });
    },
  };
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.setHeader(HTTP_PEER_CONTRACT_VERSION_HEADER, String(HTTP_PEER_CONTRACT_VERSION));
  response.end(JSON.stringify(value));
}

function requestJson(request: StubRequest): Record<string, unknown> {
  assert.ok(request.json && typeof request.json === 'object' && !Array.isArray(request.json));
  return request.json as Record<string, unknown>;
}

const CATALOG_PAGE = {
  targetWikiId: 'wiki-B',
  items: [makeItem('item-1')],
  nextCursor: 'cat-2',
  hasMore: true,
};

const CHANGE_PAGE = {
  targetWikiId: 'wiki-B',
  events: [makeEvent('wiki-B', 1)],
  nextCursor: 'cur-1',
  hasMore: false,
};

const AVAILABILITY = {
  targetWikiId: 'wiki-B',
  targetTenantId: 'tenant-B',
  publiclyAvailable: true,
  tombstoned: false,
  publicationRevision: 4,
};

const BASELINE = {
  targetWikiId: 'wiki-B',
  headCursor: null,
  sequence: 0,
};

function expectRefusalShape<T>(
  outcome: Outcome<T>,
  refusal: string,
  field?: string,
): void {
  expectRefusal(outcome, refusal as never, field !== undefined ? { field } : {});
}

test('ILK-IT-30/HTTP: all cross-instance adapter operations map to documented JSON endpoints', async () => {
  const stub = await startStub((request, response) => {
    const json = requestJson(request);
    if (request.url.endsWith('/catalog-page')) {
      sendJson(response, 200, { ok: true, value: CATALOG_PAGE, correlationId: 'r', requestId: 'c' });
      return;
    }
    if (request.url.endsWith('/changes')) {
      sendJson(response, 200, { ok: true, value: CHANGE_PAGE });
      return;
    }
    if (request.url.endsWith('/gate')) {
      sendJson(response, 200, {
        ok: true,
        value: {
          allowed: true,
          wikiId: 'wiki-B',
          path: json.path,
          publicationRevision: 4,
        },
      });
      return;
    }
    if (request.url.endsWith('/authority')) {
      sendJson(response, 200, { ok: true, value: authorityB() });
      return;
    }
    if (request.url.endsWith('/availability')) {
      sendJson(response, 200, { ok: true, value: AVAILABILITY });
      return;
    }
    if (request.url.endsWith('/baseline-reset')) {
      sendJson(response, 200, { ok: true, value: BASELINE });
      return;
    }
    sendJson(response, 404, { ok: false, refusal: 'wiki_not_found' });
  });
  try {
    const adapter = createHttpCrossInstanceTransportAdapter({ baseUrl: stub.baseUrl });
    assert.equal(adapter instanceof HttpCrossInstanceTransportAdapter, true);

    const page = expectOk(
      await adapter.fetchPublishedCatalogPage({
        ctx: makeContext({ requestId: 'req-cat', correlationId: 'corr-cat' }),
        targetWikiId: 'wiki-B',
        query: { text: 'note', kinds: ['document'] },
        limit: 10,
        cursor: 'cat-1' as never,
      }),
    );
    assert.equal(page.targetWikiId, 'wiki-B');
    assert.equal(page.items.length, 1);
    assert.equal(page.nextCursor, 'cat-2');

    const changes = expectOk(
      await adapter.fetchPublishedChanges({
        ctx: makeContext({ requestId: 'req-chg', correlationId: 'corr-chg' }),
        targetWikiId: 'wiki-B',
        since: 'cur-0' as never,
        limit: 20,
      }),
    );
    assert.equal(changes.events.length, 1);
    assert.equal(changes.nextCursor, 'cur-1');

    for (const path of ['searchability', 'reference', 'citation', 'vector_egress'] as const) {
      const gate = expectOk(
        await adapter.checkPublicGate({
          ctx: makeContext({ requestId: `req-${path}`, correlationId: `corr-${path}` }),
          targetWikiId: 'wiki-B',
          path,
        }),
      );
      assert.equal(gate.path, path);
      assert.equal(gate.publicationRevision, 4);
    }

    const authority = expectOk(
      await adapter.fetchTargetAuthority({
        ctx: makeContext({ requestId: 'req-auth', correlationId: 'corr-auth' }),
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 'cap-token-1',
        bindingScope: 'interlink.reference',
      }),
    );
    assert.equal(authority.wikiId, 'wiki-B');
    assert.equal(authority.tenantId, 'tenant-B');

    const availability = expectOk(
      await adapter.getRemoteAvailability({
        ctx: makeContext({ requestId: 'req-avail', correlationId: 'corr-avail' }),
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki-B',
      }),
    );
    assert.equal(availability.targetTenantId, 'tenant-B');
    assert.equal(availability.publiclyAvailable, true);

    const baseline = expectOk(
      await adapter.resetPublishedBaseline!({
        ctx: makeContext({ requestId: 'req-base', correlationId: 'corr-base' }),
        targetWikiId: 'wiki-B',
      }),
    );
    assert.equal(baseline.targetWikiId, 'wiki-B');
    assert.equal(baseline.headCursor, null);
    assert.equal(baseline.sequence, 0);

    assert.equal(stub.requests.length, 9);
    for (const request of stub.requests) {
      assert.equal(request.method, 'POST');
      assert.equal(request.headers['content-type'], 'application/json');
      assert.equal(request.headers.accept, 'application/json');
      assert.ok(typeof request.headers['x-correlation-id'] === 'string');
      assert.equal(request.url.includes('cap-token-1'), false);
    }
    const urls = stub.requests.map((request) => request.url);
    assert.ok(urls.includes('/v1/peer/published/wiki-B/catalog-page'));
    assert.ok(urls.includes('/v1/peer/published/wiki-B/changes'));
    assert.ok(urls.includes('/v1/peer/published/wiki-B/gate'));
    assert.ok(urls.includes('/v1/peer/published/wiki-B/authority'));
    assert.ok(urls.includes('/v1/peer/published/wiki-B/availability'));
    assert.ok(urls.includes('/v1/peer/published/wiki-B/baseline-reset'));
    assert.equal(
      HTTP_CROSS_INSTANCE_DEFAULT_PATHS.catalogPage,
      '/v1/peer/published/{targetWikiId}/catalog-page',
    );
    for (const request of stub.requests) {
      assert.equal(
        request.headers[HTTP_PEER_CONTRACT_VERSION_HEADER],
        String(HTTP_PEER_CONTRACT_VERSION),
      );
    }

    const catalogBody = requestJson(
      stub.requests.find((request) => request.url.endsWith('/catalog-page'))!,
    );
    assert.deepEqual(catalogBody, {
      targetWikiId: 'wiki-B',
      query: { text: 'note', kinds: ['document'] },
      limit: 10,
      cursor: 'cat-1',
    });
    const changesBody = requestJson(
      stub.requests.find((request) => request.url.endsWith('/changes'))!,
    );
    assert.deepEqual(changesBody, {
      targetWikiId: 'wiki-B',
      limit: 20,
      since: 'cur-0',
    });
    const availabilityBody = requestJson(
      stub.requests.find((request) => request.url.endsWith('/availability'))!,
    );
    assert.deepEqual(availabilityBody, {
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
    });
  } finally {
    await stub.close();
  }
});

test('HTTP transport forwards exact target fields/tokens, auth headers, and never leaks tokens in outcomes', async () => {
  const stub = await startStub((request, response) => {
    if (request.url.endsWith('/changes')) {
      sendJson(response, 200, { ok: true, value: CHANGE_PAGE });
      return;
    }
    if (request.url.endsWith('/authority')) {
      sendJson(response, 200, { ok: true, value: authorityB() });
      return;
    }
    if (request.url.endsWith('/availability')) {
      sendJson(response, 200, { ok: true, value: AVAILABILITY });
      return;
    }
    sendJson(response, 404, { ok: false, refusal: 'wiki_not_found' });
  });
  try {
    const adapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      auth: { header: 'authorization', token: 'secret-auth-token' },
      headers: { 'x-remote-route': 'edge' },
    });
    const ctx = makeContext({ requestId: 'req-fwd', correlationId: 'corr-fwd' });
    expectOk(
      await adapter.fetchPublishedChanges({
        ctx,
        targetWikiId: 'wiki-B',
        since: 'cur-0' as never,
        limit: 10,
        targetAccess: { mode: 'capability', capabilityToken: 'cap-changes-secret' },
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        bindingScope: 'interlink.live_pull',
      }),
    );
    expectOk(
      await adapter.fetchTargetAuthority({
        ctx: makeContext({ requestId: 'req-auth', correlationId: 'corr-auth' }),
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 'cap-authority-secret',
        bindingScope: 'interlink.reference',
      }),
    );
    expectOk(
      await adapter.getRemoteAvailability({
        ctx: makeContext({ requestId: 'req-avail', correlationId: 'corr-avail' }),
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki-B',
      }),
    );

    const changesReq = stub.requests.find((request) => request.url.endsWith('/changes'))!;
    assert.deepEqual(requestJson(changesReq), {
      targetWikiId: 'wiki-B',
      limit: 10,
      since: 'cur-0',
      targetAccess: { mode: 'capability', capabilityToken: 'cap-changes-secret' },
      targetTenantId: 'tenant-B',
      targetReference: 'ref-literal',
      bindingScope: 'interlink.live_pull',
    });
    const authorityReq = stub.requests.find((request) => request.url.endsWith('/authority'))!;
    assert.deepEqual(requestJson(authorityReq), {
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      targetReference: 'ref-literal',
      capabilityToken: 'cap-authority-secret',
      bindingScope: 'interlink.reference',
    });
    const availabilityReq = stub.requests.find((request) => request.url.endsWith('/availability'))!;
    assert.deepEqual(requestJson(availabilityReq), {
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
    });
    for (const request of stub.requests) {
      assert.equal(request.headers.authorization, 'Bearer secret-auth-token');
      assert.equal(request.headers['x-remote-route'], 'edge');
      assert.equal(request.url.includes('secret'), false);
    }
    assert.equal(changesReq.headers['x-correlation-id'], 'corr-fwd');

    // A remote refusal echoes no token/body material into the Outcome.
    stub.setHandler((_request, response) => {
      sendJson(response, 401, {
        ok: false,
        refusal: 'capability_invalid',
        field: 'capabilityToken',
      });
    });
    const refused = await adapter.fetchTargetAuthority({
      ctx: makeContext({ requestId: 'req-refused', correlationId: 'corr-refused' }),
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      targetReference: 'ref-literal',
      capabilityToken: 'cap-should-not-leak',
      bindingScope: 'interlink.reference',
    });
    expectRefusalShape(refused, 'capability_invalid', 'capabilityToken');
    assert.equal(JSON.stringify(refused).includes('cap-should-not-leak'), false);
    assert.equal(JSON.stringify(refused).includes('secret-auth-token'), false);

    // A hostile remote echoing the capability token or configured auth token
    // in refusal field/subject must not leak it into the Outcome.
    stub.setHandler((_request, response) => {
      sendJson(response, 403, {
        ok: false,
        refusal: 'not_published',
        field: 'cap-should-not-leak',
        subject: 'secret-auth-token',
      });
    });
    const echoed = await adapter.fetchTargetAuthority({
      ctx: makeContext({ requestId: 'req-echo', correlationId: 'corr-echo' }),
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      targetReference: 'ref-literal',
      capabilityToken: 'cap-should-not-leak',
      bindingScope: 'interlink.reference',
    });
    expectRefusal(echoed, 'not_published');
    assert.equal('field' in echoed && echoed.field !== undefined, false);
    assert.equal('subject' in echoed && echoed.subject !== undefined, false);
    assert.equal(JSON.stringify(echoed).includes('cap-should-not-leak'), false);
    assert.equal(JSON.stringify(echoed).includes('secret-auth-token'), false);
    assert.equal(JSON.stringify(echoed).includes('Bearer'), false);

    // Capability-mode change refusal echoes the nested capability token.
    stub.setHandler((_request, response) => {
      sendJson(response, 403, {
        ok: false,
        refusal: 'capability_revoked',
        field: 'cap-changes-secret',
        subject: 'ref-literal',
      });
    });
    const echoedChanges = await adapter.fetchPublishedChanges({
      ctx: makeContext({ requestId: 'req-echo-chg', correlationId: 'corr-echo-chg' }),
      targetWikiId: 'wiki-B',
      limit: 10,
      targetAccess: { mode: 'capability', capabilityToken: 'cap-changes-secret' },
      targetTenantId: 'tenant-B',
      targetReference: 'ref-literal',
      bindingScope: 'interlink.live_pull',
    });
    expectRefusal(echoedChanges, 'capability_revoked');
    assert.equal('field' in echoedChanges && echoedChanges.field !== undefined, false);
    assert.equal(JSON.stringify(echoedChanges).includes('cap-changes-secret'), false);

    // Custom auth headers omit a scheme by default.
    const customStub = await startStub((request, response) => {
      if (request.url.endsWith('/gate')) {
        sendJson(response, 200, {
          ok: true,
          value: {
            allowed: true,
            wikiId: 'wiki-B',
            path: requestJson(request).path,
            publicationRevision: 1,
          },
        });
        return;
      }
      sendJson(response, 404, { ok: false, refusal: 'wiki_not_found' });
    });
    try {
      const custom = new HttpCrossInstanceTransportAdapter({
        baseUrl: customStub.baseUrl,
        auth: { header: 'x-api-key', token: 'custom-secret-key' },
      });
      expectOk(
        await custom.checkPublicGate({
          ctx: makeContext(),
          targetWikiId: 'wiki-B',
          path: 'reference',
        }),
      );
      assert.equal(customStub.requests[0]?.headers['x-api-key'], 'custom-secret-key');
    } finally {
      await customStub.close();
    }
  } finally {
    await stub.close();
  }
});

test('HTTP transport supports path overrides and validates configuration', async () => {
  const stub = await startStub((request, response) => {
    if (request.url === '/static/changes') {
      sendJson(response, 200, { ok: true, value: CHANGE_PAGE });
      return;
    }
    sendJson(response, 200, {
      ok: true,
      value: {
        allowed: true,
        wikiId: 'wiki-B',
        path: requestJson(request).path,
        publicationRevision: 1,
      },
    });
  });
  try {
    const adapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: `${stub.baseUrl}/`,
      pathOverrides: {
        publicGate: '/custom/{targetWikiId}/gate',
        changes: '/static/changes',
      },
    });
    expectOk(
      await adapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'citation',
      }),
    );
    expectOk(
      await adapter.fetchPublishedChanges({
        ctx: makeContext({ requestId: 'req-override', correlationId: 'corr-override' }),
        targetWikiId: 'wiki-B',
        limit: 5,
      }),
    );
    assert.equal(stub.requests[0]?.url, '/custom/wiki-B/gate');
    assert.equal(stub.requests[1]?.url, '/static/changes');
    assert.equal(requestJson(stub.requests[1]!).targetWikiId, 'wiki-B');

    const prefixed = createHttpCrossInstanceTransportAdapter({
      baseUrl: `${stub.baseUrl}/api///`,
    });
    expectOk(
      await prefixed.checkPublicGate({
        ctx: makeContext({ requestId: 'req-prefix', correlationId: 'corr-prefix' }),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
    );
    assert.equal(
      stub.requests[2]?.url,
      '/api/v1/peer/published/wiki-B/gate',
    );
  } finally {
    await stub.close();
  }

  assert.throws(() => createHttpCrossInstanceTransportAdapter({ baseUrl: 'ftp://example.test' }));
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({ baseUrl: 'http://example.test?' }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({ baseUrl: 'http://example.test#' }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({ baseUrl: 'http://user:pass@example.test' }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({ baseUrl: 'http://example.test?x=1' }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      pathOverrides: { publicGate: '//evil.test/gate' },
    }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      pathOverrides: { publicGate: '/gate/{other}' },
    }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      auth: { header: 'x-api-key', token: 'bad\r\ntoken' },
    }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      timeoutMs: 0,
    }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      maxResponseBytes: -1,
    }),
  );
});

test('HTTP transport preserves canonical remote refusals and safely maps unknown/malformed refusal envelopes', async () => {
  const stub = await startStub();
  try {
    const adapter = createHttpCrossInstanceTransportAdapter({ baseUrl: stub.baseUrl });
    const canonical = [
      'validation_error',
      'forbidden',
      'wiki_not_found',
      'not_published',
      'encryption_lift_required',
      'capability_invalid',
      'capability_revoked',
      'resync_required',
      'cursor_invalid',
      'upstream_unavailable',
      'payload_too_large',
      'rate_limited',
      'internal_error',
      'unauthenticated',
      'quarantined',
      'publication_irreversible',
    ] as const;
    for (let index = 0; index < canonical.length; index += 1) {
      const refusal = canonical[index]!;
      stub.setHandler((_request, response) => {
        sendJson(response, index % 2 === 0 ? 200 : 403, {
          ok: false,
          refusal,
          field: 'path',
          subject: 'wiki-B',
        });
      });
      const outcome = await adapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      });
      expectRefusal(outcome, refusal, { field: 'path', subject: 'wiki-B' });
    }

    stub.setHandler((_request, response) => {
      sendJson(response, 200, { ok: false, refusal: 'made_up_refusal' });
    });
    const unknown = await adapter.checkPublicGate({
      ctx: makeContext(),
      targetWikiId: 'wiki-B',
      path: 'reference',
    });
    expectRefusal(unknown, 'internal_error');

    stub.setHandler((_request, response) => {
      sendJson(response, 200, {
        ok: false,
        refusal: 'not_published',
        field: 'bad\nfield',
        subject: 's'.repeat(500),
      });
    });
    const hostile = await adapter.checkPublicGate({
      ctx: makeContext(),
      targetWikiId: 'wiki-B',
      path: 'reference',
    });
    expectRefusal(hostile, 'not_published');
    assert.equal('field' in hostile && hostile.field !== undefined, false);
    assert.equal('subject' in hostile && hostile.subject !== undefined, false);
    assert.equal(JSON.stringify(hostile).includes('bad'), false);
    assert.equal(JSON.stringify(hostile).includes('ssssss'), false);

    // A non-envelope HTTP error does not disclose the upstream body.
    stub.setHandler((_request, response) => {
      response.statusCode = 503;
      response.setHeader('content-type', 'text/html');
      response.end('<html>secret upstream details http://internal.example/path</html>');
    });
    const upstreamHtml = await adapter.checkPublicGate({
      ctx: makeContext(),
      targetWikiId: 'wiki-B',
      path: 'reference',
    });
    expectRefusal(upstreamHtml, 'upstream_unavailable');
    assert.equal(JSON.stringify(upstreamHtml).includes('secret'), false);
    assert.equal(JSON.stringify(upstreamHtml).includes('internal.example'), false);
  } finally {
    await stub.close();
  }
});

test('HTTP transport rejects malformed, oversize, deep, redirect, timeout, network and hostile responses without throwing', async () => {
  const stub = await startStub();
  try {
    const adapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      maxResponseBytes: 128,
      timeoutMs: 2000,
    });
    const timeoutAdapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      timeoutMs: 40,
    });
    const depthAdapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      maxResponseBytes: 16_384,
      timeoutMs: 2000,
    });

    const malformedBodies = [
      '{not-json',
      '',
      'null',
      '[1,2,3]',
      JSON.stringify({ ok: true }),
      JSON.stringify({ ok: true, value: [] }),
      JSON.stringify({ ok: true, value: null }),
      JSON.stringify({ ok: true, value: { allowed: true } }),
      JSON.stringify({ ok: 'yes', value: {} }),
      JSON.stringify({ ok: false }),
      JSON.stringify({ ok: false, refusal: 42 }),
    ];
    for (const body of malformedBodies) {
      stub.setHandler((_request, response) => {
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json');
        response.end(body);
      });
      const outcome = await adapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      });
      expectRefusal(outcome, 'internal_error');
    }

    stub.setHandler((_request, response) => {
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(Buffer.from([0xff, 0xfe, 0xfd]));
    });
    expectRefusal(
      await adapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'internal_error',
    );

    // Oversize with declared content-length.
    stub.setHandler((_request, response) => {
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          ok: true,
          value: {
            allowed: true,
            wikiId: 'wiki-B',
            path: 'reference',
            publicationRevision: 1,
            padding: 'z'.repeat(300),
          },
        }),
      );
    });
    expectRefusal(
      await adapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'payload_too_large',
    );

    // Oversize via chunked streaming (no content-length).
    stub.setHandler((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"ok":true,"value":{"allowed":true,"wikiId":"wiki-B",');
      response.write('"path":"reference","publicationRevision":1,"padding":"');
      response.write('q'.repeat(400));
      response.end('"}}');
    });
    expectRefusal(
      await adapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'payload_too_large',
    );

    // Oversize via many tiny chunks is bounded without per-chunk amplification.
    stub.setHandler((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"ok":true,"value":{"allowed":true,"wikiId":"wiki-B",');
      for (let index = 0; index < 400; index += 1) {
        response.write('x');
      }
      response.end('}}');
    });
    expectRefusal(
      await adapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'payload_too_large',
    );

    // Non-stream response bodies are refused before any unbounded text()
    // fallback can buffer a hostile payload.
    let textCalls = 0;
    const nonStreamFetch = (() =>
      Promise.resolve({
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: null,
        text: async () => {
          textCalls += 1;
          return 'x'.repeat(1000);
        },
      })) as unknown as typeof fetch;
    const nonStreamAdapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      fetchImpl: nonStreamFetch,
      maxResponseBytes: 64,
    });
    expectRefusal(
      await nonStreamAdapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'internal_error',
    );
    assert.equal(textCalls, 0);

    // Over-depth JSON body.
    let nested: unknown = { leaf: true };
    for (let depth = 0; depth < 80; depth += 1) nested = { next: nested };
    stub.setHandler((_request, response) => {
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          ok: true,
          value: {
            allowed: true,
            wikiId: 'wiki-B',
            path: 'reference',
            publicationRevision: 1,
            nested,
          },
        }),
      );
    });
    expectRefusal(
      await depthAdapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'internal_error',
    );

    // Redirects are never followed.
    const beforeRedirect = stub.requests.length;
    stub.setHandler((_request, response) => {
      response.statusCode = 302;
      response.setHeader('location', '/redirect-target');
      response.end();
    });
    expectRefusal(
      await adapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'upstream_unavailable',
    );
    assert.equal(stub.requests.length, beforeRedirect + 1);

    // Timeout while waiting for response.
    stub.setHandler(() => {
      // Intentionally never respond.
    });
    expectRefusal(
      await timeoutAdapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'upstream_unavailable',
    );

    // Hostile fetch implementation: throwing sync, rejecting async, throwing getters.
    const throwingSync = (() => {
      throw new Error('sync network failure');
    }) as unknown as typeof fetch;
    const syncAdapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      fetchImpl: throwingSync,
    });
    expectRefusal(
      await syncAdapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'upstream_unavailable',
    );
    const throwingAsync = (async () => {
      throw new Error('async network failure');
    }) as unknown as typeof fetch;
    const asyncAdapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      fetchImpl: throwingAsync,
    });
    expectRefusal(
      await asyncAdapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'upstream_unavailable',
    );
    const hostileResponse = (() => {
      const fake = {} as Record<string, unknown>;
      Object.defineProperty(fake, 'status', {
        get() {
          throw new Error('hostile status getter');
        },
      });
      return Promise.resolve(fake as unknown as Response);
    }) as unknown as typeof fetch;
    const hostileAdapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      fetchImpl: hostileResponse,
    });
    expectRefusal(
      await hostileAdapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'upstream_unavailable',
    );
    const brokenStream = (() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error('stream failure'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )) as unknown as typeof fetch;
    const streamAdapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      fetchImpl: brokenStream,
    });
    expectRefusal(
      await streamAdapter.checkPublicGate({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'upstream_unavailable',
    );
  } finally {
    await stub.close();
  }

  // Closed loopback port maps to upstream_unavailable without throwing.
  const closed = await startStub();
  const closedUrl = closed.baseUrl;
  await closed.close();
  const networkAdapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: closedUrl,
    timeoutMs: 500,
  });
  expectRefusal(
    await networkAdapter.checkPublicGate({
      ctx: makeContext(),
      targetWikiId: 'wiki-B',
      path: 'reference',
    }),
    'upstream_unavailable',
  );
});

test('HTTP transport rejects malformed or target-mismatched success values for every operation', async () => {
  const stub = await startStub();
  try {
    const adapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      maxResponseBytes: 4096,
    });
    const ctx = makeContext({ requestId: 'req-shape', correlationId: 'corr-shape' });

    stub.setHandler((_request, response) => {
      sendJson(response, 200, {
        ok: true,
        value: { targetWikiId: 'wiki-B', items: ['not-an-object'], nextCursor: null, hasMore: false },
      });
    });
    expectRefusal(
      await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
      }),
      'internal_error',
    );

    stub.setHandler((_request, response) => {
      sendJson(response, 200, {
        ok: true,
        value: { targetWikiId: 'other-wiki', events: [], nextCursor: null, hasMore: false },
      });
    });
    expectRefusal(
      await adapter.fetchPublishedChanges({
        ctx,
        targetWikiId: 'wiki-B',
        limit: 10,
      }),
      'internal_error',
    );

    stub.setHandler((_request, response) => {
      sendJson(response, 200, {
        ok: true,
        value: { ...AVAILABILITY, targetTenantId: 'tenant-other' },
      });
    });
    expectRefusal(
      await adapter.getRemoteAvailability({
        ctx,
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki-B',
      }),
      'internal_error',
    );

    stub.setHandler((_request, response) => {
      sendJson(response, 200, {
        ok: true,
        value: { ...authorityB(), tenantId: 'tenant-other' },
      });
    });
    expectRefusal(
      await adapter.fetchTargetAuthority({
        ctx,
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 'cap-token-shape',
        bindingScope: 'interlink.reference',
      }),
      'internal_error',
    );

    stub.setHandler((_request, response) => {
      sendJson(response, 200, {
        ok: true,
        value: { targetWikiId: 'other-wiki', headCursor: null, sequence: 0 },
      });
    });
    expectRefusal(
      await adapter.resetPublishedBaseline!({
        ctx,
        targetWikiId: 'wiki-B',
      }),
      'internal_error',
    );

    stub.setHandler((_request, response) => {
      sendJson(response, 200, {
        ok: true,
        value: { targetWikiId: 'wiki-B', headCursor: null, sequence: -1 },
      });
    });
    expectRefusal(
      await adapter.resetPublishedBaseline!({
        ctx,
        targetWikiId: 'wiki-B',
      }),
      'internal_error',
    );
  } finally {
    await stub.close();
  }
});

test('HTTP transport validates closed input before any network call', async () => {
  const stub = await startStub((_request, response) => {
    sendJson(response, 200, {
      ok: true,
      value: {
        allowed: true,
        wikiId: 'wiki-B',
        path: 'reference',
        publicationRevision: 1,
      },
    });
  });
  try {
    const adapter = createHttpCrossInstanceTransportAdapter({ baseUrl: stub.baseUrl });
    const ctx = makeContext({ requestId: 'req-val', correlationId: 'corr-val' });
    const tokenMax = getLimitNumber('capability_token_bytes_max');
    const bodyMax = getLimitNumber('json_request_body_bytes_max');

    expectRefusalShape(
      await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
        extra: true,
      } as never),
      'validation_error',
      'extra',
    );
    expectRefusalShape(
      await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId: 'wiki-B',
        query: { embedding: [0.1] } as never,
        limit: 10,
      }),
      'validation_error',
      'query.embedding',
    );
    expectRefusalShape(
      await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId: '../wiki-B',
        query: { text: 'note' },
        limit: 10,
      }),
      'validation_error',
      'targetWikiId',
    );
    expectRefusalShape(
      await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 0,
      }),
      'validation_error',
      'limit',
    );
    expectRefusalShape(
      await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: getLimitNumber('api_page_size_max') + 1,
      }),
      'validation_error',
      'limit',
    );
    expectRefusalShape(
      await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
        cursor: '' as never,
      }),
      'validation_error',
      'cursor',
    );
    expectRefusalShape(
      await adapter.fetchPublishedCatalogPage({
        ctx: makeContext({ surface: 'bogus' as never }),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
      }),
      'validation_error',
      'ctx.surface',
    );
    expectRefusalShape(
      await adapter.fetchPublishedCatalogPage({
        ctx: makeContext({ correlationId: 'bad\ncorr' }),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
      }),
      'validation_error',
      'ctx.correlationId',
    );
    expectRefusalShape(
      await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId: 'wiki-B',
        query: { text: 'x'.repeat(bodyMax) },
        limit: 10,
      }),
      'payload_too_large',
      'body',
    );

    expectRefusalShape(
      await adapter.fetchPublishedChanges({
        ctx,
        targetWikiId: 'wiki-B',
        limit: 10,
        extra: 1,
      } as never),
      'validation_error',
      'extra',
    );
    expectRefusalShape(
      await adapter.fetchPublishedChanges({
        ctx,
        targetWikiId: 'wiki-B',
        limit: 10,
        targetAccess: { mode: 'capability', capabilityToken: 'tok' },
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
      }),
      'validation_error',
      'bindingScope',
    );
    expectRefusalShape(
      await adapter.fetchPublishedChanges({
        ctx,
        targetWikiId: 'wiki-B',
        limit: 10,
        targetAccess: { mode: 'capability', capabilityToken: 'tok' },
        targetReference: 'ref-literal',
        bindingScope: 'interlink.reference',
      }),
      'validation_error',
      'targetTenantId',
    );
    expectRefusalShape(
      await adapter.fetchPublishedChanges({
        ctx,
        targetWikiId: 'wiki-B',
        limit: 10,
        targetAccess: { mode: 'capability', capabilityToken: '' },
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        bindingScope: 'interlink.reference',
      }),
      'capability_invalid',
      'capabilityToken',
    );
    expectRefusalShape(
      await adapter.fetchPublishedChanges({
        ctx,
        targetWikiId: 'wiki-B',
        limit: 10,
        targetReference: 'ref*',
      }),
      'validation_error',
      'targetReference',
    );
    expectRefusalShape(
      await adapter.fetchPublishedChanges({
        ctx,
        targetWikiId: 'wiki-B',
        limit: 10,
        bindingScope: 'bogus' as never,
      }),
      'validation_error',
      'bindingScope',
    );

    for (const path of ['discoverability', 'citability', 'bogus'] as const) {
      expectRefusalShape(
        await adapter.checkPublicGate({
          ctx,
          targetWikiId: 'wiki-B',
          path: path as never,
        }),
        'validation_error',
        'path',
      );
    }
    expectRefusalShape(
      await adapter.getRemoteAvailability({
        ctx,
        targetWikiId: 'wiki-B',
      } as never),
      'validation_error',
      'targetTenantId',
    );
    expectRefusalShape(
      await adapter.getRemoteAvailability({
        ctx,
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki/B',
      }),
      'validation_error',
      'targetWikiId',
    );

    expectRefusalShape(
      await adapter.fetchTargetAuthority({
        ctx,
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        bindingScope: 'interlink.reference',
      } as never),
      'validation_error',
      'capabilityToken',
    );
    expectRefusalShape(
      await adapter.fetchTargetAuthority({
        ctx,
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 123 as never,
        bindingScope: 'interlink.reference',
      }),
      'validation_error',
      'capabilityToken',
    );
    expectRefusalShape(
      await adapter.fetchTargetAuthority({
        ctx,
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: ' ',
        bindingScope: 'interlink.reference',
      }),
      'capability_invalid',
      'capabilityToken',
    );
    expectRefusalShape(
      await adapter.fetchTargetAuthority({
        ctx,
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 'a'.repeat(tokenMax + 1),
        bindingScope: 'interlink.reference',
      }),
      'capability_invalid',
      'capabilityToken',
    );
    expectRefusalShape(
      await adapter.fetchTargetAuthority({
        ctx,
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 'bad\n token',
        bindingScope: 'interlink.reference',
      }),
      'capability_invalid',
      'capabilityToken',
    );
    expectRefusalShape(
      await adapter.fetchTargetAuthority({
        ctx,
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 'tok',
        bindingScope: 'bogus' as never,
      }),
      'validation_error',
      'bindingScope',
    );
    expectRefusalShape(
      await adapter.fetchTargetAuthority({
        ctx,
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref*',
        capabilityToken: 'tok',
        bindingScope: 'interlink.reference',
      }),
      'validation_error',
      'targetReference',
    );
    expectRefusalShape(
      await adapter.resetPublishedBaseline!({
        ctx,
        targetWikiId: 'wiki-B',
        extra: true,
      } as never),
      'validation_error',
      'extra',
    );
    expectRefusalShape(
      await adapter.resetPublishedBaseline!({
        ctx,
        targetWikiId: 'wiki-B',
        targetAccess: { mode: 'capability', capabilityToken: 'tok' },
        targetTenantId: 'tenant-B',
        bindingScope: 'bogus' as never,
      }),
      'validation_error',
      'bindingScope',
    );

    assert.equal(stub.requests.length, 0, 'invalid inputs must not reach the network');
  } finally {
    await stub.close();
  }
});

test('HTTP transport composition wiring logs only redacted transport metadata and forwards authority token only in JSON body', async () => {
  const identity = new FakeIdentity();
  const publication = new FakePublication();
  const catalog = new FakeCatalog();
  const sink = new InMemoryInterlinkLogSink();
  const stub = await startStub((request, response) => {
    if (request.url.endsWith('/availability')) {
      sendJson(response, 200, { ok: true, value: AVAILABILITY });
      return;
    }
    if (request.url.endsWith('/gate')) {
      sendJson(response, 200, {
        ok: true,
        value: {
          allowed: true,
          wikiId: 'wiki-B',
          path: requestJson(request).path,
          publicationRevision: 4,
        },
      });
      return;
    }
    if (request.url.endsWith('/authority')) {
      sendJson(response, 200, { ok: true, value: authorityB() });
      return;
    }
    if (request.url.endsWith('/catalog-page')) {
      sendJson(response, 200, { ok: true, value: CATALOG_PAGE });
      return;
    }
    sendJson(response, 404, { ok: false, refusal: 'wiki_not_found' });
  });
  try {
    identity.scriptCrossBinding(
      {
        bindingId: 'ctb-http-0001',
        sourceTenantId: 'tenant-A',
        sourceWikiId: 'wiki-A',
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki-B',
        targetReference: 'ref-literal',
        scope: 'interlink.reference',
        state: 'active',
        issuedByAccountId: 'account-A',
        issuedAt: '2026-12-23T00:00:00.000Z',
      },
      'secret-cross-token',
    );
    const composition = createInterlinkComposition({
      identity: identity as unknown as IdentityPort,
      publication: publication as unknown as PublicationPort,
      catalog: catalog as unknown as CatalogPort,
      cursorSigningKey: TEST_CURSOR_KEY,
      logger: sink,
      httpTransport: {
        baseUrl: stub.baseUrl,
        auth: { token: 'secret-composition-auth' },
        timeoutMs: 5000,
      },
    });

    const gate = expectOk(
      await composition.transport.checkPublicGate({
        ctx: makeContext({ requestId: 'req-comp-gate', correlationId: 'corr-comp-gate' }),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
    );
    assert.equal(gate.path, 'reference');
    const page = expectOk(
      await composition.transport.fetchPublishedCatalogPage({
        ctx: makeContext({ requestId: 'req-comp-cat', correlationId: 'corr-comp-cat' }),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
      }),
    );
    assert.equal(page.items.length, 1);

    const authority = expectOk(
      await composition.transport.fetchTargetAuthority({
        ctx: makeContext({ requestId: 'req-comp-auth', correlationId: 'corr-comp-auth' }),
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 'secret-cross-token',
        bindingScope: 'interlink.reference',
      }),
    );
    assert.equal(authority.wikiId, 'wiki-B');
    assert.equal(authority.tenantId, 'tenant-B');

    const authorityRequest = stub.requests.find((request) =>
      request.url.endsWith('/authority'),
    );
    assert.ok(authorityRequest);
    assert.deepEqual(requestJson(authorityRequest), {
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      targetReference: 'ref-literal',
      capabilityToken: 'secret-cross-token',
      bindingScope: 'interlink.reference',
    });
    assert.equal(authorityRequest.url.includes('secret-cross-token'), false);

    const logText = JSON.stringify(sink.entries);
    assert.equal(logText.includes('secret-cross-token'), false);
    assert.equal(logText.includes('secret-composition-auth'), false);
    assert.equal(logText.includes('127.0.0.1'), false);
    assert.equal(logText.includes('/v1/cross-instance'), false);
    assert.equal(logText.includes('Public note'), false);
    assert.equal(logText.includes('capabilityToken'), false);
    assert.ok(
      sink.entries.some(
        (entry) => entry.event === 'interlink.transport.called' && entry.level === 'info',
      ),
    );
    assert.equal(sink.entries.some((entry) => entry.event === 'interlink.refusal'), false);
  } finally {
    await stub.close();
  }

  // Composition refuses ambiguous transport configuration.
  const adapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: 'http://127.0.0.1:9',
  });
  assert.throws(() =>
    createInterlinkComposition({
      identity: new FakeIdentity() as unknown as IdentityPort,
      publication: new FakePublication() as unknown as PublicationPort,
      catalog: new FakeCatalog() as unknown as CatalogPort,
      cursorSigningKey: TEST_CURSOR_KEY,
      transportAdapter: adapter,
      httpTransport: { baseUrl: 'http://127.0.0.1:9' },
    }),
  );
});

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('HTTP peer contract v1: standalone peer server implements all six operations end-to-end', async () => {
  const violations: string[] = [];
  const expectedPaths = new Set([
    '/v1/peer/published/wiki-B/catalog-page',
    '/v1/peer/published/wiki-B/changes',
    '/v1/peer/published/wiki-B/gate',
    '/v1/peer/published/wiki-B/authority',
    '/v1/peer/published/wiki-B/availability',
    '/v1/peer/published/wiki-B/baseline-reset',
  ]);
  const stub = await startStub((request, response) => {
    if (request.method !== 'POST') violations.push(`method ${request.method}`);
    if (!expectedPaths.has(request.url)) violations.push(`url ${request.url}`);
    if (request.headers[HTTP_PEER_CONTRACT_VERSION_HEADER] !== String(HTTP_PEER_CONTRACT_VERSION)) {
      violations.push('peer version header');
    }
    if (request.headers[HTTP_PEER_AUTH_HEADER] !== 'peer-secret-token') {
      violations.push('peer auth header');
    }
    if (typeof request.headers['x-correlation-id'] !== 'string') {
      violations.push('correlation header');
    }
    const json = requestJson(request);
    if (Object.hasOwn(json, 'localWikiId')) violations.push('localWikiId present');
    if (json.targetWikiId !== 'wiki-B') violations.push('targetWikiId body');
    if (request.url.endsWith('/catalog-page')) {
      sendJson(response, 200, { ok: true, value: CATALOG_PAGE });
      return;
    }
    if (request.url.endsWith('/changes')) {
      sendJson(response, 200, { ok: true, value: CHANGE_PAGE });
      return;
    }
    if (request.url.endsWith('/gate')) {
      sendJson(response, 200, {
        ok: true,
        value: {
          allowed: true,
          wikiId: 'wiki-B',
          path: json.path,
          publicationRevision: 4,
        },
      });
      return;
    }
    if (request.url.endsWith('/authority')) {
      sendJson(response, 200, { ok: true, value: authorityB() });
      return;
    }
    if (request.url.endsWith('/availability')) {
      sendJson(response, 200, { ok: true, value: AVAILABILITY });
      return;
    }
    if (request.url.endsWith('/baseline-reset')) {
      const keys = Object.keys(json);
      if (keys.length !== 1 || keys[0] !== 'targetWikiId') {
        violations.push(`baseline not target-only: ${keys.join(',')}`);
      }
    }
    sendJson(response, 200, { ok: true, value: BASELINE });
  });
  try {
    const adapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      peerContractVersion: 1,
      auth: { header: HTTP_PEER_AUTH_HEADER, token: 'peer-secret-token' },
    });
    const ctx = makeContext({ requestId: 'req-peer', correlationId: 'corr-peer' });
    expectOk(
      await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
      }),
    );
    expectOk(
      await adapter.fetchPublishedChanges({
        ctx,
        targetWikiId: 'wiki-B',
        limit: 10,
        targetAccess: { mode: 'capability', capabilityToken: 'cap-peer-changes' },
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        bindingScope: 'interlink.live_pull',
      }),
    );
    expectOk(
      await adapter.checkPublicGate({
        ctx,
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
    );
    expectOk(
      await adapter.fetchTargetAuthority({
        ctx,
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 'cap-peer-authority',
        bindingScope: 'interlink.reference',
      }),
    );
    expectOk(
      await adapter.getRemoteAvailability({
        ctx,
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki-B',
      }),
    );
    expectOk(
      await adapter.resetPublishedBaseline!({
        ctx,
        targetWikiId: 'wiki-B',
        targetAccess: { mode: 'capability', capabilityToken: 'cap-peer-baseline' },
        targetTenantId: 'tenant-B',
        bindingScope: 'interlink.live_pull',
      }),
    );
    assert.deepEqual(violations, []);
    assert.equal(stub.requests.length, 6);
    for (const request of stub.requests) {
      assert.equal(request.url.includes('cap-peer'), false);
    }
    const baselineReq = stub.requests.find((request) =>
      request.url.endsWith('/baseline-reset'),
    )!;
    assert.deepEqual(requestJson(baselineReq), {
      targetWikiId: 'wiki-B',
    });
    assert.equal(baselineReq.body.includes('cap-peer-baseline'), false);

    // Peer protocol refusals map to canonical upstream_unavailable.
    for (const refusal of ['method_not_allowed', 'route_not_found'] as const) {
      stub.setHandler((_request, response) => {
        sendJson(response, 404, { ok: false, refusal });
      });
      expectRefusal(
        await adapter.checkPublicGate({
          ctx,
          targetWikiId: 'wiki-B',
          path: 'reference',
        }),
        'upstream_unavailable',
      );
    }

    // Mismatched peer contract version response is rejected as internal_error.
    stub.setHandler((_request, response) => {
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.setHeader(HTTP_PEER_CONTRACT_VERSION_HEADER, '2');
      response.end(
        JSON.stringify({
          ok: true,
          value: {
            allowed: true,
            wikiId: 'wiki-B',
            path: 'reference',
            publicationRevision: 1,
          },
        }),
      );
    });
    expectRefusal(
      await adapter.checkPublicGate({
        ctx,
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'internal_error',
    );
  } finally {
    await stub.close();
  }

  for (const version of [0, 2, '1', null, 1.5]) {
    assert.throws(() =>
      createHttpCrossInstanceTransportAdapter({
        baseUrl: 'https://example.test',
        peerContractVersion: version as never,
      }),
    );
  }
});

test('HTTP transport rejects unsafe path overrides and enforces loopback/TLS policy', () => {
  const invalidPaths = [
    '/gate/../escape',
    '/gate/%2e%2e/escape',
    '/gate/%2E%2e/escape',
    '/gate/%2e/escape',
    '/gate/%2fescape',
    '/gate/%5cescape',
    '/gate/%zz',
    '/gate/%C3%A9',
    '/gate/é',
    '/gate/back\\slash',
    '/gate/space here',
    '/gate//double',
  ];
  for (const path of invalidPaths) {
    assert.throws(
      () =>
        createHttpCrossInstanceTransportAdapter({
          baseUrl: 'https://example.test',
          pathOverrides: { publicGate: path },
        }),
      `expected path rejection: ${path}`,
    );
  }
  assert.doesNotThrow(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      pathOverrides: { publicGate: '/gate%20safe/{targetWikiId}' },
    }),
  );

  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({ baseUrl: 'http://example.test' }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'http://example.test',
      allowInsecureNonLoopback: false,
    }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'http://example.test',
      allowInsecureNonLoopback: 'yes' as never,
    }),
  );
  assert.doesNotThrow(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'http://example.test',
      allowInsecureNonLoopback: true,
    }),
  );
  assert.doesNotThrow(() =>
    createHttpCrossInstanceTransportAdapter({ baseUrl: 'https://example.test' }),
  );
  assert.doesNotThrow(() =>
    createHttpCrossInstanceTransportAdapter({ baseUrl: 'http://127.0.0.1:8080' }),
  );
  assert.doesNotThrow(() =>
    createHttpCrossInstanceTransportAdapter({ baseUrl: 'http://[::1]:8080' }),
  );
});

test('HTTP transport enforces canonical timeout/response limits and header/fetch config', () => {
  const maxTimeout = getLimitNumber('request_timeout_seconds') * 1000;
  const maxBytes = getLimitNumber('interlink_copy_max_bytes');
  assert.doesNotThrow(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      timeoutMs: maxTimeout,
      maxResponseBytes: maxBytes,
    }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      timeoutMs: maxTimeout + 1,
    }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      timeoutMs: 1.5,
    }),
  );
  assert.throws(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      maxResponseBytes: maxBytes + 1,
    }),
  );
  for (const badFetch of [null, 123, {}, true, 'fetch']) {
    assert.throws(() =>
      createHttpCrossInstanceTransportAdapter({
        baseUrl: 'https://example.test',
        fetchImpl: badFetch as never,
      }),
    );
  }
  assert.doesNotThrow(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      fetchImpl: undefined,
    }),
  );
  for (const reserved of [
    'content-type',
    'Content-Type',
    'accept',
    'x-correlation-id',
    'x-zodiac-peer-contract-version',
    'host',
    'content-length',
    'transfer-encoding',
    'connection',
    'upgrade',
  ]) {
    assert.throws(
      () =>
        createHttpCrossInstanceTransportAdapter({
          baseUrl: 'https://example.test',
          headers: { [reserved]: 'value' },
        }),
      `expected reserved header rejection: ${reserved}`,
    );
  }
  for (const badValue of [
    'bad\r\ntoken',
    'bad\ttoken',
    'bad\x7ftoken',
    'bad é token',
    'a'.repeat(4097),
  ]) {
    assert.throws(() =>
      createHttpCrossInstanceTransportAdapter({
        baseUrl: 'https://example.test',
        headers: { 'x-custom': badValue },
      }),
    );
  }
  assert.doesNotThrow(() =>
    createHttpCrossInstanceTransportAdapter({
      baseUrl: 'https://example.test',
      headers: { 'x-custom': 'a'.repeat(4096) },
    }),
  );
});

test('HTTP transport scrubs authorization-style static header echoes, sends target-only baseline, and rejects internal-whitespace tokens before network', async () => {
  const stub = await startStub((request, response) => {
    if (request.url.endsWith('/baseline-reset')) {
      const json = requestJson(request);
      const keys = Object.keys(json);
      if (
        keys.length !== 1 ||
        keys[0] !== 'targetWikiId' ||
        Object.hasOwn(json, 'localWikiId') ||
        Object.hasOwn(json, 'targetAccess') ||
        Object.hasOwn(json, 'targetTenantId') ||
        Object.hasOwn(json, 'bindingScope')
      ) {
        sendJson(response, 400, { ok: false, refusal: 'validation_error' });
        return;
      }
      sendJson(response, 200, { ok: true, value: BASELINE });
      return;
    }
    sendJson(response, 200, { ok: true, value: CHANGE_PAGE });
  });
  try {
    const adapter = createHttpCrossInstanceTransportAdapter({
      baseUrl: stub.baseUrl,
      headers: { authorization: 'Bearer static-secret-token' },
    });
    expectOk(
      await adapter.resetPublishedBaseline!({
        ctx: makeContext({ requestId: 'req-base', correlationId: 'corr-base' }),
        targetWikiId: 'wiki-B',
        targetAccess: { mode: 'capability', capabilityToken: 'baseline-cap-token' },
        targetTenantId: 'tenant-B',
        bindingScope: 'interlink.live_pull',
      }),
    );
    assert.deepEqual(requestJson(stub.requests[0]!), {
      targetWikiId: 'wiki-B',
    });
    assert.equal(stub.requests[0]?.body.includes('baseline-cap-token'), false);
    assert.equal(stub.requests[0]?.url.includes('baseline-cap-token'), false);
    assert.equal(stub.requests[0]?.headers.authorization, 'Bearer static-secret-token');

    stub.setHandler((_request, response) => {
      sendJson(response, 403, {
        ok: false,
        refusal: 'not_published',
        field: 'static-secret-token',
        subject: 'targetWikiId',
      });
    });
    const echoed = await adapter.resetPublishedBaseline!({
      ctx: makeContext({ requestId: 'req-base-echo', correlationId: 'corr-base-echo' }),
      targetWikiId: 'wiki-B',
      targetAccess: { mode: 'capability', capabilityToken: 'baseline-cap-token' },
      targetTenantId: 'tenant-B',
      bindingScope: 'interlink.live_pull',
    });
    expectRefusal(echoed, 'not_published');
    assert.equal('field' in echoed && echoed.field !== undefined, false);
    assert.equal('subject' in echoed ? echoed.subject : undefined, 'targetWikiId');
    assert.equal(JSON.stringify(echoed).includes('static-secret-token'), false);

    const beforeInvalid = stub.requests.length;
    expectRefusalShape(
      await adapter.fetchPublishedChanges({
        ctx: makeContext({ requestId: 'req-space', correlationId: 'corr-space' }),
        targetWikiId: 'wiki-B',
        limit: 10,
        targetAccess: { mode: 'capability', capabilityToken: 'tok en' },
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        bindingScope: 'interlink.reference',
      }),
      'capability_invalid',
      'capabilityToken',
    );
    expectRefusalShape(
      await adapter.fetchTargetAuthority({
        ctx: makeContext({ requestId: 'req-space2', correlationId: 'corr-space2' }),
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'ref-literal',
        capabilityToken: 'tok\tens',
        bindingScope: 'interlink.reference',
      }),
      'capability_invalid',
      'capabilityToken',
    );
    expectRefusalShape(
      await adapter.checkPublicGate({
        ctx: makeContext({ requestId: 'bad\nrequest', correlationId: 'corr-bad' }),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
      'validation_error',
      'ctx.requestId',
    );
    assert.equal(stub.requests.length, beforeInvalid);
  } finally {
    await stub.close();
  }
});

test('HTTP transport accumulates many tiny chunks in linear bounded work and cancels oversize streams', async () => {
  const encoder = new TextEncoder();
  const bodyText = JSON.stringify({
    ok: true,
    value: {
      allowed: true,
      wikiId: 'wiki-B',
      path: 'reference',
      publicationRevision: 1,
      padding: 'x'.repeat(20_000),
    },
  });
  const bodyBytes = encoder.encode(bodyText);
  const singleBytes = Array.from(bodyBytes, (byte) => new Uint8Array([byte]));
  let index = 0;
  let cancelledWithinCap = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < singleBytes.length) {
        controller.enqueue(singleBytes[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelledWithinCap = true;
    },
  });
  const fetchImpl = (() =>
    Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )) as unknown as typeof fetch;
  const adapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl,
    maxResponseBytes: 100_000,
  });
  const started = Date.now();
  const outcome = expectOk(
    await adapter.checkPublicGate({
      ctx: makeContext({ requestId: 'req-stress', correlationId: 'corr-stress' }),
      targetWikiId: 'wiki-B',
      path: 'reference',
    }),
  );
  const elapsed = Date.now() - started;
  assert.equal(outcome.path, 'reference');
  assert.ok(elapsed < 10_000, `tiny-chunk accumulation took too long: ${elapsed}ms`);
  assert.equal(cancelledWithinCap, false);

  let cancelledOversize = false;
  let oversizeIndex = 0;
  const oversizeStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (oversizeIndex < 5000) {
        controller.enqueue(encoder.encode('x'));
        oversizeIndex += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelledOversize = true;
    },
  });
  const oversizeFetch = (() =>
    Promise.resolve(
      new Response(oversizeStream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )) as unknown as typeof fetch;
  const oversizeAdapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: oversizeFetch,
    maxResponseBytes: 512,
  });
  expectRefusal(
    await oversizeAdapter.checkPublicGate({
      ctx: makeContext({ requestId: 'req-over', correlationId: 'corr-over' }),
      targetWikiId: 'wiki-B',
      path: 'reference',
    }),
    'payload_too_large',
  );
  await waitMs(10);
  assert.equal(cancelledOversize, true);
});

test('HTTP transport cancels hung/late responses and aborts on every discard path including external signal', async () => {
  const encoder = new TextEncoder();

  // Hung body after partial JSON.
  let hungBodyCancelled = false;
  let hungBodySignal: AbortSignal | undefined;
  const hungBodyStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"ok":true'));
    },
    cancel() {
      hungBodyCancelled = true;
    },
  });
  const hungBodyFetch = ((_url: string, init?: RequestInit) => {
    hungBodySignal = init?.signal ?? undefined;
    return Promise.resolve(
      new Response(hungBodyStream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }) as unknown as typeof fetch;
  const hungBodyAdapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: hungBodyFetch,
    timeoutMs: 30,
  });
  expectRefusal(
    await hungBodyAdapter.checkPublicGate({
      ctx: makeContext({ requestId: 'req-hb', correlationId: 'corr-hb' }),
      targetWikiId: 'wiki-B',
      path: 'reference',
    }),
    'upstream_unavailable',
  );
  await waitMs(20);
  assert.equal(hungBodyCancelled, true);
  assert.equal(hungBodySignal?.aborted, true);

  // Hung reader whose pull never resolves.
  let hungReaderCancelled = false;
  const hungReaderStream = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise<void>(() => {});
    },
    cancel() {
      hungReaderCancelled = true;
    },
  });
  const hungReaderFetch = (() =>
    Promise.resolve(
      new Response(hungReaderStream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )) as unknown as typeof fetch;
  const hungReaderAdapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: hungReaderFetch,
    timeoutMs: 30,
  });
  expectRefusal(
    await hungReaderAdapter.checkPublicGate({
      ctx: makeContext({ requestId: 'req-hr', correlationId: 'corr-hr' }),
      targetWikiId: 'wiki-B',
      path: 'reference',
    }),
    'upstream_unavailable',
  );
  await waitMs(20);
  assert.equal(hungReaderCancelled, true);

  // status getter throw aborts the controller.
  let statusThrowSignal: AbortSignal | undefined;
  const statusThrowFetch = ((_url: string, init?: RequestInit) => {
    statusThrowSignal = init?.signal ?? undefined;
    const fake = {} as Record<string, unknown>;
    Object.defineProperty(fake, 'status', {
      get() {
        throw new Error('hostile status getter');
      },
    });
    return Promise.resolve(fake as unknown as Response);
  }) as unknown as typeof fetch;
  const statusThrowAdapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: statusThrowFetch,
  });
  expectRefusal(
    await statusThrowAdapter.checkPublicGate({
      ctx: makeContext({ requestId: 'req-st', correlationId: 'corr-st' }),
      targetWikiId: 'wiki-B',
      path: 'reference',
    }),
    'upstream_unavailable',
  );
  assert.equal(statusThrowSignal?.aborted, true);

  // body.getReader throw aborts and cancels the response body.
  let readerThrowSignal: AbortSignal | undefined;
  let readerThrowBodyCancelled = false;
  const readerThrowFetch = ((_url: string, init?: RequestInit) => {
    readerThrowSignal = init?.signal ?? undefined;
    return Promise.resolve({
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        getReader() {
          throw new Error('hostile reader');
        },
        cancel() {
          readerThrowBodyCancelled = true;
          return Promise.resolve();
        },
      },
    } as unknown as Response);
  }) as unknown as typeof fetch;
  const readerThrowAdapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: readerThrowFetch,
  });
  expectRefusal(
    await readerThrowAdapter.checkPublicGate({
      ctx: makeContext({ requestId: 'req-rt', correlationId: 'corr-rt' }),
      targetWikiId: 'wiki-B',
      path: 'reference',
    }),
    'upstream_unavailable',
  );
  assert.equal(readerThrowSignal?.aborted, true);
  assert.equal(readerThrowBodyCancelled, true);

  // Late-resolved response after timeout has its body canceled.
  let lateSignal: AbortSignal | undefined;
  let lateBodyCancelled = false;
  const lateFetch = ((_url: string, init?: RequestInit) => {
    lateSignal = init?.signal ?? undefined;
    return new Promise<Response>((resolve) => {
      setTimeout(() => {
        const lateStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('{"ok":true,"value":{}}'));
          },
          cancel() {
            lateBodyCancelled = true;
          },
        });
        resolve(
          new Response(lateStream, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }, 70);
    });
  }) as unknown as typeof fetch;
  const lateAdapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: lateFetch,
    timeoutMs: 30,
  });
  expectRefusal(
    await lateAdapter.checkPublicGate({
      ctx: makeContext({ requestId: 'req-late', correlationId: 'corr-late' }),
      targetWikiId: 'wiki-B',
      path: 'reference',
    }),
    'upstream_unavailable',
  );
  await waitMs(110);
  assert.equal(lateSignal?.aborted, true);
  assert.equal(lateBodyCancelled, true);

  // External AbortSignal cancels fetch.
  let externalFetchSignal: AbortSignal | undefined;
  const pendingFetch = ((_url: string, init?: RequestInit) => {
    externalFetchSignal = init?.signal ?? undefined;
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch;
  const externalAdapter = createHttpCrossInstanceTransportAdapter({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: pendingFetch,
    timeoutMs: 5000,
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  expectRefusal(
    await externalAdapter.checkPublicGate({
      ctx: makeContext({ requestId: 'req-ext', correlationId: 'corr-ext' }),
      targetWikiId: 'wiki-B',
      path: 'reference',
      signal: controller.signal,
    }),
    'upstream_unavailable',
  );
  assert.equal(externalFetchSignal?.aborted, true);
});

test('HTTP transport core deadline shorter than adapter timeout cancels peer request with no late work', async () => {
  let requestCount = 0;
  let peerAborted = false;
  const server = createServer((request, response) => {
    requestCount += 1;
    request.on('aborted', () => {
      peerAborted = true;
    });
    response.on('close', () => {
      if (!response.writableEnded) peerAborted = true;
    });
    request.resume();
    // Intentionally never respond.
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const identity = new FakeIdentity();
  const publication = new FakePublication();
  const catalog = new FakeCatalog();
  const sink = new InMemoryInterlinkLogSink();
  const timeout = new InMemoryTimeoutSeam();
  timeout.raceMs = 30;
  try {
    const composition = createInterlinkComposition({
      identity: identity as unknown as IdentityPort,
      publication: publication as unknown as PublicationPort,
      catalog: catalog as unknown as CatalogPort,
      cursorSigningKey: TEST_CURSOR_KEY,
      logger: sink,
      timeout,
      environment: 'development',
      httpTransport: { baseUrl, timeoutMs: 5000 },
    });
    const outcome = await composition.transport.checkPublicGate({
      ctx: makeContext({ requestId: 'req-core-deadline', correlationId: 'corr-core-deadline' }),
      targetWikiId: 'wiki-B',
      path: 'reference',
    });
    expectRefusal(outcome, 'upstream_unavailable');
    await waitMs(80);
    assert.equal(requestCount, 1);
    assert.equal(peerAborted, true);
  } finally {
    try {
      const maybe = server as Server & { closeAllConnections?: () => void };
      maybe.closeAllConnections?.();
    } catch {
      // best effort
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('HTTP transport production composition fails closed without explicit transport; explicit adapter is accepted', () => {
  const baseOptions = {
    identity: new FakeIdentity() as unknown as IdentityPort,
    publication: new FakePublication() as unknown as PublicationPort,
    catalog: new FakeCatalog() as unknown as CatalogPort,
    cursorSigningKey: TEST_CURSOR_KEY,
  };
  assert.throws(() =>
    createInterlinkComposition({
      ...baseOptions,
      environment: 'production',
    }),
  );
  assert.throws(() =>
    createInterlinkComposition({
      ...baseOptions,
      environment: 'staging' as never,
    }),
  );
  assert.doesNotThrow(() =>
    createInterlinkComposition({
      ...baseOptions,
      environment: 'production',
      httpTransport: { baseUrl: 'http://127.0.0.1:9' },
    }),
  );
  assert.doesNotThrow(() =>
    createInterlinkComposition({
      ...baseOptions,
      environment: 'production',
      transportAdapter: createHttpCrossInstanceTransportAdapter({
        baseUrl: 'http://127.0.0.1:9',
      }),
    }),
  );
  assert.doesNotThrow(() =>
    createInterlinkComposition({
      ...baseOptions,
      environment: 'test',
    }),
  );
});
