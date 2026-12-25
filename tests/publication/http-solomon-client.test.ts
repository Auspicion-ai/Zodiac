import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import {
  createHttpSolomonClient,
  HttpSolomonClient,
  InMemorySolomonClient,
} from '../../src/publication/discovery/solomon-client.ts';
import {
  createHttpSolomonClient as createHttpSolomonClientFromIndex,
  HttpSolomonClient as HttpSolomonClientFromIndex,
  SOLOMON_HTTP_KIND,
} from '../../src/publication/index.ts';
import type {
  HttpSolomonClientOptions,
  SolomonAdvertiseInput,
  SolomonClient,
  SolomonWithdrawInput,
} from '../../src/publication/index.ts';
import {
  assertProductionComposition,
  createPublicationComposition,
} from '../../src/publication/composition.ts';
import { InMemoryPublicationStore } from '../../src/publication/store/in-memory-publication-store.ts';
import { PostgresPublicationStore } from '../../src/publication/store/postgres-publication-store.ts';
import type { Pool as PgPool } from 'pg';
import type { PublicationLogEntry } from '../../src/publication/logging/redacted-events.ts';
import type {
  BackupRepositoryPort,
  CatalogPort,
  GnosisExportPort,
  IdentityPort,
  KeyCustodyPort,
} from '../../src/publication/ports/publication-port.ts';
import {
  FixtureBackup,
  FixtureCatalog,
  FixtureFaults,
  FixtureGnosis,
  FixtureIdentity,
  FixtureKeyCustody,
  FixtureRateLimiter,
  FixtureTimeout,
  TestClock,
  TestIds,
  makeAuthority,
  makeContext,
} from './fixtures.ts';

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface HttpStub {
  readonly url: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

async function startStub(
  handler: (
    request: RecordedRequest,
    response: ServerResponse,
  ) => void | Promise<void>,
): Promise<HttpStub> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('error', () => {});
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
    });
    req.on('end', () => {
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      Promise.resolve()
        .then(() => handler(recorded, res))
        .catch(() => {
          try {
            res.statusCode = 500;
            res.end();
          } catch {
            // Stub response already closed.
          }
        });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('loopback stub failed to bind');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const validCtx = makeContext({
  requestId: 'req-solomon-01',
  correlationId: 'corr-solomon-01',
  surface: 'internal',
});

function validAdvertise(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ctx: validCtx,
    wikiId: 'wiki-http',
    publicationRevision: 1,
    advertiseVectors: false,
    ...overrides,
  };
}

function validWithdraw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ctx: validCtx,
    wikiId: 'wiki-http',
    ...overrides,
  };
}

