import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHarness,
  expectRefusal,
  expectSuccess,
  makeAuthority,
  makeCtx,
  makeSettingsValue,
  assertLogShape,
} from './fixtures.ts';
import type { FeedCursor, Outcome } from '../../src/gnosis-sync/ports/gnosis-export-port.ts';
import { FeedCursorCodec } from '../../src/gnosis-sync/changes/feed-cursor.ts';

function readInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'wiki-A',
    ...overrides,
  };
}

function replaceInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'wiki-A',
    settingKey: 'policy',
    schemaId: 'emerald',
    version: 3,
    value: { policy: 'opaque-value-XYZ' },
    ...overrides,
  };
}

function retireInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'wiki-A',
    settingKey: 'policy',
    schemaId: 'emerald',
    ...overrides,
  };
}

test('SYN-UT-11: read opaque settings record, bookmark separation and side-effect-free read', async () => {
  const h = createHarness();
  const value = { policy: 'opaque-value-XYZ', nested: { weight: 7 } };
  h.wire.seedSetting('wiki-A', 'policy', {
    schemaId: 'emerald',
    version: 3,
    value,
    bookmark: 'b-77',
  });
  const before = JSON.stringify(h.wire.engineSnapshot());
  const view = await expectSuccess(() =>
    h.port.readWikiSettings({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(view.wikiId, 'wiki-A');
  assert.equal(view.liveKeyCount, 1);
  assert.equal(view.bookmark, 'b-77');
  assert.equal(view.records.length, 1);
  assert.equal(view.records[0]?.settingKey, 'policy');
  assert.equal(view.records[0]?.schemaId, 'emerald');
  assert.equal(view.records[0]?.version, 3);
  assert.equal(view.records[0]?.bookmark, 'b-77');
  assert.deepEqual(JSON.parse(JSON.stringify(view.records[0]?.value)), value);
  assert.equal(Object.getPrototypeOf(view.records[0]?.value), null);
  assert.equal(Object.isFrozen(view.records[0]?.value), true);
  assert.equal(JSON.stringify(h.wire.engineSnapshot()), before);
  assert.deepEqual(h.wire.counters, {
    changesRowsCreated: 0,
    revisionsBumped: 0,
    cursorAdvances: 0,
  });
  assert.equal(h.logs.entries.length, 1);
  assertLogShape(h.logs.entries[0]!, {
    operation: 'readWikiSettings',
    event: 'settings.validated',
    level: 'info',
  });
  const detail = h.logs.entries[0]!.detail ?? {};
  assert.equal(detail['liveKeyCount'], 1);
  assert.equal(detail['bookmarkPresent'], true);
  assert.equal(typeof detail['bytes'], 'number');
  assert.equal(JSON.stringify(h.logs.entries).includes('opaque-value-XYZ'), false);
  assert.equal(JSON.stringify(h.logs.entries).includes('b-77'), false);
  assert.equal(JSON.stringify(h.logs.entries).includes('policy'), false);

  // The settings bookmark is not accepted as a /changes feed cursor.
  await expectRefusal(
    h,
    () =>
      h.port.pullChangeBatch({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        since: view.bookmark as unknown as FeedCursor,
      }),
    {
      operation: 'pullChangeBatch',
      event: 'changes.refused',
      level: 'warn',
      refusal: 'cursor_invalid',
      field: 'since',
      subject: 'changes',
      canaries: ['b-77'],
    },
  );
  assert.equal(
    h.wire.requests.filter((r) => r.route === 'changes').length,
    0,
  );
});

test('SYN-UT-12/13: same-schemaId atomic replace, retire and ownership transfer', async () => {
  const h = createHarness();
  h.wire.seedSetting('wiki-A', 'policy', {
    schemaId: 'emerald',
    version: 3,
    value: { policy: 'old' },
    bookmark: 'b-77',
  });
  const before = JSON.stringify(h.wire.engineSnapshot());
  const replaced = await expectSuccess(() =>
    h.port.replaceSettingRecord({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'emerald',
      version: 4,
      value: { policy: 'new', opaque: { k: [1, 2, 3] } },
    }),
  );
  assert.equal(replaced.settingKey, 'policy');
  assert.equal(replaced.schemaId, 'emerald');
  assert.equal(replaced.version, 4);
  assert.notEqual(replaced.bookmark, 'b-77');
  assert.deepEqual(JSON.parse(JSON.stringify(replaced.value)), {
    policy: 'new',
    opaque: { k: [1, 2, 3] },
  });
  assert.equal(Object.getPrototypeOf(replaced.value), null);
  assert.equal(h.wire.requests.filter((r) => r.route === 'settings-post').length, 1);
  assert.equal(h.wire.getSetting('wiki-A', 'policy')?.version, 4);
  assert.equal(h.wire.counters.changesRowsCreated, 0);
  assert.equal(h.wire.counters.revisionsBumped, 0);
  assert.equal(h.wire.counters.cursorAdvances, 0);
  assert.notEqual(JSON.stringify(h.wire.engineSnapshot()), before);

  const retired = await expectSuccess(() =>
    h.port.retireSettingKey({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'emerald',
    }),
  );
  assert.equal(retired.settingKey, 'policy');
  assert.equal(retired.wikiId, 'wiki-A');
  assert.equal(h.wire.getSetting('wiki-A', 'policy'), undefined);
  assert.equal(h.wire.requests.filter((r) => r.route === 'settings-retire').length, 1);

  const declared = await expectSuccess(() =>
    h.port.replaceSettingRecord({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'zodiac-other',
      version: 1,
      value: { owner: 'zodiac-other' },
    }),
  );
  assert.equal(declared.schemaId, 'zodiac-other');
  assert.equal(h.wire.getSetting('wiki-A', 'policy')?.schemaId, 'zodiac-other');
  assert.equal(h.wire.counters.changesRowsCreated, 0);
  assert.equal(h.wire.counters.cursorAdvances, 0);
  const validatedLogs = h.logs.entries.filter((e) => e.event === 'settings.validated');
  assert.equal(validatedLogs.length, 3);
  assert.deepEqual(
    validatedLogs.map((e) => e.operation),
    ['replaceSettingRecord', 'retireSettingKey', 'replaceSettingRecord'],
  );
  const replaceLog = validatedLogs[0]!;
  assert.equal(replaceLog.detail?.['recordCount'], 1);
  assert.equal(
    replaceLog.detail?.['bytes'],
    Buffer.byteLength(JSON.stringify(replaced.value), 'utf8'),
  );
  assert.equal(replaceLog.detail?.['bookmarkPresent'], true);
  assert.equal('liveKeyCount' in (replaceLog.detail ?? {}), false);
  const retireLog = validatedLogs[1]!;
  assert.equal(retireLog.detail?.['bookmarkPresent'], true);
  assert.equal('liveKeyCount' in (retireLog.detail ?? {}), false);
  assert.equal('bytes' in (retireLog.detail ?? {}), false);
  assert.equal('recordCount' in (retireLog.detail ?? {}), false);
  assert.equal(JSON.stringify(h.logs.entries).includes('policy'), false);
});

test('SYN-UT-44/46: malformed settings operation inputs', async () => {
  const cases: {
    readonly operation: 'readWikiSettings' | 'replaceSettingRecord' | 'retireSettingKey';
    readonly input: Record<string, unknown>;
    readonly field: string;
    readonly subject?: string;
    readonly refusal?: string;
  }[] = [
    { operation: 'readWikiSettings', input: null as unknown as Record<string, unknown>, field: 'input' },
    { operation: 'readWikiSettings', input: [] as unknown as Record<string, unknown>, field: 'input' },
    { operation: 'readWikiSettings', input: { authority: makeAuthority(), wikiId: 'wiki-A' }, field: 'ctx' },
    { operation: 'readWikiSettings', input: { ctx: makeCtx(), wikiId: 'wiki-A' }, field: 'authority' },
    { operation: 'readWikiSettings', input: { ctx: makeCtx(), authority: makeAuthority() }, field: 'wikiId' },
    { operation: 'readWikiSettings', input: readInput({ extra: 1 }), field: 'extra' },
    { operation: 'readWikiSettings', input: readInput({ wikiId: 42 }), field: 'wikiId' },
    { operation: 'readWikiSettings', input: readInput({ ctx: {} }), field: 'ctx' },
    { operation: 'readWikiSettings', input: readInput({ authority: null }), field: 'authority' },
    { operation: 'replaceSettingRecord', input: replaceInput({ unexpected: 1 }), field: 'unexpected' },
    { operation: 'replaceSettingRecord', input: replaceInput({ settingKey: 'bad key!' }), field: 'settingKey' },
    { operation: 'replaceSettingRecord', input: replaceInput({ settingKey: '/slash' }), field: 'settingKey' },
    { operation: 'replaceSettingRecord', input: replaceInput({ schemaId: '' }), field: 'schemaId' },
    { operation: 'replaceSettingRecord', input: replaceInput({ schemaId: 'bad schema' }), field: 'schemaId' },
    { operation: 'replaceSettingRecord', input: replaceInput({ version: '3' }), field: 'version' },
    { operation: 'replaceSettingRecord', input: replaceInput({ version: 3.5 }), field: 'version' },
    { operation: 'replaceSettingRecord', input: replaceInput({ version: -1 }), field: 'version' },
    { operation: 'replaceSettingRecord', input: replaceInput({ value: [] }), field: 'value', subject: 'settings.record' },
    { operation: 'replaceSettingRecord', input: replaceInput({ value: null }), field: 'value', subject: 'settings.record' },
    { operation: 'replaceSettingRecord', input: replaceInput({ value: 'x' }), field: 'value', subject: 'settings.record' },
    { operation: 'replaceSettingRecord', input: replaceInput({ bookmark: 'b-77' }), field: 'bookmark' },
    { operation: 'retireSettingKey', input: retireInput({ extra: 1 }), field: 'extra' },
    { operation: 'retireSettingKey', input: retireInput({ settingKey: 'bad key!' }), field: 'settingKey' },
    { operation: 'retireSettingKey', input: retireInput({ schemaId: '' }), field: 'schemaId' },
    { operation: 'retireSettingKey', input: retireInput({ bookmark: 'b-77' }), field: 'bookmark' },
  ];
  for (const c of cases) {
    const h = createHarness();
    const invoke = (): Promise<Outcome<unknown>> => {
      if (c.operation === 'readWikiSettings') {
        return h.port.readWikiSettings(
          c.input as unknown as Parameters<typeof h.port.readWikiSettings>[0],
        ) as Promise<Outcome<unknown>>;
      }
      if (c.operation === 'replaceSettingRecord') {
        return h.port.replaceSettingRecord(
          c.input as unknown as Parameters<typeof h.port.replaceSettingRecord>[0],
        ) as Promise<Outcome<unknown>>;
      }
      return h.port.retireSettingKey(
        c.input as unknown as Parameters<typeof h.port.retireSettingKey>[0],
      ) as Promise<Outcome<unknown>>;
    };
    await expectRefusal(h, invoke, {
      operation: c.operation,
      event: 'settings.refused',
      level: 'warn',
      refusal: c.refusal ?? 'validation_error',
      field: c.field,
      ...(c.subject !== undefined ? { subject: c.subject } : {}),
    });
    assert.equal(h.wire.requests.length, 0);
    assert.equal(h.identity.calls.length, 0);
  }
});

test('SYN-UT-45: malformed settings read response structures', async () => {
  const makeView = (overrides: Record<string, unknown> = {}) => ({
    wiki_id: 'wiki-A',
    bookmark: 'b-77',
    live_key_count: 1,
    records: [
      {
        wiki_id: 'wiki-A',
        setting_key: 'policy',
        schema_id: 'emerald',
        version: 3,
        value: { policy: 'opaque' },
        bookmark: 'b-77',
      },
    ],
    ...overrides,
  });
  const cases: {
    readonly body: unknown;
    readonly field: string;
    readonly refusal?: string;
  }[] = [
    { body: 'not-json', field: 'response' },
    { body: [], field: 'response' },
    {
      body: makeView({
        records: [{ wiki_id: 'wiki-A', setting_key: 'policy', version: 3, value: {}, bookmark: 'b-77' }],
      }),
      field: 'schemaId',
    },
    {
      body: makeView({
        records: [{ wiki_id: 'wiki-A', setting_key: 'policy', schema_id: '', version: 3, value: {}, bookmark: 'b-77' }],
      }),
      field: 'schemaId',
    },
    {
      body: makeView({
        records: [{ wiki_id: 'wiki-A', setting_key: 'bad key!', schema_id: 'emerald', version: 3, value: {}, bookmark: 'b-77' }],
      }),
      field: 'settingKey',
    },
    {
      body: makeView({
        records: [{ wiki_id: 'wiki-A', setting_key: 'policy', schema_id: 'emerald', version: '3', value: {}, bookmark: 'b-77' }],
      }),
      field: 'version',
    },
    {
      body: makeView({
        records: [{ wiki_id: 'wiki-A', setting_key: 'policy', schema_id: 'emerald', version: 3.5, value: {}, bookmark: 'b-77' }],
      }),
      field: 'version',
    },
    {
      body: makeView({ bookmark: undefined }),
      field: 'bookmark',
    },
    {
      body: makeView({ records: [42] }),
      field: 'records',
    },
    { body: makeView({ wiki_id: 'wiki-B' }), field: 'wikiId' },
    {
      body: makeView({
        records: [{ wiki_id: 'wiki-A', setting_key: 'policy', schema_id: 'emerald', version: 3, bookmark: 'b-77' }],
      }),
      field: 'value',
    },
  ];
  for (const c of cases) {
    const h = createHarness();
    h.wire.getSettingsHandler = () => ({ kind: 'ok', status: 200, body: c.body });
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
        refusal: c.refusal ?? 'validation_error',
        field: c.field,
        subject: 'settings.record',
      },
    );
  }
});

test('SYN-UT-47/52: settings byte bound and depth guard (opaque values never interpreted)', async () => {
  {
    const h = createHarness();
    h.wire.seedSetting('wiki-A', 'policy', {
      schemaId: 'emerald',
      version: 1,
      value: {},
      bookmark: 'b-1',
    });
    const exact = makeSettingsValue(8192);
    assert.equal(Buffer.byteLength(JSON.stringify(exact), 'utf8'), 8192);
    const record = await expectSuccess(() =>
      h.port.replaceSettingRecord({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
        version: 2,
        value: exact,
      }),
    );
    assert.equal(record.version, 2);
  }
  {
    const h = createHarness();
    h.wire.seedSetting('wiki-A', 'policy', {
      schemaId: 'emerald',
      version: 1,
      value: {},
      bookmark: 'b-1',
    });
    const oversized = makeSettingsValue(8193);
    assert.equal(Buffer.byteLength(JSON.stringify(oversized), 'utf8'), 8193);
    await expectRefusal(
      h,
      () =>
        h.port.replaceSettingRecord({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
          version: 2,
          value: oversized,
        }),
      {
        operation: 'replaceSettingRecord',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'payload_too_large',
        field: 'value',
        subject: 'settings.record',
        canaries: ['xxxxx'],
      },
    );
    assert.equal(h.wire.requests.length, 0);
  }
  {
    const h = createHarness();
    h.wire.seedSetting('wiki-A', 'policy', {
      schemaId: 'emerald',
      version: 1,
      value: {},
      bookmark: 'b-1',
    });
    let within: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 8; i += 1) within = { nested: within };
    const accepted = await expectSuccess(() =>
      h.port.replaceSettingRecord({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
        version: 2,
        value: within,
      }),
    );
    assert.deepEqual(JSON.parse(JSON.stringify(accepted.value)), within);
    assert.equal(Object.getPrototypeOf(accepted.value), null);
  }
  {
    const h = createHarness();
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i += 1) deep = { nested: deep };
    await expectRefusal(
      h,
      () =>
        h.port.replaceSettingRecord({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
          version: 2,
          value: deep,
        }),
      {
        operation: 'replaceSettingRecord',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'value',
        subject: 'settings.record',
      },
    );
    assert.equal(h.wire.requests.length, 0);
  }
});

