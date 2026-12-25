import test from 'node:test';
import assert from 'node:assert/strict';
import { getLimit, getLimitNumber } from '../../src/shared/canonical.ts';
import {
  createHarness,
  expectDeferred,
  expectRefusal,
  expectSuccess,
  makeAuthority,
  makeCtx,
  makeExportPage,
  documentItem,
  factItem,
  assertLogShape,
  type Harness,
} from './fixtures.ts';

function exportInput(
  h: Harness,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'wiki-A',
    ...overrides,
  };
}

function exportCall(h: Harness, input: Record<string, unknown>) {
  return h.port.pullExportSnapshot(
    input as unknown as Parameters<Harness['port']['pullExportSnapshot']>[0],
  );
}

test('SYN-UT-01/02: multi-page export snapshot with provenance and side-effect-free read', async () => {
  const h = createHarness();
  h.wire.exportHandler = (input) => {
    if (input.cursor === null) {
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          watermark: '42',
          complete: false,
          cursor: '42:1',
          items: [documentItem('d1', 'r7'), documentItem('d2', 'r8')],
        }),
      };
    }
    assert.equal(input.cursor, '42:1');
    return {
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '42',
        complete: true,
        cursor: null,
        items: [factItem('f1', 'r9')],
      }),
    };
  };
  const value = await expectSuccess(() => exportCall(h, exportInput(h)));
  assert.equal(value.status, 'ready');
  if (value.status !== 'ready') throw new Error('unreachable');
  const { provenance, items } = value.snapshot;
  assert.equal(provenance.wikiId, 'wiki-A');
  assert.equal(provenance.wikiName, 'Wiki wiki-A');
  assert.equal(provenance.watermark, '42');
  assert.equal(provenance.format, 'provident-graph/1');
  assert.equal(provenance.formatVersion, 1);
  assert.deepEqual(provenance.perItemRevisions, [
    { kind: 'document', itemId: 'd1', revision: 'r7' },
    { kind: 'document', itemId: 'd2', revision: 'r8' },
    { kind: 'fact', itemId: 'f1', revision: 'r9' },
  ]);
  assert.deepEqual(provenance.counts, { documents: 2, facts: 1, ignoredUnknown: 0 });
  assert.equal(provenance.capturedAt, '2026-12-22T00:00:00.000Z');
  assert.deepEqual(
    items.map((item) => [item.kind, item.itemId, item.revision]),
    [
      ['document', 'd1', 'r7'],
      ['document', 'd2', 'r8'],
      ['fact', 'f1', 'r9'],
    ],
  );
  assert.equal(h.wire.requests.length, 2);
  assert.equal(h.wire.requests[0]?.cursor, null);
  assert.equal(h.wire.requests[0]?.limit, 100);
  assert.equal(h.wire.requests[1]?.cursor, '42:1');
  assert.deepEqual(h.wire.counters, {
    changesRowsCreated: 0,
    revisionsBumped: 0,
    cursorAdvances: 0,
  });
  assert.equal(h.logs.entries.length, 1);
  assertLogShape(h.logs.entries[0]!, {
    operation: 'pullExportSnapshot',
    event: 'export.snapshot.accepted',
    level: 'info',
  });
  const acceptedDetail = h.logs.entries[0]!.detail ?? {};
  assert.equal(acceptedDetail['wikiId'], 'wiki-A');
  assert.equal(acceptedDetail['watermark'], '42');
  assert.equal(acceptedDetail['pageCount'], 2);
  assert.equal(acceptedDetail['itemCount'], 3);
  assert.equal(JSON.stringify(h.logs.entries).includes('42:1'), false);
  assert.equal(JSON.stringify(h.logs.entries).includes('r7'), false);
  assert.ok(Object.isFrozen(value.snapshot));
  assert.ok(Object.isFrozen(value.snapshot.provenance));
});

test('SYN-UT-03: single-page empty snapshot', async () => {
  const h = createHarness();
  h.wire.exportHandler = () => ({
    kind: 'ok',
    status: 200,
    body: makeExportPage({
      watermark: '0',
      complete: true,
      cursor: null,
      items: [],
    }),
  });
  const value = await expectSuccess(() => exportCall(h, exportInput(h)));
  assert.equal(value.status, 'ready');
  if (value.status !== 'ready') throw new Error('unreachable');
  assert.equal(value.snapshot.items.length, 0);
  assert.equal(value.snapshot.provenance.watermark, '0');
  assert.deepEqual(value.snapshot.provenance.perItemRevisions, []);
  assert.deepEqual(value.snapshot.provenance.counts, {
    documents: 0,
    facts: 0,
    ignoredUnknown: 0,
  });
});