test('HttpSolomonClient validates configuration and is accepted by production composition guard', () => {
  const invalidBaseUrls = [
    'not a url',
    'file:///tmp/solomon',
    'ftp://127.0.0.1:1234',
    'http://user:supersecret@127.0.0.1:1234',
    'http://127.0.0.1:1234?x=1',
    'http://127.0.0.1:1234#frag',
    'http://127.0.0.1:1234?',
    'http://127.0.0.1:1234#',
    'http://127.0.0.1:1234/?#frag',
    ' http://127.0.0.1:1234',
    'http://127.0.0.1:1234 ',
    'http://127.0.0.1:1234\n',
    'http://127.0.0.1:1234\t',
    'http://127.0.0.1:1234/\u0001',
    'http://127.0.0.1:1234/\u007f',
    'http://127.0.0.1:1234/\u0085',
    'http://127.0.0.1:1234//',
    'http://127.0.0.1:1234/base//',
    'http://127.0.0.1:1234//base',
    'http://127.0.0.1:1234/%2e%2e/secret',
    'http://127.0.0.1:1234/a%2fb',
    'http://127.0.0.1:1234\\base',
  ];
  for (const baseUrl of invalidBaseUrls) {
    assert.throws(
      () => new HttpSolomonClient({ baseUrl }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes('supersecret'), false);
        return true;
      },
    );
  }
  const invalidPaths = [
    '',
    'relative',
    '/a?x=1',
    '/a#frag',
    '/../x',
    '/./x',
    '//evil',
    '/a//b',
    '/a\nb',
    '/a/\u0000',
    '/a/\u0001',
    '/a/\u000b',
    '/a/\u007f',
    '/a/\u0085',
    '/a/%2e%2e/b',
    '/a/%2E./b',
    '/a/.%2e/b',
    '/a/%2e/b',
    '/a/%2f/b',
    '/a/%00/b',
    '/a/%zz',
    '/a/\u00e9',
  ];
  for (const advertisePath of invalidPaths) {
    assert.throws(
      () => new HttpSolomonClient({ baseUrl: 'http://127.0.0.1:1', advertisePath }),
    );
  }
  assert.throws(() =>
    new HttpSolomonClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 0 }),
  );
  assert.throws(() =>
    new HttpSolomonClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 30_001 }),
  );
  assert.throws(() =>
    new HttpSolomonClient({ baseUrl: 'http://127.0.0.1:1', maxResponseBytes: 0 }),
  );
  assert.throws(() =>
    new HttpSolomonClient({ baseUrl: 'http://127.0.0.1:1', maxResponseBytes: 65_537 }),
  );
  for (const authToken of [
    'token\nwith-newline',
    'token with-space',
    'token\twith-tab',
    'token\u0000nul',
    'token\u0001c0',
    'token\u007fdel',
    'token\u0085c1',
    'tökén',
    'token;evil',
    'token,evil',
    'token"evil',
    'token\\evil',
    'x'.repeat(4097),
  ]) {
    assert.throws(
      () =>
        new HttpSolomonClient({
          baseUrl: 'http://127.0.0.1:1',
          authToken,
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(authToken), false);
        return true;
      },
    );
  }
  const reservedHeaderNames = [
    'content-type',
    'Content-Type',
    'ACCEPT',
    'host',
    'Host',
    'content-length',
    'transfer-encoding',
    'connection',
    'upgrade',
    'te',
    'TE',
    'trailer',
    'proxy-authorization',
    'Proxy-Authorization',
    'proxy-authenticate',
    'keep-alive',
    'expect',
    'forwarded',
    'via',
    'origin',
    'referer',
    'cookie',
    'set-cookie',
    'www-authenticate',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'user-agent',
  ];
  for (const authHeaderName of reservedHeaderNames) {
    assert.throws(
      () =>
        new HttpSolomonClient({
          baseUrl: 'http://127.0.0.1:1',
          authToken: 'token',
          authHeaderName,
        }),
      new Error('Solomon authHeaderName must be a non-reserved HTTP header name'),
    );
  }
  assert.throws(() =>
    new HttpSolomonClient({
      baseUrl: 'http://127.0.0.1:1',
      authToken: 'token',
      authHeaderName: 'bad header',
    }),
  );
  assert.throws(() =>
    new HttpSolomonClient({
      baseUrl: 'http://127.0.0.1:1',
      authToken: 'token',
      authScheme: 'bad scheme',
    }),
  );
  for (const fetchImpl of [{}, null, 'fetch', 42]) {
    assert.throws(
      () =>
        new HttpSolomonClient({
          baseUrl: 'http://127.0.0.1:1',
          fetchImpl: fetchImpl as never,
        }),
      /callable fetch/,
    );
  }

  assert.doesNotThrow(
    () =>
      new HttpSolomonClient({
        baseUrl: 'http://127.0.0.1:1',
        authToken: 'abc.DEF-_~+/==',
        authHeaderName: 'X-Solomon-Token',
        authScheme: 'Token',
        fetchImpl: () => Promise.resolve(new Response(null, { status: 204 })),
      }),
  );
  assert.doesNotThrow(
    () =>
      new HttpSolomonClient({
        baseUrl: 'http://127.0.0.1:1',
        authToken: 'token',
        authHeaderName: 'authorization',
      }),
  );

  const optionsForType: HttpSolomonClientOptions = { baseUrl: 'http://127.0.0.1:1/' };
  const client = createHttpSolomonClient({
    ...optionsForType,
    timeoutMs: 250,
    maxResponseBytes: 512,
  });
  assert.ok(client instanceof HttpSolomonClient);
  assert.equal(client.kind, 'solomon_http');
  assert.equal(HttpSolomonClientFromIndex, HttpSolomonClient);
  assert.equal(createHttpSolomonClientFromIndex, createHttpSolomonClient);
  assert.equal(SOLOMON_HTTP_KIND, 'solomon_http');
  const clientAsPort: SolomonClient = client;
  const advertiseInputForType = validAdvertise() as unknown as SolomonAdvertiseInput;
  const withdrawInputForType = validWithdraw() as unknown as SolomonWithdrawInput;
  assert.equal(typeof clientAsPort.advertise, 'function');
  assert.equal(advertiseInputForType.wikiId, 'wiki-http');
  assert.equal(withdrawInputForType.wikiId, 'wiki-http');
  assert.equal(new InMemorySolomonClient().kind, 'in_memory_reference');

  const fakePool = {
    connect: async () => {
      throw new Error('not called');
    },
    query: async () => {
      throw new Error('not called');
    },
  } as unknown as PgPool;
  const sealedStore = new PostgresPublicationStore({
    pool: fakePool,
    schema: 'public',
  });
  assert.doesNotThrow(() =>
    assertProductionComposition({
      store: sealedStore,
      solomonClient: client,
    }),
  );
  assert.throws(
    () =>
      assertProductionComposition({
        store: sealedStore,
        solomonClient: new InMemorySolomonClient(),
      }),
    /real SolomonClient/,
  );
  assert.throws(
    () =>
      assertProductionComposition({
        store: sealedStore,
        solomonClient: { kind: 'unknown_solomon_adapter' } as never,
      }),
    /real SolomonClient/,
  );
  assert.throws(
    () =>
      assertProductionComposition({
        store: sealedStore,
        solomonClient: {} as never,
      }),
    /real SolomonClient/,
  );
  assert.throws(
    () =>
      assertProductionComposition({
        store: sealedStore,
        solomonClient: { kind: 'solomon_http' } as never,
      }),
    /real SolomonClient/,
  );
  assert.throws(
    () =>
      assertProductionComposition({
        store: sealedStore,
        solomonClient: {
          kind: 'solomon_http',
          advertise: async () => ({ ok: true, value: undefined }),
          withdraw: async () => ({ ok: true, value: undefined }),
        } as never,
      }),
    /real SolomonClient/,
  );
  assert.throws(
    () =>
      assertProductionComposition({
        store: { kind: 'postgres' } as never,
        solomonClient: client,
      }),
    /sealed PostgresPublicationStore/,
  );
});