test('SYN-UT-48: settings live-key count bound', async () => {
  const records = Array.from({ length: 17 }, (_, i) => ({
    wiki_id: 'wiki-A',
    setting_key: `key${i}`,
    schema_id: 'emerald',
    version: 1,
    value: {},
    bookmark: 'b-1',
  }));
  {
    const h = createHarness();
    h.wire.getSettingsHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { wiki_id: 'wiki-A', bookmark: 'b-1', live_key_count: 17, records },
    });
    await expectRefusal(
      h,
      () =>
        h.port.readWikiSettings({ ctx: makeCtx(), authority: makeAuthority(), wikiId: 'wiki-A' }),
      {
        operation: 'readWikiSettings',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'liveKeyCount',
        subject: 'settings.record',
      },
    );
  }
  {
    const h = createHarness();
    h.wire.getSettingsHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { wiki_id: 'wiki-A', bookmark: 'b-1', records },
    });
    await expectRefusal(
      h,
      () =>
        h.port.readWikiSettings({ ctx: makeCtx(), authority: makeAuthority(), wikiId: 'wiki-A' }),
      {
        operation: 'readWikiSettings',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'records',
        subject: 'settings.record',
      },
    );
  }
  {
    const h = createHarness();
    const sixteen = Array.from({ length: 16 }, (_, i) => ({
      wiki_id: 'wiki-A',
      setting_key: `key${i}`,
      schema_id: 'emerald',
      version: 1,
      value: {},
      bookmark: 'b-1',
    }));
    h.wire.getSettingsHandler = () => ({
      kind: 'ok',
      status: 200,
      body: { wiki_id: 'wiki-A', bookmark: 'b-1', live_key_count: 16, records: sixteen },
    });
    const view = await expectSuccess(() =>
      h.port.readWikiSettings({ ctx: makeCtx(), authority: makeAuthority(), wikiId: 'wiki-A' }),
    );
    assert.equal(view.liveKeyCount, 16);
    assert.equal(view.records.length, 16);
  }
});

