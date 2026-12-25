import test from 'node:test';
import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import { GnosisHttpClient } from '../../src/gnosis-sync/wire/gnosis-http-client.ts';

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly body: string | null;
  readonly accept: string | null;
  readonly redirect: string | undefined;
}

function makeClient(
  responder: (url: string, init: RequestInit) => Response | Promise<Response>,
  timeoutMs = 50,
): { readonly client: GnosisHttpClient; readonly requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : null,
      accept: headers.get('accept'),
      redirect: init?.redirect as string | undefined,
    });
    return responder(url, init ?? {});
  }) as typeof fetch;
  return {
    client: new GnosisHttpClient({ baseUrl: 'http://gnosis.local', fetchImpl, timeoutMs }),
    requests,
  };
}

test('GnosisHttpClient validates baseUrl and talks HTTP-only routes', async () => {
  assert.throws(() => new GnosisHttpClient({ baseUrl: 'not a url' }));
  assert.throws(() => new GnosisHttpClient({ baseUrl: 'file:///tmp/gnosis' }));
  assert.throws(() => new GnosisHttpClient({ baseUrl: 'http://user:pass@gnosis.local' }));
  assert.throws(() => new GnosisHttpClient({ baseUrl: 'http://gnosis.local?x=1' }));
  assert.throws(() => new GnosisHttpClient({ baseUrl: 'http://gnosis.local#frag' }));
  assert.doesNotThrow(() => new GnosisHttpClient({ baseUrl: 'http://gnosis.local/base' }));

  const page = {
    format: 'provident-graph/1',
    format_version: 1,
    wiki_id: 'wiki-A',
    wiki: { wiki_id: 'wiki-A', name: 'Wiki A' },
    watermark: '42',
    limit: 100,
    cursor: null,
    complete: true,
    counts: { documents: 0, facts: 0 },
    items: [],
  };
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  {
    const { client, requests } = makeClient(() => new Response(JSON.stringify(page), { status: 200 }));
    const result = await client.requestExportPage({
      ctx,
      wikiId: 'wiki-A',
      limit: 100,
      cursor: null,
    });
    assert.equal(result.kind, 'ok');
    if (result.kind === 'ok') assert.deepEqual(result.body, page);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, 'http://gnosis.local/wikis/wiki-A/export?limit=100');
    assert.equal(requests[0]?.method, 'GET');
    assert.equal(requests[0]?.body, null);
  }
  {
    const { client, requests } = makeClient(() => new Response(JSON.stringify(page), { status: 200 }));
    await client.requestExportPage({
      ctx,
      wikiId: 'wiki A',
      limit: 1,
      cursor: '42:1' as never,
    });
    assert.equal(
      requests[0]?.url,
      'http://gnosis.local/wikis/wiki%20A/export?limit=1&cursor=42%3A1',
    );
  }
  {
    const { client } = makeClient(
      () => new Response(JSON.stringify({ error: 'validation_error' }), { status: 400 }),
    );
    const result = await client.requestExportPage({
      ctx,
      wikiId: 'wiki-A',
      limit: 100,
      cursor: '42:1' as never,
    });
    assert.deepEqual(result, {
      kind: 'refused',
      status: 400,
      upstreamRefusal: 'validation_error',
    });
  }
  {
    const { client } = makeClient(() => new Response('nope', { status: 500 }));
    const result = await client.requestExportPage({ ctx, wikiId: 'wiki-A', limit: 100, cursor: null });
    assert.deepEqual(result, { kind: 'unavailable', cause: 'protocol' });
  }
  {
    const { client } = makeClient(() => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    });
    const result = await client.requestExportPage({ ctx, wikiId: 'wiki-A', limit: 100, cursor: null });
    assert.deepEqual(result, { kind: 'unavailable', cause: 'timeout' });
  }
  {
    const { client } = makeClient(() => {
      throw new Error('connection refused');
    });
    const result = await client.requestExportPage({ ctx, wikiId: 'wiki-A', limit: 100, cursor: null });
    assert.deepEqual(result, { kind: 'unavailable', cause: 'connection' });
  }
});