test('HttpSolomonClient advertise/withdraw happy paths and idempotent statuses over loopback', async () => {
  let advertiseCount = 0;
  const stub = await startStub((request, res) => {
    if (request.url === '/custom/advertise') {
      advertiseCount += 1;
      if (advertiseCount === 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(204);
        res.end();
      }
      return;
    }
    if (request.url === '/custom/withdraw' || request.url === '/discovery/withdraw') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (request.url === '/discovery/advertise') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('unexpected');
  });
  try {
    const client = createHttpSolomonClient({
      baseUrl: stub.url,
      advertisePath: '/custom/advertise',
      withdrawPath: '/custom/withdraw',
      authToken: 'AUTH-SECRET-HAPPY',
      timeoutMs: 2000,
    });
    const advertiseInput = validAdvertise({
      publicationRevision: 3,
      advertiseVectors: true,
      factSheetRef: 'fact-sheet-wiki-http',
    });
    const first = await client.advertise(advertiseInput as never);
    assert.equal(first.ok, true);
    const second = await client.advertise(advertiseInput as never);
    assert.equal(second.ok, true, 'idempotent 204 advertise succeeds');
    const withdrawInput = validWithdraw();
    assert.equal((await client.withdraw(withdrawInput as never)).ok, true);
    assert.equal((await client.withdraw(withdrawInput as never)).ok, true);

    assert.equal(stub.requests.length, 4);
    for (const request of stub.requests) {
      assert.equal(request.method, 'POST');
      assert.equal(request.headers['content-type'], 'application/json');
      assert.equal(request.headers['accept'], 'application/json');
      assert.equal(request.headers['authorization'], 'Bearer AUTH-SECRET-HAPPY');
    }
    assert.equal(stub.requests[0]?.url, '/custom/advertise');
    assert.deepEqual(JSON.parse(stub.requests[0]?.body ?? ''), {
      wikiId: 'wiki-http',
      publicationRevision: 3,
      advertiseVectors: true,
      factSheetRef: 'fact-sheet-wiki-http',
    });
    assert.deepEqual(JSON.parse(stub.requests[1]?.body ?? ''), {
      wikiId: 'wiki-http',
      publicationRevision: 3,
      advertiseVectors: true,
      factSheetRef: 'fact-sheet-wiki-http',
    });
    assert.equal(stub.requests[2]?.url, '/custom/withdraw');
    assert.deepEqual(JSON.parse(stub.requests[2]?.body ?? ''), { wikiId: 'wiki-http' });
    assert.deepEqual(JSON.parse(stub.requests[3]?.body ?? ''), { wikiId: 'wiki-http' });

    const defaultClient = createHttpSolomonClient({ baseUrl: `${stub.url}/` });
    assert.equal((await defaultClient.advertise(validAdvertise() as never)).ok, true);
    assert.equal((await defaultClient.withdraw(validWithdraw() as never)).ok, true);
    assert.equal(stub.requests[4]?.url, '/discovery/advertise');
    assert.equal(stub.requests[5]?.url, '/discovery/withdraw');
    assert.equal(stub.requests[4]?.headers['authorization'], undefined);
  } finally {
    await stub.close();
  }
});

test('HttpSolomonClient builds URLs from normalized base path and supports custom auth header/scheme', async () => {
  const stub = await startStub((_request, res) => {
    res.writeHead(204);
    res.end();
  });
  try {
    const client = createHttpSolomonClient({
      baseUrl: `${stub.url}/base/`,
      advertisePath: '/hooks/advertise',
      withdrawPath: '/hooks/withdraw',
      authToken: 'abc.DEF-_~+/==',
      authHeaderName: 'X-Solomon-Token',
      authScheme: 'Token',
    });
    assert.equal((await client.advertise(validAdvertise() as never)).ok, true);
    assert.equal((await client.withdraw(validWithdraw() as never)).ok, true);
    assert.equal(stub.requests[0]?.url, '/base/hooks/advertise');
    assert.equal(stub.requests[0]?.headers['x-solomon-token'], 'Token abc.DEF-_~+/==');
    assert.equal(stub.requests[0]?.headers['authorization'], undefined);
    assert.equal(stub.requests[1]?.url, '/base/hooks/withdraw');
    assert.equal(stub.requests[1]?.headers['x-solomon-token'], 'Token abc.DEF-_~+/==');

    const prefixDefault = createHttpSolomonClient({ baseUrl: `${stub.url}/prefix/` });
    assert.equal((await prefixDefault.advertise(validAdvertise() as never)).ok, true);
    assert.equal((await prefixDefault.withdraw(validWithdraw() as never)).ok, true);
    assert.equal(stub.requests[2]?.url, '/prefix/discovery/advertise');
    assert.equal(stub.requests[3]?.url, '/prefix/discovery/withdraw');
    assert.equal(stub.requests[2]?.headers['authorization'], undefined);
  } finally {
    await stub.close();
  }
});