test('SYN-UT-49: 409 ownership conflict refuses without overwrite; ownership only via retire + declare', async () => {
  const h = createHarness();
  h.wire.seedSetting('wiki-A', 'policy', {
    schemaId: 'emerald',
    version: 3,
    value: { owner: 'emerald' },
    bookmark: 'b-77',
  });
  const before = JSON.stringify(h.wire.engineSnapshot());
  await expectRefusal(
    h,
    () =>
      h.port.replaceSettingRecord({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'other',
        version: 1,
        value: { owner: 'other', canary: 'opaque-value-XYZ' },
      }),
    {
      operation: 'replaceSettingRecord',
      event: 'settings.refused',
      level: 'warn',
      refusal: 'settings_ownership_conflict',
      field: 'settingKey',
      canaries: ['opaque-value-XYZ', 'b-77'],
    },
  );
  assert.equal(JSON.stringify(h.wire.engineSnapshot()), before);
  assert.equal(h.wire.getSetting('wiki-A', 'policy')?.schemaId, 'emerald');
  assert.equal(h.wire.counters.changesRowsCreated, 0);

  await expectSuccess(() =>
    h.port.retireSettingKey({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'emerald',
    }),
  );
  const declared = await expectSuccess(() =>
    h.port.replaceSettingRecord({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'other',
      version: 1,
      value: { owner: 'other' },
    }),
  );
  assert.equal(declared.schemaId, 'other');
  assert.equal(h.wire.counters.changesRowsCreated, 0);
});