test('GnosisHttpClient parses SSE /changes and maps resync_required', async () => {
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  {
    const sse = [
      'event: change',
      'data: {"cursor":"c1","kind":"document.updated","payload":{"id":"d1"}}',
      '',
      'event: change',
      'data: {"cursor":"c2","kind":"future.event","payload":{}}',
      '',
    ].join('\n');
    const { client, requests } = makeClient(
      () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const result = await client.requestChangeStream({
      ctx,
      wikiId: 'wiki-A',
      since: 'c0',
    });
    assert.equal(result.kind, 'ok');
    if (result.kind === 'ok') {
      const body = result.body as { readonly events: readonly unknown[] };
      assert.equal(body.events.length, 2);
      assert.equal((body.events[0] as Record<string, unknown>)['cursor'], 'c1');
    }
    assert.equal(requests[0]?.url, 'http://gnosis.local/changes?since=c0');
    assert.equal(requests[0]?.accept, 'text/event-stream');
  }
  {
    const { client, requests } = makeClient(
      () => new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const emptyResult = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(emptyResult.kind, 'ok');
    assert.deepEqual(requests[0]?.url, 'http://gnosis.local/changes');
  }
  {
    const { client } = makeClient(
      () => new Response(JSON.stringify({ error: 'resync_required' }), { status: 409 }),
    );
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: 'old' });
    assert.deepEqual(result, {
      kind: 'refused',
      status: 409,
      upstreamRefusal: 'resync_required',
    });
  }
  {
    const { client } = makeClient(() => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    });
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.deepEqual(result, { kind: 'unavailable', cause: 'timeout' });
  }
});

test('GnosisHttpClient settings GET/POST/retire wire bodies and error mapping', async () => {
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  {
    const body = { wiki_id: 'wiki-A', bookmark: 'b-1', live_key_count: 0, records: [] };
    const { client, requests } = makeClient(() => new Response(JSON.stringify(body), { status: 200 }));
    const result = await client.getSettings({ ctx, wikiId: 'wiki-A' });
    assert.equal(result.kind, 'ok');
    assert.equal(requests[0]?.url, 'http://gnosis.local/wikis/wiki-A/settings');
    assert.equal(requests[0]?.method, 'GET');
  }
  {
    const record = {
      wiki_id: 'wiki-A',
      setting_key: 'policy',
      schema_id: 'emerald',
      version: 2,
      value: { opaque: true },
      bookmark: 'b-2',
    };
    const { client, requests } = makeClient(() => new Response(JSON.stringify(record), { status: 200 }));
    const result = await client.postSetting({
      ctx,
      wikiId: 'wiki-A',
      schemaId: 'emerald',
      version: 2,
      settingKey: 'policy',
      value: { opaque: true },
    });
    assert.equal(result.kind, 'ok');
    assert.equal(requests[0]?.method, 'POST');
    assert.equal(requests[0]?.url, 'http://gnosis.local/wikis/wiki-A/settings');
    assert.deepEqual(JSON.parse(requests[0]?.body ?? '{}'), {
      setting_key: 'policy',
      schema_id: 'emerald',
      version: 2,
      value: { opaque: true },
    });
  }
  {
    const retired = { wiki_id: 'wiki-A', setting_key: 'policy', bookmark: 'b-3' };
    const { client, requests } = makeClient(
      () => new Response(JSON.stringify(retired), { status: 200 }),
    );
    const result = await client.retireSetting({
      ctx,
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'emerald',
    });
    assert.equal(result.kind, 'ok');
    assert.equal(
      requests[0]?.url,
      'http://gnosis.local/wikis/wiki-A/settings/policy/retire',
    );
    assert.deepEqual(JSON.parse(requests[0]?.body ?? '{}'), { schema_id: 'emerald' });
  }
  {
    const { client } = makeClient(
      () => new Response(JSON.stringify({ error: 'settings_ownership_conflict' }), { status: 409 }),
    );
    const result = await client.postSetting({
      ctx,
      wikiId: 'wiki-A',
      schemaId: 'other',
      version: 1,
      settingKey: 'policy',
      value: {},
    });
    assert.deepEqual(result, {
      kind: 'refused',
      status: 409,
      upstreamRefusal: 'settings_ownership_conflict',
    });
  }
});


function makeStream(
  onCancel: () => void,
  pull: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull,
    cancel() {
      onCancel();
    },
  });
}