test('SYN-UT-04: unknown item kinds are tolerated and ignored', async () => {
  const h = createHarness();
  h.wire.exportHandler = () => ({
    kind: 'ok',
    status: 200,
    body: makeExportPage({
      watermark: '42',
      complete: true,
      cursor: null,
      items: [
        documentItem('d1', 'r1'),
        { kind: 'ontology_instance', instance: { id: 'x', nested: { a: 1 } } },
        factItem('f1', 'r2'),
        { kind: 'future_kind', future: null },
      ],
    }),
  });
  const value = await expectSuccess(() => exportCall(h, exportInput(h)));
  assert.equal(value.status, 'ready');
  if (value.status !== 'ready') throw new Error('unreachable');
  assert.deepEqual(
    value.snapshot.items.map((item) => item.itemId),
    ['d1', 'f1'],
  );
  assert.equal(value.snapshot.provenance.counts.ignoredUnknown, 2);
  assert.equal(h.logs.entries.length, 1);
  assert.equal(h.logs.entries[0]?.event, 'export.snapshot.accepted');
});

test('SYN-UT-05/09: limit boundary values and canonical default', async () => {
  for (const requested of [1, 100, undefined] as const) {
    const h = createHarness();
    const expectedLimit = requested ?? getLimitNumber('gnosis_export_page_limit_max');
    h.wire.exportHandler = (input) => ({
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '42',
        limit: input.limit,
        complete: true,
        cursor: null,
        items: [],
      }),
    });
    const input = exportInput(h);
    if (requested !== undefined) input['limit'] = requested;
    const value = await expectSuccess(() => exportCall(h, input));
    assert.equal(value.status, 'ready');
    assert.equal(h.wire.requests[0]?.limit, expectedLimit);
  }
});

test('SYN-UT-06: additive posture returns ready on success', async () => {
  const h = createHarness();
  h.wire.exportHandler = () => ({
    kind: 'ok',
    status: 200,
    body: makeExportPage({
      watermark: '42',
      complete: true,
      cursor: null,
      items: [documentItem('d1', 'r1')],
    }),
  });
  const value = await expectSuccess(() =>
    exportCall(h, exportInput(h, { posture: 'additive' })),
  );
  assert.equal(value.status, 'ready');
});

test('SYN-UT-07/08: ontology summary and deterministic repeated exports', async () => {
  const h = createHarness();
  let ontologyVersion = 1;
  h.wire.exportHandler = () => ({
    kind: 'ok',
    status: 200,
    body: makeExportPage({
      watermark: '42',
      complete: true,
      cursor: null,
      items: [documentItem('d1', 'r1')],
      ontology: {
        version: `v${ontologyVersion}`,
        registry_schema_version: 'rs1',
        counts: { types: 3 },
      },
    }),
  });
  const first = await expectSuccess(() => exportCall(h, exportInput(h)));
  ontologyVersion = 2;
  const second = await expectSuccess(() => exportCall(h, exportInput(h)));
  assert.equal(first.status, 'ready');
  assert.equal(second.status, 'ready');
  if (first.status !== 'ready' || second.status !== 'ready') throw new Error('unreachable');
  assert.deepEqual(first.snapshot.provenance, second.snapshot.provenance);
  assert.deepEqual(first.snapshot.items, second.snapshot.items);
  assert.deepEqual(first.snapshot.ontology, {
    version: 'v1',
    registrySchemaVersion: 'rs1',
    counts: { types: 3 },
  });
  assert.deepEqual(second.snapshot.ontology, {
    version: 'v2',
    registrySchemaVersion: 'rs1',
    counts: { types: 3 },
  });
});

test('SYN-UT-15/16/17/18: malformed export operation inputs', async () => {
  const cases: {
    readonly label: string;
    readonly input: (h: Harness) => unknown;
    readonly field: string;
  }[] = [
    { label: 'null input', input: () => null, field: 'input' },
    { label: 'array input', input: () => [], field: 'input' },
    { label: 'string input', input: () => 'x', field: 'input' },
    { label: 'missing ctx', input: (h) => ({ authority: makeAuthority(), wikiId: 'wiki-A' }), field: 'ctx' },
    { label: 'missing authority', input: () => ({ ctx: makeCtx(), wikiId: 'wiki-A' }), field: 'authority' },
    { label: 'missing wikiId', input: () => ({ ctx: makeCtx(), authority: makeAuthority() }), field: 'wikiId' },
    { label: 'extra key', input: (h) => exportInput(h, { unexpected: 1 }), field: 'unexpected' },
    { label: 'wikiId wrong type', input: (h) => exportInput(h, { wikiId: 42 }), field: 'wikiId' },
    { label: 'authority null', input: (h) => exportInput(h, { authority: null }), field: 'authority' },
    { label: 'ctx empty', input: (h) => exportInput(h, { ctx: {} }), field: 'ctx' },
    { label: 'posture invalid', input: (h) => exportInput(h, { posture: 'eventual' }), field: 'posture' },
    { label: 'limit string', input: (h) => exportInput(h, { limit: '50' }), field: 'limit' },
    { label: 'limit null', input: (h) => exportInput(h, { limit: null }), field: 'limit' },
    { label: 'limit NaN', input: (h) => exportInput(h, { limit: Number.NaN }), field: 'limit' },
  ];
  for (const c of cases) {
    const h = createHarness();
    const input = c.input(h);
    await expectRefusal(h, () => exportCall(h, input as Record<string, unknown>), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: 'validation_error',
      field: c.field,
    });
    assert.equal(h.wire.requests.length, 0, c.label);
    assert.equal(h.identity.calls.length, 0, c.label);
  }
});