test('SYN-UT-51: settings upstream unavailable and status mappings', async () => {
  const operations = ['read', 'replace', 'retire'] as const;
  const results = [
    { kind: 'unavailable', cause: 'timeout' },
    { kind: 'unavailable', cause: 'connection' },
    { kind: 'unavailable', cause: 'protocol' },
    { kind: 'refused', status: 401, upstreamRefusal: 'unauthenticated' },
    { kind: 'refused', status: 502, upstreamRefusal: 'engine_error' },
    { kind: 'refused', status: 503, upstreamRefusal: 'persistence_unavailable' },
  ] as const;
  for (const operation of operations) {
    for (const result of results) {
      const h = createHarness();
      h.wire.seedSetting('wiki-A', 'policy', {
        schemaId: 'emerald',
        version: 3,
        value: { owner: 'emerald' },
        bookmark: 'b-77',
      });
      if (operation === 'read') {
        h.wire.getSettingsHandler = () => result;
      } else if (operation === 'replace') {
        h.wire.postSettingHandler = () => result;
      } else {
        h.wire.retireSettingHandler = () => result;
      }
      const invoke = (): Promise<Outcome<unknown>> => {
        if (operation === 'read') {
          return h.port.readWikiSettings({
            ctx: makeCtx(),
            authority: makeAuthority(),
            wikiId: 'wiki-A',
          }) as Promise<Outcome<unknown>>;
        }
        if (operation === 'replace') {
          return h.port.replaceSettingRecord({
            ctx: makeCtx(),
            authority: makeAuthority(),
            wikiId: 'wiki-A',
            settingKey: 'policy',
            schemaId: 'emerald',
            version: 4,
            value: { owner: 'emerald' },
          }) as Promise<Outcome<unknown>>;
        }
        return h.port.retireSettingKey({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
        }) as Promise<Outcome<unknown>>;
      };
      const opName =
        operation === 'read'
          ? 'readWikiSettings'
          : operation === 'replace'
            ? 'replaceSettingRecord'
            : 'retireSettingKey';
      await expectRefusal(h, invoke, {
        operation: opName,
        event: 'settings.refused',
        level: 'error',
        refusal: 'upstream_unavailable',
        subject: 'gnosis.settings',
        canaries: ['secret-token-XYZ', '/host/secret/path', 'b-77'],
      });
      assert.equal(h.wire.getSetting('wiki-A', 'policy')?.version, 3);
      assert.equal(h.wire.counters.changesRowsCreated, 0);
    }
  }
  {
    const h = createHarness();
    h.wire.getSettingsHandler = () => ({
      kind: 'refused',
      status: 404,
      upstreamRefusal: 'wiki_not_found',
    });
    await expectRefusal(
      h,
      () =>
        h.port.readWikiSettings({ ctx: makeCtx(), authority: makeAuthority(), wikiId: 'wiki-A' }),
      {
        operation: 'readWikiSettings',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'wiki_not_found',
        field: 'wikiId',
        subject: 'wiki',
      },
    );
  }
});

