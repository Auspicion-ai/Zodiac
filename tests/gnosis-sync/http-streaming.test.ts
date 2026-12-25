import test from 'node:test';
import assert from 'node:assert/strict';
import { GnosisHttpClient } from '../../src/gnosis-sync/wire/gnosis-http-client.ts';
import { GnosisSyncService } from '../../src/gnosis-sync/service/gnosis-sync-service.ts';
import type {
  OperationContext,
  Outcome,
  SyncLogEntry,
  SyncWireClient,
} from '../../src/gnosis-sync/ports/gnosis-export-port.ts';
import { FeedCursorCodec } from '../../src/gnosis-sync/changes/feed-cursor.ts';
import {
  ClockFixture,
  IdSourceFixture,
  IdentityFixture,
  LogSink,
  TEST_CURSOR_SIGNING_KEY,
  ToggleFaultSeam,
  assertLogShape,
  documentItem,
  makeAuthority,
  makeCtx,
  makeExportPage,
  makeSettingsValue,
} from './fixtures.ts';

const ctx: OperationContext = {
  requestId: 'req-http-1',
  correlationId: 'corr-http-1',
  surface: 'internal',
};

interface HttpHarness {
  readonly service: GnosisSyncService;
  readonly logs: LogSink;
  readonly http: GnosisHttpClient;
}

function createHttpHarness(
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>,
  options: { readonly clampExportMaxResponseBytes?: number; readonly wrapWire?: (http: GnosisHttpClient) => SyncWireClient } = {},
): HttpHarness {
  const identity = new IdentityFixture();
  const logs = new LogSink();
  const clock = new ClockFixture();
  const ids = new IdSourceFixture();
  const faults = new ToggleFaultSeam();
  const http = new GnosisHttpClient({
    baseUrl: 'http://gnosis.local',
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) =>
      fetchImpl(input, init)) as typeof fetch,
    timeoutMs: 5000,
  });
  const wire: SyncWireClient =
    options.wrapWire !== undefined
      ? options.wrapWire(http)
      : options.clampExportMaxResponseBytes !== undefined
        ? {
            requestExportPage: (input) =>
              http.requestExportPage({
                ...input,
                maxResponseBytes: options.clampExportMaxResponseBytes,
              }),
            requestChangeStream: (input) => http.requestChangeStream(input),
            getSettings: (input) => http.getSettings(input),
            postSetting: (input) => http.postSetting(input),
            retireSetting: (input) => http.retireSetting(input),
          }
        : http;
  const service = new GnosisSyncService({
    identity: identity.identityPort,
    wire,
    clock,
    ids,
    logger: logs,
    faults,
    maxWatermarkRestarts: 2,
    cursorSigningKey: TEST_CURSOR_SIGNING_KEY,
  });
  return { service, logs, http };
}

function assertSingleRefusal(
  h: HttpHarness,
  outcome: Outcome<unknown>,
  expected: {
    readonly operation: string;
    readonly event: string;
    readonly level: 'warn' | 'error';
    readonly refusal: string;
    readonly field?: string;
    readonly subject?: string;
    readonly canaries?: readonly string[];
  },
): SyncLogEntry {
  assert.equal(outcome.ok, false);
  if (outcome.ok) throw new Error('unreachable');
  assert.equal(outcome.refusal, expected.refusal);
  if (expected.field !== undefined) assert.equal(outcome.field, expected.field);
  if (expected.subject !== undefined) assert.equal(outcome.subject, expected.subject);
  assert.equal(h.logs.entries.length, 1);
  const log = h.logs.entries[0] as SyncLogEntry;
  assertLogShape(log, expected);
  if (expected.canaries) {
    const text = JSON.stringify({ outcome, logs: h.logs.entries });
    for (const canary of expected.canaries) {
      assert.equal(text.includes(canary), false, `canary leaked: ${canary}`);
    }
  }
  return log;
}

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