test('SYN-UT-19: invalid export limit bounds', async () => {
  for (const limit of [0, 101, -1, 1.5]) {
    const h = createHarness();
    await expectRefusal(
      h,
      () => exportCall(h, exportInput(h, { limit })),
      {
        operation: 'pullExportSnapshot',
        event: 'export.page.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'limit',
      },
    );
    assert.equal(h.wire.requests.length, 0);
  }
});

test('SYN-UT-20/29: authority/wiki mismatch and identity refusal propagation', async () => {
  {
    const h = createHarness();
    const input = exportInput(h, {
      authority: makeAuthority({ wikiId: 'wiki-B' }),
      wikiId: 'wiki-A',
    });
    await expectRefusal(h, () => exportCall(h, input), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: 'wiki_not_found',
      field: 'wikiId',
      subject: 'authority',
    });
    assert.equal(h.wire.requests.length, 0);
    assert.equal(h.identity.calls.length, 0);
  }
  for (const refusal of [
    'wiki_not_found',
    'unauthenticated',
    'forbidden',
    'capability_revoked',
    'rate_limited',
  ] as const) {
    const h = createHarness();
    h.identity.setRefusal(refusal);
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal,
      subject: 'authority',
    });
    assert.equal(h.wire.requests.length, 0);
    assert.equal(h.identity.calls.length, 1);
    assert.equal(h.identity.calls[0]?.action, 'wiki.read');
  }
  {
    const h = createHarness();
    h.identity.setRefusal('internal_error');
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'error',
      refusal: 'internal_error',
      subject: 'authority',
    });
  }
});

test('SYN-UT-22/23/24: malformed, inconsistent, skipped or repeated page cursors', async () => {
  const cases: {
    readonly label: string;
    readonly body: Record<string, unknown>;
    readonly setup?: (h: Harness) => void;
    readonly expectedRequests: number;
  }[] = [
    {
      label: 'malformed ordinal',
      body: makeExportPage({
        watermark: '42',
        complete: false,
        cursor: '42:not-an-ordinal',
        items: [],
      }),
      expectedRequests: 1,
    },
    {
      label: 'missing cursor',
      body: (() => {
        const page = makeExportPage({
          watermark: '42',
          complete: false,
          cursor: '42:1',
          items: [],
        });
        delete page['cursor'];
        return page;
      })(),
      expectedRequests: 1,
    },
    {
      label: 'wrong cursor type',
      body: makeExportPage({
        watermark: '42',
        complete: false,
        cursor: 42 as unknown as string,
        items: [],
      }),
      expectedRequests: 1,
    },
    {
      label: 'cursor watermark disagreement',
      body: makeExportPage({
        watermark: '42',
        complete: false,
        cursor: '41:1',
        items: [],
      }),
      expectedRequests: 1,
    },
    {
      label: 'complete true with cursor',
      body: makeExportPage({
        watermark: '42',
        complete: true,
        cursor: '42:1',
        items: [],
      }),
      expectedRequests: 1,
    },
    {
      label: 'complete false with null cursor',
      body: makeExportPage({
        watermark: '42',
        complete: false,
        cursor: null,
        items: [],
      }),
      expectedRequests: 1,
    },
    {
      label: 'skipped ordinal',
      body: makeExportPage({
        watermark: '42',
        complete: false,
        cursor: '42:2',
        items: [],
      }),
      expectedRequests: 1,
    },
    {
      label: 'repeated zero ordinal',
      body: makeExportPage({
        watermark: '42',
        complete: false,
        cursor: '42:0',
        items: [],
      }),
      expectedRequests: 1,
    },
    {
      label: 'page 1 requested-next mismatch',
      body: makeExportPage({
        watermark: '42',
        complete: false,
        cursor: '42:3',
        items: [],
      }),
      setup: (h) => {
        h.wire.exportHandler = (input) => {
          if (input.cursor === null) {
            return {
              kind: 'ok',
              status: 200,
              body: makeExportPage({
                watermark: '42',
                complete: false,
                cursor: '42:1',
                items: [],
              }),
            };
          }
          return {
            kind: 'ok',
            status: 200,
            body: makeExportPage({
              watermark: '42',
              complete: false,
              cursor: '42:3',
              items: [],
            }),
          };
        };
      },
      expectedRequests: 2,
    },
    {
      label: 'page 1 repeated cursor',
      body: makeExportPage({
        watermark: '42',
        complete: false,
        cursor: '42:1',
        items: [],
      }),
      setup: (h) => {
        h.wire.exportHandler = (input) => {
          if (input.cursor === null) {
            return {
              kind: 'ok',
              status: 200,
              body: makeExportPage({
                watermark: '42',
                complete: false,
                cursor: '42:1',
                items: [],
              }),
            };
          }
          return {
            kind: 'ok',
            status: 200,
            body: makeExportPage({
              watermark: '42',
              complete: false,
              cursor: '42:1',
              items: [],
            }),
          };
        };
      },
      expectedRequests: 2,
    },
  ];
  for (const c of cases) {
    const h = createHarness();
    if (c.setup) c.setup(h);
    else h.wire.exportHandler = () => ({ kind: 'ok', status: 200, body: c.body });
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: 'cursor_invalid',
      field: 'cursor',
      subject: 'gnosis.export.page',
    });
    assert.equal(h.wire.requests.length, c.expectedRequests, c.label);
  }
});

