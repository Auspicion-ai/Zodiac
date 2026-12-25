import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHarness,
  expectRefusal,
  expectSuccess,
  makeAuthority,
  makeCtx,
  makeExportPage,
  sseEvent,
  assertLogShape,
} from './fixtures.ts';
import { FeedCursorCodec, compareUpstreamCursors } from '../../src/gnosis-sync/changes/feed-cursor.ts';
import type { FeedCursor } from '../../src/gnosis-sync/ports/gnosis-export-port.ts';

const codec = new FeedCursorCodec('test-feed-cursor-signing-key-v1-strong');

function cursorFor(upstream: string, wikiId = 'wiki-A', tenantId = 'tenant-A'): FeedCursor {
  return codec.encode({ tenantId, wikiId, upstreamCursor: upstream });
}

function changeInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'wiki-A',
    ...overrides,
  };
}

test('SYN-UT-09/10: change-feed happy paths, cursor binding and monotonic events', async () => {
  {
    const h = createHarness();
    h.wire.changeHandler = (input) => {
      assert.equal(input.since, 'c9');
      return {
        kind: 'ok',
        status: 200,
        body: {
          events: [
            sseEvent('c10', { revision: 'r10', payload: { doc: 'd1' } }),
            sseEvent('c11', { kind: 'future.event', payload: { opaque: true } }),
            sseEvent('c12', { revision: 'r12' }),
          ],
          hasMore: false,
        },
      };
    };
    const since = cursorFor('c9');
    const batch = await expectSuccess(() =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        since,
      }),
    );
    assert.equal(batch.wikiId, 'wiki-A');
    assert.equal(batch.events.length, 3);
    assert.equal(batch.hasMore, false);
    const decodedCursors = batch.events.map((event) => {
      const decoded = codec.decode(event.cursor, { tenantId: 'tenant-A', wikiId: 'wiki-A' });
      assert.equal(decoded.ok, true);
      if (!decoded.ok) throw new Error('unreachable');
      return decoded.value.upstreamCursor;
    });
    assert.deepEqual(decodedCursors, ['c10', 'c11', 'c12']);
    assert.equal(batch.nextCursor, batch.events[2]?.cursor);
    assert.equal(batch.events[0]?.revision, 'r10');
    assert.deepEqual(batch.events[0]?.payload, { doc: 'd1' });
    assert.equal(batch.events[1]?.kind, 'future.event');
    assert.deepEqual(batch.events[1]?.payload, { opaque: true });
    assert.deepEqual(h.wire.counters, {
      changesRowsCreated: 0,
      revisionsBumped: 0,
      cursorAdvances: 0,
    });
    assert.equal(h.logs.entries.length, 1);
    assertLogShape(h.logs.entries[0]!, {
      operation: 'pullChangeBatch',
      event: 'changes.batch.accepted',
      level: 'info',
    });
    const detail = h.logs.entries[0]!.detail ?? {};
    assert.equal(detail['eventCount'], 3);
    assert.equal(detail['nextCursorPresent'], true);
    assert.equal(detail['hasMore'], false);
    assert.equal(JSON.stringify(h.logs.entries).includes('c10'), false);
    assert.equal(JSON.stringify(h.logs.entries).includes('c9'), false);
  }
  {
    const h = createHarness();
    h.wire.changeHandler = (input) => {
      assert.equal(input.since, null);
      return {
        kind: 'ok',
        status: 200,
        body: { events: [sseEvent('c1'), sseEvent('c2')], hasMore: true },
      };
    };
    const batch = await expectSuccess(() =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(batch.hasMore, true);
    assert.equal(batch.events.length, 2);
    const decoded = codec.decode(batch.nextCursor, { tenantId: 'tenant-A', wikiId: 'wiki-A' });
    assert.equal(decoded.ok, true);
    if (decoded.ok) assert.equal(decoded.value.upstreamCursor, 'c2');
  }
  {
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { events: [], hasMore: false },
    });
    const batch = await expectSuccess(() =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(batch.events.length, 0);
    const decoded = codec.decode(batch.nextCursor, { tenantId: 'tenant-A', wikiId: 'wiki-A' });
    assert.equal(decoded.ok, true);
    if (decoded.ok) assert.equal(decoded.value.upstreamCursor, '');
  }
});