test('HttpSolomonClient validates input shapes before any network call', async () => {
  const stub = await startStub((_request, res) => {
    res.statusCode = 200;
    res.end('{}');
  });
  try {
    const client = createHttpSolomonClient({ baseUrl: stub.url, timeoutMs: 500 });
    const expectValidation = async (
      kind: 'advertise' | 'withdraw',
      input: unknown,
      field: string,
    ): Promise<void> => {
      const outcome =
        kind === 'advertise'
          ? await client.advertise(input as never)
          : await client.withdraw(input as never);
      assert.equal(outcome.ok, false, `expected refusal for ${field}`);
      if (outcome.ok) return;
      assert.equal(outcome.refusal, 'validation_error');
      assert.equal(outcome.field, field);
    };

    await expectValidation('advertise', null, 'input');
    await expectValidation('advertise', [], 'input');
    await expectValidation(
      'advertise',
      { wikiId: 'wiki-http', publicationRevision: 1, advertiseVectors: false },
      'ctx',
    );
    await expectValidation(
      'advertise',
      validAdvertise({ ctx: { ...validCtx, extra: true } }),
      'ctx',
    );
    await expectValidation(
      'advertise',
      validAdvertise({ ctx: { ...validCtx, requestId: 'bad/id' } }),
      'requestId',
    );
    await expectValidation(
      'advertise',
      validAdvertise({ ctx: { ...validCtx, requestId: 'r'.repeat(129) } }),
      'requestId',
    );
    await expectValidation(
      'advertise',
      validAdvertise({ ctx: { ...validCtx, correlationId: 'bad corr' } }),
      'correlationId',
    );
    await expectValidation(
      'advertise',
      validAdvertise({ ctx: { ...validCtx, surface: 'evil' } }),
      'surface',
    );
    await expectValidation('advertise', validAdvertise({ extra: true }), 'extra');
    await expectValidation(
      'advertise',
      validAdvertise({ wikiId: undefined }),
      'wikiId',
    );
    await expectValidation('advertise', validAdvertise({ wikiId: 'bad/wiki' }), 'wikiId');
    await expectValidation('advertise', validAdvertise({ wikiId: '' }), 'wikiId');
    await expectValidation(
      'advertise',
      validAdvertise({ wikiId: 'w'.repeat(129) }),
      'wikiId',
    );
    for (const publicationRevision of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) {
      await expectValidation(
        'advertise',
        validAdvertise({ publicationRevision }),
        'publicationRevision',
      );
    }
    for (const advertiseVectors of ['true', 1, undefined, null]) {
      await expectValidation(
        'advertise',
        validAdvertise({ advertiseVectors }),
        'advertiseVectors',
      );
    }
    for (const factSheetRef of ['', 'bad/ref', 123, 'x'.repeat(257)]) {
      await expectValidation(
        'advertise',
        validAdvertise({ factSheetRef }),
        'factSheetRef',
      );
    }

    const throwingGetter = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(throwingGetter, 'ctx', {
      enumerable: true,
      get() {
        throw new Error('RAW-GETTER-SECRET');
      },
    });
    await expectValidation('advertise', throwingGetter, 'ctx');
    const throwingKeys = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('RAW-PROXY-SECRET');
        },
      },
    );
    await expectValidation('advertise', throwingKeys, 'ctx');
    const throwingProto = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('RAW-PROXY-SECRET');
        },
      },
    );
    await expectValidation('advertise', throwingProto, 'input');

    await expectValidation('withdraw', null, 'input');
    await expectValidation(
      'withdraw',
      { wikiId: 'wiki-http' },
      'ctx',
    );
    await expectValidation('withdraw', validWithdraw({ extra: true }), 'extra');
    await expectValidation('withdraw', validWithdraw({ wikiId: 'bad/wiki' }), 'wikiId');
    await expectValidation('withdraw', validWithdraw({ wikiId: undefined }), 'wikiId');

    assert.equal(stub.requests.length, 0, 'invalid inputs must never reach the network');
  } finally {
    await stub.close();
  }
});