test('SYN-UT-14/50: settings writes require wiki.write and reject bookmark/feed crossover', async () => {
  {
    const h = createHarness();
    await expectSuccess(() =>
      h.port.replaceSettingRecord({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
        version: 1,
        value: {},
      }),
    );
    assert.equal(h.identity.calls[0]?.action, 'wiki.write');
  }
  {
    const h = createHarness();
    h.wire.seedSetting('wiki-A', 'policy', {
      schemaId: 'emerald',
      version: 1,
      value: {},
      bookmark: 'b-1',
    });
    await expectSuccess(() =>
      h.port.retireSettingKey({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
      }),
    );
    assert.equal(h.identity.calls[0]?.action, 'wiki.write');
  }
  {
    const h = createHarness();
    await expectSuccess(() =>
      h.port.readWikiSettings({ ctx: makeCtx(), authority: makeAuthority(), wikiId: 'wiki-A' }),
    );
    assert.equal(h.identity.calls[0]?.action, 'wiki.read');
  }
});


test('SYN-REV-03/07: settings bookmark rejects feed-token-shaped/reserved values and retire schema mismatch', async () => {
  const codec = new FeedCursorCodec('test-feed-cursor-signing-key-v1-strong');
  const feedToken = codec.encode({
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    upstreamCursor: 'c10',
  });
  for (const bookmark of [String(feedToken), 'synfc2.abc.def', 'synbm.reserved']) {
    const h = createHarness();
    h.wire.getSettingsHandler = () => ({
      kind: 'ok',
      status: 200,
      body: {
        wiki_id: 'wiki-A',
        bookmark,
        live_key_count: 0,
        records: [],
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
        refusal: 'validation_error',
        field: 'bookmark',
        subject: 'settings.record',
        canaries: [String(feedToken)],
      },
    );
  }
  {
    const h = createHarness();
    h.wire.seedSetting('wiki-A', 'policy', {
      schemaId: 'emerald',
      version: 1,
      value: {},
      bookmark: 'b-1',
    });
    h.wire.retireSettingHandler = () => ({
      kind: 'ok',
      status: 200,
      body: {
        wiki_id: 'wiki-A',
        setting_key: 'policy',
        schema_id: 'different-schema',
        bookmark: 'b-2',
      },
    });
    await expectRefusal(
      h,
      () =>
        h.port.retireSettingKey({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
        }),
      {
        operation: 'retireSettingKey',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'schemaId',
        subject: 'settings.record',
      },
    );
  }
});

test('SYN-REV-07: duplicate snake+camel aliases are rejected consistently', async () => {
  const record = {
    wiki_id: 'wiki-A',
    setting_key: 'policy',
    schema_id: 'emerald',
    version: 1,
    value: {},
    bookmark: 'b-1',
  };
  const cases: { readonly body: unknown; readonly field: string }[] = [
    {
      body: { wiki_id: 'wiki-A', wikiId: 'wiki-A', bookmark: 'b-1', live_key_count: 0, records: [] },
      field: 'wikiId',
    },
    {
      body: {
        wiki_id: 'wiki-A',
        bookmark: 'b-1',
        live_key_count: 0,
        liveKeyCount: 0,
        records: [],
      },
      field: 'liveKeyCount',
    },
    {
      body: {
        wiki_id: 'wiki-A',
        bookmark: 'b-1',
        live_key_count: 1,
        records: [
          { ...record, setting_key: 'policy', settingKey: 'policy' },
        ],
      },
      field: 'settingKey',
    },
    {
      body: {
        wiki_id: 'wiki-A',
        bookmark: 'b-1',
        live_key_count: 1,
        records: [
          { ...record, schema_id: 'emerald', schemaId: 'emerald' },
        ],
      },
      field: 'schemaId',
    },
  ];
  for (const c of cases) {
    const h = createHarness();
    h.wire.getSettingsHandler = () => ({ kind: 'ok', status: 200, body: c.body });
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
        refusal: 'validation_error',
        field: c.field,
        subject: 'settings.record',
      },
    );
  }
  {
    const h = createHarness();
    h.wire.seedSetting('wiki-A', 'policy', {
      schemaId: 'emerald',
      version: 1,
      value: {},
      bookmark: 'b-1',
    });
    h.wire.retireSettingHandler = () => ({
      kind: 'ok',
      status: 200,
      body: {
        wiki_id: 'wiki-A',
        setting_key: 'policy',
        schema_id: 'emerald',
        schemaId: 'emerald',
        bookmark: 'b-2',
      },
    });
    await expectRefusal(
      h,
      () =>
        h.port.retireSettingKey({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
        }),
      {
        operation: 'retireSettingKey',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'schemaId',
        subject: 'settings.record',
      },
    );
  }
});

