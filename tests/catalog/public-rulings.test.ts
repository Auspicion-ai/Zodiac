import test from 'node:test';
import assert from 'node:assert/strict';
import { CatalogFixture, makeSnapshot, okSnapshot } from './fixtures.ts';
import {
  assertLogsClean,
  captureState,
  expectOk,
  expectRefusal,
  expectRefusedCall,
} from './helpers.ts';
import { CatalogService } from '../../src/catalog/service/catalog-service.ts';
import { defaultCatalogConfig } from '../../src/catalog/composition.ts';
import { canonicalNotApplicableFacts } from '../../src/catalog/bounds/limits.ts';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import { StorageUnavailableError } from '../../src/catalog/errors/refusal-mapping.ts';

const CANARIES = [
  'TOKEN-CANARY-ALPHA-9931',
  'KEY-BLOB-CANARY-7731',
  '/home/rarasey/secret-path',
  'postgres://user:pass@host/db',
  'STACK-TRACE-CANARY',
];

test('CAT-UT-64/82/89 uniform public refusal and empty shapes; no watermark/cursor leakage', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-pub' });
  expectOk(await fixture.index('wiki-pub', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-pub'));
  fixture.provisionWiki({ wikiId: 'wiki-private' });
  expectOk(await fixture.index('wiki-private', '1001', [fixture.item('document', 'priv-1', { text: 'alpha' })]));

  const outcomes: unknown[] = [];

  // Unknown wiki: gate returns not_published.
  fixture.gate.setAvailability('wiki-unknown', 'not_published');
  for (const includeVectors of [false, true]) {
    const out = await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPublic({
          ctx: fixture.ctx(),
          wikiId: 'wiki-unknown',
          query: { text: 'alpha' },
          includeVectors,
        }),
      { operation: 'queryCatalogPublic', refusal: 'not_published' },
    );
    outcomes.push(out);
  }

  // Non-listable private wiki: gate returns not_published.
  fixture.gate.setAvailability('wiki-private', 'not_published');
  for (const includeVectors of [false, true]) {
    const out = await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPublic({
          ctx: fixture.ctx(),
          wikiId: 'wiki-private',
          query: { text: 'alpha' },
          includeVectors,
        }),
      { operation: 'queryCatalogPublic', refusal: 'not_published' },
    );
    outcomes.push(out);
  }

  // Published but quarantined wiki: uniform refusal.
  expectOk(
    await fixture.service.quarantineWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-pub'),
      wikiId: 'wiki-pub',
    }),
  );
  for (const includeVectors of [false, true]) {
    const out = await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPublic({
          ctx: fixture.ctx(),
          wikiId: 'wiki-pub',
          query: { text: 'alpha' },
          includeVectors,
        }),
      { operation: 'queryCatalogPublic', refusal: 'not_published' },
    );
    outcomes.push(out);
    assert.equal(JSON.stringify(out).includes('embedding'), false);
  }

  // Deleting wiki: uniform refusal.
  fixture.provisionWiki({ wikiId: 'wiki-deleting' });
  expectOk(await fixture.index('wiki-deleting', '1001', [fixture.item('document', 'del-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-deleting'));
  expectOk(
    await fixture.service.markWikiDeleting({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-deleting'),
      wikiId: 'wiki-deleting',
    }),
  );
  for (const includeVectors of [false, true]) {
    const out = await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPublic({
          ctx: fixture.ctx(),
          wikiId: 'wiki-deleting',
          query: { text: 'alpha' },
          includeVectors,
        }),
      { operation: 'queryCatalogPublic', refusal: 'not_published' },
    );
    outcomes.push(out);
    assert.equal(JSON.stringify(out).includes('embedding'), false);
    assert.equal(JSON.stringify(out).includes('watermark'), false);
    assert.equal(JSON.stringify(out).includes('nextCursor'), false);
  }

  // All not_published refusals have the identical uniform shape.
  for (const out of outcomes) {
    assert.deepEqual(out, { ok: false, refusal: 'not_published' });
  }

  // Published, open, gate-allowed zero-match result is exact empty shape.
  fixture.provisionWiki({ wikiId: 'wiki-empty' });
  expectOk(await fixture.index('wiki-empty', '1001', [fixture.item('document', 'empty-1', { text: 'other' })]));
  expectOk(await fixture.project('wiki-empty'));
  const emptyFalse = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-empty',
      query: { text: 'absent-term' },
      includeVectors: false,
    }),
  );
  const emptyTrue = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-empty',
      query: { text: 'absent-term' },
      includeVectors: true,
    }),
  );
  assert.deepEqual(emptyFalse, { wikiId: 'wiki-empty', tier: 'public', items: [], total: 0 });
  assert.deepEqual(emptyTrue, { wikiId: 'wiki-empty', tier: 'public', items: [], total: 0 });

  // Gate propagation: encryption_lift_required is not collapsed to not_published.
  fixture.gate.setAvailability('wiki-enc', 'encryption_lift_required');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-enc',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'encryption_lift_required' },
  );
  // Tombstoned gate refuses uniformly.
  fixture.gate.setAvailability('wiki-pub', 'allowed');
  fixture.gate.setTombstone('wiki-pub', true);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-pub',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
});

