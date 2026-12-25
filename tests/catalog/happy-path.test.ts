import test from 'node:test';
import assert from 'node:assert/strict';
import { CatalogFixture, emptyChangeBatch, eventChangeBatch, makeSnapshot, okSnapshot } from './fixtures.ts';
import {
  assertLogsClean,
  captureState,
  expectOk,
  expectRefusal,
  expectRefusedCall,
} from './helpers.ts';
import { checkKeyMetadata } from '../../src/catalog/keys/key-metadata-gate.ts';
import { bindAuthority } from '../../src/catalog/authority/authority-gate.ts';
import { validateLimit, validateQuerySpec } from '../../src/catalog/index/item-validator.ts';
import { DefaultCatalogCursorCodec } from '../../src/catalog/query/cursor.ts';
import { canonicalNotApplicableFacts } from '../../src/catalog/bounds/limits.ts';
import { getLimitNumber } from '../../src/shared/canonical.ts';

function setup(wikiId = 'wiki-a') {
  const fixture = new CatalogFixture();
  const authority = fixture.provisionWiki({ wikiId });
  return { fixture, authority };
}

test('CAT-UT-01 happy index snapshot (AV-02 control)', async () => {
  const { fixture } = setup();
  const outcome = await fixture.index('wiki-a', '1001', [
    fixture.item('document', 'doc-1', { title: 'alpha', body: 'first' }),
    fixture.item('fact', 'fact-1', { claim: 'beta' }),
  ]);
  const state = expectOk(outcome);
  assert.equal(state.watermark, '1001');
  assert.equal(state.generation, 1);
  assert.equal(state.indexedDocuments, 1);
  assert.equal(state.indexedFacts, 1);
  assert.equal(state.ignoredUnknown, 0);
  assert.equal(state.quarantine.state, 'active');
  const view = fixture.store.fixtureView('wiki-a');
  assert.ok(view);
  assert.equal(view.privateRows.length, 2);
  assert.equal(view.publicRows.length, 0);
  assert.equal(view.watermark, '1001');
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'active');
  assert.ok(fixture.identity.calls.some((c) => c.method === 'authorizeAction' && c.action === 'wiki.write'));
  assert.equal(fixture.keyCustody.releaseEscrowKeyCalls, 0);
  assert.equal(fixture.logger.refusalEntries().length, 0);
});

test('CAT-UT-02 happy delta update in place', async () => {
  const { fixture } = setup();
  expectOk(
    await fixture.index('wiki-a', '1001', [
      fixture.item('document', 'doc-1', { title: 'old' }, { revision: 'rev-1' }),
      fixture.item('fact', 'fact-1', { claim: 'same' }),
    ]),
  );
  const delta = await fixture.index(
    'wiki-a',
    '1001',
    [
      fixture.item('document', 'doc-1', { title: 'new' }, { revision: 'rev-2' }),
      fixture.item('fact', 'fact-1', { claim: 'same' }),
    ],
    { mode: 'delta' },
  );
  const state = expectOk(delta);
  assert.equal(state.watermark, '1001');
  assert.equal(state.generation, 1);
  const view = fixture.store.fixtureView('wiki-a');
  assert.ok(view);
  assert.equal(view.privateRows.length, 2);
  const doc = view.privateRows.find((row) => row.itemId === 'doc-1');
  assert.equal(doc?.revision, 'rev-2');
  assert.deepEqual(doc?.payload, { title: 'new' });
});

test('CAT-UT-03 unknown item kind tolerated and counted', async () => {
  const { fixture } = setup();
  const state = expectOk(
    await fixture.index('wiki-a', '1001', [
      fixture.item('document', 'doc-1', { text: 'known' }),
      fixture.item('ontology_instance', 'unknown-1', { text: 'ignored' }),
    ]),
  );
  assert.equal(state.indexedDocuments, 1);
  assert.equal(state.indexedFacts, 0);
  assert.equal(state.ignoredUnknown, 1);
  const view = fixture.store.fixtureView('wiki-a');
  assert.ok(view);
  assert.equal(view.privateRows.length, 1);
  assert.equal(view.privateRows.some((row) => row.itemId === 'unknown-1'), false);
  assert.equal(view.publicRows.length, 0);
});

