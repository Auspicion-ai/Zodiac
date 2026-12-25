import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import {
  createServiceHarness,
  httpCtx,
  ownerAuthority,
  WIKI_A,
  WIKI_B,
  TENANT_A,
  TENANT_B,
} from './harness.ts';
import {
  PEER_CONTRACT_VERSION,
  PEER_CONTRACT_VERSION_HEADER,
  PeerTransportHandler,
  LimitsAdapter,
  RedactedLogEmitter,
  RefusalMapper,
  ServiceApiStartupError,
  createServiceHttpServer,
  createServiceIdGenerator,
  startServiceHttpServer,
  type ServiceApi,
} from '../../src/service-api/index.ts';
import {
  HttpCrossInstanceTransportAdapter,
  HTTP_PEER_AUTH_HEADER,
} from '../../src/interlink/index.ts';
import { createPublicationFixture } from '../publication/fixtures.ts';
import { publishWiki } from '../publication/helpers.ts';

const HOST = '127.0.0.1';
const PEER_AUTH_TOKEN = 'peer-auth-secret-token-0001';
const CAPABILITY_TOKEN = 'capability-secret-token-0001';

interface StartedPeerServer {
  readonly api: ServiceApi;
  readonly baseUrl: string;
  readonly port: number;
  close(): Promise<void>;
}

async function startPeerServer(
  harness: ReturnType<typeof createServiceHarness>,
  apiOptions: Parameters<ReturnType<typeof createServiceHarness>['createApi']>[0] = {},
  serverOptions: Parameters<typeof startServiceHttpServer>[1] = {},
): Promise<StartedPeerServer> {
  const api = harness.createApi(apiOptions);
  const handle = await startServiceHttpServer(api, {
    host: HOST,
    port: 0,
    ...serverOptions,
  });
  return { api, baseUrl: handle.baseUrl, port: handle.port, close: handle.close };
}

function httpCall(
  port: number,
  options: {
    readonly method?: string;
    readonly path?: string;
    readonly headers?: Record<string, string | string[]>;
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
  const status = Number(statusText.split(' ')[1]);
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
): Promise<{ readonly elapsedMs: number; readonly text: string }> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const started = Date.now();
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
      resolve({ elapsedMs: Date.now() - started, text: data });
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

function makePeerAdapter(
  baseUrl: string,
  options: { readonly token?: string; readonly header?: string; readonly scheme?: string } = {},
): HttpCrossInstanceTransportAdapter {
  return new HttpCrossInstanceTransportAdapter({
    baseUrl,
    auth: {
      token: options.token ?? PEER_AUTH_TOKEN,
      ...(options.header !== undefined ? { header: options.header } : {}),
      ...(options.scheme !== undefined ? { scheme: options.scheme } : {}),
    },
  });
}

/**
 * Default peer headers use the contract/adapter default auth header
 * `authorization: Bearer <token>` with no header/scheme override.
 */
function peerHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'content-type': 'application/json',
    [PEER_CONTRACT_VERSION_HEADER]: String(PEER_CONTRACT_VERSION),
    authorization: `Bearer ${PEER_AUTH_TOKEN}`,
    'x-correlation-id': 'corr-peer-direct-1',
    ...extra,
  };
}

function withoutHeader(
  headers: Record<string, string>,
  name: string,
): Record<string, string> {
  const copy = { ...headers };
  delete copy[name];
  return copy;
}