test('SYN-UT-25: Gnosis 400 on cursor request maps to cursor_invalid without restart', async () => {
  const h = createHarness();
  h.wire.exportHandler = (input) => {
    if (input.cursor === null) {
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          watermark: '42',
          complete: false,
          cursor: '42:1',
          items: [documentItem('d1', 'r1')],
        }),
      };
    }
    return { kind: 'refused', status: 400, upstreamRefusal: 'validation_error' };
  };
  await expectRefusal(h, () => exportCall(h, exportInput(h)), {
    operation: 'pullExportSnapshot',
    event: 'export.page.refused',
    level: 'warn',
    refusal: 'cursor_invalid',
    field: 'cursor',
    subject: 'gnosis.export.page',
  });
  assert.equal(h.wire.requests.length, 2);
  assert.equal(h.wire.requests[0]?.cursor, null);
  assert.equal(h.wire.requests[1]?.cursor, '42:1');
});

test('SYN-UT-26: Gnosis 404 maps to wiki_not_found', async () => {
  const h = createHarness();
  h.wire.exportHandler = () => ({ kind: 'refused', status: 404, upstreamRefusal: 'wiki_not_found' });
  await expectRefusal(h, () => exportCall(h, exportInput(h)), {
    operation: 'pullExportSnapshot',
    event: 'export.page.refused',
    level: 'warn',
    refusal: 'wiki_not_found',
    field: 'wikiId',
    subject: 'wiki',
  });
});

test('SYN-UT-27: direct upstream unavailability and status mapping', async () => {
  for (const mode of ['timeout', 'connection_refused', 'http_502', 'http_503'] as const) {
    const h = createHarness();
    h.faults.set('fault.gnosis.export', { kind: mode });
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.snapshot.failed',
      level: 'error',
      refusal: 'upstream_unavailable',
      subject: 'gnosis.export',
    });
    assert.equal(h.wire.requests.length, 0);
  }
  for (const status of [401, 502, 503] as const) {
    const h = createHarness();
    h.wire.exportHandler = () => ({ kind: 'refused', status, upstreamRefusal: 'engine_error' });
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.snapshot.failed',
      level: 'error',
      refusal: 'upstream_unavailable',
      subject: 'gnosis.export',
      canaries: ['secret-token-XYZ', '/host/secret/path'],
    });
  }
  for (const cause of ['timeout', 'connection', 'protocol'] as const) {
    const h = createHarness();
    h.wire.exportHandler = () => ({ kind: 'unavailable', cause });
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.snapshot.failed',
      level: 'error',
      refusal: 'upstream_unavailable',
      subject: 'gnosis.export',
    });
  }
  {
    const h = createHarness();
    h.wire.exportHandler = () => ({ kind: 'refused', status: 400, upstreamRefusal: 'validation_error' });
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: 'validation_error',
      field: 'page',
      subject: 'gnosis.export.page',
    });
  }
});