test('SYN-REV-01: HTTP client never follows 3xx redirects and validates configured base URL', async () => {
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  for (const status of [302, 307, 308] as const) {
    {
      const { client, requests } = makeClient(
        () =>
          new Response('', {
            status,
            headers: { location: 'http://evil.example/steal?cursor=42:1' },
          }),
      );
      const result = await client.requestExportPage({
        ctx,
        wikiId: 'wiki-A',
        limit: 100,
        cursor: '42:1' as never,
      });
      assert.deepEqual(result, {
        kind: 'unavailable',
        cause: 'protocol',
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.method, 'GET');
      assert.equal(requests[0]?.redirect, 'manual');
      assert.ok(requests[0]?.url.startsWith('http://gnosis.local/'));
      assert.equal(requests.some((r) => r.url.includes('evil.example')), false);
    }
    {
      const { client, requests } = makeClient(
        () =>
          new Response('', {
            status,
            headers: { location: 'http://evil.example/steal' },
          }),
      );
      const result = await client.postSetting({
        ctx,
        wikiId: 'wiki-A',
        schemaId: 'emerald',
        version: 1,
        settingKey: 'policy',
        value: { opaque: 'opaque-value-XYZ' },
      });
      assert.deepEqual(result, {
        kind: 'unavailable',
        cause: 'protocol',
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.method, 'POST');
      assert.equal(requests[0]?.redirect, 'manual');
      assert.equal(requests.filter((r) => r.url.includes('evil.example')).length, 0);
      assert.equal(requests.filter((r) => r.method === 'POST').length, 1);
      assert.equal(JSON.stringify(requests[0]?.body).includes('opaque-value-XYZ'), true);
    }
  }
  {
    const { client, requests } = makeClient(
      () =>
        new Response('', {
          status: 308,
          headers: { location: 'http://evil.example/retire' },
        }),
    );
    const result = await client.retireSetting({
      ctx,
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'emerald',
    });
    assert.deepEqual(result, { kind: 'unavailable', cause: 'protocol' });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.method, 'POST');
    assert.equal(requests[0]?.redirect, 'manual');
    assert.equal(requests.some((r) => r.url.includes('evil.example')), false);
  }
});

test('SYN-REV-02: streaming export body is byte-capped, reader cancelled on breach', async () => {
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  {
    let cancelled = false;
    const stream = makeStream(
      () => {
        cancelled = true;
      },
      (controller) => {
        controller.enqueue(new Uint8Array(128).fill(65));
      },
    );
    const { client } = makeClient(
      () => new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const result = await client.requestExportPage({
      ctx,
      wikiId: 'wiki-A',
      limit: 100,
      cursor: null,
      maxResponseBytes: 64,
    });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') {
      assert.equal(result.refusal, 'payload_too_large');
      assert.equal(result.field, 'bytes');
      assert.equal(result.subject, 'gnosis.export.page');
    }
    assert.equal(cancelled, true);
  }
  {
    const { client } = makeClient(
      () =>
        new Response('{"format":"provident-graph/1"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const result = await client.requestExportPage({
      ctx,
      wikiId: 'wiki-A',
      limit: 100,
      cursor: null,
      maxResponseBytes: 1024,
    });
    assert.equal(result.kind, 'ok');
  }
});

test('SYN-REV-02/05: SSE stream parsing enforces event/byte bounds incrementally and validates SSE protocol', async () => {
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  {
    let cancelled = false;
    let index = 0;
    const stream = makeStream(
      () => {
        cancelled = true;
      },
      (controller) => {
        index += 1;
        const block = `data: ${JSON.stringify({ cursor: `c${index}`, kind: 'x', payload: {} })}\n\n`;
        controller.enqueue(new TextEncoder().encode(block));
      },
    );
    const { client } = makeClient(
      () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') {
      assert.equal(result.refusal, 'payload_too_large');
      assert.equal(result.field, 'events');
      assert.equal(result.subject, 'changes');
    }
    assert.equal(cancelled, true);
    assert.ok(index <= 1002);
  }
  {
    let cancelled = false;
    const chunk = new TextEncoder().encode(`data: ${'x'.repeat(1024 * 1024)}`);
    const stream = makeStream(
      () => {
        cancelled = true;
      },
      (controller) => {
        controller.enqueue(chunk);
      },
    );
    const { client } = makeClient(
      () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') {
      assert.equal(result.refusal, 'payload_too_large');
      assert.equal(result.field, 'bytes');
      assert.equal(result.subject, 'changes');
    }
    assert.equal(cancelled, true);
  }
  for (const contentType of ['text/html', 'application/json']) {
    const { client } = makeClient(
      () =>
        new Response('<html><body>error secret-token-XYZ</body></html>', {
          status: 200,
          headers: { 'content-type': contentType },
        }),
    );
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') {
      assert.equal(result.refusal, 'validation_error');
      assert.equal(result.field, 'events');
      assert.equal(result.subject, 'changes');
    }
  }
  {
    const { client } = makeClient(
      () =>
        new Response('event: error\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') {
      assert.equal(result.refusal, 'validation_error');
      assert.equal(result.field, 'events');
      assert.equal(result.subject, 'changes');
    }
  }
  {
    const { client } = makeClient(
      () =>
        new Response('not an sse frame\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') assert.equal(result.refusal, 'validation_error');
  }
  {
    const { client } = makeClient(
      () =>
        new Response(': heartbeat\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(result.kind, 'ok');
    if (result.kind === 'ok') {
      assert.deepEqual(result.body, { events: [], hasMore: false });
    }
  }
});

test('SYN-REV-02: settings streaming body cap cancels never-ending/oversized 200 responses', async () => {
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  {
    let cancelled = false;
    const chunk = new TextEncoder().encode('x'.repeat(4096));
    const stream = makeStream(
      () => {
        cancelled = true;
      },
      (controller) => {
        controller.enqueue(chunk);
      },
    );
    const { client } = makeClient(
      () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const result = await client.getSettings({ ctx, wikiId: 'wiki-A' });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') {
      assert.equal(result.refusal, 'payload_too_large');
      assert.equal(result.field, 'bytes');
      assert.equal(result.subject, 'settings.record');
    }
    assert.equal(cancelled, true);
  }
  {
    let cancelled = false;
    const chunk = new TextEncoder().encode('y'.repeat(2048));
    const stream = makeStream(
      () => {
        cancelled = true;
      },
      (controller) => {
        controller.enqueue(chunk);
      },
    );
    const { client } = makeClient(
      () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const result = await client.postSetting({
      ctx,
      wikiId: 'wiki-A',
      schemaId: 'emerald',
      version: 1,
      settingKey: 'policy',
      value: {},
    });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') {
      assert.equal(result.refusal, 'payload_too_large');
      assert.equal(result.field, 'bytes');
      assert.equal(result.subject, 'settings.record');
    }
    assert.equal(cancelled, true);
  }
  {
    const { client } = makeClient(
      () =>
        new Response('z'.repeat(20 * 1024), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const result = await client.postSetting({
      ctx,
      wikiId: 'wiki-A',
      schemaId: 'emerald',
      version: 1,
      settingKey: 'policy',
      value: {},
    });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') assert.equal(result.refusal, 'payload_too_large');
  }
});


function responseWithChunks(chunks: readonly Uint8Array[], contentType: string): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': contentType } },
  );
}

function makeHungStream(onCancel: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull() {
      return new Promise<void>(() => {});
    },
    cancel() {
      onCancel();
    },
  });
}

function makeRawSseEventOfBytes(targetBytes: number): string {
  const baseEvent = { cursor: 'c1', kind: 'x', payload: { blob: '' } };
  const baseRaw = `data: ${JSON.stringify(baseEvent)}\n\n`;
  const overhead = Buffer.byteLength(baseRaw, 'utf8');
  const pad = targetBytes - overhead;
  if (pad < 0) throw new Error('target SSE event too small');
  const event = { cursor: 'c1', kind: 'x', payload: { blob: 'q'.repeat(pad) } };
  const raw = `data: ${JSON.stringify(event)}\n\n`;
  assert.equal(Buffer.byteLength(raw, 'utf8'), targetBytes);
  return raw;
}

test('NEW-01: SSE raw byte cap counts comments/id/retry/framing and cancels never-ending streams', async () => {
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  for (const prefix of [': ', 'id: ', 'retry: ']) {
    let cancelled = false;
    let pulls = 0;
    const unit = `${prefix}${'x'.repeat(1020)}\n`;
    const chunk = new TextEncoder().encode(unit.repeat(4096));
    const stream = makeStream(
      () => {
        cancelled = true;
      },
      (controller) => {
        pulls += 1;
        controller.enqueue(chunk);
      },
    );
    const { client } = makeClient(
      () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(result.kind, 'refusal', prefix);
    if (result.kind === 'refusal') {
      assert.equal(result.refusal, 'payload_too_large');
      assert.equal(result.field, 'bytes');
      assert.equal(result.subject, 'changes');
    }
    assert.equal(cancelled, true, prefix);
    assert.ok(pulls <= 8, `${prefix} pulls=${pulls}`);
  }
});

test('NEW-01: chunk-split exact-bound SSE stream is accepted at bound and refused at +1', async () => {
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  const maxBytes = getLimitNumber('gnosis_change_batch_bytes_max');
  const exactRaw = makeRawSseEventOfBytes(maxBytes);
  const overRaw = makeRawSseEventOfBytes(maxBytes + 1);
  const exactBytes = Buffer.from(exactRaw, 'utf8');
  const overBytes = Buffer.from(overRaw, 'utf8');
  const half = Math.floor(exactBytes.length / 2);
  const exactChunkings: Uint8Array[][] = [
    [exactBytes],
    [exactBytes.subarray(0, 1), exactBytes.subarray(1, 8), exactBytes.subarray(8)],
    [exactBytes.subarray(0, half), exactBytes.subarray(half)],
    [exactBytes.subarray(0, maxBytes - 1), exactBytes.subarray(maxBytes - 1)],
  ];
  for (const chunks of exactChunkings) {
    const { client } = makeClient(() => responseWithChunks(chunks, 'text/event-stream'));
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(result.kind, 'ok');
    if (result.kind === 'ok') {
      const body = result.body as { readonly events: readonly unknown[] };
      assert.equal(body.events.length, 1);
      assert.equal((body.events[0] as Record<string, unknown>)['cursor'], 'c1');
    }
  }
  const overChunkings: Uint8Array[][] = [
    [overBytes],
    [overBytes.subarray(0, 5), overBytes.subarray(5)],
    [overBytes.subarray(0, maxBytes), overBytes.subarray(maxBytes)],
  ];
  for (const chunks of overChunkings) {
    const { client } = makeClient(() => responseWithChunks(chunks, 'text/event-stream'));
    const result = await client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
    assert.equal(result.kind, 'refusal');
    if (result.kind === 'refusal') {
      assert.equal(result.refusal, 'payload_too_large');
      assert.equal(result.field, 'bytes');
      assert.equal(result.subject, 'changes');
    }
  }
});

test('NEW-01: hung streams that ignore abort resolve as timeout without hanging', async () => {
  const ctx = {
    requestId: 'req-1',
    correlationId: 'corr-1',
    surface: 'internal' as const,
  };
  for (const operation of ['export', 'changes', 'getSettings', 'postSetting', 'retireSetting'] as const) {
    let cancelled = false;
    const contentType =
      operation === 'changes' ? 'text/event-stream' : 'application/json';
    const client = new GnosisHttpClient({
      baseUrl: 'http://gnosis.local',
      timeoutMs: 20,
      fetchImpl: (async () =>
        new Response(makeHungStream(() => {
          cancelled = true;
        }), {
          status: 200,
          headers: { 'content-type': contentType },
        })) as typeof fetch,
    });
    const call = (() => {
      if (operation === 'export') {
        return client.requestExportPage({
          ctx,
          wikiId: 'wiki-A',
          limit: 100,
          cursor: null,
          maxResponseBytes: 1024,
        });
      }
      if (operation === 'changes') {
        return client.requestChangeStream({ ctx, wikiId: 'wiki-A', since: null });
      }
      if (operation === 'getSettings') {
        return client.getSettings({ ctx, wikiId: 'wiki-A' });
      }
      if (operation === 'postSetting') {
        return client.postSetting({
          ctx,
          wikiId: 'wiki-A',
          schemaId: 'emerald',
          version: 1,
          settingKey: 'policy',
          value: {},
        });
      }
      return client.retireSetting({
        ctx,
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
      });
    })();
    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    const guarded = Promise.race([
      call,
      new Promise<never>((_, reject) => {
        guardTimer = setTimeout(() => reject(new Error('hung request did not settle')), 2000);
      }),
    ]);
    try {
      const result = await guarded;
      assert.deepEqual(result, { kind: 'unavailable', cause: 'timeout' }, operation);
      await Promise.resolve();
      assert.equal(cancelled, true, operation);
    } finally {
      if (guardTimer !== undefined) clearTimeout(guardTimer);
    }
  }
});