test('HttpSolomonClient maps non-2xx statuses and network failures without leaking response details', async () => {
  const statuses = [400, 401, 403, 404, 409, 429, 500, 502, 503];
  let index = 0;
  const stub = await startStub((_request, res) => {
    res.statusCode = statuses[index] ?? 500;
    index += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      error: 'RAW-RESPONSE-SECRET',
      detail: '/home/user/private/token=AUTH-SECRET-STATUS',
    }));
  });
  try {
    const client = createHttpSolomonClient({
      baseUrl: stub.url,
      authToken: 'AUTH-SECRET-STATUS',
      timeoutMs: 1000,
    });
    for (const _status of statuses) {
      const outcome = await client.advertise(validAdvertise() as never);
      assert.equal(outcome.ok, false);
      if (outcome.ok) continue;
      assert.equal(outcome.refusal, 'upstream_unavailable');
      assert.equal(outcome.field, 'discovery');
      const serialized = JSON.stringify(outcome);
      assert.equal(serialized.includes('RAW-RESPONSE-SECRET'), false);
      assert.equal(serialized.includes('AUTH-SECRET-STATUS'), false);
      assert.equal(serialized.includes('/home/user'), false);
      assert.equal(serialized.includes(stub.url), false);
    }
    assert.equal(stub.requests.length, statuses.length);
  } finally {
    await stub.close();
  }

  const dead = await startStub((_request, res) => {
    res.statusCode = 200;
    res.end('{}');
  });
  const deadUrl = dead.url;
  await dead.close();
  const deadClient = createHttpSolomonClient({ baseUrl: deadUrl, timeoutMs: 250 });
  const deadOutcome = await deadClient.advertise(validAdvertise() as never);
  assert.equal(deadOutcome.ok, false);
  if (!deadOutcome.ok) {
    assert.equal(deadOutcome.refusal, 'upstream_unavailable');
    assert.equal(deadOutcome.field, 'discovery');
  }
  assert.equal(JSON.stringify(deadOutcome).includes(deadUrl), false);
});

test('HttpSolomonClient times out hangs and never follows redirects', async () => {
  const hangingStub = await startStub((_request, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"partial":');
    // Intentionally never end the response; the client timeout must abort.
  });
  try {
    const client = createHttpSolomonClient({
      baseUrl: hangingStub.url,
      timeoutMs: 50,
      authToken: 'AUTH-SECRET-TIMEOUT',
    });
    const started = Date.now();
    const outcome = await client.advertise(validAdvertise() as never);
    assert.ok(Date.now() - started < 10_000, 'timeout must resolve promptly');
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.refusal, 'upstream_unavailable');
      assert.equal(outcome.field, 'discovery');
    }
    assert.equal(JSON.stringify(outcome).includes('AUTH-SECRET-TIMEOUT'), false);
    assert.equal(JSON.stringify(outcome).includes('{"partial"'), false);
  } finally {
    await hangingStub.close();
  }

  const neverFetch = (() => new Promise<Response>(() => {})) as typeof fetch;
  const neverClient = createHttpSolomonClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: neverFetch,
    timeoutMs: 25,
  });
  const neverOutcome = await neverClient.withdraw(validWithdraw() as never);
  assert.equal(neverOutcome.ok, false);
  if (!neverOutcome.ok) {
    assert.equal(neverOutcome.refusal, 'upstream_unavailable');
  }

  const target = await startStub((_request, res) => {
    res.statusCode = 204;
    res.end();
  });
  let redirectStatus = 302;
  const redirector = await startStub((_request, res) => {
    res.statusCode = redirectStatus;
    res.setHeader('location', `${target.url}/redirect-target`);
    res.end('redirect body RAW-REDIRECT-SECRET');
  });
  try {
    for (const status of [301, 302, 307, 308]) {
      redirectStatus = status;
      const client = createHttpSolomonClient({ baseUrl: redirector.url, timeoutMs: 500 });
      const outcome = await client.advertise(validAdvertise() as never);
      assert.equal(outcome.ok, false);
      if (!outcome.ok) {
        assert.equal(outcome.refusal, 'upstream_unavailable');
        assert.equal(outcome.field, 'discovery');
      }
      assert.equal(JSON.stringify(outcome).includes('RAW-REDIRECT-SECRET'), false);
    }
    assert.equal(redirector.requests.length, 4);
    assert.equal(target.requests.length, 0, 'redirect target must never be requested');
  } finally {
    await redirector.close();
    await target.close();
  }
});

