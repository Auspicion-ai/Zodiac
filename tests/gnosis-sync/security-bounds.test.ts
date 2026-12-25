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
  makeSettingsValue,
  assertLogShape,
  IdentityFixture,
  WireFixture,
  ClockFixture,
  IdSourceFixture,
  LogSink,
  ToggleFaultSeam,
  TEST_CURSOR_SIGNING_KEY,
} from './fixtures.ts';
import { createGnosisSync } from '../../src/gnosis-sync/composition.ts';
import { FeedCursorCodec } from '../../src/gnosis-sync/changes/feed-cursor.ts';
import { WatermarkSession } from '../../src/gnosis-sync/export/watermark-session.ts';
import type { Outcome } from '../../src/gnosis-sync/ports/gnosis-export-port.ts';
import { ExportPageValidator } from '../../src/gnosis-sync/export/export-validator.ts';
import { SyncRefusalSignal } from '../../src/gnosis-sync/errors/refusal-mapping.ts';

test('SYN-UT-63/IT-34: staged export bytes bound discards staging without artifact', async () => {
  const h = createHarness();
  const maxBytes = getLimitNumber('gnosis_export_staged_bytes_max');
  assert.equal(maxBytes, 268435456);
  const big = 'm'.repeat(16 * 1024 * 1024);
  h.wire.exportHandler = (input, index) => {
    assert.equal(input.cursor, index === 0 ? null : '42:' + String(index));
    return {
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '42',
        complete: false,
        cursor: `42:${index + 1}`,
        items: [documentItem(`d${index}`, `r${index}`, { body: big })],
      }),
    };
  };
  await expectRefusal(
    h,
    () =>
      h.port.pullExportSnapshot({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: 'payload_too_large',
      field: 'bytes',
      subject: 'gnosis.export.page',
    },
  );
  assert.equal(h.wire.requests.length, 16);
  assert.equal(h.service.activeStagingSessionCount(), 0);
  assert.equal(h.logs.entries.filter((e) => e.event === 'export.snapshot.accepted').length, 0);
  assert.equal(h.wire.counters.changesRowsCreated, 0);
});