test('CAT-UT-65/66/50 public aggregates exclude private matches and do not open private tables', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-private' });
  const privateItems = [];
  for (let i = 0; i < 12; i += 1) {
    privateItems.push(fixture.item('document', `priv-${i}`, { text: 'shared-term', value: i }));
  }
  expectOk(await fixture.index('wiki-private', '1001', privateItems));
  fixture.provisionWiki({ wikiId: 'wiki-public' });
  expectOk(
    await fixture.index('wiki-public', '1001', [
      fixture.item('document', 'pub-1', { text: 'shared-term' }),
      fixture.item('document', 'pub-2', { text: 'shared-term' }),
    ]),
  );
  expectOk(await fixture.project('wiki-public'));

  // Gate mistakenly allows the private wiki; local closure/public tier must fail closed.
  fixture.gate.setAvailability('wiki-private', 'allowed');
  const refused = await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-private',
        query: { text: 'shared-term' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
  assert.deepEqual(refused, { ok: false, refusal: 'not_published' });
  assert.equal(fixture.store.fixtureView('wiki-private')?.publicRows.length, 0);

  const publicResult = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-public',
      query: { text: 'shared-term' },
    }),
  );
  assert.equal(publicResult.total, 2);
  assert.equal(publicResult.items.length, 2);
  assert.equal(JSON.stringify(publicResult).includes('priv-'), false);

  const privateResult = expectOk(
    await fixture.service.queryCatalogPrivate({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-private'),
      wikiId: 'wiki-private',
      query: { text: 'shared-term' },
    }),
  );
  assert.equal(privateResult.total, 12);
  assert.equal(JSON.stringify(publicResult).includes('12'), false);
  // No private table was opened by the public query path: public-reader role rejects this.
  const locatorPublic = fixture.store.lookupRegisteredLocator('wiki-public');
  assert.ok(locatorPublic);
  await assert.rejects(
    fixture.store.withPublicReader(locatorPublic, 'wiki-public', (tx) =>
      tx.query((q) =>
        q.selectPrivateItems({ offset: 0, limit: 10, includeEmbeddings: false }),
      ),
    ),
  );
});

test('CAT-UT-67/68/78 vectors public-only, no embedding comparison (EX-05, D-20)', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(
    await fixture.index('wiki-a', '1001', [
      fixture.item('document', 'doc-x', { text: 'vector-x' }, { embedding: [1, 0] }),
      fixture.item('document', 'doc-y', { text: 'vector-y' }, { embedding: [0, 1] }),
    ]),
  );
  const vectorQuery = expectOk(
    await fixture.service.queryCatalogPrivate({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      query: { embedding: [1, 0] },
    }),
  );
  assert.equal(vectorQuery.total, 2);
  assert.equal(vectorQuery.items[0]?.itemId, 'doc-x');
  assert.equal(vectorQuery.items[1]?.itemId, 'doc-y');
  assert.ok(vectorQuery.items.every((item) => !('embedding' in item)));
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { embedding: [1, 0] },
        includeVectors: true,
      } as never),
    { operation: 'queryCatalogPrivate', refusal: 'validation_error', field: 'includeVectors' },
  );
  expectOk(await fixture.project('wiki-a'));
  const defaultPublic = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-a',
      query: { embedding: [1, 0] },
    }),
  );
  assert.ok(defaultPublic.items.every((item) => !('embedding' in item)));
  const allowedPublic = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-a',
      query: { embedding: [1, 0] },
      includeVectors: true,
    }),
  );
  assert.equal(allowedPublic.items[0]?.itemId, 'doc-x');
  assert.deepEqual(allowedPublic.items[0]?.embedding, [1, 0]);
  fixture.gate.setGate('wiki-a', 'vector_egress', 'not_published');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-a',
        query: { embedding: [1, 0] },
        includeVectors: true,
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
  // Vector egress refusal only applies when includeVectors is requested.
  expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-a',
      query: { embedding: [1, 0] },
      includeVectors: false,
    }),
  );

  // EX-05 / D-20 absence assertion: no embedding-comparison/membership operation exists.
  const protoMethods = Object.getOwnPropertyNames(CatalogService.prototype)
    .filter((name) => name !== 'constructor')
    .sort();
  assert.deepEqual(protoMethods, [
    'applyRestoreQuarantineDirective',
    'deleteWikiCatalog',
    'finalizeWikiCatalogDeletion',
    'forgetDirectoryOnTenantDrop',
    'getCatalogState',
    'indexCatalogItems',
    'markWikiDeleting',
    'projectPublicCatalog',
    'quarantineWikiCatalog',
    'queryCatalogPrivate',
    'queryCatalogPublic',
    'rebuildCatalog',
    'reconcileWikiQuarantine',
    'syncCatalogChanges',
  ]);
  for (const method of protoMethods) {
    assert.equal(/compare|membership|compaction|embedding/i.test(method), false);
  }
  assertLogsClean(fixture);
});