test('SYN-UT-14/39: input validation and authority/action binding', async () => {
  const cases: {
    readonly input: (h: ReturnType<typeof createHarness>) => unknown;
    readonly field: string;
  }[] = [
    { input: () => null, field: 'input' },
    { input: () => [], field: 'input' },
    { input: () => ({ authority: makeAuthority(), wikiId: 'wiki-A' }), field: 'ctx' },
    { input: () => ({ ctx: makeCtx(), wikiId: 'wiki-A' }), field: 'authority' },
    { input: () => ({ ctx: makeCtx(), authority: makeAuthority() }), field: 'wikiId' },
    { input: () => changeInput({ extra: true }), field: 'extra' },
    { input: () => changeInput({ wikiId: 42 }), field: 'wikiId' },
    { input: () => changeInput({ ctx: {} }), field: 'ctx' },
    { input: () => changeInput({ authority: null }), field: 'authority' },
  ];
  for (const c of cases) {
    const h = createHarness();
    const input = c.input(h);
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch(
          input as unknown as Parameters<typeof h.port.pullChangeBatch>[0],
        ),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: c.field,
      },
    );
    assert.equal(h.wire.requests.length, 0);
    assert.equal(h.identity.calls.length, 0);
  }
  {
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { events: [sseEvent('c1')], hasMore: false },
    });
    await expectSuccess(() =>
      h.port.pullChangeBatch({ ctx: makeCtx(), authority: makeAuthority(), wikiId: 'wiki-A' }),
    );
    assert.equal(h.identity.calls[0]?.action, 'wiki.read');
  }
  {
    const h = createHarness();
    const input = changeInput({
      authority: makeAuthority({ wikiId: 'wiki-B' }),
      wikiId: 'wiki-A',
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch(
          input as unknown as Parameters<typeof h.port.pullChangeBatch>[0],
        ),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'wiki_not_found',
        field: 'wikiId',
        subject: 'authority',
      },
    );
    assert.equal(h.wire.requests.length, 0);
  }
  {
    const h = createHarness();
    h.identity.setRefusal('unauthenticated');
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'unauthenticated',
        subject: 'authority',
      },
    );
    assert.equal(h.wire.requests.length, 0);
  }
});

test('SYN-UT-38/50: malformed, foreign, type-confused and settings-bookmark since cursors', async () => {
  const foreign = cursorFor('c10', 'wiki-B', 'tenant-A');
  const cases: unknown[] = [
    'not-a-cursor',
    foreign,
    'b-77',
    { cursor: 'c10' },
    42,
    null,
  ];
  for (const since of cases) {
    const h = createHarness();
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          since: since as FeedCursor,
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'cursor_invalid',
        field: 'since',
        subject: 'changes',
        canaries: ['not-a-cursor', 'b-77'],
      },
    );
    assert.equal(h.wire.requests.length, 0);
    assert.equal(h.identity.calls.length, 0);
  }
  {
    const decoded = codec.decode('synfc1.%%%', { tenantId: 'tenant-A', wikiId: 'wiki-A' });
    assert.equal(decoded.ok, false);
    if (!decoded.ok) assert.equal(decoded.refusal, 'cursor_invalid');
  }
  assert.ok(compareUpstreamCursors('c10', 'c11') < 0);
  assert.ok(compareUpstreamCursors('c9', 'c10') < 0);
  assert.ok(compareUpstreamCursors('c11', 'c10') > 0);
  assert.equal(compareUpstreamCursors('c10', 'c10'), 0);
  assert.ok(compareUpstreamCursors('9', '10') < 0);
});