test('SYN-UT-64/IT-34: endless advancing distinct cursors refuse at gnosis_export_pages_max', async () => {
  const h = createHarness();
  assert.equal(getLimitNumber('gnosis_export_pages_max'), 10000);
  h.wire.exportHandler = (_input, index) => ({
    kind: 'ok',
    status: 200,
    body: makeExportPage({
      watermark: '42',
      limit: 100,
      complete: false,
      cursor: `42:${index + 1}`,
      items: [],
    }),
  });
  await expectRefusal(
    h,
    () =>
      h.port.pullExportSnapshot({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    {
      operation: 'pullExportSnapshot',
      event: 'export.page.refused',
      level: 'warn',
      refusal: 'payload_too_large',
      field: 'pages',
      subject: 'gnosis.export.page',
    },
  );
  assert.equal(h.wire.requests.length, 10000);
  assert.equal(h.logs.entries.length, 1);
});

test('SYN-UT-53: unexpected wire/logger faults produce internal_error without uncaught throw', async () => {
  {
    const h = createHarness();
    h.wire.exportHandler = () => {
      throw new Error('secret-token-XYZ /host/secret/path raw-body');
    };
    await expectRefusal(
      h,
      () =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullExportSnapshot',
        event: 'sync.internal_error',
        level: 'error',
        refusal: 'internal_error',
        subject: 'internal',
        canaries: ['secret-token-XYZ', '/host/secret/path', 'raw-body'],
      },
    );
  }
  {
    const h = createHarness();
    h.wire.changeHandler = () => {
      throw new Error('boom');
    };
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
        event: 'sync.internal_error',
        level: 'error',
        refusal: 'internal_error',
        subject: 'internal',
      },
    );
  }
  {
    const h = createHarness();
    h.wire.getSettingsHandler = () => {
      throw new Error('boom');
    };
    await expectRefusal(
      h,
      () =>
        h.port.readWikiSettings({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'readWikiSettings',
        event: 'sync.internal_error',
        level: 'error',
        refusal: 'internal_error',
        subject: 'internal',
      },
    );
  }
  {
    const h = createHarness();
    h.logs.throwNext = true;
    const outcome = await h.port.readWikiSettings({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.refusal, 'internal_error');
      assert.equal(outcome.subject, 'internal');
    }
    assert.equal(h.logs.entries.length, 1);
    assertLogShape(h.logs.entries[0]!, {
      operation: 'readWikiSettings',
      event: 'sync.internal_error',
      level: 'error',
      refusal: 'internal_error',
      subject: 'internal',
    });
  }
  {
    const h = createHarness();
    h.logs.throwAlways = true;
    const outcome = await h.port.readWikiSettings({
      ctx: {} as never,
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.refusal, 'validation_error');
    assert.equal(h.logs.entries.length, 0);
  }
});

test('SYN-UT-54: WatermarkSession wrong-state transition refuses and keeps state', async () => {
  const session = new WatermarkSession(0);
  const state = session.begin({
    sessionId: 'exp-1',
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    limit: 100,
    posture: 'direct',
  });
  const validator = new ExportPageValidator();
  const page = validator.validateEnvelope(
    makeExportPage({
      watermark: '42',
      complete: true,
      cursor: null,
      items: [documentItem('d1', 'r1')],
    }),
    {
      wikiId: 'wiki-A',
      requestedLimit: 100,
      expectedWatermark: null,
      requestedOrdinal: 0,
      previousCursor: null,
      visitedCursors: new Set<string>(),
    },
  );
  assert.equal(page.kind, 'page');
  if (page.kind !== 'page') throw new Error('unreachable');
  const accepted = session.acceptPage(state, page);
  assert.equal(accepted.kind, 'accepted');
  assert.equal(state.phase, 'complete');
  assert.equal(session.staging.activeSessionCount(), 1);
  assert.throws(
    () => session.acceptPage(state, page),
    (error: unknown) => {
      assert.ok(error instanceof SyncRefusalSignal);
      assert.equal(error.refusal, 'validation_error');
      assert.equal(error.subject, 'gnosis.export.session');
      assert.equal(error.field, 'state');
      return true;
    },
  );
  assert.equal(state.phase, 'complete');
  assert.equal(session.staging.activeSessionCount(), 1);
  session.discard(state);
  assert.equal(session.staging.activeSessionCount(), 0);
});

test('SYN-UT-55/IT-32: redaction sentinel audit across refusal matrix', async () => {
  const canaries = [
    'secret-token-XYZ',
    'raw-cursor-XYZ',
    'opaque-value-XYZ',
    '/host/secret/path',
  ];
  {
    const h = createHarness();
    await expectRefusal(
      h,
      () =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          since: 'raw-cursor-XYZ-secret-token-XYZ' as never,
        }),
      {
        operation: 'pullChangeBatch',
        event: 'changes.refused',
        level: 'warn',
        refusal: 'cursor_invalid',
        field: 'since',
        subject: 'changes',
        canaries,
      },
    );
  }
  {
    const h = createHarness();
    h.wire.seedSetting('wiki-A', 'policy', {
      schemaId: 'emerald',
      version: 1,
      value: { sentinel: 'opaque-value-XYZ' },
      bookmark: 'b-77',
    });
    await expectRefusal(
      h,
      () =>
        h.port.replaceSettingRecord({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'other',
          version: 2,
          value: { sentinel: 'opaque-value-XYZ' },
        }),
      {
        operation: 'replaceSettingRecord',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'settings_ownership_conflict',
        field: 'settingKey',
        canaries: [...canaries, 'b-77'],
      },
    );
  }
  {
    const h = createHarness();
    h.wire.exportHandler = () => ({
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '42',
        complete: true,
        cursor: null,
        items: [documentItem('d1', 'secret-token-XYZ', { body: 'opaque-value-XYZ' })],
        counts: { documents: 2, facts: 0 },
      }),
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullExportSnapshot',
        event: 'export.page.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'counts',
        subject: 'gnosis.export.page',
        canaries,
      },
    );
  }
  {
    const h = createHarness();
    h.wire.getSettingsHandler = () => ({
      kind: 'ok',
      status: 200,
      body: {
        wiki_id: 'wiki-A',
        bookmark: 'b-77',
        live_key_count: 1,
        records: [
          {
            wiki_id: 'wiki-A',
            setting_key: 'policy',
            schema_id: 'emerald',
            version: 1,
            value: makeSettingsValue(8193),
            bookmark: 'b-77',
          },
        ],
      },
    });
    await expectRefusal(
      h,
      () =>
        h.port.readWikiSettings({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'readWikiSettings',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'payload_too_large',
        field: 'value',
        subject: 'settings.record',
        canaries: [...canaries, 'b-77'],
      },
    );
  }
  {
    const h = createHarness();
    h.wire.exportHandler = () => {
      throw new Error('secret-token-XYZ /host/secret/path raw-cursor-XYZ opaque-value-XYZ');
    };
    await expectRefusal(
      h,
      () =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullExportSnapshot',
        event: 'sync.internal_error',
        level: 'error',
        refusal: 'internal_error',
        subject: 'internal',
        canaries,
      },
    );
  }
});