async function postPeer(
  port: number,
  path: string,
  body: unknown,
  headers: Record<string, string> = peerHeaders(),
): Promise<{ readonly status: number; readonly headers: IncomingHttpHeaders; readonly text: string; readonly json: Record<string, unknown> }> {
  const response = await httpCall(port, {
    method: 'POST',
    path,
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { ...response, json: jsonBody(response.text) };
}

test('peer routes are additive and keep frozen 78 HTTP routes / 49 MCP tools unchanged', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi();
  await (api as unknown as Promise<ServiceApi>);
  const definitions = api.routes.definitions();
  assert.equal(definitions.filter((d) => d.httpRoute !== undefined).length, 78);
  assert.equal(api.routes.entries().filter((e) => e.mcpTool !== undefined).length, 49);
  assert.equal(
    definitions.some((d) => typeof d.httpRoute === 'string' && d.httpRoute.startsWith('/v1/peer/')),
    false,
  );
  const server = await startPeerServer(harness);
  try {
    const health = await httpCall(server.port, { path: '/v1/health' });
    assert.equal(health.status, 200);
    assert.equal(jsonBody(health.text).ok, true);
  } finally {
    await server.close();
  }
});

test('all six peer operations work end-to-end with token-only default authorization Bearer auth', async () => {
  const harness = createServiceHarness();
  harness.override('catalog.queryCatalogPublic', (input) => {
    const rec = input as Record<string, unknown>;
    return {
      ok: true,
      value: {
        wikiId: rec.wikiId,
        tier: 'public',
        watermark: 'wm-1',
        items: [
          {
            kind: 'document',
            itemId: 'doc-public-1',
            revision: 'r1',
            watermark: 'wm-1',
            payload: { text: 'public body' },
            // Extra dependency fields and vectors must never reach the peer.
            embedding: [0.1, 0.2],
            secretExtra: 'must-not-leak',
          },
        ],
        total: 1,
        nextCursor: 'cat-next-1',
      },
    };
  });
  // token-only on both sides: default header is `authorization` + `Bearer`.
  const server = await startPeerServer(harness, { peerAuthToken: PEER_AUTH_TOKEN });
  try {
    const adapter = makePeerAdapter(server.baseUrl);
    assert.equal(adapter instanceof HttpCrossInstanceTransportAdapter, true);
    const ctx = httpCtx('req-peer-happy', 'corr-peer-happy');

    const page = await adapter.fetchPublishedCatalogPage({
      ctx,
      targetWikiId: WIKI_B,
      query: { text: 'note', kinds: ['document'] },
      limit: 10,
      cursor: 'cat-0' as never,
    });
    assert.equal(page.ok, true);
    if (!page.ok) throw new Error(JSON.stringify(page));
    assert.equal(page.value.targetWikiId, WIKI_B);
    assert.equal(page.value.items.length, 1);
    assert.deepEqual(Object.keys(page.value.items[0] as object).sort(), [
      'itemId',
      'kind',
      'payload',
      'revision',
      'watermark',
    ]);
    assert.equal('embedding' in (page.value.items[0] as object), false);
    assert.equal('secretExtra' in (page.value.items[0] as object), false);
    assert.equal(page.value.hasMore, true);
    assert.equal(page.value.nextCursor, 'cat-next-1');
    const queryCalls = harness.callsFor('catalog', 'queryCatalogPublic') as Record<string, unknown>[];
    assert.equal(queryCalls[0]?.wikiId, WIKI_B);
    assert.equal(queryCalls[0]?.limit, 10);
    assert.equal(queryCalls[0]?.cursor, 'cat-0');
    assert.equal(queryCalls[0]?.includeVectors, false);
    const gateCalls = harness.callsFor('publication', 'checkPublicPublicationGate') as Record<string, unknown>[];
    assert.equal(gateCalls.some((c) => c.wikiId === WIKI_B && c.path === 'searchability'), true);
    assert.equal(harness.callsFor('publication', 'checkPublicAvailability').length, 2);

    const changes = await adapter.fetchPublishedChanges({
      ctx,
      targetWikiId: WIKI_B,
      since: 'cur-0' as never,
      limit: 20,
    });
    assert.equal(changes.ok, true);
    if (!changes.ok) throw new Error(JSON.stringify(changes));
    assert.equal(changes.value.targetWikiId, WIKI_B);
    assert.equal(changes.value.events.length, 1);
    assert.equal(changes.value.hasMore, false);
    const pullCalls = harness.callsFor('publication', 'pullPublicPublishedChanges') as Record<string, unknown>[];
    assert.equal(pullCalls[0]?.wikiId, WIKI_B);
    assert.equal(pullCalls[0]?.limit, 20);
    assert.equal(pullCalls[0]?.since, 'cur-0');
    assert.equal(harness.callsFor('publication', 'checkPublicAvailability').length, 4);

    const gate = await adapter.checkPublicGate({
      ctx,
      targetWikiId: WIKI_B,
      path: 'vector_egress',
    });
    assert.equal(gate.ok, true);
    if (!gate.ok) throw new Error(JSON.stringify(gate));
    assert.deepEqual(gate.value, {
      allowed: true,
      wikiId: WIKI_B,
      path: 'vector_egress',
      publicationRevision: 1,
    });

    const authority = await adapter.fetchTargetAuthority({
      ctx,
      targetWikiId: WIKI_B,
      targetTenantId: TENANT_B,
      targetReference: 'reference-0001',
      capabilityToken: CAPABILITY_TOKEN,
      bindingScope: 'interlink.reference',
    });
    assert.equal(authority.ok, true);
    if (!authority.ok) throw new Error(JSON.stringify(authority));
    assert.equal(authority.value.wikiId, WIKI_B);
    assert.equal(authority.value.tenantId, TENANT_B);
    assert.equal(authority.value.role, 'viewer');
    const authorityCalls = harness.callsFor('identity', 'resolveCrossTenantTargetAuthority') as Record<string, unknown>[];
    assert.equal(authorityCalls[0]?.token, CAPABILITY_TOKEN);
    assert.equal(authorityCalls[0]?.targetTenantId, TENANT_B);
    assert.equal(authorityCalls[0]?.targetWikiId, WIKI_B);
    assert.equal(authorityCalls[0]?.targetReference, 'reference-0001');
    assert.equal(authorityCalls[0]?.scope, 'interlink.reference');

    const availability = await adapter.getRemoteAvailability({
      ctx,
      targetTenantId: TENANT_B,
      targetWikiId: WIKI_B,
    });
    assert.equal(availability.ok, true);
    if (!availability.ok) throw new Error(JSON.stringify(availability));
    assert.deepEqual(availability.value, {
      targetWikiId: WIKI_B,
      targetTenantId: TENANT_B,
      publiclyAvailable: true,
      tombstoned: false,
      publicationRevision: 1,
    });

    const baseline = await adapter.resetPublishedBaseline!({ ctx, targetWikiId: WIKI_B });
    assert.equal(baseline.ok, true);
    if (!baseline.ok) throw new Error(JSON.stringify(baseline));
    assert.deepEqual(baseline.value, { targetWikiId: WIKI_B, headCursor: null, sequence: 0 });
    const baselineCalls = harness.callsFor('publication', 'getPublicPublishedFeedBaseline') as Record<string, unknown>[];
    assert.equal(baselineCalls[0]?.wikiId, WIKI_B);
    assert.equal(harness.callsFor('publication', 'checkPublicAvailability').length, 7);

    const serializedLogs = JSON.stringify(harness.logSink.records);
    const serializedOutcomes = JSON.stringify([page, changes, gate, authority, availability, baseline]);
    for (const serialized of [serializedLogs, serializedOutcomes]) {
      assert.equal(serialized.includes(PEER_AUTH_TOKEN), false);
      assert.equal(serialized.includes(CAPABILITY_TOKEN), false);
      assert.equal(serialized.includes('must-not-leak'), false);
    }
  } finally {
    await server.close();
  }
});

test('changes capability verification, mismatch/revocation, cursor/resync and availability fence', async () => {
  const harness = createServiceHarness();
  const server = await startPeerServer(harness, { peerAuthToken: PEER_AUTH_TOKEN });
  try {
    const adapter = makePeerAdapter(server.baseUrl);
    const ctx = httpCtx('req-peer-changes', 'corr-peer-changes');

    const capability = await adapter.fetchPublishedChanges({
      ctx,
      targetWikiId: WIKI_B,
      since: 'cur-0' as never,
      limit: 25,
      targetAccess: { mode: 'capability', capabilityToken: CAPABILITY_TOKEN },
      targetTenantId: TENANT_B,
      targetReference: 'reference-0001',
      bindingScope: 'interlink.live_pull',
    });
    assert.equal(capability.ok, true);
    const verifyCalls = harness.callsFor('identity', 'verifyCrossTenantCapabilityBinding') as Record<string, unknown>[];
    assert.equal(verifyCalls.length, 1);
    assert.equal(verifyCalls[0]?.token, CAPABILITY_TOKEN);
    assert.equal(verifyCalls[0]?.targetTenantId, TENANT_B);
    assert.equal(verifyCalls[0]?.targetWikiId, WIKI_B);
    assert.equal(verifyCalls[0]?.targetReference, 'reference-0001');
    assert.equal(verifyCalls[0]?.scope, 'interlink.live_pull');
    assert.equal(harness.callsFor('publication', 'pullPublicPublishedChanges').length, 1);

    // Returned binding mismatch (different reference) fails closed.
    harness.override('identity.verifyCrossTenantCapabilityBinding', (input) => {
      const rec = input as Record<string, unknown>;
      return {
        ok: true,
        value: {
          binding: {
            bindingId: 'binding-1',
            sourceTenantId: TENANT_A,
            sourceWikiId: WIKI_A,
            targetTenantId: rec.targetTenantId,
            targetWikiId: rec.targetWikiId,
            targetReference: 'different-reference',
            scope: rec.scope,
            state: 'active',
            issuedByAccountId: 'acct-owner',
            issuedAt: '2026-01-01T00:00:00.000Z',
          },
          verifiedAt: '2026-01-01T00:00:00.000Z',
        },
      };
    });
    const mismatch = await adapter.fetchPublishedChanges({
      ctx,
      targetWikiId: WIKI_B,
      limit: 10,
      targetAccess: { mode: 'capability', capabilityToken: CAPABILITY_TOKEN },
      targetTenantId: TENANT_B,
      targetReference: 'reference-0001',
      bindingScope: 'interlink.live_pull',
    });
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) {
      assert.equal(mismatch.refusal, 'capability_invalid');
      assert.equal(mismatch.field, 'targetAccess');
    }
    assert.equal(harness.callsFor('publication', 'pullPublicPublishedChanges').length, 1);

    // Revoked binding propagates and never reaches publication.
    harness.override('identity.verifyCrossTenantCapabilityBinding', () => ({
      ok: false,
      refusal: 'capability_revoked',
      subject: 'binding-1',
    }));
    const revoked = await adapter.fetchPublishedChanges({
      ctx,
      targetWikiId: WIKI_B,
      limit: 10,
      targetAccess: { mode: 'capability', capabilityToken: CAPABILITY_TOKEN },
      targetTenantId: TENANT_B,
      targetReference: 'reference-0001',
      bindingScope: 'interlink.live_pull',
    });
    assert.equal(revoked.ok, false);
    if (!revoked.ok) assert.equal(revoked.refusal, 'capability_revoked');
    assert.equal(harness.callsFor('publication', 'pullPublicPublishedChanges').length, 1);

    // Authority-mode targetAccess is rejected fail-closed before publication.
    const authorityMode = await adapter.fetchPublishedChanges({
      ctx,
      targetWikiId: WIKI_B,
      limit: 10,
      targetAccess: {
        mode: 'authority',
        authority: ownerAuthority({ wikiId: WIKI_B, tenantId: TENANT_B, role: 'viewer' }),
      },
    });
    assert.equal(authorityMode.ok, false);
    if (!authorityMode.ok) {
      assert.equal(authorityMode.refusal, 'validation_error');
      assert.equal(authorityMode.field, 'targetAccess');
    }
    assert.equal(harness.callsFor('publication', 'pullPublicPublishedChanges').length, 1);

    // Cursor/resync canonical refusals propagate unchanged.
    harness.override('publication.pullPublicPublishedChanges', () => ({
      ok: false,
      refusal: 'resync_required',
      field: 'cursor',
      subject: WIKI_B,
    }));
    const resync = await adapter.fetchPublishedChanges({ ctx, targetWikiId: WIKI_B, limit: 10 });
    assert.equal(resync.ok, false);
    if (!resync.ok) {
      assert.equal(resync.refusal, 'resync_required');
      assert.equal(resync.field, 'cursor');
    }
    harness.override('publication.pullPublicPublishedChanges', () => ({
      ok: false,
      refusal: 'cursor_invalid',
      field: 'cursor',
      subject: WIKI_B,
    }));
    const invalidCursor = await adapter.fetchPublishedChanges({
      ctx,
      targetWikiId: WIKI_B,
      limit: 10,
      since: 'bad' as never,
    });
    assert.equal(invalidCursor.ok, false);
    if (!invalidCursor.ok) {
      assert.equal(invalidCursor.refusal, 'cursor_invalid');
      assert.equal(invalidCursor.field, 'cursor');
    }

    // Pre-availability refusal: not_published uniform and no feed read.
    harness.override('publication.checkPublicAvailability', () => ({
      ok: false,
      refusal: 'not_published',
      field: 'wikiId',
      subject: WIKI_B,
    }));
    const pullsBeforePre = harness.callsFor('publication', 'pullPublicPublishedChanges').length;
    const preUnavailable = await adapter.fetchPublishedChanges({ ctx, targetWikiId: WIKI_B, limit: 10 });
    assert.equal(preUnavailable.ok, false);
    if (!preUnavailable.ok) {
      assert.equal(preUnavailable.refusal, 'not_published');
      assert.equal(preUnavailable.field, undefined);
      assert.equal(preUnavailable.subject, undefined);
    }
    assert.equal(harness.callsFor('publication', 'pullPublicPublishedChanges').length, pullsBeforePre);

    // Deletion race: pre availability allowed, post becomes not_published -> discard.
    let availabilityCall = 0;
    harness.override('publication.pullPublicPublishedChanges', (input) => {
      const rec = input as Record<string, unknown>;
      return {
        ok: true,
        value: {
          wikiId: rec.wikiId,
          events: [],
          nextCursor: null,
          hasMore: false,
        },
      };
    });
    harness.override('publication.checkPublicAvailability', (input) => {
      const rec = input as Record<string, unknown>;
      availabilityCall += 1;
      if (availabilityCall === 1) {
        return {
          ok: true,
          value: { publiclyAvailable: true, wikiId: rec.wikiId, publicationRevision: 1 },
        };
      }
      return { ok: false, refusal: 'not_published', field: 'wikiId', subject: rec.wikiId };
    });
    const deletionRace = await adapter.fetchPublishedChanges({ ctx, targetWikiId: WIKI_B, limit: 10 });
    assert.equal(deletionRace.ok, false);
    if (!deletionRace.ok) assert.equal(deletionRace.refusal, 'not_published');

    // Revision drift between pre and post availability -> discard.
    availabilityCall = 0;
    harness.override('publication.checkPublicAvailability', (input) => {
      const rec = input as Record<string, unknown>;
      availabilityCall += 1;
      return {
        ok: true,
        value: {
          publiclyAvailable: true,
          wikiId: rec.wikiId,
          publicationRevision: availabilityCall === 1 ? 1 : 2,
        },
      };
    });
    const revisionDrift = await adapter.fetchPublishedChanges({ ctx, targetWikiId: WIKI_B, limit: 10 });
    assert.equal(revisionDrift.ok, false);
    if (!revisionDrift.ok) assert.equal(revisionDrift.refusal, 'not_published');
  } finally {
    await server.close();
  }
});