test('SYN-UT-28/29: additive backup deferral and retry pages', async () => {
  for (const mode of ['timeout', 'connection_refused', 'http_502', 'http_503', 'retry_page'] as const) {
    const h = createHarness();
    h.faults.set('fault.gnosis.export', { kind: mode });
    await expectDeferred(
      h,
      () => exportCall(h, exportInput(h, { posture: 'additive' })),
    );
  }
  {
    const h = createHarness();
    h.wire.exportHandler = (input) => {
      if (input.cursor === null) {
        return {
          kind: 'ok',
          status: 200,
          body: makeExportPage({
            watermark: '42',
            complete: false,
            cursor: '42:1',
            items: [documentItem('d1', 'r1')],
          }),
        };
      }
      return {
        kind: 'ok',
        status: 200,
        body: { retry: true, items: [], complete: false, cursor: '42:1' },
      };
    };
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.snapshot.failed',
      level: 'error',
      refusal: 'upstream_unavailable',
      subject: 'gnosis.export',
    });
  }
  {
    const h = createHarness();
    h.wire.exportHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { retry: true, items: [], complete: false, cursor: null },
    });
    await expectDeferred(
      h,
      () => exportCall(h, exportInput(h, { posture: 'additive' })),
    );
  }
  {
    const h = createHarness();
    h.wire.exportHandler = (input) => {
      if (input.cursor === null) {
        return {
          kind: 'ok',
          status: 200,
          body: makeExportPage({
            watermark: '42',
            complete: false,
            cursor: '42:1',
            items: [documentItem('d1', 'r1')],
          }),
        };
      }
      return {
        kind: 'ok',
        status: 200,
        body: {
          retry: true,
          items: [documentItem('d2', 'r2')],
          complete: true,
          cursor: null,
        },
      };
    };
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: 'validation_error',
      field: 'items',
      subject: 'gnosis.export.page',
    });
  }
});

test('SYN-UT-30/31/32: malformed export envelope and counts', async () => {
  const cases: {
    readonly body: unknown;
    readonly field: string;
    readonly refusal?: string;
    readonly subject?: string;
  }[] = [
    { body: makeExportPage({ format: 'provident-graph/2' }), field: 'format', subject: 'gnosis.export.page' },
    { body: makeExportPage({ formatVersion: 2 }), field: 'format_version', subject: 'gnosis.export.page' },
    { body: makeExportPage({ wikiId: 'wiki-B' }), field: 'wiki_id', subject: 'gnosis.export.page' },
    {
      body: (() => {
        const page = makeExportPage();
        (page['wiki'] as Record<string, unknown>)['name'] = '';
        return page;
      })(),
      field: 'wiki.name',
      subject: 'gnosis.export.page',
    },
    {
      body: (() => {
        const page = makeExportPage();
        (page['wiki'] as Record<string, unknown>)['wiki_id'] = 'wiki-B';
        return page;
      })(),
      field: 'wiki.wiki_id',
      subject: 'gnosis.export.page',
    },
    { body: makeExportPage({ watermark: '4a' }), field: 'watermark', subject: 'gnosis.export.page' },
    { body: makeExportPage({ limit: 0 }), field: 'limit', subject: 'gnosis.export.page' },
    { body: makeExportPage({ limit: 101 }), field: 'limit', subject: 'gnosis.export.page' },
    {
      body: makeExportPage({ counts: { documents: -1, facts: 0 } }),
      field: 'counts',
      subject: 'gnosis.export.page',
    },
    {
      body: makeExportPage({ counts: { documents: 0, facts: 1.5 } }),
      field: 'counts',
      subject: 'gnosis.export.page',
    },
    {
      body: (() => {
        const page = makeExportPage();
        page['items'] = { not: 'array' };
        return page;
      })(),
      field: 'items',
      subject: 'gnosis.export.page',
    },
    {
      body: makeExportPage({ complete: true, cursor: '42:1' }),
      field: 'cursor',
      refusal: 'cursor_invalid',
      subject: 'gnosis.export.page',
    },
    {
      body: makeExportPage({ complete: false, cursor: null }),
      field: 'cursor',
      refusal: 'cursor_invalid',
      subject: 'gnosis.export.page',
    },
    {
      body: makeExportPage({
        limit: 1,
        complete: true,
        cursor: null,
        items: [documentItem('d1', 'r1'), documentItem('d2', 'r2')],
      }),
      field: 'items',
      subject: 'gnosis.export.page',
    },
    { body: 'not-an-object', field: 'page', subject: 'gnosis.export.page' },
    {
      body: makeExportPage({
        ontology: { version: 'v1', registry_schema_version: 'rs1', counts: { a: -1 } },
      }),
      field: 'ontology.counts',
      subject: 'gnosis.export.page',
    },
    {
      body: { ...makeExportPage(), extra: 1 },
      field: 'page',
      subject: 'gnosis.export.page',
    },
    {
      body: (() => {
        const page = makeExportPage();
        (page['wiki'] as Record<string, unknown>)['extra'] = 1;
        return page;
      })(),
      field: 'wiki',
      subject: 'gnosis.export.page',
    },
    {
      body: makeExportPage({
        items: [{ kind: 'document', document: { id: 'd1', revision: 'r1' }, extra: 1 }],
      }),
      field: 'items[0]',
      subject: 'gnosis.export.page',
    },
    {
      body: { retry: true, items: [], complete: false, cursor: null, extra: 1 },
      field: 'page',
      subject: 'gnosis.export.page',
    },
    {
      body: { ...makeExportPage(), retry: false },
      field: 'retry',
      subject: 'gnosis.export.page',
    },
  ];
  for (const c of cases) {
    const h = createHarness();
    h.wire.exportHandler = () => ({ kind: 'ok', status: 200, body: c.body });
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: c.refusal ?? 'validation_error',
      field: c.field,
      subject: c.subject,
    });
  }
});

