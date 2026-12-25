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
import { DefaultCatalogCursorCodec, fingerprintQuery } from '../../src/catalog/query/cursor.ts';
import { getLimitNumber } from '../../src/shared/canonical.ts';

async function indexedFixture() {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(
    await fixture.index('wiki-a', '1001', [
      fixture.item('document', 'doc-1', { body: 'alpha needle' }),
      fixture.item('fact', 'fact-1', { claim: 'beta' }),
    ]),
  );
  return fixture;
}

function indexInput(
  fixture: CatalogFixture,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ctx: fixture.ctx(),
    authority: fixture.authority('wiki-a'),
    wikiId: 'wiki-a',
    watermark: '1002',
    format: 'provident-graph/1',
    formatVersion: 1,
    mode: 'snapshot',
    items: [fixture.item('document', 'doc-2', { body: 'second' })],
    ...overrides,
  };
}

function privateQueryInput(
  fixture: CatalogFixture,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ctx: fixture.ctx(),
    authority: fixture.authority('wiki-a'),
    wikiId: 'wiki-a',
    query: { text: 'needle' },
    ...overrides,
  };
}

function publicQueryInput(
  fixture: CatalogFixture,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ctx: fixture.ctx(),
    wikiId: 'wiki-a',
    query: { text: 'needle' },
    ...overrides,
  };
}

test('CAT-UT-20 invalid OperationContext refused with one log and no mutation', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  const cases: Record<string, unknown>[] = [
    { ...fixture.ctx(), requestId: '' },
    { ...fixture.ctx(), correlationId: '' },
    { ...fixture.ctx(), surface: 'grpc' },
    { ...fixture.ctx(), correlationId: 'c'.repeat(getLimitNumber('correlation_id_bytes_max') + 1) },
    { correlationId: 'corr-1', surface: 'http' },
  ];
  for (const badCtx of cases) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.indexCatalogItems(
          indexInput(fixture, { ctx: badCtx }) as never,
        ),
      { operation: 'indexCatalogItems', refusal: 'validation_error', field: 'ctx' },
    );
  }
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assertLogsClean(fixture);
});

test('CAT-UT-21 missing required index fields refused naming the field', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  for (const missing of ['watermark', 'items', 'mode', 'format', 'formatVersion']) {
    const input = indexInput(fixture);
    delete input[missing];
    await expectRefusedCall(
      fixture,
      () => fixture.service.indexCatalogItems(input as never),
      { operation: 'indexCatalogItems', refusal: 'validation_error', field: missing },
    );
  }
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-22 extra top-level or query keys refused (no asOfRevision)', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(
        indexInput(fixture, { asOfRevision: '1000' }) as never,
      ),
    { operation: 'indexCatalogItems', refusal: 'validation_error', field: 'validation.unknown_key' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(
        privateQueryInput(fixture, { asOfRevision: '1000' }) as never,
      ),
    { operation: 'queryCatalogPrivate', refusal: 'validation_error', field: 'validation.unknown_key' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(
        privateQueryInput(fixture, {
          query: { text: 'needle', asOfRevision: '1000' },
        }) as never,
      ),
    {
      operation: 'queryCatalogPrivate',
      refusal: 'validation_error',
      field: 'validation.unknown_key',
    },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-23/24 item missing members and wrong types refuse whole index', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  const missingCases: Array<{ field: string; item: Record<string, unknown> }> = [
    { field: 'kind', item: { itemId: 'x', revision: 'r', payload: {} } },
    { field: 'itemId', item: { kind: 'document', revision: 'r', payload: {} } },
    { field: 'revision', item: { kind: 'document', itemId: 'x', payload: {} } },
    { field: 'payload', item: { kind: 'document', itemId: 'x', revision: 'r' } },
  ];
  for (const c of missingCases) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.indexCatalogItems(
          indexInput(fixture, { items: [c.item] }) as never,
        ),
      { operation: 'indexCatalogItems', refusal: 'validation_error', field: c.field },
    );
  }
  const wrongTypeCases: Array<{ field: string; item: Record<string, unknown> }> = [
    { field: 'kind', item: { kind: 1, itemId: 'x', revision: 'r', payload: {} } },
    { field: 'itemId', item: { kind: 'document', itemId: 5, revision: 'r', payload: {} } },
    { field: 'revision', item: { kind: 'document', itemId: 'x', revision: 5, payload: {} } },
    { field: 'payload', item: { kind: 'document', itemId: 'x', revision: 'r', payload: [] } },
    { field: 'payload', item: { kind: 'document', itemId: 'x', revision: 'r', payload: null } },
  ];
  for (const c of wrongTypeCases) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.indexCatalogItems(
          indexInput(fixture, { items: [c.item] }) as never,
        ),
      { operation: 'indexCatalogItems', refusal: 'validation_error', field: c.field },
    );
  }
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(
        indexInput(fixture, { items: 'not-an-array' }) as never,
      ),
    { operation: 'indexCatalogItems', refusal: 'validation_error', field: 'items' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-25 invalid item embedding refused without mutation or vector logging', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  const canary = 'embedding-secret-canary-9281';
  const badEmbeddings: unknown[] = [[], [Number.NaN], [Number.POSITIVE_INFINITY], ['1'], [1, '2']];
  for (const embedding of badEmbeddings) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.indexCatalogItems(
          indexInput(fixture, {
            items: [
              fixture.item('document', 'doc-bad', { body: canary }),
            ].map((item) => ({ ...item, embedding })),
          }) as never,
        ),
      {
        operation: 'indexCatalogItems',
        refusal: 'validation_error',
        field: 'items[].embedding',
      },
    );
  }
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assertLogsClean(fixture, [canary]);
});