test('SYN-UT-56/IT-31: canonical fault seam and import boundary never invoked', async () => {
  {
    const h = createHarness();
    h.faults.set('fault.gnosis.import', { kind: 'timeout' });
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
    const result = await expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(result.status, 'ready');
    assert.equal(h.faults.checks.includes('fault.gnosis.import'), false);
    assert.equal(h.faults.checks.includes('fault.gnosis.export'), true);
    assert.equal(
      h.wire.requests.some((r) => (r.route as string).includes('import')),
      false,
    );
  }
  {
    const h = createHarness();
    h.faults.set('fault.gnosis.import', { kind: 'timeout' });
    h.faults.set('fault.gnosis.export', { kind: 'timeout' });
    await expectDeferred(
      h,
      () =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          posture: 'additive',
        }),
    );
    assert.equal(h.faults.checks.includes('fault.gnosis.import'), false);
    assert.equal(h.wire.requests.length, 0);
  }
  {
    const h = createHarness();
    h.faults.set('fault.gnosis.import', { kind: 'retention_floor' });
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { events: [], hasMore: false },
    });
    await expectSuccess(() =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(h.faults.checks.includes('fault.gnosis.import'), false);
    assert.equal(h.faults.checks.includes('fault.gnosis.changes'), true);
  }
  {
    const h = createHarness();
    h.faults.set('fault.gnosis.import', { kind: 'timeout' });
    h.wire.seedSetting('wiki-A', 'policy', {
      schemaId: 'emerald',
      version: 1,
      value: {},
      bookmark: 'b-1',
    });
    await expectSuccess(() =>
      h.port.readWikiSettings({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(h.faults.checks.includes('fault.gnosis.import'), false);
  }
});

test('SYN-UT-57/60/IT-30/33: accepted ruling controls D-17/D-19/D-22/D-30 and side-effect-free matrix', async () => {
  assert.equal(getLimit('retention_window_days').value, 30);
  assert.equal(getLimit('change_event_max_delay_seconds').value, 0);
  assert.equal(getLimit('notification_batch_delay_seconds').value, 300);
  assert.equal(getLimit('gnosis_export_page_bytes_max').status, 'not_applicable');
  assert.equal(getLimit('publication_event_log_rows_max').value, 10000);
  assert.equal(getLimit('publication_event_log_bytes_max').value, 67108864);

  const h = createHarness();
  h.wire.feedCursor = 'prior-cursor';
  const before = JSON.stringify(h.wire.engineSnapshot());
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
  await expectSuccess(() =>
    h.port.pullExportSnapshot({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(JSON.stringify(h.wire.engineSnapshot()), before);
  h.wire.seedSetting('wiki-A', 'policy', {
    schemaId: 'emerald',
    version: 1,
    value: { opaque: true },
    bookmark: 'b-1',
  });
  const beforeRead = JSON.stringify(h.wire.engineSnapshot());
  await expectSuccess(() =>
    h.port.readWikiSettings({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    }),
  );
  await expectSuccess(() =>
    h.port.replaceSettingRecord({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'emerald',
      version: 2,
      value: { opaque: false },
    }),
  );
  assert.equal(h.wire.counters.changesRowsCreated, 0);
  assert.equal(h.wire.counters.revisionsBumped, 0);
  assert.equal(h.wire.counters.cursorAdvances, 0);
  assert.equal(h.wire.feedCursor, 'prior-cursor');
  assert.notEqual(JSON.stringify(h.wire.engineSnapshot()), beforeRead);

  h.wire.changeHandler = () => ({
    kind: 'ok',
    status: 200,
    body: { events: [{ cursor: 'c1', kind: 'x', payload: {} }], hasMore: false },
  });
  const beforeChange = JSON.stringify(h.wire.engineSnapshot());
  await expectSuccess(() =>
    h.port.pullChangeBatch({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(JSON.stringify(h.wire.engineSnapshot()), beforeChange);
  assert.equal(h.wire.counters.changesRowsCreated, 0);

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
      }),
    {
      operation: 'pullChangeBatch',
      event: 'changes.refused',
      level: 'warn',
      refusal: 'resync_required',
      subject: 'changes',
    },
  );
  assert.equal(h.wire.counters.changesRowsCreated, 0);
  assert.equal(
    JSON.stringify(h.logs.entries).toLowerCase().includes('notification'),
    false,
  );
  assert.equal(
    JSON.stringify(h.logs.entries).toLowerCase().includes('event_log'),
    false,
  );
});

test('surface validation matches frozen OperationContext without originating mcp_not_available', async () => {
  for (const surface of ['http', 'mcp', 'internal'] as const) {
    const h = createHarness();
    h.wire.exportHandler = () => ({
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '42',
        complete: true,
        cursor: null,
        items: [],
      }),
    });
    const result = await expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: makeCtx({ surface }),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(result.status, 'ready');
  }
  {
    const h = createHarness();
    await expectRefusal(
      h,
      () =>
        h.port.readWikiSettings({
          ctx: makeCtx({ surface: 'external' as never }),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'readWikiSettings',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'ctx',
      },
    );
  }
});



test('SYN-REV-03: production composition fails closed without a non-empty cursor signing key', () => {
  const base = {
    identity: new IdentityFixture().identityPort,
    wire: new WireFixture(),
    clock: new ClockFixture(),
    ids: new IdSourceFixture(),
    logger: new LogSink(),
    faults: new ToggleFaultSeam(),
    maxWatermarkRestarts: 2,
  };
  assert.throws(() => createGnosisSync({ ...base, cursorSigningKey: '' } as never));
  assert.throws(() => createGnosisSync({ ...base, cursorSigningKey: '   ' } as never));
  assert.throws(() => createGnosisSync({ ...base } as never));
  assert.throws(() => new FeedCursorCodec(''));
  const port = createGnosisSync({
    ...base,
    cursorSigningKey: TEST_CURSOR_SIGNING_KEY,
  });
  assert.equal(typeof port.pullExportSnapshot, 'function');
});

test('SYN-REV-06: throwing getters and Proxies return canonical internal_error for all 5 operations', async () => {
  const baseInputs: {
    readonly operation: string;
    readonly call: (
      h: ReturnType<typeof createHarness>,
      input: unknown,
    ) => Promise<Outcome<unknown>>;
    readonly input: Record<string, unknown>;
  }[] = [
    {
      operation: 'pullExportSnapshot',
      call: (h, input) =>
        h.port.pullExportSnapshot(
          input as Parameters<typeof h.port.pullExportSnapshot>[0],
        ),
      input: { ctx: makeCtx(), authority: makeAuthority(), wikiId: 'wiki-A' },
    },
    {
      operation: 'pullChangeBatch',
      call: (h, input) =>
        h.port.pullChangeBatch(
          input as Parameters<typeof h.port.pullChangeBatch>[0],
        ),
      input: { ctx: makeCtx(), authority: makeAuthority(), wikiId: 'wiki-A' },
    },
    {
      operation: 'readWikiSettings',
      call: (h, input) =>
        h.port.readWikiSettings(
          input as Parameters<typeof h.port.readWikiSettings>[0],
        ),
      input: {
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      },
    },
    {
      operation: 'replaceSettingRecord',
      call: (h, input) =>
        h.port.replaceSettingRecord(
          input as Parameters<typeof h.port.replaceSettingRecord>[0],
        ),
      input: {
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
        version: 1,
        value: {},
      },
    },
    {
      operation: 'retireSettingKey',
      call: (h, input) =>
        h.port.retireSettingKey(
          input as Parameters<typeof h.port.retireSettingKey>[0],
        ),
      input: {
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
      },
    },
  ];
  for (const spec of baseInputs) {
    {
      const h = createHarness();
      const hostile: Record<string, unknown> = { ...spec.input };
      Object.defineProperty(hostile, 'wikiId', {
        enumerable: true,
        get() {
          throw new Error('secret-token-XYZ /host/secret/path');
        },
      });
      await expectRefusal(h, () => spec.call(h, hostile), {
        operation: spec.operation,
        event: 'sync.internal_error',
        level: 'error',
        refusal: 'internal_error',
        subject: 'internal',
        canaries: ['secret-token-XYZ', '/host/secret/path'],
      });
    }
    {
      const h = createHarness();
      const hostile = new Proxy(spec.input, {
        get(target, property, receiver) {
          if (property === 'wikiId') {
            throw new Error('hostile proxy');
          }
          return Reflect.get(target, property, receiver);
        },
      });
      await expectRefusal(h, () => spec.call(h, hostile), {
        operation: spec.operation,
        event: 'sync.internal_error',
        level: 'error',
        refusal: 'internal_error',
        subject: 'internal',
      });
    }
    {
      const h = createHarness();
      const hostile = new Proxy(spec.input, {
        ownKeys() {
          throw new Error('hostile ownKeys');
        },
      });
      await expectRefusal(h, () => spec.call(h, hostile), {
        operation: spec.operation,
        event: 'sync.internal_error',
        level: 'error',
        refusal: 'internal_error',
        subject: 'internal',
      });
    }
  }
});

test('SYN-REV-09/10: colliding IdSource sessions stay isolated and service staging cleans on every exit', async () => {
  {
    const ids = { nextId: () => 'exp-duplicate' } as unknown as IdSourceFixture;
    const h = createHarness({ ids });
    let firstCount = 0;
    let releaseSecond: (() => void) | undefined;
    const secondArrived = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    h.wire.exportHandler = async (input) => {
      if (input.cursor === null) {
        const assigned = firstCount;
        firstCount += 1;
        if (assigned === 0) {
          await secondArrived;
          return {
            kind: 'ok',
            status: 200,
            body: makeExportPage({
              watermark: '70',
              complete: false,
              cursor: '70:1',
              items: [documentItem('s1', 'r1')],
            }),
          };
        }
        releaseSecond?.();
        return {
          kind: 'ok',
          status: 200,
          body: makeExportPage({
            watermark: '71',
            complete: false,
            cursor: '71:1',
            items: [documentItem('t1', 'r1')],
          }),
        };
      }
      if (input.cursor === '70:1') {
        return {
          kind: 'ok',
          status: 200,
          body: makeExportPage({
            watermark: '70',
            complete: true,
            cursor: null,
            items: [documentItem('s2', 'r2')],
          }),
        };
      }
      return {
        kind: 'ok',
        status: 200,
        body: makeExportPage({
          watermark: '71',
          complete: true,
          cursor: null,
          items: [documentItem('t2', 'r2')],
        }),
      };
    };
    const results = await Promise.all([
      expectSuccess(() =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      ),
      expectSuccess(() =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      ),
    ]);
    const summaries = results.map((result) => {
      assert.equal(result.status, 'ready');
      if (result.status !== 'ready') throw new Error('unreachable');
      return {
        watermark: result.snapshot.provenance.watermark,
        items: result.snapshot.items.map((item) => item.itemId).sort(),
      };
    });
    summaries.sort((a, b) => a.watermark.localeCompare(b.watermark));
    assert.deepEqual(summaries, [
      { watermark: '70', items: ['s1', 's2'] },
      { watermark: '71', items: ['t1', 't2'] },
    ]);
    assert.equal(h.service.activeStagingSessionCount(), 0);
  }
  {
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
    await expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(h.service.activeStagingSessionCount(), 0);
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
        body: makeExportPage({
          watermark: '42',
          complete: false,
          cursor: '42:2',
          items: [],
        }),
      };
    };
    await expectRefusal(
      h,
      () =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullExportSnapshot',
        event: 'export.page.refused',
        level: 'warn',
        refusal: 'cursor_invalid',
        field: 'cursor',
        subject: 'gnosis.export.page',
      },
    );
    assert.equal(h.service.activeStagingSessionCount(), 0);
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
      return { kind: 'unavailable', cause: 'timeout' };
    };
    await expectDeferred(
      h,
      () =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          posture: 'additive',
        }),
    );
    assert.equal(h.service.activeStagingSessionCount(), 0);
  }
});