test('SYN-33/34/69: malformed export item shapes and counts reconciliation', async () => {
  const cases: {
    readonly label: string;
    readonly page: Record<string, unknown>;
    readonly field: string;
  }[] = [
    {
      label: 'item missing kind',
      page: makeExportPage({ items: [{ document: { id: 'd1', revision: 'r1' } }] }),
      field: 'items[0].kind',
    },
    {
      label: 'item kind wrong type',
      page: makeExportPage({ items: [{ kind: 42 }] }),
      field: 'items[0].kind',
    },
    {
      label: 'non-object item',
      page: makeExportPage({ items: [42] }),
      field: 'items[0]',
    },
    {
      label: 'document member missing',
      page: makeExportPage({ items: [{ kind: 'document' }] }),
      field: 'items[0].document',
    },
    {
      label: 'document member not object',
      page: makeExportPage({ items: [{ kind: 'document', document: [] }] }),
      field: 'items[0].document',
    },
    {
      label: 'document missing id',
      page: makeExportPage({ items: [{ kind: 'document', document: { revision: 'r1' } }] }),
      field: 'items[0].document.id',
    },
    {
      label: 'document missing revision',
      page: makeExportPage({ items: [{ kind: 'document', document: { id: 'd1' } }] }),
      field: 'items[0].document.revision',
    },
    {
      label: 'fact null',
      page: makeExportPage({ items: [{ kind: 'fact', fact: null }] }),
      field: 'items[0].fact',
    },
    {
      label: 'fact missing revision',
      page: makeExportPage({ items: [{ kind: 'fact', fact: { id: 'f1' } }] }),
      field: 'items[0].fact.revision',
    },
    {
      label: 'spoofed document counts',
      page: makeExportPage({
        items: [documentItem('d1', 'r1')],
        counts: { documents: 2, facts: 0 },
      }),
      field: 'counts',
    },
    {
      label: 'spoofed fact counts',
      page: makeExportPage({
        items: [documentItem('d1', 'r1')],
        counts: { documents: 1, facts: 1 },
      }),
      field: 'counts',
    },
  ];
  for (const c of cases) {
    const h = createHarness();
    h.wire.exportHandler = () => ({ kind: 'ok', status: 200, body: c.page });
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: 'validation_error',
      field: c.field,
      subject: 'gnosis.export.page',
    });
  }
});

test('SYN-UT-35: watermark drift discards earlier pages and restarts at ordinal 0', async () => {
  const h = createHarness();
  h.wire.exportHandler = (input, index) => {
    if (index === 0) {
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          watermark: '42',
          complete: false,
          cursor: '42:1',
          items: [documentItem('d1', 'r1')],
        }),
      };
    }
    if (index === 1) {
      assert.equal(input.cursor, '42:1');
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          watermark: '43',
          complete: false,
          cursor: '43:2',
          items: [documentItem('d2', 'r2')],
        }),
      };
    }
    assert.equal(input.cursor, null);
    return {
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '43',
        complete: true,
        cursor: null,
        items: [documentItem('d3', 'r3')],
      }),
    };
  };
  const value = await expectSuccess(() => exportCall(h, exportInput(h)));
  assert.equal(value.status, 'ready');
  if (value.status !== 'ready') throw new Error('unreachable');
  assert.equal(value.snapshot.provenance.watermark, '43');
  assert.deepEqual(
    value.snapshot.items.map((item) => item.itemId),
    ['d3'],
  );
  assert.equal(h.wire.requests.length, 3);
  assert.equal(h.wire.requests[2]?.cursor, null);
  assert.equal(h.logs.entries.length, 2);
  const restartLog = h.logs.entries[0]!;
  assertLogShape(restartLog, {
    operation: 'pullExportSnapshot',
    event: 'export.watermark.restart',
    level: 'warn',
  });
  assert.equal(restartLog.detail?.['previousWatermark'], '42');
  assert.equal(restartLog.detail?.['newWatermark'], '43');
  assert.equal(restartLog.detail?.['restartCount'], 1);
  assert.equal(h.logs.entries[1]?.event, 'export.snapshot.accepted');
});