test('CAT-UT-04 rebuild from export replaces generation and clears cursor', async () => {
  const { fixture } = setup();
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'old' })]));
  fixture.gnosis.enqueueChange('wiki-a', emptyChangeBatch('wiki-a', 'feed-1'));
  expectOk(
    await fixture.service.syncCatalogChanges({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(fixture.store.fixtureView('wiki-a')?.feedCursor, 'feed-1');
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '2001',
        items: [
          { kind: 'document', itemId: 'doc-2', revision: 'rev-2', payload: { text: 'new' } },
          { kind: 'fact', itemId: 'fact-2', revision: 'rev-2', payload: { claim: 'new fact' } },
        ],
      }),
    ),
  );
  const state = expectOk(
    await fixture.service.rebuildCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(state.watermark, '2001');
  assert.equal(state.generation, 2);
  const view = fixture.store.fixtureView('wiki-a');
  assert.ok(view);
  assert.equal(view.watermark, '2001');
  assert.equal(view.feedCursor, null);
  assert.equal(view.privateRows.length, 2);
  assert.equal(view.privateRows.some((row) => row.itemId === 'doc-1'), false);
  assert.equal(view.publicRows.length, 0);
  const generations = view.generations;
  assert.ok(generations.some((g) => g.generation === 1 && g.state === 'retired'));
  assert.ok(generations.some((g) => g.generation === 2 && g.state === 'active'));
  const exportCall = fixture.gnosis.calls.find((c) => c.method === 'pullExportSnapshot');
  assert.equal(exportCall?.posture, 'direct');
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'active');
});

test('CAT-UT-05 sync with no events records cursor only', async () => {
  const { fixture } = setup();
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'x' })]));
  fixture.gnosis.enqueueChange('wiki-a', emptyChangeBatch('wiki-a', 'feed-1'));
  expectOk(
    await fixture.service.syncCatalogChanges({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const before = fixture.store.fixtureView('wiki-a');
  fixture.gnosis.enqueueChange('wiki-a', emptyChangeBatch('wiki-a', 'feed-2'));
  const result = expectOk(
    await fixture.service.syncCatalogChanges({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      since: 'feed-1' as never,
    }),
  );
  assert.equal(result.changed, false);
  assert.equal(result.feedCursor, 'feed-2');
  assert.equal(result.state.watermark, '1001');
  const after = fixture.store.fixtureView('wiki-a');
  assert.equal(after?.feedCursor, 'feed-2');
  assert.deepEqual(after?.privateRows, before?.privateRows);
  assert.equal(after?.watermark, '1001');
});

test('CAT-UT-06 sync events trigger full export refresh; event payload opaque', async () => {
  const { fixture } = setup();
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'old' })]));
  fixture.gnosis.enqueueChange('wiki-a', emptyChangeBatch('wiki-a', 'feed-1'));
  expectOk(
    await fixture.service.syncCatalogChanges({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  fixture.gnosis.enqueueChange(
    'wiki-a',
    eventChangeBatch('wiki-a', 'feed-3', [
      { cursor: 'feed-2', kind: 'document', revision: 'r2', payload: { injectedItem: 'opaque' } },
    ]),
  );
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '2002',
        items: [{ kind: 'document', itemId: 'doc-2', revision: 'rev-2', payload: { text: 'refreshed' } }],
      }),
    ),
  );
  const result = expectOk(
    await fixture.service.syncCatalogChanges({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      since: 'feed-1' as never,
    }),
  );
  assert.equal(result.changed, true);
  assert.equal(result.feedCursor, 'feed-3');
  assert.equal(result.state.watermark, '2002');
  const view = fixture.store.fixtureView('wiki-a');
  assert.ok(view);
  assert.equal(view.privateRows.length, 1);
  assert.equal(view.privateRows[0]?.itemId, 'doc-2');
  assert.equal(view.feedCursor, 'feed-3');
  assert.equal(JSON.stringify(view).includes('injectedItem'), false);
  assert.equal(view.publicRows.length, 0);
});

test('CAT-UT-07 project public catalog copies only public rows', async () => {
  const { fixture } = setup();
  expectOk(
    await fixture.index('wiki-a', '1001', [
      fixture.item('document', 'doc-1', { text: 'alpha' }, { embedding: [1, 0] }),
      fixture.item('fact', 'fact-1', { claim: 'beta' }),
    ]),
  );
  const projection = expectOk(await fixture.project('wiki-a'));
  assert.equal(projection.projected, true);
  assert.equal(projection.watermark, '1001');
  const view = fixture.store.fixtureView('wiki-a');
  assert.ok(view);
  assert.equal(view.privateRows.length, 2);
  assert.equal(view.publicRows.length, 2);
  assert.equal(view.publicClosure?.closed, false);
  assert.equal(view.projection.projected, true);
  assert.deepEqual(view.publicRows[0]?.embedding, [1, 0]);
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'active');
  assert.equal(fixture.keyCustody.releaseEscrowKeyCalls, 0);
});