test('HttpSolomonClient bounds response size and refuses malformed or hostile responses', async () => {
  const oversizedStub = await startStub((_request, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    // Chunked body without content-length exercises incremental streaming cap.
    res.write(`{"data":"${'A'.repeat(256)}`);
    res.end('"}');
  });
  const malformedStub = await startStub((_request, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"truncated": RAW-MALFORMED-SECRET /home/user/token=AUTH-SECRET-MALFORMED');
  });
  try {
    const oversizedClient = createHttpSolomonClient({
      baseUrl: oversizedStub.url,
      maxResponseBytes: 32,
      timeoutMs: 1000,
    });
    const oversized = await oversizedClient.advertise(validAdvertise() as never);
    assert.equal(oversized.ok, false);
    if (!oversized.ok) {
      assert.equal(oversized.refusal, 'payload_too_large');
      assert.equal(oversized.field, 'response');
    }
    assert.equal(JSON.stringify(oversized).includes('AAAA'), false);

    const malformedClient = createHttpSolomonClient({
      baseUrl: malformedStub.url,
      authToken: 'AUTH-SECRET-MALFORMED',
      timeoutMs: 1000,
    });
    const malformed = await malformedClient.advertise(validAdvertise() as never);
    assert.equal(malformed.ok, false);
    if (!malformed.ok) {
      assert.equal(malformed.refusal, 'upstream_unavailable');
      assert.equal(malformed.field, 'response');
    }
    const serialized = JSON.stringify(malformed);
    assert.equal(serialized.includes('RAW-MALFORMED-SECRET'), false);
    assert.equal(serialized.includes('AUTH-SECRET-MALFORMED'), false);
    assert.equal(serialized.includes('/home/user'), false);
  } finally {
    await oversizedStub.close();
    await malformedStub.close();
  }

  const hostileFetch = (() =>
    Promise.reject(new Error('RAW-FETCH-SECRET http://127.0.0.1/secret token=AUTH-SECRET-FETCH'))) as typeof fetch;
  const hostileClient = createHttpSolomonClient({
    baseUrl: 'http://127.0.0.1:1',
    authToken: 'AUTH-SECRET-FETCH',
    fetchImpl: hostileFetch,
    timeoutMs: 250,
  });
  const hostile = await hostileClient.advertise(validAdvertise() as never);
  assert.equal(hostile.ok, false);
  if (!hostile.ok) {
    assert.equal(hostile.refusal, 'upstream_unavailable');
  }
  const hostileSerialized = JSON.stringify(hostile);
  assert.equal(hostileSerialized.includes('RAW-FETCH-SECRET'), false);
  assert.equal(hostileSerialized.includes('AUTH-SECRET-FETCH'), false);
});