test('SYN-UT-41/42: malformed SSE events and non-monotonic cursors', async () => {
  const cases: {
    readonly label: string;
    readonly events: readonly unknown[];
    readonly field: string;
    readonly since?: string;
  }[] = [
    {
      label: 'event missing cursor',
      events: [{ kind: 'document.updated', payload: {} }],
      field: 'cursor',
    },
    {
      label: 'event missing kind',
      events: [{ cursor: 'c1', payload: {} }],
      field: 'kind',
    },
    {
      label: 'event cursor wrong type',
      events: [{ cursor: 42, kind: 'x', payload: {} }],
      field: 'cursor',
    },
    {
      label: 'event kind wrong type',
      events: [{ cursor: 'c1', kind: 42, payload: {} }],
      field: 'kind',
    },
    {
      label: 'non-JSON event',
      events: ['not-json'],
      field: 'event',
    },
    {
      label: 'event revision wrong type',
      events: [{ cursor: 'c1', kind: 'x', revision: 42, payload: {} }],
      field: 'revision',
    },
    {
      label: 'event payload wrong type',
      events: [{ cursor: 'c1', kind: 'x', payload: [] }],
      field: 'payload',
    },
    {
      label: 'event extra field',
      events: [{ cursor: 'c1', kind: 'x', payload: {}, extra: 1 }],
      field: 'event',
    },
    {
      label: 'decreasing cursor',
      events: [sseEvent('c11'), sseEvent('c10')],
      field: 'cursor',
      since: 'c10',
    },
    {
      label: 'duplicate cursor',
      events: [sseEvent('c11'), sseEvent('c11')],
      field: 'cursor',
      since: 'c10',
    },
    {
      label: 'cursor equal to since',
      events: [sseEvent('c9')],
      field: 'cursor',
      since: 'c9',
    },
  ];
  for (const c of cases) {
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { events: c.events, hasMore: false },
    });
    const input: Record<string, unknown> = {
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    };
    if (c.since !== undefined) input['since'] = cursorFor(c.since);
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch(
          input as unknown as Parameters<typeof h.port.pullChangeBatch>[0],
        ),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: c.field,
        subject: 'changes',
      },
    );
    assert.equal(h.wire.requests.length, 1, c.label);
  }
});

test('SYN-UT-40/62/70: retention floor and pruned event-log cursor yield resync_required', async () => {
  for (const upstreamRefusal of ['resync_required', 'pruned_cursor']) {
    const h = createHarness();
    h.wire.feedCursor = 'prior-cursor';
    h.wire.changeHandler = () => ({
      kind: 'refused',
      status: 409,
      upstreamRefusal,
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          since: cursorFor('old'),
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'resync_required',
        subject: 'changes',
      },
    );
    assert.equal(h.wire.feedCursor, 'prior-cursor');
    assert.equal(h.wire.requests.length, 1);
  }
  {
    const h = createHarness();
    h.faults.set('fault.gnosis.changes', { kind: 'retention_floor' });
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          since: cursorFor('old'),
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'resync_required',
        subject: 'changes',
      },
    );
    assert.equal(h.wire.requests.length, 0);
  }
  {
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'refused',
      status: 409,
      upstreamRefusal: 'resync_required',
    });
    h.wire.exportHandler = () => ({
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '70',
        complete: true,
        cursor: null,
        items: [
          { kind: 'document', document: { id: 'd1', revision: 'r1' } },
          { kind: 'fact', fact: { id: 'f1', revision: 'r2' } },
        ],
      }),
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          since: cursorFor('old'),
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'resync_required',
        subject: 'changes',
      },
    );
    const rebuilt = await expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(rebuilt.status, 'ready');
    if (rebuilt.status === 'ready') {
      assert.equal(rebuilt.snapshot.provenance.watermark, '70');
      assert.equal(rebuilt.snapshot.items.length, 2);
    }
  }
});