test('CAT-UT-79 catalog emits no change-event feed (D-19)', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-a',
      query: { text: 'alpha' },
    }),
  );
  const protoMethods = Object.getOwnPropertyNames(CatalogService.prototype);
  for (const method of protoMethods) {
    assert.equal(/emit|outbox|notify|notification/i.test(method), false);
  }
  const allowedEvents = new Set([
    'catalog.index.completed',
    'catalog.rebuild.completed',
    'catalog.query.completed',
    'catalog.projection.completed',
    'catalog.quarantine.marked',
    'catalog.quarantine.released',
    'catalog.delete.withdrawn',
    'catalog.delete.finalized',
    'catalog.refusal',
  ]);
  for (const entry of fixture.logger.entries) {
    assert.equal(allowedEvents.has(entry.event), true, `unexpected event ${entry.event}`);
    assert.equal(/change|outbox|notification/i.test(entry.event), false);
  }
});

test('CAT-UT-80 unknown valid kind vs malformed kind', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  const accepted = expectOk(
    await fixture.index('wiki-a', '1001', [
      fixture.item('document', 'doc-1', { text: 'known' }),
      fixture.item('ontology_edge', 'edge-1', { text: 'unknown' }),
    ]),
  );
  assert.equal(accepted.ignoredUnknown, 1);
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.index('wiki-a', '1002', [
        { itemId: 'bad', revision: 'r', payload: {} },
      ]),
    { operation: 'indexCatalogItems', refusal: 'validation_error', field: 'kind' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-83/84 D-25 client-encrypted wikis are backup-only; lift then normal rules', async () => {
  for (const level of ['client_no_escrow', 'client_escrow_wrapped'] as const) {
    const fixture = new CatalogFixture();
    const wikiId = `wiki-${level}`;
    fixture.provisionWiki({ wikiId, encryptionLevel: level });
    const payload = { body: CANARIES[0] };
    const embedding = [1, 2, 3];
    const malformed = [{ itemId: 'no-kind', revision: 'r', payload: { body: 'x' } }];

    const beforeKeyCalls = fixture.keyCustody.getKeyRecordCalls;
    const index = await expectRefusedCall(
      fixture,
      () =>
        fixture.index(wikiId, '1001', [
          fixture.item('document', 'doc-1', payload, { embedding }),
        ]),
      {
        operation: 'indexCatalogItems',
        refusal: 'encryption_lift_required',
        field: 'encryptionLevel',
      },
    );
    void index;
    // Malformed item is not reached: encryption gate precedes item validation.
    await expectRefusedCall(
      fixture,
      () =>
        fixture.index(wikiId, '1001', malformed as never),
      {
        operation: 'indexCatalogItems',
        refusal: 'encryption_lift_required',
        field: 'encryptionLevel',
      },
    );
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.rebuildCatalog({
          ctx: fixture.ctx(),
          authority: fixture.authority(wikiId),
          wikiId,
        }),
      {
        operation: 'rebuildCatalog',
        refusal: 'encryption_lift_required',
        field: 'encryptionLevel',
      },
    );
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.syncCatalogChanges({
          ctx: fixture.ctx(),
          authority: fixture.authority(wikiId),
          wikiId,
        }),
      {
        operation: 'syncCatalogChanges',
        refusal: 'encryption_lift_required',
        field: 'encryptionLevel',
      },
    );
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPrivate({
          ctx: fixture.ctx(),
          authority: fixture.authority(wikiId),
          wikiId,
          query: { text: 'x' },
        }),
      {
        operation: 'queryCatalogPrivate',
        refusal: 'encryption_lift_required',
        field: 'encryptionLevel',
      },
    );
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.projectPublicCatalog({
          ctx: fixture.ctx(),
          authority: fixture.authority(wikiId),
          wikiId,
          decision: 'published',
        }),
      {
        operation: 'projectPublicCatalog',
        refusal: 'encryption_lift_required',
        field: 'encryptionLevel',
      },
    );
    assert.equal(fixture.keyCustody.getKeyRecordCalls, beforeKeyCalls);
    assert.equal(fixture.keyCustody.releaseEscrowKeyCalls, 0);
    assert.equal(fixture.gnosis.calls.length, 0);
    assert.equal(fixture.store.fixtureView(wikiId), null);
    assert.equal(fixture.directory.entry(wikiId), null);
    assertLogsClean(fixture, CANARIES);

    // Public query propagates gate encryption_lift_required.
    fixture.gate.setAvailability(wikiId, 'encryption_lift_required');
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPublic({
          ctx: fixture.ctx(),
          wikiId,
          query: { text: 'x' },
        }),
      { operation: 'queryCatalogPublic', refusal: 'encryption_lift_required' },
    );

    // Identity lifts encryption to public -> normal rules apply; indexed
    // payload is searchable and the projected public row is present.
    fixture.setEncryptionLevel(wikiId, 'public');
    fixture.gate.setAvailability(wikiId, 'allowed');
    fixture.logger.clear();
    const liftedPayload = { body: 'lifted-search-term-visible' };
    expectOk(
      await fixture.index(wikiId, '1001', [
        fixture.item('document', 'doc-1', liftedPayload, { embedding }),
      ]),
    );
    const privateQuery = expectOk(
      await fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority(wikiId),
        wikiId,
        query: { text: 'lifted-search-term-visible' },
      }),
    );
    assert.equal(privateQuery.total, 1);
    assert.equal(privateQuery.items[0]?.itemId, 'doc-1');
    expectOk(await fixture.project(wikiId));
    const publicRowsBefore = fixture.store.fixtureView(wikiId)?.publicRows ?? [];
    assert.equal(publicRowsBefore.length, 1);
    assert.equal(publicRowsBefore[0]?.itemId, 'doc-1');
    assert.deepEqual(publicRowsBefore[0]?.payload, liftedPayload);
    const publicQuery = expectOk(
      await fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId,
        query: { text: 'lifted-search-term-visible' },
      }),
    );
    assert.equal(publicQuery.total, 1);
    assert.equal(publicQuery.items[0]?.itemId, 'doc-1');
    assert.equal(fixture.logger.refusalEntries().length, 0);
  }
});