test('HttpSolomonClient handles empty/whitespace/exact-bound/content-length bodies and cancels failed reads', async () => {
  let requestIndex = 0;
  const stub = await startStub((_request, res) => {
    const mode = requestIndex;
    requestIndex += 1;
    if (mode === 0) {
      res.writeHead(200);
      res.end();
      return;
    }
    if (mode === 1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('   \n\t ');
      return;
    }
    if (mode === 2 || mode === 3) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '64' });
    res.end('x'.repeat(64));
  });
  try {
    const defaultClient = createHttpSolomonClient({ baseUrl: stub.url, timeoutMs: 1000 });
    assert.equal((await defaultClient.advertise(validAdvertise() as never)).ok, true);
    const whitespace = await defaultClient.advertise(validAdvertise() as never);
    assert.equal(whitespace.ok, false);
    if (!whitespace.ok) {
      assert.equal(whitespace.refusal, 'upstream_unavailable');
      assert.equal(whitespace.field, 'response');
    }

    const exactBoundClient = createHttpSolomonClient({
      baseUrl: stub.url,
      maxResponseBytes: 11,
      timeoutMs: 1000,
    });
    assert.equal((await exactBoundClient.advertise(validAdvertise() as never)).ok, true);
    const overBoundClient = createHttpSolomonClient({
      baseUrl: stub.url,
      maxResponseBytes: 10,
      timeoutMs: 1000,
    });
    const overBound = await overBoundClient.advertise(validAdvertise() as never);
    assert.equal(overBound.ok, false);
    if (!overBound.ok) {
      assert.equal(overBound.refusal, 'payload_too_large');
      assert.equal(overBound.field, 'response');
    }
    const contentLengthClient = createHttpSolomonClient({
      baseUrl: stub.url,
      maxResponseBytes: 32,
      timeoutMs: 1000,
    });
    const contentLength = await contentLengthClient.advertise(validAdvertise() as never);
    assert.equal(contentLength.ok, false);
    if (!contentLength.ok) {
      assert.equal(contentLength.refusal, 'payload_too_large');
      assert.equal(contentLength.field, 'response');
    }
    assert.equal(stub.requests.length, 5);
  } finally {
    await stub.close();
  }

  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  let canceledChunk = false;
  let signalChunk: AbortSignal | undefined;
  const chunkBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`{"data":"${'A'.repeat(256)}"}`));
    },
    cancel() {
      canceledChunk = true;
    },
  });
  const chunkFetch: typeof fetch = async (_input, init) => {
    signalChunk = init?.signal as AbortSignal | undefined;
    return new Response(chunkBody, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const chunkClient = createHttpSolomonClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: chunkFetch,
    maxResponseBytes: 16,
    timeoutMs: 500,
  });
  const chunkOutcome = await chunkClient.advertise(validAdvertise() as never);
  assert.equal(chunkOutcome.ok, false);
  if (!chunkOutcome.ok) {
    assert.equal(chunkOutcome.refusal, 'payload_too_large');
    assert.equal(chunkOutcome.field, 'response');
  }
  await settle();
  assert.equal(canceledChunk, true, 'oversize streaming read must cancel the reader');
  assert.equal(signalChunk?.aborted, true, 'oversize streaming read must abort the controller');

  let canceledContentLength = false;
  let signalContentLength: AbortSignal | undefined;
  const contentLengthBody = new ReadableStream<Uint8Array>({
    start() {},
    cancel() {
      canceledContentLength = true;
    },
  });
  const contentLengthFetch: typeof fetch = async (_input, init) => {
    signalContentLength = init?.signal as AbortSignal | undefined;
    return new Response(contentLengthBody, {
      status: 200,
      headers: { 'content-length': '999' },
    });
  };
  const contentLengthFetchClient = createHttpSolomonClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: contentLengthFetch,
    maxResponseBytes: 16,
    timeoutMs: 500,
  });
  const contentLengthOutcome = await contentLengthFetchClient.advertise(
    validAdvertise() as never,
  );
  assert.equal(contentLengthOutcome.ok, false);
  if (!contentLengthOutcome.ok) {
    assert.equal(contentLengthOutcome.refusal, 'payload_too_large');
    assert.equal(contentLengthOutcome.field, 'response');
  }
  await settle();
  assert.equal(canceledContentLength, true, 'content-length precheck must cancel the body');
  assert.equal(signalContentLength?.aborted, true, 'content-length precheck must abort controller');

  let signalFailedRead: AbortSignal | undefined;
  const failedReadFetch: typeof fetch = async (_input, init) => {
    signalFailedRead = init?.signal as AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('RAW-STREAM-SECRET'));
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const failedReadClient = createHttpSolomonClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: failedReadFetch,
    maxResponseBytes: 1024,
    timeoutMs: 500,
  });
  const failedReadOutcome = await failedReadClient.advertise(validAdvertise() as never);
  assert.equal(failedReadOutcome.ok, false);
  if (!failedReadOutcome.ok) {
    assert.equal(failedReadOutcome.refusal, 'upstream_unavailable');
    assert.equal(failedReadOutcome.field, 'discovery');
  }
  assert.equal(JSON.stringify(failedReadOutcome).includes('RAW-STREAM-SECRET'), false);
  assert.equal(signalFailedRead?.aborted, true, 'failed read must abort the controller');

  let canceledHanging = false;
  let signalHanging: AbortSignal | undefined;
  const hangingBody = new ReadableStream<Uint8Array>({
    start() {},
    cancel() {
      canceledHanging = true;
    },
  });
  const hangingFetch: typeof fetch = async (_input, init) => {
    signalHanging = init?.signal as AbortSignal | undefined;
    return new Response(hangingBody, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const hangingClient = createHttpSolomonClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: hangingFetch,
    maxResponseBytes: 1024,
    timeoutMs: 25,
  });
  const hangingOutcome = await hangingClient.advertise(validAdvertise() as never);
  assert.equal(hangingOutcome.ok, false);
  if (!hangingOutcome.ok) {
    assert.equal(hangingOutcome.refusal, 'upstream_unavailable');
    assert.equal(hangingOutcome.field, 'discovery');
  }
  await settle();
  assert.equal(canceledHanging, true, 'timeout during body read must cancel the reader');
  assert.equal(signalHanging?.aborted, true, 'timeout during body read must abort controller');

  let signalMalformed: AbortSignal | undefined;
  const malformedFetch: typeof fetch = async (_input, init) => {
    signalMalformed = init?.signal as AbortSignal | undefined;
    return new Response('not-json', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const malformedFetchClient = createHttpSolomonClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: malformedFetch,
    maxResponseBytes: 1024,
    timeoutMs: 500,
  });
  const malformedOutcome = await malformedFetchClient.advertise(validAdvertise() as never);
  assert.equal(malformedOutcome.ok, false);
  if (!malformedOutcome.ok) {
    assert.equal(malformedOutcome.refusal, 'upstream_unavailable');
    assert.equal(malformedOutcome.field, 'response');
  }
  assert.equal(signalMalformed?.aborted, true, 'malformed response must abort controller');
});