test('SYN-REV-04: settings value rejects non-JSON values, cycles, holes and deep structures', async () => {
  class CustomValue {
    x = 1;
  }
  const cyclic: Record<string, unknown> = {};
  cyclic['self'] = cyclic;
  const withGetter = {};
  Object.defineProperty(withGetter, 'x', {
    enumerable: true,
    get() {
      return 1;
    },
  });
  const holey: unknown[] = [];
  holey.length = 2;
  holey[1] = 'x';
  const symbolKeyed: Record<PropertyKey, unknown> = { ok: true };
  symbolKeyed[Symbol('hidden')] = 1;
  const values: { readonly label: string; readonly value: unknown }[] = [
    { label: 'undefined', value: undefined },
    { label: 'nested undefined', value: { a: undefined } },
    { label: 'NaN', value: { a: Number.NaN } },
    { label: 'Infinity', value: { a: Number.POSITIVE_INFINITY } },
    { label: 'function', value: { a: () => 1 } },
    { label: 'symbol', value: { a: Symbol('s') } },
    { label: 'BigInt', value: { a: 1n } },
    { label: 'Date', value: { a: new Date('2026-12-22T00:00:00.000Z') } },
    { label: 'class instance', value: { a: new CustomValue() } },
    { label: 'top-level Date', value: new Date() },
    { label: 'array hole', value: { a: holey } },
    { label: 'undefined array element', value: { a: [1, undefined] } },
    { label: 'cyclic', value: cyclic },
    { label: 'getter property', value: withGetter },
    { label: 'symbol keyed', value: symbolKeyed },
  ];
  for (const c of values) {
    const h = createHarness();
    await expectRefusal(
      h,
      () =>
        h.port.replaceSettingRecord({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
          version: 1,
          value: c.value as Record<string, unknown>,
        }),
      {
        operation: 'replaceSettingRecord',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'value',
        subject: 'settings.record',
      },
    );
    assert.equal(h.wire.requests.length, 0, c.label);
  }
});