test('CAT-UT-88 invalid retention config is validation_error, no count-floor config/evaluator', async () => {
  const invalidConfigs: unknown[] = [
    { retentionWindowDays: 0 },
    { retentionWindowDays: -1 },
    { retentionWindowDays: 1.5 },
    { retentionWindowDays: '30' },
    { retentionWindowDays: 30, countFloor: 5 },
    null,
  ];
  for (const config of invalidConfigs) {
    const fixture = new CatalogFixture({ config: config as never });
    fixture.provisionWiki({ wikiId: 'wiki-a' });
    const outcome = await expectRefusedCall(
      fixture,
      () =>
        fixture.service.indexCatalogItems({
          ctx: fixture.ctx(),
          authority: fixture.authority('wiki-a'),
          wikiId: 'wiki-a',
          watermark: '1001' as never,
          format: 'provident-graph/1',
          formatVersion: 1,
          mode: 'snapshot',
          items: [],
        }),
      {
        operation: 'indexCatalogItems',
        refusal: 'validation_error',
        field: 'config.retention_window_days',
        level: 'warn',
      },
    );
    expectRefusal(outcome, 'validation_error');
    assert.equal(fixture.store.fixtureView('wiki-a'), null);
    assert.equal(fixture.directory.entry('wiki-a'), null);
  }
  assert.deepEqual(Object.keys(defaultCatalogConfig()), ['retentionWindowDays']);
  assert.equal(canonicalNotApplicableFacts().countFloor, 'not_applicable');
  for (const method of Object.getOwnPropertyNames(CatalogService.prototype)) {
    assert.equal(/floor|suppress|count/i.test(method), false);
  }
});