test('CAT-UT-08 private query pagination, default limit, cursor and no embeddings', async () => {
  const { fixture } = setup();
  const items = [];
  for (let i = 1; i <= 60; i += 1) {
    items.push(
      fixture.item('document', `doc-${String(i).padStart(2, '0')}`, { body: 'needle text' }, { embedding: [i, 1] }),
    );
  }
  expectOk(await fixture.index('wiki-a', '1001', items));
  const page1 = expectOk(
    await fixture.service.queryCatalogPrivate({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      query: { text: 'needle' },
    }),
  );
  assert.equal(page1.total, 60);
  assert.equal(page1.items.length, getLimitNumber('api_page_size_default'));
  assert.ok(page1.nextCursor);
  assert.equal(page1.tier, 'private');
  assert.ok(page1.items.every((item) => !('embedding' in item)));
  const page2 = expectOk(
    await fixture.service.queryCatalogPrivate({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      query: { text: 'needle' },
      cursor: page1.nextCursor,
    }),
  );
  assert.equal(page2.total, 60);
  assert.equal(page2.items.length, 10);
  assert.equal(page2.nextCursor, undefined);
  assert.equal(page1.items[0]?.watermark, '1001');
});

test('CAT-UT-09 public query includeVectors false then true reads public tier only', async () => {
  const { fixture } = setup();
  expectOk(
    await fixture.index('wiki-a', '1001', [
      fixture.item('document', 'doc-1', { text: 'public-alpha' }, { embedding: [0.5, 0.5] }),
    ]),
  );
  expectOk(await fixture.project('wiki-a'));
  const withoutVectors = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-a',
      query: { text: 'public-alpha' },
    }),
  );
  assert.equal(withoutVectors.total, 1);
  assert.equal(withoutVectors.items.length, 1);
  assert.equal('embedding' in (withoutVectors.items[0] ?? {}), false);
  assert.equal(withoutVectors.tier, 'public');
  const withVectors = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-a',
      query: { text: 'public-alpha' },
      includeVectors: true,
    }),
  );
  assert.deepEqual(withVectors.items[0]?.embedding, [0.5, 0.5]);
  assert.equal(withVectors.total, 1);
  assert.ok(
    fixture.gate.callLog.some((c) => c.method === 'checkGate' && c.path === 'vector_egress'),
  );
  assert.ok(
    fixture.gate.callLog.some((c) => c.method === 'checkGate' && c.path === 'searchability'),
  );
});

test('CAT-UT-10 quarantine is idempotent and removes public rows', async () => {
  const { fixture } = setup();
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  const first = expectOk(
    await fixture.service.quarantineWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      restoreRef: 'restore-opaque-1',
    }),
  );
  assert.equal(first.state, 'quarantined');
  assert.ok(first.since);
  const afterFirst = fixture.store.fixtureView('wiki-a');
  assert.equal(afterFirst?.publicRows.length, 0);
  assert.equal(afterFirst?.closure.closed, true);
  assert.equal(afterFirst?.closure.reason, 'quarantined');
  assert.equal(afterFirst?.projection.projected, false);
  const second = expectOk(
    await fixture.service.quarantineWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      restoreRef: 'restore-opaque-1',
    }),
  );
  assert.equal(second.state, 'quarantined');
  assert.equal(second.since, first.since);
  assert.equal(fixture.store.fixtureView('wiki-a')?.publicRows.length, 0);
});