test('SYN-REV-10/NEW-03: exact remaining normalized staged-byte budget accepts max and refuses max+1', async () => {
  const maxBytes = getLimitNumber('gnosis_export_staged_bytes_max');
  const perPage = 16 * 1024 * 1024;
  assert.equal(perPage * 16, maxBytes);
  const validator = new ExportPageValidator();
  const makeExactPage = (
    targetBytes: number,
    ordinal: number,
    complete: boolean,
  ): Record<string, unknown> => {
    const cursor = complete ? null : `42:${ordinal + 1}`;
    const basePage = makeExportPage({
      watermark: '42',
      limit: 100,
      complete,
      cursor,
      items: [documentItem(`d${ordinal}`, `r${ordinal}`, { body: '' })],
    });
    const baseResult = validator.validateEnvelope(basePage, {
      wikiId: 'wiki-A',
      requestedLimit: 100,
      expectedWatermark: (ordinal === 0 ? null : '42') as never,
      requestedOrdinal: ordinal,
      previousCursor: (ordinal === 0 ? null : `42:${ordinal}`) as never,
      visitedCursors: new Set<string>(),
    });
    assert.equal(baseResult.kind, 'page');
    if (baseResult.kind !== 'page') throw new Error('unreachable');
    const pad = targetBytes - baseResult.serializedBytes;
    assert.ok(pad > 0);
    return makeExportPage({
      watermark: '42',
      limit: 100,
      complete,
      cursor,
      items: [documentItem(`d${ordinal}`, `r${ordinal}`, { body: 'x'.repeat(pad) })],
    });
  };
  const exactPages = Array.from({ length: 16 }, (_, index) =>
    makeExactPage(perPage, index, index === 15),
  );
  const overPage = makeExactPage(perPage + 1, 15, true);
  {
    const h = createHarness();
    h.wire.exportHandler = (_input, index) => ({
      kind: 'ok',
      status: 200,
      body: exactPages[index] as Record<string, unknown>,
    });
    const result = await expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(result.status, 'ready');
    if (result.status === 'ready') {
      assert.equal(result.snapshot.items.length, 16);
    }
    assert.equal(h.wire.requests.length, 16);
    for (const request of h.wire.requests) {
      assert.equal(request.maxResponseBytes, maxBytes);
    }
    assert.equal(h.service.activeStagingSessionCount(), 0);
  }
  {
    const h = createHarness();
    h.wire.exportHandler = (_input, index) => ({
      kind: 'ok',
      status: 200,
      body: (index === 15 ? overPage : exactPages[index]) as Record<string, unknown>,
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullExportSnapshot',
        event: 'export.page.refused',
        level: 'warn',
        refusal: 'payload_too_large',
        field: 'bytes',
        subject: 'gnosis.export.page',
      },
    );
    assert.equal(h.wire.requests.length, 16);
    assert.equal(h.service.activeStagingSessionCount(), 0);
  }
});