test('HttpSolomonClient integration gates private wikis and does not log auth or paths', async () => {
  const stub = await startStub((request, res) => {
    if (request.url === '/discovery/advertise') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (request.url === '/discovery/withdraw') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  try {
    const authToken = 'AUTH-SECRET-COMPOSITION';
    const client = createHttpSolomonClient({
      baseUrl: stub.url,
      authToken,
      timeoutMs: 2000,
    });
    const store = new InMemoryPublicationStore();
    const identity = new FixtureIdentity();
    const keyCustody = new FixtureKeyCustody();
    const catalog = new FixtureCatalog();
    const gnosis = new FixtureGnosis();
    const backup = new FixtureBackup();
    const clock = new TestClock('2026-06-01T00:00:00.000Z');
    const logs: PublicationLogEntry[] = [];
    const composition = createPublicationComposition({
      identity: identity as unknown as IdentityPort,
      keyCustody: keyCustody as unknown as KeyCustodyPort,
      catalog: catalog as unknown as CatalogPort,
      gnosisExport: gnosis as unknown as GnosisExportPort,
      backup: backup as unknown as BackupRepositoryPort,
      store,
      solomonClient: client,
      loggerSink: {
        emit(entry) {
          logs.push(entry);
        },
      },
      clock,
      ids: new TestIds(),
      faults: new FixtureFaults(),
      timeout: new FixtureTimeout(),
      rateLimiter: new FixtureRateLimiter(),
    });

    const ctx = makeContext({
      requestId: 'req-http-client-01',
      correlationId: 'corr-http-client-01',
      surface: 'internal',
    });
    const authority = makeAuthority({ wikiId: 'wiki-private-http' });
    const privateOutcome = await composition.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-private-http',
      advertiseVectors: false,
    });
    assert.equal(privateOutcome.ok, false);
    if (!privateOutcome.ok) assert.equal(privateOutcome.refusal, 'not_published');
    assert.equal(stub.requests.length, 0, 'private wiki must never call Solomon');

    const wikiId = 'wiki-http-composition';
    const publishedAuthority = makeAuthority({ wikiId });
    const requested = await composition.publication.transitionPublication({
      ctx,
      authority: publishedAuthority,
      wikiId,
      to: 'published',
      step: 'request',
    });
    assert.equal(requested.ok, true);
    if (!requested.ok) return;
    const transitionId = requested.value.pendingTransition?.transitionId;
    assert.ok(transitionId);
    assert.equal(
      (
        await composition.publication.transitionPublication({
          ctx,
          authority: publishedAuthority,
          wikiId,
          to: 'published',
          step: 'confirm',
          transitionId,
        })
      ).ok,
      true,
    );
    clock.advanceSeconds(composition.limits.publicationConfirmDelaySeconds());
    assert.equal(
      (
        await composition.publication.transitionPublication({
          ctx,
          authority: publishedAuthority,
          wikiId,
          to: 'published',
          step: 'complete',
          transitionId,
        })
      ).ok,
      true,
    );

    const advertised = await composition.discovery.advertiseWiki({
      ctx,
      authority: publishedAuthority,
      wikiId,
      advertiseVectors: true,
    });
    assert.equal(advertised.ok, true);
    assert.equal(stub.requests.length, 1);
    assert.equal(stub.requests[0]?.headers['authorization'], `Bearer ${authToken}`);
    if (!advertised.ok) return;
    const payload = JSON.parse(stub.requests[0]?.body ?? '') as Record<string, unknown>;
    assert.equal(payload['wikiId'], wikiId);
    assert.equal(payload['publicationRevision'], advertised.value.publicationRevision);
    assert.equal(payload['advertiseVectors'], true);
    assert.equal(payload['factSheetRef'], `fact-sheet-${wikiId}`);

    assert.equal(
      (
        await composition.publication.requestWikiDeletion({
          ctx,
          authority: publishedAuthority,
          wikiId,
        })
      ).ok,
      true,
    );
    const withdrawn = await composition.discovery.withdrawWiki({
      ctx,
      authority: publishedAuthority,
      wikiId,
    });
    assert.equal(withdrawn.ok, true);
    assert.equal(stub.requests.length, 2);
    assert.equal(stub.requests[1]?.url, '/discovery/withdraw');
    assert.equal(stub.requests[1]?.headers['authorization'], `Bearer ${authToken}`);

    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes(authToken), false);
    assert.equal(serializedLogs.includes(stub.url), false);
    assert.equal(serializedLogs.includes('/discovery/advertise'), false);
    assert.equal(serializedLogs.includes('/discovery/withdraw'), false);
    assert.equal(serializedLogs.includes('RAW-RESPONSE-SECRET'), false);
    assert.equal(serializedLogs.includes('"advertiseVectors"'), false);
  } finally {
    await stub.close();
  }
});

test('HttpSolomonClient emits no console output containing token, path, body or ctx ids', async () => {
  const stub = await startStub((_request, res) => {
    res.statusCode = 200;
    res.end('{"ok":true}');
  });
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const captured: string[] = [];
  const capture = (...args: unknown[]): void => {
    captured.push(args.map((arg) => String(arg)).join(' '));
  };
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  console.error = capture;
  console.debug = capture;
  try {
    const client = createHttpSolomonClient({
      baseUrl: stub.url,
      authToken: 'AUTH-SECRET-CONSOLE',
      timeoutMs: 1000,
    });
    const ctx = makeContext({
      requestId: 'RAW-CTX-REQUEST-ID',
      correlationId: 'RAW-CTX-CORRELATION-ID',
    });
    const outcome = await client.advertise(
      validAdvertise({ ctx }) as never,
    );
    assert.equal(outcome.ok, true);
    const outcomeText = JSON.stringify(outcome);
    assert.equal(outcomeText.includes('AUTH-SECRET-CONSOLE'), false);
    assert.equal(outcomeText.includes('RAW-CTX-REQUEST-ID'), false);
    assert.equal(outcomeText.includes('RAW-CTX-CORRELATION-ID'), false);
    assert.equal(outcomeText.includes(stub.url), false);
    assert.equal(outcomeText.includes('/discovery/advertise'), false);
    assert.equal(captured.length, 0, 'client must not emit console logs');
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
    console.debug = original.debug;
    await stub.close();
  }
});