test('CAT-UT-26 oversized inbound envelope/query refuses payload_too_large before mutation', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  const hugeText = 'q'.repeat(getLimitNumber('json_request_body_bytes_max') + 1);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(
        privateQueryInput(fixture, { query: { text: hugeText } }) as never,
      ),
    { operation: 'queryCatalogPrivate', refusal: 'payload_too_large', field: 'envelope' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic(
        publicQueryInput(fixture, { query: { text: hugeText } }) as never,
      ),
    { operation: 'queryCatalogPublic', refusal: 'payload_too_large', field: 'envelope' },
  );
  const manyItems: Record<string, unknown>[] = [];
  for (let i = 0; i < 500; i += 1) {
    manyItems.push({
      kind: 'document',
      itemId: `item-${String(i).padStart(3, '0')}-${'x'.repeat(100)}`,
      revision: 'r1',
      payload: { small: true },
    });
  }
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(
        indexInput(fixture, { items: manyItems }) as never,
      ),
    { operation: 'indexCatalogItems', refusal: 'payload_too_large', field: 'envelope' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assertLogsClean(fixture, [hugeText]);
});

test('CAT-UT-27/28 invalid query spec, embedding and extra keys refused', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  const queryCases: Array<{ query: unknown; field: string }> = [
    { query: null, field: 'query' },
    { query: { text: '' }, field: 'query.text' },
    { query: { text: 5 }, field: 'query.text' },
    { query: { itemId: '' }, field: 'query.itemId' },
    { query: { kinds: ['page'] }, field: 'query.kinds' },
    { query: { embedding: [] }, field: 'query.embedding' },
    { query: { embedding: [Number.NaN] }, field: 'query.embedding' },
    { query: { embedding: ['1'] }, field: 'query.embedding' },
    { query: { embedding: [1], asOfRevision: '1' }, field: 'validation.unknown_key' },
  ];
  for (const c of queryCases) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPrivate(
          privateQueryInput(fixture, { query: c.query }) as never,
        ),
      { operation: 'queryCatalogPrivate', refusal: 'validation_error', field: c.field },
    );
  }
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic(
        publicQueryInput(fixture, { query: { kinds: ['bad'] } }) as never,
      ),
    { operation: 'queryCatalogPublic', refusal: 'validation_error', field: 'query.kinds' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assertLogsClean(fixture);
});

test('CAT-UT-29 invalid limit refused for private and public queries', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  for (const bad of [0, -1, getLimitNumber('api_page_size_max') + 1, 1.5, '10']) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPrivate(
          privateQueryInput(fixture, { limit: bad }) as never,
        ),
      { operation: 'queryCatalogPrivate', refusal: 'validation_error', field: 'limit' },
    );
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPublic(
          publicQueryInput(fixture, { limit: bad }) as never,
        ),
      { operation: 'queryCatalogPublic', refusal: 'validation_error', field: 'limit' },
    );
  }
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-30 malformed cursor refused cursor_invalid with value not logged', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  const canary = 'cursor-secret-canary-5512';
  for (const badCursor of [123, '', `${canary}-malformed`, 'cat1.not-base64-json']) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPrivate(
          privateQueryInput(fixture, { cursor: badCursor }) as never,
        ),
      { operation: 'queryCatalogPrivate', refusal: 'cursor_invalid', field: 'cursor' },
    );
  }
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assertLogsClean(fixture, [canary]);
});