test('SYN-UT-43/59: change-feed upstream unavailable and wire status mapping', async () => {
  for (const mode of [
    'timeout',
    'connection_refused',
    'http_502',
    'http_503',
    'malformed_sse',
  ] as const) {
    const h = createHarness();
    h.faults.set('fault.gnosis.changes', { kind: mode });
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'error',
        refusal: 'upstream_unavailable',
        subject: 'gnosis.changes',
      },
    );
  }
  for (const result of [
    { kind: 'unavailable', cause: 'timeout' },
    { kind: 'unavailable', cause: 'connection' },
    { kind: 'unavailable', cause: 'protocol' },
    { kind: 'refused', status: 401, upstreamRefusal: 'unauthenticated' },
    { kind: 'refused', status: 502, upstreamRefusal: 'engine_error' },
    { kind: 'refused', status: 503, upstreamRefusal: 'persistence_unavailable' },
  ] as const) {
    const h = createHarness();
    h.wire.changeHandler = () => result;
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'error',
        refusal: 'upstream_unavailable',
        subject: 'gnosis.changes',
        canaries: ['secret-token-XYZ', '/host/secret/path'],
      },
    );
  }
  {
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'refused',
      status: 400,
      upstreamRefusal: 'validation_error',
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          since: cursorFor('c9'),
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'cursor_invalid',
        field: 'since',
        subject: 'changes',
      },
    );
  }
  {
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'refused',
      status: 404,
      upstreamRefusal: 'wiki_not_found',
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'wiki_not_found',
        field: 'wikiId',
        subject: 'wiki',
      },
    );
  }
  {
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'unavailable',
      cause: 'protocol',
    });
    // prior cursor stays unchanged after aborted SSE path
    h.wire.feedCursor = 'prior-cursor';
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'error',
        refusal: 'upstream_unavailable',
        subject: 'gnosis.changes',
      },
    );
    assert.equal(h.wire.feedCursor, 'prior-cursor');
  }
});

test('SYN-UT-65/66: change-batch event and byte bounds', async () => {
  {
    const h = createHarness();
    const events = Array.from({ length: 1001 }, (_, index) =>
      sseEvent(`e${index + 1}`),
    );
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { events, hasMore: true },
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'payload_too_large',
        field: 'events',
        subject: 'changes',
      },
    );
    assert.equal(h.wire.requests.length, 1);
  }
  {
    const h = createHarness();
    const bigPayload = 'q'.repeat(16 * 1024 * 1024 + 1024);
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: {
        events: [sseEvent('c1', { payload: { blob: bigPayload } })],
        hasMore: false,
      },
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'payload_too_large',
        field: 'bytes',
        subject: 'changes',
      },
    );
    assert.equal(h.wire.requests.length, 1);
  }
});

test('SYN-UT-67: GET /changes side-effect-free happy, aborted, floor and pruned paths', async () => {
  const h = createHarness();
  h.wire.feedCursor = 'prior-cursor';
  const before = JSON.stringify(h.wire.engineSnapshot());

  h.wire.changeHandler = () => ({
    kind: 'ok',
    status: 200,
    body: { events: [sseEvent('c1'), sseEvent('c2')], hasMore: false },
  });
  await expectSuccess(() =>
    h.port.pullChangeBatch({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
      since: cursorFor('c0'),
    }),
  );
  assert.equal(JSON.stringify(h.wire.engineSnapshot()), before);

  h.wire.changeHandler = () => ({ kind: 'unavailable', cause: 'protocol' });
  await expectRefusal(
    h,
    () =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        since: cursorFor('c2'),
      }),
    {
      operation: 'pullChangeBatch',
      event: 'changes.refused',
      level: 'error',
      refusal: 'upstream_unavailable',
      subject: 'gnosis.changes',
    },
  );
  assert.equal(JSON.stringify(h.wire.engineSnapshot()), before);

  h.wire.changeHandler = () => ({
    kind: 'refused',
    status: 409,
    upstreamRefusal: 'resync_required',
  });
  await expectRefusal(
    h,
    () =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        since: cursorFor('old'),
      }),
    {
      operation: 'pullChangeBatch',
      event: 'changes.refused',
      level: 'warn',
      refusal: 'resync_required',
      subject: 'changes',
    },
  );
  assert.equal(JSON.stringify(h.wire.engineSnapshot()), before);
  assert.equal(h.wire.counters.changesRowsCreated, 0);
  assert.equal(h.wire.counters.revisionsBumped, 0);
  assert.equal(h.wire.counters.cursorAdvances, 0);
});