test('SYN-UT-36: repeated watermark drift exhausts restart budget with bounded attempts', async () => {
  function handler() {
    return (input: { cursor: string | null }, index: number) => {
      if (input.cursor === null) {
        const watermark = String(50 + index / 2);
        return {
          kind: 'ok' as const,
          status: 200 as const,
          body: makeExportPage({
            watermark,
            complete: false,
            cursor: `${watermark}:1`,
            items: [documentItem(`d-${index}`, `r-${index}`)],
          }),
        };
      }
      const watermark = String(51 + (index - 1) / 2);
      return {
        kind: 'ok' as const,
        status: 200 as const,
        body: makeExportPage({
          watermark,
          complete: false,
          cursor: `${watermark}:2`,
          items: [documentItem(`d-${index}`, `r-${index}`)],
        }),
      };
    };
  }
  {
    const h = createHarness({ maxWatermarkRestarts: 2 });
    h.wire.exportHandler = handler() as never;
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.snapshot.failed',
      level: 'error',
      refusal: 'upstream_unavailable',
      subject: 'gnosis.export',
      extraLogs: 2,
    });
    assert.equal(h.wire.requests.length, 6);
  }
  {
    const h = createHarness({ maxWatermarkRestarts: 2 });
    h.wire.exportHandler = handler() as never;
    await expectDeferred(
      h,
      () => exportCall(h, exportInput(h, { posture: 'additive' })),
      { extraLogs: 2 },
    );
    assert.equal(h.wire.requests.length, 6);
  }
});

test('SYN-IT-20/UT-37: large documents paginate with no per-page byte cap (D-22)', async () => {
  assert.equal(getLimit('gnosis_export_page_bytes_max').status, 'not_applicable');
  const h = createHarness();
  const large = 'z'.repeat(256 * 1024);
  h.wire.exportHandler = (input) => {
    if (input.cursor === null) {
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          watermark: '42',
          limit: 100,
          complete: false,
          cursor: '42:1',
          items: [documentItem('d1', 'r1', { body: large })],
        }),
      };
    }
    return {
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '42',
        limit: 100,
        complete: true,
        cursor: null,
        items: [documentItem('d2', 'r2', { body: large })],
      }),
    };
  };
  const value = await expectSuccess(() => exportCall(h, exportInput(h)));
  assert.equal(value.status, 'ready');
  if (value.status !== 'ready') throw new Error('unreachable');
  assert.equal(value.snapshot.items.length, 2);
  assert.equal(value.snapshot.items[0]?.payload['body'], large);
  assert.equal(h.logs.entries.length, 1);
  assert.equal(h.logs.entries[0]?.event, 'export.snapshot.accepted');
});