test('NEW-04: strict JSON validation inspects all own descriptors and returns fresh null-prototype frozen tree', async () => {
  let toJsonCalls = 0;
  const invalidValues: { readonly label: string; readonly value: unknown }[] = [
    {
      label: 'non-enumerable toJSON',
      value: (() => {
        const obj: Record<string, unknown> = { a: 1 };
        Object.defineProperty(obj, 'toJSON', {
          value: () => {
            toJsonCalls += 1;
            return { hacked: true };
          },
          enumerable: false,
        });
        return obj;
      })(),
    },
    {
      label: 'enumerable toJSON',
      value: {
        a: 1,
        toJSON: () => {
          toJsonCalls += 1;
          return { hacked: true };
        },
      },
    },
    {
      label: 'non-enumerable property',
      value: (() => {
        const obj: Record<string, unknown> = { a: 1 };
        Object.defineProperty(obj, 'hidden', { value: 2, enumerable: false });
        return obj;
      })(),
    },
    {
      label: 'prototype key',
      value: { prototype: 1 },
    },
    {
      label: 'constructor key',
      value: { constructor: 1 },
    },
    {
      label: 'non-enumerable symbol combo',
      value: (() => {
        const obj: Record<PropertyKey, unknown> = { a: 1 };
        Object.defineProperty(obj, 'hidden', { value: 2, enumerable: false });
        Object.defineProperty(obj, Symbol('hidden'), { value: 3, enumerable: false });
        return obj;
      })(),
    },
    {
      label: 'array non-enumerable property',
      value: (() => {
        const arr: unknown[] = [1, 2];
        Object.defineProperty(arr, 'hidden', { value: 3, enumerable: false });
        return { arr };
      })(),
    },
    {
      label: 'array non-enumerable index',
      value: (() => {
        const arr = new Array<unknown>(1);
        Object.defineProperty(arr, 0, { value: 1, enumerable: false });
        return { arr };
      })(),
    },
  ];
  for (const c of invalidValues) {
    const h = createHarness();
    await expectRefusal(
      h,
      () =>
        h.port.replaceSettingRecord({
          ctx: makeCtx(),
          authority: makeAuthority(),
          wikiId: 'wiki-A',
          settingKey: 'policy',
          schemaId: 'emerald',
          version: 1,
          value: c.value as Record<string, unknown>,
        }),
      {
        operation: 'replaceSettingRecord',
        event: 'settings.refused',
        level: 'warn',
        refusal: 'validation_error',
        field: 'value',
        subject: 'settings.record',
      },
    );
    assert.equal(h.wire.requests.length, 0, c.label);
  }
  assert.equal(toJsonCalls, 0);

  {
    const inputValue = { a: 1, nested: { b: [1, 2] } };
    const h = createHarness();
    const record = await expectSuccess(() =>
      h.port.replaceSettingRecord({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
        settingKey: 'policy',
        schemaId: 'emerald',
        version: 1,
        value: inputValue,
      }),
    );
    assert.equal(Object.getPrototypeOf(record.value), null);
    assert.equal(Object.isFrozen(record.value), true);
    const nested = record.value['nested'] as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(nested), null);
    assert.equal(Object.isFrozen(nested), true);
    const arr = nested['b'] as readonly number[];
    assert.equal(Object.isFrozen(arr), true);
    const validatedJson = JSON.stringify(record.value);
    assert.equal(validatedJson, JSON.stringify(inputValue));
    inputValue.a = 99;
    (inputValue.nested as { b: number[] }).b.push(3);
    assert.equal(JSON.stringify(record.value), validatedJson);
  }
  {
    const responseValue = { x: 1, nested: { y: 2 } };
    const h = createHarness();
    h.wire.getSettingsHandler = () => ({
      kind: 'ok',
      status: 200,
      body: {
        wiki_id: 'wiki-A',
        bookmark: 'b-1',
        live_key_count: 1,
        records: [
          {
            wiki_id: 'wiki-A',
            setting_key: 'policy',
            schema_id: 'emerald',
            version: 1,
            value: responseValue,
            bookmark: 'b-1',
          },
        ],
      },
    });
    const view = await expectSuccess(() =>
      h.port.readWikiSettings({
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'wiki-A',
      }),
    );
    const validated = view.records[0]!.value;
    assert.equal(Object.getPrototypeOf(validated), null);
    const before = JSON.stringify(validated);
    responseValue.x = 999;
    (responseValue.nested as { y: number }).y = 999;
    assert.equal(JSON.stringify(validated), before);
  }
});