test('SYN-REV-10: exact page bound 10000 succeeds and page 10001 is refused before request', async () => {
  {
    const h = createHarness();
    h.wire.exportHandler = (_input, index) => ({
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '42',
        limit: 100,
        complete: index === 9999,
        cursor: index === 9999 ? null : `42:${index + 1}`,
        items: [],
      }),
    });
    const result = await expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(result.status, 'ready');
    assert.equal(h.wire.requests.length, 10000);
    assert.equal(h.service.activeStagingSessionCount(), 0);
  }
  {
    const h = createHarness();
    h.wire.exportHandler = (_input, index) => ({
      kind: 'ok',
      status: 200,
      body: makeExportPage({
        watermark: '42',
        limit: 100,
        complete: false,
        cursor: `42:${index + 1}`,
        items: [],
      }),
    });
    await expectRefusal(
      h,
      () =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
      {
        operation: 'pullExportSnapshot',
        event: 'export.page.refused',
        level: 'warn',
        refusal: 'payload_too_large',
        field: 'pages',
        subject: 'gnosis.export.page',
      },
    );
    assert.equal(h.wire.requests.length, 10000);
    assert.equal(h.service.activeStagingSessionCount(), 0);
  }
});

test('SYN-REV-10: exact change-batch event and byte bounds at and one over', async () => {
  {
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: {
        events: Array.from({ length: 1000 }, (_, index) => ({
          cursor: `e${index + 1}`,
          kind: 'x',
          payload: {},
        })),
        hasMore: false,
      },
    });
    const batch = await expectSuccess(() =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(batch.events.length, 1000);
    assert.equal(h.logs.entries.length, 1);
  }
  {
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: {
        events: Array.from({ length: 1001 }, (_, index) => ({
          cursor: `e${index + 1}`,
          kind: 'x',
          payload: {},
        })),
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
        field: 'events',
        subject: 'changes',
      },
    );
  }
  const maxBytes = getLimitNumber('gnosis_change_batch_bytes_max');
  const makeEventOfBytes = (targetBytes: number): Record<string, unknown> => {
    const base = {
      cursor: 'c1',
      kind: 'x',
      payload: { blob: '' },
    };
    const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8');
    return {
      cursor: 'c1',
      kind: 'x',
      payload: { blob: 'q'.repeat(targetBytes - baseBytes) },
    };
  };
  {
    const event = makeEventOfBytes(maxBytes);
    assert.equal(Buffer.byteLength(JSON.stringify(event), 'utf8'), maxBytes);
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { events: [event], hasMore: false },
    });
    const batch = await expectSuccess(() =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(batch.events.length, 1);
  }
  {
    const event = makeEventOfBytes(maxBytes + 1);
    assert.equal(Buffer.byteLength(JSON.stringify(event), 'utf8'), maxBytes + 1);
    const h = createHarness();
    h.wire.changeHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { events: [event], hasMore: false },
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
  }
});