test('SYN-UT-60: pull-based /changes discipline adds no cadence or notification policy', async () => {
  const h = createHarness();
  h.wire.changeHandler = () => ({
    kind: 'ok',
    status: 200,
    body: { events: [sseEvent('c1'), sseEvent('c2')], hasMore: false },
  });
  const started = Date.now();
  const batch = await expectSuccess(() =>
    h.port.pullChangeBatch({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    }),
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 10_000, 'change pull should not wait for a notification batch delay');
  assert.equal(batch.events.length, 2);
  assert.equal(h.logs.entries.length, 1);
  assert.equal(h.logs.entries[0]?.event, 'changes.batch.accepted');
  assert.equal(
    JSON.stringify(h.logs.entries).toLowerCase().includes('notification'),
    false,
  );
});



test('SYN-REV-03: FeedCursor is HMAC-authenticated; tamper/rebind/foreign-key/legacy tokens refused', async () => {
  const key = 'test-feed-cursor-signing-key-v1-strong';
  const codec = new FeedCursorCodec(key);
  assert.throws(() => new FeedCursorCodec(''));
  assert.throws(() => new FeedCursorCodec('   '));
  const valid = codec.encode({
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    upstreamCursor: 'c10',
  });
  const token = String(valid);
  const prefix = 'synfc2.';
  assert.ok(token.startsWith(prefix));
  const [payloadPart, macPart] = token.slice(prefix.length).split('.');
  assert.ok(payloadPart && macPart);
  const flip = (value: string): string => {
    const first = value[0] === 'A' ? 'B' : 'A';
    return first + value.slice(1);
  };
  const tamperedPayload = `${prefix}${flip(payloadPart!)}.${macPart}`;
  const tamperedMac = `${prefix}${payloadPart}.${flip(macPart!)}`;
  for (const candidate of [
    tamperedPayload,
    tamperedMac,
    `${prefix}${payloadPart}`,
    `${prefix}${payloadPart}.${macPart}.extra`,
    `synfc1.${payloadPart}.${macPart}`,
    'b-77',
  ]) {
    const decoded = codec.decode(candidate, { tenantId: 'tenant-A', wikiId: 'wiki-A' });
    assert.equal(decoded.ok, false, candidate);
    if (!decoded.ok) assert.equal(decoded.refusal, 'cursor_invalid');
  }
  const otherKeyCodec = new FeedCursorCodec('different-feed-cursor-signing-key-v2-strong');
  const foreignKeyToken = otherKeyCodec.encode({
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    upstreamCursor: 'c10',
  });
  assert.equal(
    codec.decode(foreignKeyToken, { tenantId: 'tenant-A', wikiId: 'wiki-A' }).ok,
    false,
  );
  const reboundWiki = codec.encode({
    tenantId: 'tenant-A',
    wikiId: 'wiki-B',
    upstreamCursor: 'c10',
  });
  assert.equal(
    codec.decode(reboundWiki, { tenantId: 'tenant-A', wikiId: 'wiki-A' }).ok,
    false,
  );
  const reboundTenant = codec.encode({
    tenantId: 'tenant-B',
    wikiId: 'wiki-A',
    upstreamCursor: 'c10',
  });
  assert.equal(
    codec.decode(reboundTenant, { tenantId: 'tenant-A', wikiId: 'wiki-A' }).ok,
    false,
  );

  {
    const h = createHarness();
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          since: tamperedPayload as FeedCursor,
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'cursor_invalid',
        field: 'since',
        subject: 'changes',
      },
    );
    assert.equal(h.wire.requests.length, 0);
  }
});

test('SYN-REV-07: /changes response body rejects unknown fields', async () => {
  const h = createHarness();
  h.wire.changeHandler = () => ({
    kind: 'ok',
    status: 200,
    body: { events: [], hasMore: false, extra: 1 } as never,
  });
  await expectRefusal(
    h,
    () =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    {
      operation: 'pullChangeBatch',
      event: 'changes.refused',
      level: 'warn',
      refusal: 'validation_error',
      field: 'events',
      subject: 'changes',
    },
  );
});