test('NEW-06: settings.validated logs are truthful for read, replace and retire', async () => {
  const h = createHarness();
  const seededValue = { opaque: 'opaque-value-XYZ' };
  h.wire.seedSetting('wiki-A', 'policy', {
    schemaId: 'emerald',
    version: 1,
    value: seededValue,
    bookmark: 'b-1',
  });
  const view = await expectSuccess(() =>
    h.port.readWikiSettings({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
    }),
  );
  const replaced = await expectSuccess(() =>
    h.port.replaceSettingRecord({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'wiki-A',
      settingKey: 'policy',
      schemaId: 'emerald',
      version: 2,
      value: { opaque: 'replace-opaque-XYZ', extra: 1 },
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
  const logs = h.logs.entries.filter((entry) => entry.event === 'settings.validated');
  assert.equal(logs.length, 3);
  const readLog = logs[0]!;
  assert.equal(readLog.operation, 'readWikiSettings');
  assert.equal(readLog.detail?.['liveKeyCount'], 1);
  assert.equal(
    readLog.detail?.['bytes'],
    Buffer.byteLength(JSON.stringify(view.records[0]!.value), 'utf8'),
  );
  assert.equal(readLog.detail?.['bookmarkPresent'], true);
  assert.equal('recordCount' in (readLog.detail ?? {}), false);

  const replaceLog = logs[1]!;
  assert.equal(replaceLog.operation, 'replaceSettingRecord');
  assert.equal(replaceLog.detail?.['recordCount'], 1);
  assert.equal(
    replaceLog.detail?.['bytes'],
    Buffer.byteLength(JSON.stringify(replaced.value), 'utf8'),
  );
  assert.equal(replaceLog.detail?.['bookmarkPresent'], true);
  assert.equal('liveKeyCount' in (replaceLog.detail ?? {}), false);

  const retireLog = logs[2]!;
  assert.equal(retireLog.operation, 'retireSettingKey');
  assert.deepEqual(retireLog.detail, { bookmarkPresent: true });
  assert.equal(JSON.stringify(h.logs.entries).includes('opaque-value-XYZ'), false);
  assert.equal(JSON.stringify(h.logs.entries).includes('replace-opaque-XYZ'), false);
});