test('CAT-UT-76 redaction scanner across refusal logs with canaries; logger throw no-throw', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));

  await expectRefusedCall(
    fixture,
    () =>
      fixture.index('wiki-a', '1002', [
        { itemId: `${CANARIES[0]}-id`, revision: 'r', payload: { secret: CANARIES[1], path: CANARIES[2] } },
      ]),
    { operation: 'indexCatalogItems', refusal: 'validation_error', field: 'kind' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.index('wiki-a', '1002', [
        fixture.item('document', 'doc-bad', { secret: CANARIES[1] }, { embedding: [CANARIES[0] as unknown as number] }),
      ]),
    {
      operation: 'indexCatalogItems',
      refusal: 'validation_error',
      field: 'items[].embedding',
    },
  );
  const huge = `${CANARIES[0]}-${'q'.repeat(getLimitNumber('json_request_body_bytes_max'))}`;
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: huge },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'payload_too_large', field: 'envelope' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
        cursor: `${CANARIES[3]}-cursor` as never,
      }),
    { operation: 'queryCatalogPrivate', refusal: 'cursor_invalid', field: 'cursor' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: {} as never,
        directive: {
          directiveId: 'dir-1',
          restoreId: 'restore-1',
          affectedWikiIds: ['wiki-a'],
          restoreRef: CANARIES[2],
          issuedBy: 'op',
          issuedAt: fixture.clock.now(),
        } as never,
      }),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'validation_error',
      field: 'directive.restoreRef',
    },
  );
  fixture.keyCustody.setRefusal('wiki-a', 'key_unavailable');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'key_unavailable' },
  );
  fixture.keyCustody.clearRefusal('wiki-a');
  fixture.store.setHook('tenant.upsertItems', () => {
    throw new Error(`failed at ${CANARIES[2]} ${CANARIES[4]}`);
  });
  await expectRefusedCall(
    fixture,
    () => fixture.index('wiki-a', '1002', [fixture.item('document', 'doc-2', { body: 'x' })]),
    { operation: 'indexCatalogItems', refusal: 'internal_error', level: 'error' },
  );
  fixture.store.clearHooks();

  assertLogsClean(fixture, CANARIES);
  for (const entry of fixture.logger.entries) {
    const text = JSON.stringify(entry.detail ?? {});
    assert.equal(text.includes('alpha'), false);
    assert.equal(text.includes('secret'), false);
  }

  // Logger throwing must never turn a refusal or success into an uncaught throw.
  fixture.logger.throwOnEmit = true;
  const outcome = await fixture.service.indexCatalogItems({
    ctx: fixture.ctx(),
    authority: fixture.authority('wiki-a'),
    wikiId: 'wiki-a',
    watermark: '2001' as never,
    format: 'provident-graph/1',
    formatVersion: 1,
    mode: 'snapshot',
    items: [{ kind: 5, itemId: 'x', revision: 'r', payload: {} }] as never,
  });
  expectRefusal(outcome, 'validation_error', { field: 'kind' });
  fixture.logger.throwOnEmit = false;
});