test('SYN-REV-08: accepted log details include wikiId and settings liveKeyCount/bytes/bookmarkPresent', async () => {
  {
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
    await expectSuccess(() =>
      h.port.pullExportSnapshot({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    assert.equal(h.logs.entries.length, 1);
    const log = h.logs.entries[0]!;
    assertLogShape(log, {
      operation: 'pullExportSnapshot',
      event: 'export.snapshot.accepted',
      level: 'info',
    });
    assert.equal(log.detail?.['wikiId'], 'wiki-A');
    assert.equal(log.detail?.['watermark'], '42');
    assert.equal(log.detail?.['pageCount'], 1);
    assert.equal(log.detail?.['itemCount'], 1);
    assert.equal(log.detail?.['ignoredUnknownCount'], 0);
    assert.equal(log.detail?.['formatVersion'], 1);
  }
  {
    const h = createHarness();
    h.wire.seedSetting('wiki-A', 'policy', {
      schemaId: 'emerald',
      version: 1,
      value: { opaque: 'opaque-value-XYZ' },
      bookmark: 'b-1',
    });
    await expectSuccess(() =>
      h.port.readWikiSettings({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    await expectSuccess(() =>
      h.port.replaceSettingRecord({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
        version: 2,
        value: { opaque: 'opaque-value-XYZ' },
      }),
    );
    await expectSuccess(() =>
      h.port.retireSettingKey({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
      }),
    );
    const settingsLogs = h.logs.entries.filter(
      (entry) => entry.event === 'settings.validated',
    );
    assert.equal(settingsLogs.length, 3);
    const readLog = settingsLogs[0]!;
    assert.equal(readLog.detail?.['liveKeyCount'], 1);
    assert.equal(typeof readLog.detail?.['bytes'], 'number');
    assert.equal(readLog.detail?.['bookmarkPresent'], true);
    for (const log of settingsLogs.slice(1)) {
      assert.equal(log.detail?.['bookmarkPresent'], true);
      assert.equal('liveKeyCount' in (log.detail ?? {}), false);
      assert.equal(JSON.stringify(log).includes('opaque-value-XYZ'), false);
      assert.equal(JSON.stringify(log).includes('b-1'), false);
    }
    const replaceLog = settingsLogs[1]!;
    assert.equal(replaceLog.detail?.['recordCount'], 1);
    assert.equal(typeof replaceLog.detail?.['bytes'], 'number');
    const retireLog = settingsLogs[2]!;
    assert.equal('bytes' in (retireLog.detail ?? {}), false);
    assert.equal('recordCount' in (retireLog.detail ?? {}), false);
  }
});


test('NEW-05: hostile thrown Proxies from all five operations return canonical internal_error', async () => {
  const hostileProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('hostile get');
      },
      getPrototypeOf() {
        throw new Error('hostile getPrototypeOf');
      },
      has() {
        throw new Error('hostile has');
      },
      ownKeys() {
        throw new Error('hostile ownKeys');
      },
      getOwnPropertyDescriptor() {
        throw new Error('hostile getOwnPropertyDescriptor');
      },
    },
  );
  const specs: {
    readonly operation: string;
    readonly call: (
      h: ReturnType<typeof createHarness>,
    ) => Promise<Outcome<unknown>>;
    readonly arm: (h: ReturnType<typeof createHarness>) => void;
  }[] = [
    {
      operation: 'pullExportSnapshot',
      arm: (h) => {
        h.wire.exportHandler = () => {
          throw hostileProxy;
        };
      },
      call: (h) =>
        h.port.pullExportSnapshot({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
    },
    {
      operation: 'pullChangeBatch',
      arm: (h) => {
        h.wire.changeHandler = () => {
          throw hostileProxy;
        };
      },
      call: (h) =>
        h.port.pullChangeBatch({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
    },
    {
      operation: 'readWikiSettings',
      arm: (h) => {
        h.wire.getSettingsHandler = () => {
          throw hostileProxy;
        };
      },
      call: (h) =>
        h.port.readWikiSettings({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
        }),
    },
    {
      operation: 'replaceSettingRecord',
      arm: (h) => {
        h.wire.postSettingHandler = () => {
          throw hostileProxy;
        };
      },
      call: (h) =>
        h.port.replaceSettingRecord({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
          version: 1,
          value: {},
        }),
    },
    {
      operation: 'retireSettingKey',
      arm: (h) => {
        h.wire.retireSettingHandler = () => {
          throw hostileProxy;
        };
      },
      call: (h) =>
        h.port.retireSettingKey({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
        }),
    },
  ];
  for (const spec of specs) {
    const h = createHarness();
    spec.arm(h);
    await expectRefusal(h, () => spec.call(h), {
      operation: spec.operation,
      event: 'sync.internal_error',
      level: 'error',
      refusal: 'internal_error',
      subject: 'internal',
    });
    assert.equal(h.service.activeStagingSessionCount(), 0);
  }
});

test('NEW-07: cursor signing key minimum length and rotation semantics', () => {
  assert.throws(() => new FeedCursorCodec(''));
  assert.throws(() => new FeedCursorCodec('k'.repeat(31)));
  const keyA = 'a'.repeat(32);
  const keyB = 'b'.repeat(32);
  const codecA = new FeedCursorCodec(keyA);
  const codecB = new FeedCursorCodec(keyB);
  const token = codecA.encode({
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    upstreamCursor: 'c1',
  });
  assert.equal(codecA.decode(token, { tenantId: 'tenant-A', wikiId: 'wiki-A' }).ok, true);
  const rotated = codecB.decode(token, { tenantId: 'tenant-A', wikiId: 'wiki-A' });
  assert.equal(rotated.ok, false);
  if (!rotated.ok) assert.equal(rotated.refusal, 'cursor_invalid');

  const base = {
    identity: new IdentityFixture().identityPort,
    wire: new WireFixture(),
    clock: new ClockFixture(),
    ids: new IdSourceFixture(),
    logger: new LogSink(),
    faults: new ToggleFaultSeam(),
    maxWatermarkRestarts: 2,
  };
  assert.throws(() => createGnosisSync({ ...base, cursorSigningKey: 'k'.repeat(31) } as never));
  assert.doesNotThrow(() =>
    createGnosisSync({ ...base, cursorSigningKey: keyA } as never),
  );
});