test('SYN-REV-02/05: service bounds and validates streamed /changes responses', async () => {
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
    const h = createHttpHarness(() =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    const outcome = await h.service.pullChangeBatch({
      ctx,
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    });
    assertSingleRefusal(h, outcome, {
      operation: 'pullChangeBatch',
      event: 'changes.refused',
      level: 'warn',
      refusal: 'payload_too_large',
      field: 'events',
      subject: 'changes',
    });
    assert.equal(cancelled, true);
    assert.equal(h.service.activeStagingSessionCount(), 0);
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
    const h = createHttpHarness(() =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    const outcome = await h.service.pullChangeBatch({
      ctx,
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    });
    assertSingleRefusal(h, outcome, {
      operation: 'pullChangeBatch',
      event: 'changes.refused',
      level: 'warn',
      refusal: 'payload_too_large',
      field: 'bytes',
      subject: 'changes',
    });
    assert.equal(cancelled, true);
  }
  for (const contentType of ['text/html', 'application/json']) {
    let cancelled = false;
    const h = createHttpHarness(() => {
      cancelled = true;
      return Promise.resolve(
        new Response('<html>secret-token-XYZ</html>', {
          status: 200,
          headers: { 'content-type': contentType },
        }),
      );
    });
    const outcome = await h.service.pullChangeBatch({
      ctx,
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    });
    assertSingleRefusal(h, outcome, {
      operation: 'pullChangeBatch',
      event: 'changes.refused',
      level: 'warn',
      refusal: 'validation_error',
      field: 'events',
      subject: 'changes',
      canaries: ['secret-token-XYZ'],
    });
    assert.equal(cancelled, true);
  }
  {
    const h = createHttpHarness(
      () =>
        new Response('event: error\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const outcome = await h.service.pullChangeBatch({
      ctx,
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    });
    assertSingleRefusal(h, outcome, {
      operation: 'pullChangeBatch',
      event: 'changes.refused',
      level: 'warn',
      refusal: 'validation_error',
      field: 'events',
      subject: 'changes',
    });
  }
  {
    const h = createHttpHarness(
      () =>
        new Response('', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    );
    const outcome = await h.service.pullChangeBatch({
      ctx,
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) throw new Error('unreachable');
    assert.deepEqual(outcome.value.events, []);
    assert.equal(outcome.value.hasMore, false);
    const codec = new FeedCursorCodec(TEST_CURSOR_SIGNING_KEY);
    const decoded = codec.decode(outcome.value.nextCursor, {
      tenantId: 'tenant-A',
      wikiId: 'wiki-A',
    });
    assert.equal(decoded.ok, true);
    if (decoded.ok) assert.equal(decoded.value.upstreamCursor, '');
    assert.equal(h.logs.entries.length, 1);
    assertLogShape(h.logs.entries[0]!, {
      operation: 'pullChangeBatch',
      event: 'changes.batch.accepted',
      level: 'info',
    });
  }
});

test('SYN-REV-02: service bounds streamed settings responses while streaming', async () => {
  for (const operation of ['read', 'replace', 'retire'] as const) {
    let cancelled = false;
    const chunk = new TextEncoder().encode('s'.repeat(4096));
    const stream = makeStream(
      () => {
        cancelled = true;
      },
      (controller) => {
        controller.enqueue(chunk);
      },
    );
    const h = createHttpHarness(() =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const invoke = (): Promise<Outcome<unknown>> => {
      if (operation === 'read') {
        return h.service.readWikiSettings({
          ctx,
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        });
      }
      if (operation === 'replace') {
        return h.service.replaceSettingRecord({
          ctx,
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
          version: 1,
          value: { opaque: 'opaque-value-XYZ' },
        });
      }
      return h.service.retireSettingKey({
        ctx,
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
      });
    };
    const outcome = await invoke();
    const operationName =
      operation === 'read'
        ? 'readWikiSettings'
        : operation === 'replace'
          ? 'replaceSettingRecord'
          : 'retireSettingKey';
    assertSingleRefusal(h, outcome, {
      operation: operationName,
      event: 'settings.refused',
      level: 'warn',
      refusal: 'payload_too_large',
      field: 'bytes',
      subject: 'settings.record',
      canaries: ['opaque-value-XYZ'],
    });
    assert.equal(cancelled, true);
    assert.equal(h.service.activeStagingSessionCount(), 0);
  }
});

test('SYN-REV-02: service discards export staging when streamed 200 body breaches cap', async () => {
  let cancelled = false;
  const stream = makeStream(
    () => {
      cancelled = true;
    },
    (controller) => {
      controller.enqueue(new TextEncoder().encode(`{"padding":"${'p'.repeat(4096)}`));
    },
  );
  const h = createHttpHarness(
    () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    { clampExportMaxResponseBytes: 128 },
  );
  const outcome = await h.service.pullExportSnapshot({
    ctx,
    authority: makeAuthority(),
    wikiId: 'wiki-A',
  });
  assertSingleRefusal(h, outcome, {
    operation: 'pullExportSnapshot',
    event: 'export.page.refused',
    level: 'warn',
    refusal: 'payload_too_large',
    field: 'bytes',
    subject: 'gnosis.export.page',
  });
  assert.equal(cancelled, true);
  assert.equal(h.service.activeStagingSessionCount(), 0);
});


test('NEW-01: service cancels never-ending comment-only SSE stream at raw byte cap', async () => {
  let cancelled = false;
  const unit = `: ${'x'.repeat(1020)}\n`;
  const chunk = new TextEncoder().encode(unit.repeat(4096));
  const stream = makeStream(
    () => {
      cancelled = true;
    },
    (controller) => {
      controller.enqueue(chunk);
    },
  );
  const h = createHttpHarness(() =>
    new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  );
  const outcome = await h.service.pullChangeBatch({
    ctx,
    authority: makeAuthority(),
    wikiId: 'wiki-A',
  });
  assertSingleRefusal(h, outcome, {
    operation: 'pullChangeBatch',
    event: 'changes.refused',
    level: 'warn',
    refusal: 'payload_too_large',
    field: 'bytes',
    subject: 'changes',
  });
  assert.equal(cancelled, true);
});

test('NEW-02: settings streaming caps accept max 8KiB record/view metadata and refuse oversized bodies', async () => {
  const longWikiId = 'w'.repeat(256);
  const settingKey = 'k'.repeat(128);
  const schemaId = 's'.repeat(128);
  const longBookmark = '"'.repeat(512);
  const maxValue = makeSettingsValue(8192);
  {
    const record = {
      wiki_id: longWikiId,
      setting_key: settingKey,
      schema_id: schemaId,
      version: 1,
      value: maxValue,
      bookmark: longBookmark,
    };
    const recordText = JSON.stringify(record);
    assert.ok(Buffer.byteLength(recordText, 'utf8') > 8192);
    const h = createHttpHarness(
      () =>
        new Response(recordText, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const outcome = await h.service.replaceSettingRecord({
      ctx,
      authority: makeAuthority({ wikiId: longWikiId }),
      wikiId: longWikiId,
      settingKey,
      schemaId,
      version: 1,
      value: maxValue,
    });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) throw new Error('unreachable');
    assert.equal(outcome.value.bookmark, longBookmark);
    assert.equal(
      Buffer.byteLength(JSON.stringify(outcome.value.value), 'utf8'),
      8192,
    );
    assert.equal(h.logs.entries.length, 1);
    assert.equal(h.logs.entries[0]?.detail?.['recordCount'], 1);
    assert.equal(h.logs.entries[0]?.detail?.['bytes'], 8192);
  }
  {
    const records = Array.from({ length: 16 }, (_, index) => ({
      wiki_id: longWikiId,
      setting_key: `k${index}`.padEnd(128, 'x'),
      schema_id: schemaId,
      version: 1,
      value: maxValue,
      bookmark: longBookmark,
    }));
    const view = {
      wiki_id: longWikiId,
      bookmark: longBookmark,
      live_key_count: 16,
      records,
    };
    const viewText = JSON.stringify(view);
    assert.ok(Buffer.byteLength(viewText, 'utf8') > 100 * 1024);
    const h = createHttpHarness(
      () =>
        new Response(viewText, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const outcome = await h.service.readWikiSettings({
      ctx,
      authority: makeAuthority({ wikiId: longWikiId }),
      wikiId: longWikiId,
    });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) throw new Error('unreachable');
    assert.equal(outcome.value.liveKeyCount, 16);
    assert.equal(outcome.value.records.length, 16);
    for (const record of outcome.value.records) {
      assert.equal(Buffer.byteLength(JSON.stringify(record.value), 'utf8'), 8192);
    }
  }
  {
    const h = createHttpHarness(
      () =>
        new Response('x'.repeat(200_000), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const outcome = await h.service.readWikiSettings({
      ctx,
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    });
    assertSingleRefusal(h, outcome, {
      operation: 'readWikiSettings',
      event: 'settings.refused',
      level: 'warn',
      refusal: 'payload_too_large',
      field: 'bytes',
      subject: 'settings.record',
    });
  }
  {
    const h = createHttpHarness(
      () =>
        new Response('y'.repeat(12_000), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const outcome = await h.service.replaceSettingRecord({
      ctx,
      authority: makeAuthority(),
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'emerald',
      version: 1,
      value: {},
    });
    assertSingleRefusal(h, outcome, {
      operation: 'replaceSettingRecord',
      event: 'settings.refused',
      level: 'warn',
      refusal: 'payload_too_large',
      field: 'bytes',
      subject: 'settings.record',
    });
  }
});

test('NEW-03/D-22: HTTP export later page with large ignored unknown payload and formatting is accepted', async () => {
  const page1 = makeExportPage({
    watermark: '42',
    complete: false,
    cursor: '42:1',
    items: [documentItem('d1', 'r1')],
  });
  const page2 = makeExportPage({
    watermark: '42',
    complete: true,
    cursor: null,
    items: [
      { kind: 'future_kind', payload: { blob: 'u'.repeat(1024 * 1024) } },
      documentItem('d2', 'r2'),
    ],
  });
  let calls = 0;
  const h = createHttpHarness(() => {
    calls += 1;
    const page = calls === 1 ? page1 : page2;
    const text =
      calls === 1
        ? JSON.stringify(page)
        : `${' '.repeat(512 * 1024)}${JSON.stringify(page)}\n`;
    return new Response(text, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const outcome = await h.service.pullExportSnapshot({
    ctx,
    authority: makeAuthority(),
    wikiId: 'wiki-A',
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) throw new Error('unreachable');
  assert.equal(outcome.value.status, 'ready');
  if (outcome.value.status === 'ready') {
    assert.deepEqual(
      outcome.value.snapshot.items.map((item) => item.itemId),
      ['d1', 'd2'],
    );
    assert.equal(outcome.value.snapshot.provenance.counts.ignoredUnknown, 1);
  }
  assert.equal(h.service.activeStagingSessionCount(), 0);
});