test('CAT-UT-77 malformed/oversized matrix never throws; happy controls pass', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  const badCalls: Array<{ operation: string; call: () => Promise<unknown>; refusal: string }> = [
    {
      operation: 'indexCatalogItems',
      refusal: 'validation_error',
      call: () =>
        fixture.service.indexCatalogItems(null as never),
    },
    {
      operation: 'indexCatalogItems',
      refusal: 'validation_error',
      call: () =>
        fixture.service.indexCatalogItems({
          ctx: fixture.ctx(),
          authority: fixture.authority('wiki-a'),
          wikiId: 'wiki-a',
          watermark: '1001',
          format: 'provident-graph/1',
          formatVersion: 1,
          mode: 'snapshot',
          items: [{ kind: 'document', itemId: '', revision: 'r', payload: {} }],
        } as never),
    },
    {
      operation: 'queryCatalogPrivate',
      refusal: 'validation_error',
      call: () =>
        fixture.service.queryCatalogPrivate({
          ctx: fixture.ctx(),
          authority: fixture.authority('wiki-a'),
          wikiId: 'wiki-a',
          query: { embedding: [Number.POSITIVE_INFINITY] },
        } as never),
    },
    {
      operation: 'queryCatalogPublic',
      refusal: 'validation_error',
      call: () =>
        fixture.service.queryCatalogPublic({
          ctx: fixture.ctx(),
          wikiId: 'wiki-a',
          query: null,
        } as never),
    },
    {
      operation: 'rebuildCatalog',
      refusal: 'validation_error',
      call: () =>
        fixture.service.rebuildCatalog({
          ctx: fixture.ctx(),
          authority: fixture.authority('wiki-a'),
          wikiId: 'bad/id',
        } as never),
    },
  ];
  for (const item of badCalls) {
    const start = fixture.logger.entries.length;
    let outcome: unknown;
    try {
      outcome = await item.call();
    } catch (error) {
      assert.fail(`unexpected throw: ${String(error)}`);
    }
    assert.equal((outcome as { ok: boolean }).ok, false);
    assert.equal(
      fixture.logger.entries
        .slice(start)
        .filter((entry) => entry.event === 'catalog.refusal').length,
      1,
    );
  }
  // Happy controls continue to work after the malformed matrix.
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  const query = expectOk(
    await fixture.service.queryCatalogPublic({
      ctx: fixture.ctx(),
      wikiId: 'wiki-a',
      query: { text: 'alpha' },
    }),
  );
  assert.equal(query.total, 1);
});

test('CAT-UT-91/IT-44 public projection auto-rebuild, repeated replacement, fault rollback and query post-gate race', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-fresh' });
  fixture.gnosis.enqueueSnapshot(
    'wiki-fresh',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-fresh',
        watermark: '4001',
        items: [
          { kind: 'document', itemId: 'fresh-1', revision: 'r1', payload: { text: 'fresh' } },
        ],
      }),
    ),
  );
  const projected = expectOk(await fixture.project('wiki-fresh'));
  assert.equal(projected.watermark, '4001');
  const freshView = fixture.store.fixtureView('wiki-fresh');
  assert.equal(freshView?.activeGeneration, 1);
  assert.equal(freshView?.privateRows.length, 1);
  assert.equal(freshView?.publicRows.length, 1);
  assert.equal(freshView?.publicRows[0]?.watermark, '4001');
  assert.equal(freshView?.publicClosure?.closed, false);

  // Fresh wiki fault: no active generation, watermark or public rows remain.
  fixture.provisionWiki({ wikiId: 'wiki-fault' });
  fixture.gnosis.enqueueSnapshot(
    'wiki-fault',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-fault',
        watermark: '4001',
        items: [
          { kind: 'document', itemId: 'fault-1', revision: 'r1', payload: { text: 'fault' } },
        ],
      }),
    ),
  );
  fixture.store.setHook('tenant.replacePublicRows', () => {
    throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () => fixture.project('wiki-fault'),
    { operation: 'projectPublicCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.equal(fixture.store.fixtureView('wiki-fault'), null);
  assert.equal(fixture.directory.entry('wiki-fault'), null);
  fixture.store.clearHooks();

  // Existing projection fault preserves prior state; recovery replaces rows at newer watermark.
  expectOk(await fixture.index('wiki-fresh', '5001', [fixture.item('document', 'new-1', { text: 'fresh-new' })]));
  const beforeFault = captureState(fixture, 'wiki-fresh');
  fixture.store.setHook('tenant.replacePublicRows', () => {
    throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () => fixture.project('wiki-fresh'),
    { operation: 'projectPublicCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-fresh'), beforeFault);
  assert.equal(fixture.store.fixtureView('wiki-fresh')?.publicRows[0]?.watermark, '4001');
  fixture.store.clearHooks();
  const reprojected = expectOk(await fixture.project('wiki-fresh'));
  assert.equal(reprojected.watermark, '5001');
  const replaced = fixture.store.fixtureView('wiki-fresh');
  assert.equal(replaced?.publicRows.length, 1);
  assert.equal(replaced?.publicRows[0]?.itemId, 'new-1');
  assert.equal(replaced?.publicRows[0]?.watermark, '5001');

  // Public query race: gate flips after selection -> post-check discards page.
  fixture.gate.setAvailabilitySequence('wiki-fresh', ['allowed', 'not_published']);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-fresh',
        query: { text: 'fresh-new' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
  assertLogsClean(fixture, CANARIES);
});