test('CAT-UT-11 reconcile quarantine refreshes export and releases without projecting', async () => {
  const { fixture } = setup();
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  expectOk(
    await fixture.service.quarantineWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '3001',
        items: [{ kind: 'document', itemId: 'doc-3', revision: 'rev-3', payload: { text: 'restored' } }],
      }),
    ),
  );
  const released = expectOk(
    await fixture.service.reconcileWikiQuarantine({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(released.state, 'active');
  const view = fixture.store.fixtureView('wiki-a');
  assert.ok(view);
  assert.equal(view.watermark, '3001');
  assert.equal(view.quarantine.state, 'active');
  assert.equal(view.closure.closed, false);
  assert.equal(view.publicRows.length, 0);
  assert.equal(view.privateRows[0]?.itemId, 'doc-3');
  const query = expectOk(
    await fixture.service.queryCatalogPrivate({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      query: { text: 'restored' },
    }),
  );
  assert.equal(query.total, 1);
});

test('CAT-UT-12 deletion sweep withdraws public rows immediately and retains private rows', async () => {
  const { fixture } = setup();
  fixture.clock.set('2026-06-01T00:00:00.000Z');
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  const deletion = expectOk(
    await fixture.service.deleteWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(deletion.publicRowsWithdrawn, true);
  assert.equal(deletion.tombstoneActive, true);
  assert.equal(deletion.privateRowsPurged, false);
  assert.equal(deletion.earliestFinalizeAt, '2026-07-01T00:00:00.000Z');
  const view = fixture.store.fixtureView('wiki-a');
  assert.ok(view);
  assert.equal(view.publicRows.length, 0);
  assert.equal(view.privateRows.length, 1);
  assert.equal(view.deletion.tombstoneActive, true);
  assert.equal(view.closure.closed, true);
  assert.equal(view.publicClosure?.closed, true);
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'tombstoned');
});

test('CAT-UT-13 getCatalogState returns state without payloads or counts', async () => {
  const { fixture } = setup();
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { secret: 'payload-canary' }, { embedding: [9, 9] })]));
  expectOk(await fixture.project('wiki-a'));
  const active = expectOk(
    await fixture.service.getCatalogState({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(active.wikiId, 'wiki-a');
  assert.equal(active.watermark, '1001');
  assert.equal(active.generation, 1);
  assert.equal(active.quarantine.state, 'active');
  assert.equal(active.publicProjection.projected, true);
  const text = JSON.stringify(active);
  assert.equal(text.includes('payload-canary'), false);
  assert.equal(text.includes('embedding'), false);
  assert.equal(text.includes('indexedDocuments'), false);
  assert.equal(text.includes('databaseId'), false);
  expectOk(
    await fixture.service.quarantineWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const quarantined = expectOk(
    await fixture.service.getCatalogState({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(quarantined.quarantine.state, 'quarantined');
});

test('CAT-UT-14 CatalogCursorCodec roundtrip and malformed refusal', () => {
  const codec = new DefaultCatalogCursorCodec();
  const binding = {
    wikiId: 'wiki-a',
    tier: 'private' as const,
    queryFingerprint: 'f'.repeat(64),
    position: '5',
  };
  const token = codec.encode(binding);
  const decoded = codec.decode(token);
  assert.equal(decoded.ok, true);
  if (decoded.ok) assert.deepEqual(decoded.value, binding);
  const malformed = codec.decode('not-a-cursor');
  expectRefusal(malformed, 'cursor_invalid', { field: 'cursor' });
});

test('CAT-UT-15 plain tier-local totals and no count-floor (D-23)', async () => {
  const { fixture } = setup();
  expectOk(
    await fixture.index('wiki-a', '1001', [
      fixture.item('document', 'doc-1', { text: 'shared-term' }),
      fixture.item('document', 'doc-2', { text: 'shared-term' }),
      fixture.item('document', 'doc-3', { text: 'shared-term' }),
    ]),
  );
  const privateResult = expectOk(
    await fixture.service.queryCatalogPrivate({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      query: { text: 'shared-term' },
    }),
  );
  assert.equal(privateResult.total, 3);
  assert.deepEqual(Object.keys(privateResult).sort(), ['items', 'tier', 'total', 'watermark', 'wikiId'].sort());
  const facts = canonicalNotApplicableFacts();
  assert.equal(facts.countFloor, 'not_applicable');
  assert.equal(facts.exportPageBytesMax, 'not_applicable');
  fixture.provisionWiki({ wikiId: 'wiki-pub' });
  expectOk(
    await fixture.index('wiki-pub', '1001', [
      fixture.item('document', 'pub-1', { text: 'shared-term' }),
      fixture.item('document', 'pub-2', { text: 'shared-term' }),
    ]),
  );
  expectOk(await fixture.project('wiki-pub'));
  const publicResult = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-pub',
      query: { text: 'shared-term' },
    }),
  );
  assert.equal(publicResult.total, 2);
  assert.equal('floor' in publicResult, false);
  assert.equal('suppressed' in publicResult, false);
  assert.equal(JSON.stringify(publicResult).includes('wiki-a'), false);
  fixture.gate.setAvailability('wiki-a', 'not_published');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'shared-term' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
});

test('CAT-UT-16/38 key metadata is metadata-only; unavailable metadata refuses', async () => {
  const { fixture, authority } = setup();
  const okMeta = expectOk(
    await checkKeyMetadata({
      keyCustody: fixture.keyCustody.port(),
      ctx: fixture.ctx(),
      authority,
    }),
  );
  assert.equal(okMeta?.state, 'active');
  assert.equal(fixture.keyCustody.getKeyRecordCalls, 1);
  assert.equal(fixture.keyCustody.releaseEscrowKeyCalls, 0);
  fixture.keyCustody.setRefusal('wiki-a', 'key_unavailable');
  const unavailable = await checkKeyMetadata({
    keyCustody: fixture.keyCustody.port(),
    ctx: fixture.ctx(),
    authority,
  });
  expectRefusal(unavailable, 'key_unavailable');
  fixture.keyCustody.clearRefusal('wiki-a');
  fixture.keyCustody.setRecord('wiki-a', { state: 'pending_destroy' });
  const pending = await checkKeyMetadata({
    keyCustody: fixture.keyCustody.port(),
    ctx: fixture.ctx(),
    authority,
  });
  expectRefusal(pending, 'key_unavailable');
  assert.equal(fixture.keyCustody.releaseEscrowKeyCalls, 0);
  fixture.keyCustody.setRecord('wiki-a', { state: 'destroyed' });
  const destroyed = await checkKeyMetadata({
    keyCustody: fixture.keyCustody.port(),
    ctx: fixture.ctx(),
    authority,
  });
  expectRefusal(destroyed, 'key_unavailable');
  assert.equal(fixture.keyCustody.releaseEscrowKeyCalls, 0);
});

test('CAT-UT-17 deeply nested opaque payload stored deterministically', async () => {
  const { fixture } = setup();
  let nested: Record<string, unknown> = { leaf: 'deep-needle' };
  for (let i = 0; i < 1500; i += 1) nested = { level: nested };
  const item = fixture.item('document', 'deep-1', nested);
  const state = expectOk(await fixture.index('wiki-a', '1001', [item]));
  assert.equal(state.indexedDocuments, 1);
  const query = expectOk(
    await fixture.service.queryCatalogPrivate({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      query: { text: 'deep-needle' },
    }),
  );
  assert.equal(query.total, 1);
  assert.equal(query.items[0]?.itemId, 'deep-1');
});

test('CAT-UT-18 bindAuthority calls authorizeAction exact action and binds wiki', async () => {
  const { fixture, authority } = setup();
  const bound = expectOk(
    await bindAuthority({
      identity: fixture.identity.port(),
      ctx: fixture.ctx(),
      authority,
      wikiId: 'wiki-a',
      action: 'wiki.write',
    }),
  );
  assert.equal(bound.wikiId, 'wiki-a');
  const call = fixture.identity.calls.find((c) => c.method === 'authorizeAction');
  assert.equal(call?.action, 'wiki.write');
  const beforeCalls = fixture.identity.calls.length;
  const mismatch = await bindAuthority({
    identity: fixture.identity.port(),
    ctx: fixture.ctx(),
    authority,
    wikiId: 'wiki-b',
    action: 'wiki.write',
  });
  expectRefusal(mismatch, 'wiki_not_found');
  assert.equal(fixture.identity.calls.length, beforeCalls);
});

test('CAT-UT-19 validateLimit default, range and bounds', () => {
  const omitted = validateLimit(undefined);
  expectOk(omitted);
  assert.equal(omitted.ok && omitted.value, getLimitNumber('api_page_size_default'));
  assert.equal(expectOk(validateLimit(1)), 1);
  assert.equal(expectOk(validateLimit(getLimitNumber('api_page_size_max'))), getLimitNumber('api_page_size_max'));
  for (const bad of [0, -1, getLimitNumber('api_page_size_max') + 1, 1.5, '10']) {
    expectRefusal(validateLimit(bad), 'validation_error', { field: 'limit' });
  }
});

test('validateQuerySpec rejects nested/unknown keys deterministically', () => {
  const result = validateQuerySpec({ text: 'x', extra: { nested: { deep: true } } });
  expectRefusal(result, 'validation_error', { field: 'validation.unknown_key' });
  // Happy control for parse and absence of count-floor config.
  const okSpec = validateQuerySpec({ text: 'x' });
  expectOk(okSpec);
  assert.equal(expectOk(validateQuerySpec({})).text, undefined);
});

test('CAT-UT-64/89 public query zero-match published wiki returns exact empty shape', async () => {
  const { fixture } = setup();
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  const empty = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-a',
      query: { text: 'does-not-match' },
    }),
  );
  assert.deepEqual(empty, { wikiId: 'wiki-a', tier: 'public', items: [], total: 0 });
  assert.equal(Object.hasOwn(empty, 'watermark'), false);
  assert.equal(Object.hasOwn(empty, 'nextCursor'), false);
  assertLogsClean(fixture);
});