test('SYN-45/58: concurrent export sessions do not cross-splice', async () => {
  const h = createHarness();
  let firstCount = 0;
  let releaseSecond: (() => void) | undefined;
  const secondArrived = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  h.wire.exportHandler = async (input) => {
    if (input.wikiId === 'wiki-B') {
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          wikiId: 'wiki-B',
          watermark: '60',
          complete: true,
          cursor: null,
          items: [documentItem('c1', 'rc1')],
        }),
      };
    }
    if (input.cursor === null) {
      const assigned = firstCount;
      firstCount += 1;
      if (assigned === 0) {
        await secondArrived;
        return {
          kind: 'ok',
          status: 200,
          body: makeExportPage({
            watermark: '60',
            complete: false,
            cursor: '60:1',
            items: [documentItem('a1', 'ra1')],
          }),
        };
      }
      releaseSecond?.();
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          watermark: '61',
          complete: false,
          cursor: '61:1',
          items: [documentItem('b1', 'rb1')],
        }),
      };
    }
    if (input.cursor === '60:1') {
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          watermark: '60',
          complete: true,
          cursor: null,
          items: [documentItem('a2', 'ra2')],
        }),
      };
    }
    assert.equal(input.cursor, '61:1');
    return {
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '61',
        complete: true,
        cursor: null,
        items: [documentItem('b2', 'rb2')],
      }),
    };
  };

  const ctxA = makeCtx({ requestId: 'req-A', correlationId: 'corr-A' });
  const ctxB = makeCtx({ requestId: 'req-B', correlationId: 'corr-B' });
  const ctxC = makeCtx({ requestId: 'req-C', correlationId: 'corr-C' });
  const results = await Promise.all([
    expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: ctxA,
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    ),
    expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: ctxB,
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    ),
    expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: ctxC,
        authority: makeAuthority({
          wikiId: 'wiki-B',
          tenantId: 'tenant-B',
          authorityRef: 'auth-wiki-B',
        }),
        wikiId: 'wiki-B',
      }),
    ),
  ]);
  const wikiAResults = results.slice(0, 2);
  const watermarks = wikiAResults.map((r) =>
    r.status === 'ready' ? r.snapshot.provenance.watermark : 'none',
  );
  assert.deepEqual(watermarks.sort(), ['60', '61']);
  for (const result of wikiAResults) {
    assert.equal(result.status, 'ready');
    if (result.status !== 'ready') throw new Error('unreachable');
    const wm = result.snapshot.provenance.watermark;
    const ids = result.snapshot.items.map((item) => item.itemId);
    if (wm === '60') assert.deepEqual(ids, ['a1', 'a2']);
    else assert.deepEqual(ids, ['b1', 'b2']);
  }
  const wikiB = results[2];
  assert.equal(wikiB.status, 'ready');
  if (wikiB.status !== 'ready') throw new Error('unreachable');
  assert.equal(wikiB.snapshot.provenance.wikiId, 'wiki-B');
  assert.deepEqual(wikiB.snapshot.items.map((i) => i.itemId), ['c1']);
  assert.equal(h.wire.counters.changesRowsCreated, 0);
  assert.equal(h.logs.entries.length, 3);
  const acceptedLogs = h.logs.entries.filter((e) => e.event === 'export.snapshot.accepted');
  assert.equal(acceptedLogs.length, 3);
  assert.deepEqual(
    acceptedLogs.map((e) => e.correlationId).sort(),
    ['corr-A', 'corr-B', 'corr-C'],
  );
});

test('SYN-UT-57/61: export reads are side-effect-free and consecutive watermarks do not merge', async () => {
  const h = createHarness();
  let watermark = '42';
  h.wire.exportHandler = () => ({
    kind: 'ok',
    status: 200,
    body: makeExportPage({
      watermark,
      complete: true,
      cursor: null,
      items: [documentItem(`d-${watermark}`, `r-${watermark}`)],
    }),
  });
  const first = await expectSuccess(() => exportCall(h, exportInput(h)));
  watermark = '43';
  const second = await expectSuccess(() => exportCall(h, exportInput(h)));
  assert.equal(first.status, 'ready');
  assert.equal(second.status, 'ready');
  if (first.status !== 'ready' || second.status !== 'ready') throw new Error('unreachable');
  assert.equal(first.snapshot.provenance.watermark, '42');
  assert.equal(second.snapshot.provenance.watermark, '43');
  assert.deepEqual(
    second.snapshot.items.map((i) => i.itemId),
    ['d-43'],
  );
  assert.deepEqual(h.wire.counters, {
    changesRowsCreated: 0,
    revisionsBumped: 0,
    cursorAdvances: 0,
  });
});


test('SYN-REV-02/07/NEW-03: export requests use total raw staged-byte guard and map stream refusal variant', async () => {
  {
    const h = createHarness();
    h.wire.exportHandler = (input) => {
      if (input.cursor === null) {
        return {
          kind: 'ok',
          status: 200,
          body: makeExportPage({
            watermark: '42',
            complete: false,
            cursor: '42:1',
            items: [documentItem('d1', 'r1')],
          }),
        };
      }
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          watermark: '42',
          complete: true,
          cursor: null,
          items: [],
        }),
      };
    };
    await expectSuccess(() => exportCall(h, exportInput(h)));
    const maxBytes = getLimitNumber('gnosis_export_staged_bytes_max');
    assert.equal(h.wire.requests[0]?.maxResponseBytes, maxBytes);
    assert.equal(h.wire.requests[1]?.maxResponseBytes, maxBytes);
  }
  {
    const h = createHarness();
    h.wire.exportHandler = () => ({
      kind: 'refusal',
      refusal: 'payload_too_large',
      field: 'bytes',
      subject: 'gnosis.export.page',
      detail: { stage: 'stream', bytes: 123 },
    });
    await expectRefusal(h, () => exportCall(h, exportInput(h)), {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: 'payload_too_large',
      field: 'bytes',
      subject: 'gnosis.export.page',
    });
  }
});