test('CAT-UT-31/73 foreign/tier/query-mismatched cursor refused cursor_invalid', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  const codec = new DefaultCatalogCursorCodec();
  const fingerprint = fingerprintQuery({ text: 'needle' });
  const cases = [
    codec.encode({ wikiId: 'wiki-other', tier: 'private', queryFingerprint: fingerprint, position: '1' }),
    codec.encode({ wikiId: 'wiki-a', tier: 'public', queryFingerprint: fingerprint, position: '1' }),
    codec.encode({ wikiId: 'wiki-a', tier: 'private', queryFingerprint: fingerprintQuery({ text: 'other' }), position: '1' }),
  ];
  for (const cursor of cases) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPrivate(
          privateQueryInput(fixture, { cursor }) as never,
        ),
      { operation: 'queryCatalogPrivate', refusal: 'cursor_invalid', field: 'cursor' },
    );
  }
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-32 malformed authority, mismatch and tenant mismatch refused', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  const malformedAuthorities: Array<{ authority: unknown; field: string }> = [
    { authority: { ...fixture.authority('wiki-a'), role: 'superadmin' }, field: 'authority.role' },
    { authority: { ...fixture.authority('wiki-a'), encryptionLevel: 'plain' }, field: 'authority.encryptionLevel' },
    { authority: { ...fixture.authority('wiki-a'), locator: '/var/lib/postgres' }, field: 'validation.unknown_key' },
    { authority: { ...fixture.authority('wiki-a'), principalId: '' }, field: 'authority.principalId' },
  ];
  for (const c of malformedAuthorities) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.indexCatalogItems(
          indexInput(fixture, { authority: c.authority }) as never,
        ),
      { operation: 'indexCatalogItems', refusal: 'validation_error', field: c.field },
    );
  }
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(
        indexInput(fixture, { wikiId: 'wiki-b' }) as never,
      ),
    {
      operation: 'indexCatalogItems',
      refusal: 'wiki_not_found',
      subject: 'wiki-b',
    },
  );
  const tenantMismatchAuthority = fixture.authority('wiki-a', { tenantId: 'tenant-other' });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(
        indexInput(fixture, { authority: tenantMismatchAuthority }) as never,
      ),
    {
      operation: 'indexCatalogItems',
      refusal: 'wiki_not_found',
      subject: 'wiki-a',
    },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assertLogsClean(fixture);
});