test('public no-oracle shape equality and tombstone/availability mapping', async () => {
  const harness = createServiceHarness();
  const server = await startPeerServer(harness, { peerAuthToken: PEER_AUTH_TOKEN });
  try {
    const adapter = makePeerAdapter(server.baseUrl);
    const ctx = httpCtx('req-peer-public', 'corr-peer-public');
    const gatePath = `/v1/peer/published/${WIKI_B}/gate`;
    const gateBody = { targetWikiId: WIKI_B, path: 'searchability' };

    // Gate: unknown/private/client-encrypted/deleted are deep-equal envelopes.
    const gateEnvelopes: Array<{ readonly status: number; readonly text: string }> = [];
    for (const variant of [
      { field: 'path', subject: 'wiki-unknown' },
      { field: 'wikiId', subject: 'wiki-private' },
      { field: 'subject', subject: 'wiki-client' },
      { field: undefined, subject: 'wiki-deleted' },
    ]) {
      harness.override('publication.checkPublicPublicationGate', () => ({
        ok: false,
        refusal: 'not_published',
        ...(variant.field !== undefined ? { field: variant.field } : {}),
        subject: variant.subject,
      }));
      const gate = await postPeer(server.port, gatePath, gateBody);
      assert.equal(gate.status, 403);
      assert.equal(gate.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
      assert.deepEqual(gate.json, { ok: false, refusal: 'not_published' });
      gateEnvelopes.push({ status: gate.status, text: gate.text });
    }
    for (const entry of gateEnvelopes) assert.deepEqual(entry, gateEnvelopes[0]);

    // Catalog/changes public probes collapse identically through the adapter.
    for (const targetWikiId of ['wiki-private', 'wiki-client-encrypted']) {
      harness.override('publication.checkPublicPublicationGate', () => ({
        ok: false,
        refusal: 'not_published',
        field: 'path',
        subject: targetWikiId,
      }));
      const page = await adapter.fetchPublishedCatalogPage({
        ctx,
        targetWikiId,
        query: { text: 'secret' },
        limit: 5,
      });
      assert.equal(page.ok, false);
      if (!page.ok) {
        assert.equal(page.refusal, 'not_published');
        assert.equal(page.field, undefined);
        assert.equal(page.subject, undefined);
      }
    }
    assert.equal(harness.callsFor('catalog', 'queryCatalogPublic').length, 0);

    // Availability: unknown/private/client-encrypted and wrong-tenant share one shape.
    const availabilityPath = `/v1/peer/published/${WIKI_B}/availability`;
    const availabilityBody = { targetWikiId: WIKI_B, targetTenantId: TENANT_B };
    const availabilityEnvelopes: Array<{ readonly status: number; readonly text: string }> = [];
    for (const variant of [
      { tenantId: undefined, field: 'wikiId', subject: 'wiki-private' },
      { tenantId: undefined, field: 'subject', subject: 'wiki-client' },
      { tenantId: TENANT_A, field: undefined, subject: undefined },
    ]) {
      harness.override('publication.getPublicationTombstone', (input) => {
        const rec = input as Record<string, unknown>;
        if (variant.tenantId !== undefined) {
          return {
            ok: true,
            value: {
              wikiId: rec.wikiId,
              tenantId: variant.tenantId,
              tombstoned: false,
              publicationRevision: 1,
            },
          };
        }
        return {
          ok: false,
          refusal: 'not_published',
          ...(variant.field !== undefined ? { field: variant.field } : {}),
          ...(variant.subject !== undefined ? { subject: variant.subject } : {}),
        };
      });
      const availability = await postPeer(server.port, availabilityPath, availabilityBody);
      assert.equal(availability.status, 403);
      assert.equal(availability.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
      assert.deepEqual(availability.json, { ok: false, refusal: 'not_published' });
      availabilityEnvelopes.push({ status: availability.status, text: availability.text });
    }
    for (const entry of availabilityEnvelopes) assert.deepEqual(entry, availabilityEnvelopes[0]);

    // Tombstoned deleted wiki returns a truthful decision with tombstone id
    // and short-circuits without calling checkPublicAvailability.
    harness.override('publication.getPublicationTombstone', (input) => {
      const rec = input as Record<string, unknown>;
      return {
        ok: true,
        value: {
          wikiId: rec.wikiId,
          tenantId: TENANT_B,
          tombstoned: true,
          tombstoneId: 'tomb-1',
          tombstonedAt: '2026-12-23T00:00:00.000Z',
          publicationRevision: 7,
        },
      };
    });
    harness.override('publication.checkPublicAvailability', () => {
      throw new Error('checkPublicAvailability must not be called for tombstoned availability');
    });
    const availabilityCallsBeforeTombstone = harness.callsFor(
      'publication',
      'checkPublicAvailability',
    ).length;
    const tombstoned = await adapter.getRemoteAvailability({
      ctx,
      targetTenantId: TENANT_B,
      targetWikiId: WIKI_B,
    });
    assert.equal(tombstoned.ok, true);
    if (!tombstoned.ok) throw new Error(JSON.stringify(tombstoned));
    assert.deepEqual(tombstoned.value, {
      targetWikiId: WIKI_B,
      targetTenantId: TENANT_B,
      publiclyAvailable: false,
      tombstoned: true,
      publicationRevision: 7,
      tombstoneId: 'tomb-1',
    });
    assert.equal(
      harness.callsFor('publication', 'checkPublicAvailability').length,
      availabilityCallsBeforeTombstone,
      'tombstoned availability must not probe checkPublicAvailability',
    );

    // Availability revision drift and unknown tombstone collapse to not_published.
    harness.override('publication.getPublicationTombstone', (input) => {
      const rec = input as Record<string, unknown>;
      return {
        ok: true,
        value: {
          wikiId: rec.wikiId,
          tenantId: TENANT_B,
          tombstoned: false,
          publicationRevision: 5,
        },
      };
    });
    harness.override('publication.checkPublicAvailability', (input) => {
      const rec = input as Record<string, unknown>;
      return {
        ok: true,
        value: { publiclyAvailable: true, wikiId: rec.wikiId, publicationRevision: 6 },
      };
    });
    const drift = await adapter.getRemoteAvailability({
      ctx,
      targetTenantId: TENANT_B,
      targetWikiId: WIKI_B,
    });
    assert.equal(drift.ok, false);
    if (!drift.ok) {
      assert.equal(drift.refusal, 'not_published');
      assert.equal(drift.field, undefined);
      assert.equal(drift.subject, undefined);
    }

    // Catalog post-query revision drift and availability refusal discard the page.
    let catalogAvailabilityCall = 0;
    harness.override('publication.checkPublicPublicationGate', (input) => {
      const rec = input as Record<string, unknown>;
      return {
        ok: true,
        value: {
          allowed: true,
          wikiId: rec.wikiId,
          path: rec.path,
          publicationRevision: 1,
        },
      };
    });
    harness.override('publication.checkPublicAvailability', (input) => {
      const rec = input as Record<string, unknown>;
      catalogAvailabilityCall += 1;
      return {
        ok: true,
        value: {
          publiclyAvailable: true,
          wikiId: rec.wikiId,
          publicationRevision: catalogAvailabilityCall === 1 ? 1 : 2,
        },
      };
    });
    const catalogDrift = await adapter.fetchPublishedCatalogPage({
      ctx,
      targetWikiId: WIKI_B,
      query: { text: 'x' },
      limit: 5,
    });
    assert.equal(catalogDrift.ok, false);
    if (!catalogDrift.ok) {
      assert.equal(catalogDrift.refusal, 'not_published');
      assert.equal(catalogDrift.field, undefined);
      assert.equal(catalogDrift.subject, undefined);
    }
    catalogAvailabilityCall = 0;
    harness.override('publication.checkPublicAvailability', (input) => {
      const rec = input as Record<string, unknown>;
      catalogAvailabilityCall += 1;
      if (catalogAvailabilityCall === 1) {
        return {
          ok: true,
          value: { publiclyAvailable: true, wikiId: rec.wikiId, publicationRevision: 1 },
        };
      }
      return { ok: false, refusal: 'not_published', field: 'wikiId', subject: rec.wikiId };
    });
    const catalogDeleted = await adapter.fetchPublishedCatalogPage({
      ctx,
      targetWikiId: WIKI_B,
      query: { text: 'x' },
      limit: 5,
    });
    assert.equal(catalogDeleted.ok, false);
    if (!catalogDeleted.ok) assert.equal(catalogDeleted.refusal, 'not_published');

    // Baseline deletion race also discards the baseline with not_published.
    let baselineAvailabilityCall = 0;
    harness.override('publication.checkPublicAvailability', (input) => {
      const rec = input as Record<string, unknown>;
      baselineAvailabilityCall += 1;
      if (baselineAvailabilityCall === 1) {
        return {
          ok: true,
          value: { publiclyAvailable: true, wikiId: rec.wikiId, publicationRevision: 1 },
        };
      }
      return { ok: false, refusal: 'not_published', field: 'wikiId', subject: rec.wikiId };
    });
    const baselineRace = await adapter.resetPublishedBaseline!({ ctx, targetWikiId: WIKI_B });
    assert.equal(baselineRace.ok, false);
    if (!baselineRace.ok) assert.equal(baselineRace.refusal, 'not_published');
  } finally {
    await server.close();
  }
});

test('peer auth is fail-closed at startup and unless explicitly opted in', async () => {
  const harness = createServiceHarness();
  const expectStartup = (fn: () => unknown, field: string): void => {
    assert.throws(fn, (err: unknown) => {
      assert.equal(err instanceof ServiceApiStartupError, true);
      if (!(err instanceof ServiceApiStartupError)) return false;
      assert.equal(err.refusal, 'validation_error');
      assert.equal(err.field, field);
      return true;
    });
  };
  expectStartup(() => harness.createApi({ peerAuthHeader: HTTP_PEER_AUTH_HEADER }), 'peerAuthToken');
  expectStartup(() => harness.createApi({ peerAuthScheme: 'Bearer' }), 'peerAuthToken');
  expectStartup(() => harness.createApi({ peerAuthToken: '' }), 'peerAuthToken');
  expectStartup(() => harness.createApi({ peerAuthToken: 'bad\ntoken' }), 'peerAuthToken');
  expectStartup(() => harness.createApi({ peerAuthToken: 't', peerAuthHeader: 'bad header' }), 'peerAuthHeader');
  expectStartup(() => harness.createApi({ peerAuthToken: 't', peerAuthScheme: 'bad\nscheme' }), 'peerAuthScheme');
  expectStartup(
    () => harness.createApi({ allowUnauthenticatedPeer: 'yes' as unknown as boolean }),
    'allowUnauthenticatedPeer',
  );

  // Node server options also validate fail-closed.
  const bareApi = harness.createApi();
  expectStartup(
    () => createServiceHttpServer(bareApi, { peerAuthHeader: 'authorization' }),
    'peerAuthToken',
  );
  expectStartup(
    () => createServiceHttpServer(bareApi, { peerAuthScheme: 'Bearer' }),
    'peerAuthToken',
  );
  expectStartup(
    () => createServiceHttpServer(bareApi, { allowUnauthenticatedPeer: 'yes' as unknown as boolean }),
    'allowUnauthenticatedPeer',
  );

  const gatePath = `/v1/peer/published/${WIKI_B}/gate`;
  const gateBody = { targetWikiId: WIKI_B, path: 'searchability' };

  // No token configured and no opt-in: all peer routes refuse unauthenticated.
  const closedServer = await startPeerServer(harness);
  try {
    const callsBefore = harness.callsFor('publication', 'checkPublicPublicationGate').length;
    const refused = await postPeer(closedServer.port, gatePath, gateBody, {
      'content-type': 'application/json',
      [PEER_CONTRACT_VERSION_HEADER]: String(PEER_CONTRACT_VERSION),
    });
    assert.equal(refused.status, 401);
    assert.equal(refused.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    assert.deepEqual(refused.json, {
      ok: false,
      refusal: 'unauthenticated',
      subject: 'peer.auth',
    });
    assert.equal(harness.callsFor('publication', 'checkPublicPublicationGate').length, callsBefore);
  } finally {
    await closedServer.close();
  }

  // Explicit server-option opt-in permits unauthenticated peer requests.
  const optedInServer = await startPeerServer(harness, {}, { allowUnauthenticatedPeer: true });
  try {
    const ok = await postPeer(optedInServer.port, gatePath, gateBody, {
      'content-type': 'application/json',
      [PEER_CONTRACT_VERSION_HEADER]: String(PEER_CONTRACT_VERSION),
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
  } finally {
    await optedInServer.close();
  }

  // Explicit createServiceApi opt-in also works.
  const apiOptIn = await startPeerServer(harness, { allowUnauthenticatedPeer: true });
  try {
    const ok = await postPeer(apiOptIn.port, gatePath, gateBody, {
      'content-type': 'application/json',
      [PEER_CONTRACT_VERSION_HEADER]: String(PEER_CONTRACT_VERSION),
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
  } finally {
    await apiOptIn.close();
  }
});

test('peer protocol errors, query/path rejection, duplicate headers and early auth', async () => {
  const harness = createServiceHarness();
  const server = await startPeerServer(harness, { peerAuthToken: PEER_AUTH_TOKEN });
  try {
    const max = server.api.limits.bodyBytesMax();
    const validBody = JSON.stringify({ targetWikiId: WIKI_B, path: 'searchability' });
    const gatePath = `/v1/peer/published/${WIKI_B}/gate`;

    const unknownRoute = await postPeer(
      server.port,
      `/v1/peer/published/${WIKI_B}/unknown`,
      validBody,
    );
    assert.equal(unknownRoute.status, 404);
    assert.equal(unknownRoute.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    assert.equal(unknownRoute.json.ok, false);
    assert.equal(unknownRoute.json.refusal, 'route_not_found');
    assert.equal(unknownRoute.json.field, 'route');

    const method = await httpCall(server.port, {
      method: 'GET',
      path: gatePath,
      headers: peerHeaders(),
    });
    assert.equal(method.status, 405);
    assert.equal(method.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    const methodEnv = jsonBody(method.text);
    assert.equal(methodEnv.refusal, 'method_not_allowed');
    assert.equal(methodEnv.field, 'method');

    for (const headers of [
      peerHeaders({ [PEER_CONTRACT_VERSION_HEADER]: '2' }),
      withoutHeader(peerHeaders(), PEER_CONTRACT_VERSION_HEADER),
    ]) {
      const version = await postPeer(server.port, gatePath, validBody, headers);
      assert.equal(version.status, 400);
      assert.equal(version.json.refusal, 'validation_error');
      assert.equal(version.json.field, PEER_CONTRACT_VERSION_HEADER);
    }

    const contentType = await postPeer(
      server.port,
      gatePath,
      validBody,
      peerHeaders({ 'content-type': 'text/plain' }),
    );
    assert.equal(contentType.status, 400);
    assert.equal(contentType.json.field, 'content-type');

    // Query strings are rejected on peer paths.
    const query = await postPeer(server.port, `${gatePath}?target=1`, validBody);
    assert.equal(query.status, 400);
    assert.equal(query.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    assert.equal(query.json.refusal, 'validation_error');
    assert.equal(query.json.field, 'query');

    // Malformed percent escapes and encoded dot/slash segments are rejected.
    for (const badPath of [
      '/v1/peer/published/%ZZ/gate',
      '/v1/peer/published/%2e%2e/gate',
      '/v1/peer/published/wiki%2Fbad/gate',
    ]) {
      const bad = await postPeer(server.port, badPath, validBody);
      assert.equal(bad.status, 400);
      assert.equal(bad.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
      assert.equal(bad.json.refusal, 'validation_error');
      assert.equal(bad.json.field, 'targetWikiId');
    }

    const malformed = await postPeer(server.port, gatePath, '{bad');
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json.field, 'body');

    const nonObject = await postPeer(server.port, gatePath, '[]');
    assert.equal(nonObject.status, 400);
    assert.equal(nonObject.json.field, 'body');

    const deepBody = `${'{"a":'.repeat(70)}1${'}'.repeat(70)}`;
    const deep = await postPeer(server.port, gatePath, deepBody);
    assert.equal(deep.status, 400);
    assert.equal(deep.json.refusal, 'validation_error');
    assert.equal(deep.json.field, 'body');

    const oversizeBody = `{"x":"${'a'.repeat(max + 10)}"}`;
    const oversize = await postPeer(server.port, gatePath, oversizeBody);
    assert.equal(oversize.status, 413);
    assert.equal(oversize.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    assert.equal(oversize.json.refusal, 'payload_too_large');
    assert.equal(oversize.json.field, 'body');

    // Duplicate version/auth headers are rejected (raw HTTP preserves duplicates).
    const versionDuplicate = await rawRequest(
      server.port,
      `POST ${gatePath} HTTP/1.1\r\n` +
        `Host: ${HOST}:${server.port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(validBody)}\r\n` +
        `${PEER_CONTRACT_VERSION_HEADER}: 1\r\n` +
        `${PEER_CONTRACT_VERSION_HEADER}: 1\r\n` +
        `Authorization: Bearer ${PEER_AUTH_TOKEN}\r\n` +
        `Connection: close\r\n\r\n${validBody}`,
    );
    const versionDuplicateParsed = parseRawHttp(versionDuplicate.text);
    assert.equal(versionDuplicateParsed.status, 400);
    assert.equal(versionDuplicateParsed.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    assert.equal(jsonBody(versionDuplicateParsed.body).refusal, 'validation_error');
    assert.equal(jsonBody(versionDuplicateParsed.body).field, PEER_CONTRACT_VERSION_HEADER);

    const authDuplicate = await rawRequest(
      server.port,
      `POST ${gatePath} HTTP/1.1\r\n` +
        `Host: ${HOST}:${server.port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(validBody)}\r\n` +
        `${PEER_CONTRACT_VERSION_HEADER}: 1\r\n` +
        `Authorization: Bearer ${PEER_AUTH_TOKEN}\r\n` +
        `Authorization: Bearer ${PEER_AUTH_TOKEN}\r\n` +
        `Connection: close\r\n\r\n${validBody}`,
    );
    const authDuplicateParsed = parseRawHttp(authDuplicate.text);
    assert.equal(authDuplicateParsed.status, 401);
    assert.equal(authDuplicateParsed.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    assert.deepEqual(jsonBody(authDuplicateParsed.body), {
      ok: false,
      refusal: 'unauthenticated',
      subject: 'peer.auth',
    });

    const callsBeforeAuth = harness.callsFor('publication', 'checkPublicPublicationGate').length;
    for (const headers of [
      withoutHeader(peerHeaders(), 'authorization'),
      peerHeaders({ authorization: 'Bearer wrong-peer-secret-token' }),
    ]) {
      const auth = await postPeer(server.port, gatePath, validBody, headers);
      assert.equal(auth.status, 401);
      assert.deepEqual(auth.json, {
        ok: false,
        refusal: 'unauthenticated',
        subject: 'peer.auth',
      });
    }
    assert.equal(harness.callsFor('publication', 'checkPublicPublicationGate').length, callsBeforeAuth);

    // Missing auth is rejected from headers before waiting for the body.
    const earlyAuth = await rawRequest(
      server.port,
      `POST ${gatePath} HTTP/1.1\r\n` +
        `Host: ${HOST}:${server.port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: 1000\r\n` +
        `${PEER_CONTRACT_VERSION_HEADER}: 1\r\n` +
        `Connection: close\r\n\r\n`,
      { timeoutMs: 2000 },
    );
    const earlyParsed = parseRawHttp(earlyAuth.text);
    assert.equal(earlyParsed.status, 401);
    assert.equal(earlyParsed.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    assert.deepEqual(jsonBody(earlyParsed.body), {
      ok: false,
      refusal: 'unauthenticated',
      subject: 'peer.auth',
    });
    assert.ok(earlyAuth.elapsedMs < 1000, `early auth waited ${earlyAuth.elapsedMs}ms`);

    const logs = JSON.stringify(harness.logSink.records);
    assert.equal(logs.includes(PEER_AUTH_TOKEN), false);
    assert.equal(logs.includes('wrong-peer-secret-token'), false);
    assert.equal(oversize.text.includes(PEER_AUTH_TOKEN), false);
  } finally {
    await server.close();
  }
});

test('peer rate limiting and body-read timeout return canonical peer envelopes', async () => {
  const rateHarness = createServiceHarness();
  const rateServer = await startPeerServer(rateHarness, {
    peerAuthToken: PEER_AUTH_TOKEN,
    rateLimitPolicy: { requestsPerMinute: 1 },
  });
  try {
    const gatePath = `/v1/peer/published/${WIKI_B}/gate`;
    const body = { targetWikiId: WIKI_B, path: 'searchability' };
    const first = await postPeer(rateServer.port, gatePath, body);
    assert.equal(first.status, 200);
    const second = await postPeer(rateServer.port, gatePath, body);
    assert.equal(second.status, 429);
    assert.equal(second.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    assert.deepEqual(second.json, { ok: false, refusal: 'rate_limited' });
  } finally {
    await rateServer.close();
  }

  const timeoutHarness = createServiceHarness();
  const timeoutServer = await startPeerServer(timeoutHarness, {
    peerAuthToken: PEER_AUTH_TOKEN,
    limits: { overrides: { requestTimeoutSeconds: 0.05 } },
  });
  try {
    const gatePath = `/v1/peer/published/${WIKI_B}/gate`;
    const response = await rawRequest(
      timeoutServer.port,
      `POST ${gatePath} HTTP/1.1\r\n` +
        `Host: ${HOST}:${timeoutServer.port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: 100\r\n` +
        `${PEER_CONTRACT_VERSION_HEADER}: 1\r\n` +
        `Authorization: Bearer ${PEER_AUTH_TOKEN}\r\n` +
        `Connection: close\r\n\r\n{"targetWikiId":`,
      { timeoutMs: 2500 },
    );
    const parsed = parseRawHttp(response.text);
    assert.equal(parsed.status, 503);
    assert.equal(parsed.headers[PEER_CONTRACT_VERSION_HEADER], String(PEER_CONTRACT_VERSION));
    assert.deepEqual(jsonBody(parsed.body), {
      ok: false,
      refusal: 'upstream_unavailable',
      field: 'body',
    });
  } finally {
    await timeoutServer.close();
  }
});

test('direct peer handler enforces closed target-only bodies, limits and baseline negatives', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi({ peerAuthToken: PEER_AUTH_TOKEN });
  await (api as unknown as Promise<ServiceApi>);
  const route = (operation: string, target = WIKI_B): string =>
    `/v1/peer/published/${encodeURIComponent(target)}/${operation}`;

  const call = (input: {
    readonly operation: string;
    readonly target?: string;
    readonly body: unknown;
    readonly headers?: Record<string, string | string[]>;
    readonly method?: string;
  }) =>
    api.peerTransport.handle({
      method: input.method ?? 'POST',
      pathname: route(input.operation, input.target),
      headers: {
        'content-type': 'application/json',
        [PEER_CONTRACT_VERSION_HEADER]: String(PEER_CONTRACT_VERSION),
        authorization: `Bearer ${PEER_AUTH_TOKEN}`,
        ...(input.headers ?? {}),
      },
      bytes: new TextEncoder().encode(JSON.stringify(input.body)),
    });

  const minimalBodies: Record<string, Record<string, unknown>> = {
    'catalog-page': { targetWikiId: WIKI_B, query: {}, limit: 5 },
    changes: { targetWikiId: WIKI_B, limit: 5 },
    gate: { targetWikiId: WIKI_B, path: 'searchability' },
    authority: {
      targetWikiId: WIKI_B,
      targetTenantId: TENANT_B,
      targetReference: 'reference-0001',
      capabilityToken: CAPABILITY_TOKEN,
      bindingScope: 'interlink.reference',
    },
    availability: { targetWikiId: WIKI_B, targetTenantId: TENANT_B },
    'baseline-reset': { targetWikiId: WIKI_B },
  };
  for (const [operation, body] of Object.entries(minimalBodies)) {
    const result = await call({
      operation,
      body: { ...body, extraUnknownKey: 1 },
    });
    assert.equal(result.envelope.ok, false, `${operation} must reject extra key`);
    if (!result.envelope.ok) {
      assert.equal(result.envelope.refusal, 'validation_error');
      assert.equal(result.envelope.field, 'extraUnknownKey');
    }
  }

  // Unknown query/body fields still reject with exact field.
  const localWiki = await call({
    operation: 'gate',
    body: { targetWikiId: WIKI_B, path: 'searchability', localWikiId: WIKI_A },
  });
  assert.equal(localWiki.envelope.ok, false);
  if (!localWiki.envelope.ok) {
    assert.equal(localWiki.envelope.refusal, 'validation_error');
    assert.equal(localWiki.envelope.field, 'localWikiId');
  }

  // Catalog query is closed/non-embedding and limit/cursor are bounded.
  for (const limit of [0, 101, 1.5, '5']) {
    const badLimit = await call({
      operation: 'catalog-page',
      body: { targetWikiId: WIKI_B, query: { text: 'x' }, limit },
    });
    assert.equal(badLimit.envelope.ok, false);
    if (!badLimit.envelope.ok) {
      assert.equal(badLimit.envelope.refusal, 'validation_error');
      assert.equal(badLimit.envelope.field, 'limit');
    }
  }
  const embedding = await call({
    operation: 'catalog-page',
    body: { targetWikiId: WIKI_B, query: { text: 'x', embedding: [0.1] }, limit: 5 },
  });
  assert.equal(embedding.envelope.ok, false);
  if (!embedding.envelope.ok) {
    assert.equal(embedding.envelope.field, 'query.embedding');
  }
  const emptyCursor = await call({
    operation: 'catalog-page',
    body: { targetWikiId: WIKI_B, query: {}, limit: 5, cursor: '' },
  });
  assert.equal(emptyCursor.envelope.ok, false);
  if (!emptyCursor.envelope.ok) assert.equal(emptyCursor.envelope.field, 'cursor');
  for (const limit of [0, 101]) {
    const badChangesLimit = await call({
      operation: 'changes',
      body: { targetWikiId: WIKI_B, limit },
    });
    assert.equal(badChangesLimit.envelope.ok, false);
    if (!badChangesLimit.envelope.ok) {
      assert.equal(badChangesLimit.envelope.field, 'limit');
    }
  }

  const mismatch = await call({
    operation: 'gate',
    body: { targetWikiId: WIKI_A, path: 'searchability' },
  });
  assert.equal(mismatch.envelope.ok, false);
  if (!mismatch.envelope.ok) {
    assert.equal(mismatch.envelope.field, 'targetWikiId');
  }
  const discoveryPath = await call({
    operation: 'gate',
    body: { targetWikiId: WIKI_B, path: 'discoverability' },
  });
  assert.equal(discoveryPath.envelope.ok, false);
  if (!discoveryPath.envelope.ok) assert.equal(discoveryPath.envelope.field, 'path');

  // Baseline-reset is target-only: reject all old target fields fail-closed.
  for (const [field, value] of [
    ['targetAccess', { mode: 'capability', capabilityToken: CAPABILITY_TOKEN }],
    ['targetAccess', {}],
    ['targetTenantId', TENANT_B],
    ['bindingScope', 'interlink.live_pull'],
    ['targetReference', 'reference-0001'],
  ] as const) {
    const negative = await call({
      operation: 'baseline-reset',
      body: { targetWikiId: WIKI_B, [field]: value },
    });
    assert.equal(negative.envelope.ok, false, `baseline ${field} must reject`);
    if (!negative.envelope.ok) {
      assert.equal(negative.envelope.refusal, 'validation_error');
      assert.equal(negative.envelope.field, field);
    }
  }
  const baseline = await call({
    operation: 'baseline-reset',
    body: { targetWikiId: WIKI_B },
  });
  assert.equal(baseline.envelope.ok, true);
  if (baseline.envelope.ok) {
    assert.deepEqual(baseline.envelope.value, {
      targetWikiId: WIKI_B,
      headCursor: null,
      sequence: 0,
    });
  }

  // Capability token bounds/shape on authority and changes.
  const badAuthorityToken = await call({
    operation: 'authority',
    body: {
      targetWikiId: WIKI_B,
      targetTenantId: TENANT_B,
      targetReference: 'reference-0001',
      capabilityToken: 'bad token',
      bindingScope: 'interlink.reference',
    },
  });
  assert.equal(badAuthorityToken.envelope.ok, false);
  if (!badAuthorityToken.envelope.ok) {
    assert.equal(badAuthorityToken.envelope.refusal, 'capability_invalid');
    assert.equal(badAuthorityToken.envelope.field, 'capabilityToken');
  }
  const badChangesToken = await call({
    operation: 'changes',
    body: {
      targetWikiId: WIKI_B,
      limit: 5,
      targetAccess: { mode: 'capability', capabilityToken: 'bad\ttoken' },
      targetTenantId: TENANT_B,
      targetReference: 'reference-0001',
      bindingScope: 'interlink.live_pull',
    },
  });
  assert.equal(badChangesToken.envelope.ok, false);
  if (!badChangesToken.envelope.ok) {
    assert.equal(badChangesToken.envelope.refusal, 'capability_invalid');
  }

  // Duplicate direct header values are rejected.
  const duplicateVersion = await api.peerTransport.handle({
    method: 'POST',
    pathname: route('gate'),
    headers: {
      'content-type': 'application/json',
      [PEER_CONTRACT_VERSION_HEADER]: ['1', '1'],
      authorization: `Bearer ${PEER_AUTH_TOKEN}`,
    },
    bytes: new TextEncoder().encode(
      JSON.stringify({ targetWikiId: WIKI_B, path: 'searchability' }),
    ),
  });
  assert.equal(duplicateVersion.envelope.ok, false);
  if (!duplicateVersion.envelope.ok) {
    assert.equal(duplicateVersion.envelope.refusal, 'validation_error');
    assert.equal(duplicateVersion.envelope.field, PEER_CONTRACT_VERSION_HEADER);
  }
  const duplicateAuth = await api.peerTransport.handle({
    method: 'POST',
    pathname: route('gate'),
    headers: {
      'content-type': 'application/json',
      [PEER_CONTRACT_VERSION_HEADER]: '1',
      authorization: [`Bearer ${PEER_AUTH_TOKEN}`, `Bearer ${PEER_AUTH_TOKEN}`],
    },
    bytes: new TextEncoder().encode(
      JSON.stringify({ targetWikiId: WIKI_B, path: 'searchability' }),
    ),
  });
  assert.equal(duplicateAuth.envelope.ok, false);
  if (!duplicateAuth.envelope.ok) {
    assert.equal(duplicateAuth.envelope.refusal, 'unauthenticated');
    assert.equal(duplicateAuth.envelope.subject, 'peer.auth');
  }

  const logs = JSON.stringify(harness.logSink.records);
  assert.equal(logs.includes(PEER_AUTH_TOKEN), false);
  assert.equal(logs.includes(CAPABILITY_TOKEN), false);
});

test('catalog malformed dependency items fail redacted internal_error', async () => {
  const harness = createServiceHarness();
  harness.override('catalog.queryCatalogPublic', (input) => {
    const rec = input as Record<string, unknown>;
    return {
      ok: true,
      value: {
        wikiId: rec.wikiId,
        tier: 'public',
        items: [
          {
            kind: 'invalid-kind',
            itemId: 'doc-1',
            revision: 'r1',
            watermark: 'wm-1',
            payload: { text: 'x' },
          },
        ],
        total: 1,
      },
    };
  });
  const server = await startPeerServer(harness, { peerAuthToken: PEER_AUTH_TOKEN });
  try {
    const adapter = makePeerAdapter(server.baseUrl);
    const page = await adapter.fetchPublishedCatalogPage({
      ctx: httpCtx('req-peer-bad-item', 'corr-peer-bad-item'),
      targetWikiId: WIKI_B,
      query: { text: 'x' },
      limit: 5,
    });
    assert.equal(page.ok, false);
    if (!page.ok) assert.equal(page.refusal, 'internal_error');
  } finally {
    await server.close();
  }
});

test('real publication service integration serves public gate/availability/feed/baseline with fences', async () => {
  const publicationFixture = createPublicationFixture();
  await publishWiki(publicationFixture, 'wiki-real-peer', { tenantId: 'tenant-real' });
  const harness = createServiceHarness();
  const limits = new LimitsAdapter();
  const handler = new PeerTransportHandler({
    identity: harness.identity,
    publication: publicationFixture.publication,
    catalog: harness.catalog,
    limits,
    log: new RedactedLogEmitter(harness.logSink, limits),
    refusalMapper: new RefusalMapper(),
    ids: createServiceIdGenerator(),
    peerAuth: { token: PEER_AUTH_TOKEN },
  });
  const post = async (operation: string, body: Record<string, unknown>) =>
    handler.handle({
      method: 'POST',
      pathname: `/v1/peer/published/wiki-real-peer/${operation}`,
      headers: {
        'content-type': 'application/json',
        [PEER_CONTRACT_VERSION_HEADER]: String(PEER_CONTRACT_VERSION),
        authorization: `Bearer ${PEER_AUTH_TOKEN}`,
      },
      bytes: new TextEncoder().encode(JSON.stringify(body)),
    });

  const gate = await post('gate', { targetWikiId: 'wiki-real-peer', path: 'searchability' });
  assert.equal(gate.envelope.ok, true);
  if (gate.envelope.ok) {
    const value = gate.envelope.value as Record<string, unknown>;
    assert.equal(value.allowed, true);
    assert.equal(value.wikiId, 'wiki-real-peer');
    assert.equal(value.path, 'searchability');
  }

  const availability = await post('availability', {
    targetWikiId: 'wiki-real-peer',
    targetTenantId: 'tenant-real',
  });
  assert.equal(availability.envelope.ok, true);
  if (availability.envelope.ok) {
    const value = availability.envelope.value as Record<string, unknown>;
    assert.equal(value.targetWikiId, 'wiki-real-peer');
    assert.equal(value.targetTenantId, 'tenant-real');
    assert.equal(value.publiclyAvailable, true);
    assert.equal(value.tombstoned, false);
  }

  const changes = await post('changes', { targetWikiId: 'wiki-real-peer', limit: 5 });
  assert.equal(changes.envelope.ok, true);
  if (changes.envelope.ok) {
    const value = changes.envelope.value as Record<string, unknown>;
    assert.equal(value.targetWikiId, 'wiki-real-peer');
    assert.equal(Array.isArray(value.events), true);
    assert.equal(value.hasMore, false);
  }

  const baseline = await post('baseline-reset', { targetWikiId: 'wiki-real-peer' });
  assert.equal(baseline.envelope.ok, true);
  if (baseline.envelope.ok) {
    assert.deepEqual(baseline.envelope.value, {
      targetWikiId: 'wiki-real-peer',
      headCursor: null,
      sequence: 0,
    });
  }

  // Real publication authority-free probes collapse unknown wikis identically.
  const unknownGate = await handler.handle({
    method: 'POST',
    pathname: '/v1/peer/published/wiki-unknown-real/gate',
    headers: {
      'content-type': 'application/json',
      [PEER_CONTRACT_VERSION_HEADER]: String(PEER_CONTRACT_VERSION),
      authorization: `Bearer ${PEER_AUTH_TOKEN}`,
    },
    bytes: new TextEncoder().encode(
      JSON.stringify({ targetWikiId: 'wiki-unknown-real', path: 'searchability' }),
    ),
  });
  assert.deepEqual(unknownGate.envelope, { ok: false, refusal: 'not_published' });
});

test('authority route rejects overprivileged or malformed returned authority as internal_error', async () => {
  const harness = createServiceHarness();
  const api = harness.createApi({ peerAuthToken: PEER_AUTH_TOKEN });
  await (api as unknown as Promise<ServiceApi>);
  const validAuthority = {
    authorityRef: 'cross-tenant-binding:binding-1',
    principalId: 'cross-tenant:binding-1',
    tenantId: TENANT_B,
    wikiId: WIKI_B,
    role: 'viewer',
    encryptionLevel: 'public',
    authMethod: 'local_password',
    capabilityGrantId: 'binding-1',
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
  } as const;
  const variants: Array<Record<string, unknown>> = [
    { ...validAuthority, role: 'owner' },
    { ...validAuthority, role: 'editor' },
    { ...validAuthority, authorityRef: '/etc/passwd' },
    { ...validAuthority, principalId: 'bad principal' },
    { ...validAuthority, capabilityGrantId: '/secret' },
    { ...validAuthority, issuedAt: 'not-a-date' },
    { ...validAuthority, expiresAt: '2025-01-01T00:00:00.000Z' },
    { ...validAuthority, tenantId: TENANT_A },
    { ...validAuthority, wikiId: WIKI_A },
    { ...validAuthority, extraField: 'nope' },
    { ...validAuthority, role: undefined },
  ];
  for (const variant of variants) {
    harness.override('identity.resolveCrossTenantTargetAuthority', () => ({
      ok: true,
      value: variant,
    }));
    const result = await api.peerTransport.handle({
      method: 'POST',
      pathname: `/v1/peer/published/${WIKI_B}/authority`,
      headers: {
        'content-type': 'application/json',
        [PEER_CONTRACT_VERSION_HEADER]: String(PEER_CONTRACT_VERSION),
        authorization: `Bearer ${PEER_AUTH_TOKEN}`,
      },
      bytes: new TextEncoder().encode(
        JSON.stringify({
          targetWikiId: WIKI_B,
          targetTenantId: TENANT_B,
          targetReference: 'reference-0001',
          capabilityToken: CAPABILITY_TOKEN,
          bindingScope: 'interlink.reference',
        }),
      ),
    });
    assert.equal(result.envelope.ok, false);
    if (!result.envelope.ok) {
      assert.equal(result.envelope.refusal, 'internal_error');
      assert.equal(result.envelope.field, undefined);
      assert.equal(result.envelope.subject, undefined);
    }
  }
  const logs = JSON.stringify(harness.logSink.records);
  assert.equal(logs.includes(CAPABILITY_TOKEN), false);
  assert.equal(logs.includes('/etc/passwd'), false);

  // Authoritative client-encrypted levels are accepted and exposed unchanged;
  // interlink/publication gates remain responsible for encryption_lift_required.
  for (const encryptionLevel of ['client_escrow_wrapped', 'client_no_escrow'] as const) {
    harness.override('identity.resolveCrossTenantTargetAuthority', () => ({
      ok: true,
      value: { ...validAuthority, encryptionLevel },
    }));
    const result = await api.peerTransport.handle({
      method: 'POST',
      pathname: `/v1/peer/published/${WIKI_B}/authority`,
      headers: {
        'content-type': 'application/json',
        [PEER_CONTRACT_VERSION_HEADER]: String(PEER_CONTRACT_VERSION),
        authorization: `Bearer ${PEER_AUTH_TOKEN}`,
      },
      bytes: new TextEncoder().encode(
        JSON.stringify({
          targetWikiId: WIKI_B,
          targetTenantId: TENANT_B,
          targetReference: 'reference-0001',
          capabilityToken: CAPABILITY_TOKEN,
          bindingScope: 'interlink.reference',
        }),
      ),
    });
    assert.equal(result.envelope.ok, true);
    if (result.envelope.ok) {
      const authority = result.envelope.value as Record<string, unknown>;
      assert.equal(authority.encryptionLevel, encryptionLevel);
      assert.equal(authority.role, 'viewer');
      assert.equal(authority.wikiId, WIKI_B);
      assert.equal(authority.tenantId, TENANT_B);
    }
  }
});