test('CAT-UT-33 private query missing ACL reads private and refuses wiki_not_found', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  fixture.identity.setAclRow('wiki-a', 'acct-owner', null);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(
        privateQueryInput(fixture) as never,
      ),
    { operation: 'queryCatalogPrivate', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-34 projection missing ACL sub-runs', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  fixture.identity.setAclRow('wiki-a', 'acct-owner', null);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.projectPublicCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        decision: 'published',
      }),
    { operation: 'projectPublicCatalog', refusal: 'not_published', subject: 'wiki-a' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.identity.setAclRow('wiki-a', 'acct-owner', fixture.identity.provisioned.has('wiki-a') ? {
    wikiId: 'wiki-a',
    accountId: 'acct-owner',
    role: 'owner',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    grantedBy: 'acct-owner',
  } : null);
  fixture.identity.setAuthorizeRefusal('wiki-a', 'wiki.publish', 'wiki_not_found');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.projectPublicCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        decision: 'published',
      }),
    { operation: 'projectPublicCatalog', refusal: 'wiki_not_found' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-35 getCatalogState missing ACL refused', async () => {
  const fixture = await indexedFixture();
  fixture.identity.setAclRow('wiki-a', 'acct-owner', null);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.getCatalogState({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'getCatalogState', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
});

test('CAT-UT-36 IdentityPort forbidden propagates unchanged', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  fixture.identity.setAuthorizeRefusal('wiki-a', '*', 'forbidden');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(privateQueryInput(fixture) as never),
    { operation: 'queryCatalogPrivate', refusal: 'forbidden' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-37/38 key_unavailable metadata refusal before mutation', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  fixture.keyCustody.setRefusal('wiki-a', 'key_unavailable');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(
        indexInput(fixture, { watermark: '1002' }) as never,
      ),
    { operation: 'indexCatalogItems', refusal: 'key_unavailable' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(privateQueryInput(fixture) as never),
    { operation: 'queryCatalogPrivate', refusal: 'key_unavailable' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assert.equal(fixture.keyCustody.releaseEscrowKeyCalls, 0);
  fixture.keyCustody.clearRefusal('wiki-a');
  fixture.keyCustody.setRecord('wiki-a', { state: 'pending_destroy' });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(privateQueryInput(fixture) as never),
    { operation: 'queryCatalogPrivate', refusal: 'key_unavailable' },
  );
  fixture.keyCustody.setRecord('wiki-a', { state: 'destroyed' });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(indexInput(fixture) as never),
    { operation: 'indexCatalogItems', refusal: 'key_unavailable' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assertLogsClean(fixture);
});

test('CAT-UT-39/71 delta watermark mismatch refuses with no partial append', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(
        indexInput(fixture, {
          mode: 'delta',
          watermark: '1002',
          items: [fixture.item('document', 'doc-new', { body: 'should-not-append' })],
        }) as never,
      ),
    {
      operation: 'indexCatalogItems',
      refusal: 'validation_error',
      field: 'watermark',
    },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assert.equal(fixture.store.fixtureView('wiki-a')?.privateRows.some((r) => r.itemId === 'doc-new'), false);
});

test('CAT-UT-40 invalid format and formatVersion refused', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(
        indexInput(fixture, { format: 'provident-graph/2' }) as never,
      ),
    { operation: 'indexCatalogItems', refusal: 'validation_error', field: 'format' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.indexCatalogItems(
        indexInput(fixture, { formatVersion: 2 }) as never,
      ),
    { operation: 'indexCatalogItems', refusal: 'validation_error', field: 'formatVersion' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-54 malformed or empty public wikiId refused', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  for (const wikiId of ['', 5, 'wiki/../../etc', 'wiki\u0000bad']) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPublic(
          publicQueryInput(fixture, { wikiId }) as never,
        ),
      { operation: 'queryCatalogPublic', refusal: 'validation_error', field: 'wikiId' },
    );
  }
  assert.equal(fixture.gate.callLog.length, 0);
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-55 private query includeVectors field refused', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(
        privateQueryInput(fixture, { includeVectors: true }) as never,
      ),
    { operation: 'queryCatalogPrivate', refusal: 'validation_error', field: 'includeVectors' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-60 unknown extra key refused on every port operation', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  const baseCtx = fixture.ctx();
  const authority = fixture.authority('wiki-a');
  const operations: Array<{ operation: string; call: (input: Record<string, unknown>) => Promise<unknown> }> = [
    { operation: 'indexCatalogItems', call: (extra) => fixture.service.indexCatalogItems(indexInput(fixture, { ...extra, ctx: fixture.ctx() }) as never) },
    { operation: 'rebuildCatalog', call: (extra) => fixture.service.rebuildCatalog({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'syncCatalogChanges', call: (extra) => fixture.service.syncCatalogChanges({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'projectPublicCatalog', call: (extra) => fixture.service.projectPublicCatalog({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', decision: 'published', ...extra } as never) },
    { operation: 'queryCatalogPrivate', call: (extra) => fixture.service.queryCatalogPrivate(privateQueryInput(fixture, { ...extra, ctx: fixture.ctx() }) as never) },
    { operation: 'queryCatalogPublic', call: (extra) => fixture.service.queryCatalogPublic(publicQueryInput(fixture, { ...extra, ctx: fixture.ctx() }) as never) },
    { operation: 'quarantineWikiCatalog', call: (extra) => fixture.service.quarantineWikiCatalog({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'applyRestoreQuarantineDirective', call: (extra) => fixture.service.applyRestoreQuarantineDirective({ ctx: fixture.ctx(), authorization: {}, directive: {}, ...extra } as never) },
    { operation: 'reconcileWikiQuarantine', call: (extra) => fixture.service.reconcileWikiQuarantine({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'markWikiDeleting', call: (extra) => fixture.service.markWikiDeleting({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'deleteWikiCatalog', call: (extra) => fixture.service.deleteWikiCatalog({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'finalizeWikiCatalogDeletion', call: (extra) => fixture.service.finalizeWikiCatalogDeletion({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'getCatalogState', call: (extra) => fixture.service.getCatalogState({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
  ];
  assert.equal(operations.length, 13);
  for (const op of operations) {
    await expectRefusedCall(
      fixture,
      () => op.call({ unexpected: true }) as never,
      { operation: op.operation, refusal: 'validation_error', field: 'validation.unknown_key' },
    );
  }
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  void baseCtx;
});

test('CAT-UT-90 monotonic watermark: stale index/rebuild/sync and since mismatch', async () => {
  const fixture = await indexedFixture();
  expectOk(await fixture.index('wiki-a', '2001', [fixture.item('document', 'doc-2', { body: 'b' })]));
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () => fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-3', { body: 'c' })]),
    { operation: 'indexCatalogItems', refusal: 'validation_error', field: 'watermark' },
  );
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '1002',
        items: [{ kind: 'document', itemId: 'doc-3', revision: 'r', payload: { body: 'c' } }],
      }),
    ),
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.rebuildCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'rebuildCatalog', refusal: 'validation_error', field: 'watermark' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  // Equal watermark control succeeds.
  expectOk(await fixture.index('wiki-a', '2001', [fixture.item('document', 'doc-equal', { body: 'equal' })]));
  // Since validation: stored none -> supplied is cursor_invalid, no fetch.
  const beforeSince = captureState(fixture, 'wiki-a');
  const gnosisCallsBefore = fixture.gnosis.calls.length;
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.syncCatalogChanges({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        since: 'feed-foreign' as never,
      }),
    { operation: 'syncCatalogChanges', refusal: 'cursor_invalid', field: 'since' },
  );
  assert.equal(fixture.gnosis.calls.length, gnosisCallsBefore);
  assert.deepEqual(captureState(fixture, 'wiki-a'), beforeSince);
  // Store cursor then mismatch and stale event refresh.
  fixture.gnosis.enqueueChange('wiki-a', emptyChangeBatch('wiki-a', 'feed-5'));
  expectOk(
    await fixture.service.syncCatalogChanges({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const beforeMismatch = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.syncCatalogChanges({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        since: 'feed-4' as never,
      }),
    { operation: 'syncCatalogChanges', refusal: 'cursor_invalid', field: 'since' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.syncCatalogChanges({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'syncCatalogChanges', refusal: 'cursor_invalid', field: 'since' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), beforeMismatch);
  fixture.gnosis.enqueueChange('wiki-a', eventChangeBatch('wiki-a', 'feed-6'));
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '1001',
        items: [{ kind: 'document', itemId: 'stale', revision: 'r', payload: { body: 'stale' } }],
      }),
    ),
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.syncCatalogChanges({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        since: 'feed-5' as never,
      }),
    { operation: 'syncCatalogChanges', refusal: 'validation_error', field: 'watermark' },
  );
  const afterStale = captureState(fixture, 'wiki-a');
  assert.equal(fixture.store.fixtureView('wiki-a')?.feedCursor, 'feed-5');
  assert.equal(fixture.store.fixtureView('wiki-a')?.privateRows.some((r) => r.itemId === 'stale'), false);
  void afterStale;
});

test('CAT-UT-92 D-22 payload boundary: large export payload accepted, envelope bounded', async () => {
  const fixture = await indexedFixture();
  const big = 'p'.repeat(getLimitNumber('json_request_body_bytes_max') + 4096);
  const largeItem = fixture.item('document', 'doc-large', { body: big });
  const indexed = expectOk(
    await fixture.index('wiki-a', '1002', [largeItem]),
  );
  assert.equal(indexed.indexedDocuments, 1);
  assert.equal(fixture.logger.refusalEntries().length, 0);
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '2003',
        items: [{ kind: 'document', itemId: 'doc-large-2', revision: 'r1', payload: { body: big } }],
      }),
    ),
  );
  expectOk(
    await fixture.service.rebuildCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const hugeQuery = 'q'.repeat(getLimitNumber('json_request_body_bytes_max') + 1);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(
        privateQueryInput(fixture, { query: { text: hugeQuery } }) as never,
      ),
    { operation: 'queryCatalogPrivate', refusal: 'payload_too_large', field: 'envelope' },
  );
  assertLogsClean(fixture, [big]);
});

test('CAT-UT-93 rate_limited and oversize context sub-runs', async () => {
  const fixture = await indexedFixture();
  const before = captureState(fixture, 'wiki-a');
  fixture.rateLimiter.deny = true;
  await expectRefusedCall(
    fixture,
    () => fixture.index('wiki-a', '1002', [fixture.item('document', 'doc-x', { body: 'x' })]),
    { operation: 'indexCatalogItems', refusal: 'rate_limited' },
  );
  fixture.rateLimiter.deny = false;
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate(
        privateQueryInput(fixture, {
          ctx: { ...fixture.ctx(), correlationId: 'x'.repeat(getLimitNumber('correlation_id_bytes_max') + 1) },
        }) as never,
      ),
    { operation: 'queryCatalogPrivate', refusal: 'validation_error', field: 'ctx' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assertLogsClean(fixture);
  assert.ok(fixture.rateLimiter.calls.some((c) => c.limit === getLimitNumber('rate_limit_requests_per_minute')));
});
