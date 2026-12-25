import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CatalogFixture,
  emptyChangeBatch,
  eventChangeBatch,
  makeSnapshot,
  okSnapshot,
  type ProvisionWikiOptions,
} from './fixtures.ts';
import {
  assertLogsClean,
  captureState,
  expectOk,
  expectRefusal,
  expectRefusedCall,
} from './helpers.ts';
import { StorageUnavailableError } from '../../src/catalog/errors/refusal-mapping.ts';
import { CATALOG_SCHEMA_VERSION } from '../../src/catalog/schema/directory.ts';

function authFor(fixture: CatalogFixture, overrides: Record<string, unknown> = {}) {
  const now = fixture.clock.now();
  const auth = {
    restoreAuthorityId: 'restore-auth-1',
    restoreId: 'restore-1',
    affectedWikiIds: ['wiki-a', 'wiki-b'],
    authorityKind: 'system_operator',
    issuedAt: now,
    expiresAt: new Date(Date.parse(now) + 3600_000).toISOString(),
    state: 'active',
    ...overrides,
  };
  return fixture.restoreVerifier.issue(auth as never);
}

function directiveFor(fixture: CatalogFixture, overrides: Record<string, unknown> = {}) {
  return {
    directiveId: 'directive-1',
    restoreId: 'restore-1',
    affectedWikiIds: ['wiki-a', 'wiki-b'],
    restoreRef: 'restore-opaque-1',
    issuedBy: 'operator-1',
    issuedAt: fixture.clock.now(),
    ...overrides,
  };
}

async function setupQuarantined() {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  expectOk(
    await fixture.service.quarantineWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  return fixture;
}

test('CAT-UT-42/45/46/74 quarantined wiki refuses project, private query, index, rebuild, sync', async () => {
  const fixture = await setupQuarantined();
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () => fixture.project('wiki-a'),
    { operation: 'projectPublicCatalog', refusal: 'quarantined', subject: 'wiki' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'quarantined', subject: 'wiki' },
  );
  await expectRefusedCall(
    fixture,
    () => fixture.index('wiki-a', '1002', [fixture.item('document', 'doc-2', { text: 'x' })]),
    { operation: 'indexCatalogItems', refusal: 'quarantined', subject: 'wiki' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.rebuildCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'rebuildCatalog', refusal: 'quarantined', subject: 'wiki' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.syncCatalogChanges({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'syncCatalogChanges', refusal: 'quarantined', subject: 'wiki' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  // Quarantined state is readable and deletion sweep remains allowed.
  const state = expectOk(
    await fixture.service.getCatalogState({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(state.quarantine.state, 'quarantined');
  assert.equal(fixture.store.fixtureView('wiki-a')?.publicRows.length, 0);
});

test('CAT-UT-43 reconcile active wiki is validation_error quarantine', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'a' })]));
  const before = captureState(fixture, 'wiki-a');
  const gnosisCalls = fixture.gnosis.calls.length;
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.reconcileWikiQuarantine({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'reconcileWikiQuarantine', refusal: 'validation_error', field: 'quarantine' },
  );
  assert.equal(fixture.gnosis.calls.length, gnosisCalls);
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-44 reconcile missing ACL sub-runs keep quarantine and read private', async () => {
  const fixture = await setupQuarantined();
  const before = captureState(fixture, 'wiki-a');
  fixture.identity.setAuthorizeRefusal('wiki-a', 'wiki.write', 'wiki_not_found');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.reconcileWikiQuarantine({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'reconcileWikiQuarantine', refusal: 'wiki_not_found' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.identity.clearAuthorizeRefusal('wiki-a', 'wiki.write');
  fixture.identity.setAclRow('wiki-a', 'acct-owner', null);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.reconcileWikiQuarantine({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'reconcileWikiQuarantine', refusal: 'quarantined' },
  );
  assert.equal(fixture.store.fixtureView('wiki-a')?.quarantine.state, 'quarantined');
  assert.equal(fixture.store.fixtureView('wiki-a')?.publicRows.length, 0);
});

test('CAT-UT-47/72 sync resync_required leaves rows and cursor unchanged; rebuild recovers', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'a' })]));
  const before = captureState(fixture, 'wiki-a');
  fixture.gnosis.enqueueChange('wiki-a', { ok: false, refusal: 'resync_required' });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.syncCatalogChanges({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'syncCatalogChanges', refusal: 'resync_required' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '2001',
        items: [{ kind: 'document', itemId: 'doc-2', revision: 'r', payload: { text: 'b' } }],
      }),
    ),
  );
  const rebuilt = expectOk(
    await fixture.service.rebuildCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(rebuilt.watermark, '2001');
});

test('CAT-UT-49 upstream refusal propagation and deferred snapshot', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'a' })]));
  const before = captureState(fixture, 'wiki-a');
  fixture.gnosis.enqueueChange('wiki-a', { ok: false, refusal: 'validation_error' });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.syncCatalogChanges({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'syncCatalogChanges', refusal: 'validation_error' },
  );
  fixture.gnosis.enqueueChange('wiki-a', { ok: false, refusal: 'cursor_invalid' });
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
  fixture.gnosis.enqueueChange('wiki-a', { ok: false, refusal: 'upstream_unavailable' });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.syncCatalogChanges({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'syncCatalogChanges', refusal: 'upstream_unavailable', level: 'error' },
  );
  fixture.gnosis.enqueueSnapshot('wiki-a', { ok: false, refusal: 'validation_error' });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.rebuildCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'rebuildCatalog', refusal: 'validation_error' },
  );
  fixture.gnosis.enqueueSnapshot('wiki-a', { ok: false, refusal: 'upstream_unavailable' });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.rebuildCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'rebuildCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  fixture.gnosis.enqueueSnapshot('wiki-a', {
    ok: true,
    value: { status: 'deferred', refusal: 'upstream_unavailable' },
  });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.rebuildCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'rebuildCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-50/70/91 write fault and storage hook rollback (AV-07/AV-10)', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  const before = captureState(fixture, 'wiki-a');

  fixture.faults.inject('fault.catalog.write');
  await expectRefusedCall(
    fixture,
    () => fixture.index('wiki-a', '1002', [fixture.item('document', 'doc-2', { text: 'b' })]),
    { operation: 'indexCatalogItems', refusal: 'upstream_unavailable', level: 'error' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.quarantineWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'quarantineWikiCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.deleteWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'deleteWikiCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.faults.clear();

  // Adapter hook failures roll back partially staged/written state atomically.
  fixture.store.setHook('tenant.upsertItems', () => {
    throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () => fixture.index('wiki-a', '1002', [fixture.item('document', 'doc-2', { text: 'b' })]),
    { operation: 'indexCatalogItems', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);

  fixture.store.setHook('tenant.setQuarantine', () => {
    throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.quarantineWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'quarantineWikiCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);

  fixture.store.setHook('tenant.deletePublicRows', () => {
    throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.deleteWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'deleteWikiCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assert.ok((fixture.store.fixtureView('wiki-a')?.publicRows.length ?? 0) > 0);

  // Projection replacement failure preserves prior projection and rolls back staging.
  fixture.store.setHook('tenant.replacePublicRows', () => {
    throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () => fixture.project('wiki-a'),
    { operation: 'projectPublicCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.store.clearHooks();
});

test('CAT-UT-51 query fault refuses read-only without mutation', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  const before = captureState(fixture, 'wiki-a');
  fixture.faults.inject('fault.catalog.query');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'upstream_unavailable', level: 'error' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.faults.clear();
});

test('CAT-UT-52 rebuild/sync fault rollback keeps active state and cursor', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  fixture.gnosis.enqueueChange('wiki-a', emptyChangeBatch('wiki-a', 'feed-1'));
  expectOk(
    await fixture.service.syncCatalogChanges({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const before = captureState(fixture, 'wiki-a');
  fixture.faults.inject('fault.gnosis.export');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.rebuildCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'rebuildCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  fixture.faults.clear();
  fixture.faults.inject('fault.catalog.rebuild');
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '2001',
        items: [{ kind: 'document', itemId: 'doc-2', revision: 'r', payload: { text: 'b' } }],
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
    { operation: 'rebuildCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.faults.clear();
  fixture.store.setHook('tenant.swapGeneration', () => {
    throw new StorageUnavailableError();
  });
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '2001',
        items: [{ kind: 'document', itemId: 'doc-2', revision: 'r', payload: { text: 'b' } }],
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
    { operation: 'rebuildCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.store.clearHooks();
});

test('CAT-UT-53 unexpected exception maps internal_error with no stack and rollback', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  const before = captureState(fixture, 'wiki-a');
  fixture.store.setHook('tenant.upsertItems', () => {
    throw new Error('boom at internal file /home/host/secret');
  });
  await expectRefusedCall(
    fixture,
    () => fixture.index('wiki-a', '1002', [fixture.item('document', 'doc-2', { text: 'b' })]),
    { operation: 'indexCatalogItems', refusal: 'internal_error', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.store.clearHooks();
  assertLogsClean(fixture, ['/home/host/secret', 'boom at']);
});

test('CAT-UT-57 deterministic timeout seam refuses query/rebuild with upstream_unavailable', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  const before = captureState(fixture, 'wiki-a');
  fixture.timeout.expiredOperations.add('queryCatalogPrivate');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'upstream_unavailable', level: 'error' },
  );
  fixture.timeout.expiredOperations.clear();
  fixture.timeout.expiredOperations.add('rebuildCatalog');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.rebuildCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'rebuildCatalog', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-58/59/75 delete/quarantine authorization and missing ACL sub-runs', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.deleteWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-b',
      }),
    { operation: 'deleteWikiCatalog', refusal: 'wiki_not_found', subject: 'wiki-b' },
  );
  fixture.identity.setAuthorizeRefusal('wiki-a', 'wiki.delete', 'forbidden');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.deleteWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'deleteWikiCatalog', refusal: 'forbidden' },
  );
  fixture.identity.setAuthorizeRefusal('wiki-a', 'wiki.write', 'forbidden');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.quarantineWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'quarantineWikiCatalog', refusal: 'forbidden' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.identity.clearAuthorizeRefusal('wiki-a', 'wiki.delete');
  fixture.identity.clearAuthorizeRefusal('wiki-a', 'wiki.write');
  fixture.identity.setAclRow('wiki-a', 'acct-owner', null);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.deleteWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'deleteWikiCatalog', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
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
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-61/62 in-memory RLS model: role/context/cross-tenant isolation (AV-02; real Postgres RLS partial)', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a', tenantId: 'tenant-a' });
  fixture.provisionWiki({ wikiId: 'wiki-b', tenantId: 'tenant-b' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'a-doc', { text: 'tenant-a-secret' })]));
  expectOk(await fixture.index('wiki-b', '1001', [fixture.item('document', 'b-doc', { text: 'tenant-b-secret' })]));

  const posture = fixture.store.describePosture();
  assert.equal(posture.privateTier.allForcedRls, true);
  assert.equal(posture.privateTier.bypassRls, false);
  assert.deepEqual(posture.publicTier.publicReaderPrivatePrivileges, []);
  assert.deepEqual(posture.directory.schema.publicPrivileges, []);

  const authA = fixture.authority('wiki-a');
  const rowsA = await fixture.store.withTenant(authA, (tx) =>
    tx.query((q) => q.selectPrivateItems({ offset: 0, limit: 10, includeEmbeddings: false })),
  );
  assert.equal(rowsA.items.every((row) => row.wikiId === 'wiki-a'), true);
  assert.equal(rowsA.items.some((row) => row.itemId === 'b-doc'), false);
  assert.equal(fixture.store.currentContext(), null);

  const authB = fixture.authority('wiki-b');
  await assert.rejects(
    fixture.store.withTenant(authB, (tx) => tx.query((q) => q.loadState('wiki-a'))),
  );
  assert.equal(fixture.store.currentContext(), null);
  const locatorB = fixture.store.lookupRegisteredLocator('wiki-b');
  assert.ok(locatorB);
  await assert.rejects(
    fixture.store.withPublicReader(locatorB, 'wiki-b', (tx) =>
      tx.query((q) =>
        q.selectPrivateItems({ offset: 0, limit: 10, includeEmbeddings: false }),
      ),
    ),
  );

  const before = captureState(fixture, 'wiki-b');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-b',
        query: { text: 'tenant-b-secret' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'wiki_not_found', subject: 'wiki-b' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-b'), before);
  assertLogsClean(fixture, ['tenant-b-secret']);
});

test('CAT-UT-63 public tier has no private rows or reader privileges', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'private-only' })]));
  const view = fixture.store.fixtureView('wiki-a');
  assert.equal(view?.publicRows.length, 0);
  const locatorA = fixture.store.lookupRegisteredLocator('wiki-a');
  assert.ok(locatorA);
  const publicRows = await fixture.store.withPublicReader(locatorA, 'wiki-a', (tx) =>
    tx.query((q) =>
      q.selectPublicItems('wiki-a', { offset: 0, limit: 10, includeEmbeddings: true }),
    ),
  );
  assert.equal(publicRows.total, 0);
  const posture = fixture.store.describePosture();
  assert.equal(posture.publicTier.table.privateColumns.length, 0);
  assert.deepEqual(posture.publicTier.roleGrants.catalog_public_reader.privateTables, []);
});

test('CAT-UT-69 retention window: immediate withdrawal, pre-window forbidden, post-window purge (D-17)', async () => {
  const fixture = new CatalogFixture();
  fixture.clock.set('2026-06-01T00:00:00.000Z');
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  const deletion = expectOk(
    await fixture.service.deleteWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(deletion.earliestFinalizeAt, '2026-07-01T00:00:00.000Z');
  assert.equal(deletion.privateRowsPurged, false);
  fixture.clock.set('2026-06-30T00:00:00.000Z');
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.finalizeWikiCatalogDeletion({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    {
      operation: 'finalizeWikiCatalogDeletion',
      refusal: 'forbidden',
      subject: 'deletion.retention_window',
    },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assert.equal(fixture.store.fixtureView('wiki-a')?.privateRows.length, 1);
  fixture.clock.set('2026-07-01T00:00:00.000Z');
  const finalized = expectOk(
    await fixture.service.finalizeWikiCatalogDeletion({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(finalized.privateRowsPurged, true);
  assert.equal(finalized.tombstoneActive, true);
  const view = fixture.store.fixtureView('wiki-a');
  assert.equal(view?.privateRows.length, 0);
  assert.equal(view?.generations.length, 0);
  assert.equal(view?.watermark, null);
  assert.equal(view?.deletion.tombstoneActive, true);
  assert.equal(view?.closure.closed, true);
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'forgotten');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
  // Configurable retention window override.
  const short = new CatalogFixture({ retentionWindowDays: 5 });
  short.clock.set('2026-06-01T00:00:00.000Z');
  short.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await short.index('wiki-a', '1001', [short.item('document', 'doc-1', { text: 'a' })]));
  const del5 = expectOk(
    await short.service.deleteWikiCatalog({
      ctx: short.ctx(),
      authority: short.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(del5.earliestFinalizeAt, '2026-06-06T00:00:00.000Z');
  short.clock.set('2026-06-05T00:00:00.000Z');
  await expectRefusedCall(
    short,
    () =>
      short.service.finalizeWikiCatalogDeletion({
        ctx: short.ctx(),
        authority: short.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    {
      operation: 'finalizeWikiCatalogDeletion',
      refusal: 'forbidden',
      subject: 'deletion.retention_window',
    },
  );
  short.clock.set('2026-06-06T00:00:00.000Z');
  const finalized5 = expectOk(
    await short.service.finalizeWikiCatalogDeletion({
      ctx: short.ctx(),
      authority: short.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(finalized5.privateRowsPurged, true);
});

test('CAT-UT-85 deletion request before sweep blocks direct public query incl stale rows', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(
    await fixture.index('wiki-a', '1001', [
      fixture.item('document', 'doc-1', { text: 'alpha' }, { embedding: [1, 2] }),
    ]),
  );
  expectOk(await fixture.project('wiki-a'));
  const marked = expectOk(
    await fixture.service.markWikiDeleting({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(marked.publicRowsWithdrawn, true);
  assert.equal(marked.tombstoneActive, true);
  assert.equal(marked.privateRowsPurged, false);
  assert.ok(marked.earliestFinalizeAt);
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'tombstoned');
  assert.equal(fixture.store.fixtureView('wiki-a')?.publicRows.length, 0);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
        includeVectors: true,
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
  // Re-insert a stale public row and ensure local closure still blocks it.
  await fixture.store.withTenant(fixture.authority('wiki-a'), (tx) =>
    tx.query((q) =>
      q.replacePublicRows('wiki-a', [
        {
          wikiId: 'wiki-a',
          generation: 1,
          watermark: '1001' as never,
          kind: 'document',
          itemId: 'stale',
          revision: 'r',
          payload: { text: 'alpha' },
          projectedAt: fixture.clock.now(),
        },
      ]),
    ),
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
  const swept = expectOk(
    await fixture.service.deleteWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(swept.tombstoneActive, true);
  assert.equal(fixture.store.fixtureView('wiki-a')?.publicRows.length, 0);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: 'alpha' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
});

test('CAT-UT-86 directory lifecycle: remember, tombstone, bad states fail closed, forget/reprovision', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'active');
  expectOk(await fixture.project('wiki-a'));
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'active');
  const badStates: Array<{ name: string; mutate: () => void }> = [
    { name: 'missing', mutate: () => fixture.directory.remove('wiki-a') },
    { name: 'drifted', mutate: () => fixture.directory.setSchemaVersion('wiki-a', 'catalog-schema/old') },
    { name: 'stale', mutate: () => fixture.directory.markStale('wiki-a', true) },
    { name: 'tombstoned', mutate: () => fixture.directory.setState('wiki-a', 'tombstoned') },
    { name: 'forgotten', mutate: () => fixture.directory.setState('wiki-a', 'forgotten') },
  ];
  for (const bad of badStates) {
    fixture.directory.seed({
      wikiId: 'wiki-a',
      tenantId: 'tenant-wiki-a',
      databaseId: 'db-wiki-a',
      schemaVersion: CATALOG_SCHEMA_VERSION,
      state: 'active',
      updatedAt: fixture.clock.now(),
    });
    fixture.directory.markStale('wiki-a', false);
    bad.mutate();
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPublic({
          ctx: fixture.ctx(),
          wikiId: 'wiki-a',
          query: { text: 'alpha' },
        }),
      { operation: 'queryCatalogPublic', refusal: 'not_published' },
    );
  }
  fixture.directory.seed({
    wikiId: 'wiki-a',
    tenantId: 'tenant-wiki-a',
    databaseId: 'db-wiki-a',
    schemaVersion: CATALOG_SCHEMA_VERSION,
    state: 'active',
    updatedAt: fixture.clock.now(),
  });
  fixture.directory.markStale('wiki-a', false);
  fixture.directory.setState('wiki-a', 'active');
  await fixture.directory.forget('wiki-a');
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'forgotten');
  expectOk(await fixture.index('wiki-a', '1002', [fixture.item('document', 'doc-2', { text: 'beta' })]));
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'active');
  // Deletion tombstones directory.
  expectOk(
    await fixture.service.markWikiDeleting({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'tombstoned');
  assertLogsClean(fixture);
});

test('CAT-UT-87 system/operator restore directive closes both wikis and reconciles only one (D-27)', async () => {
  const fixture = new CatalogFixture({ seedDirectoryOnProvision: true });
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  fixture.provisionWiki({ wikiId: 'wiki-b' });
  for (const wikiId of ['wiki-a', 'wiki-b']) {
    expectOk(await fixture.index(wikiId, '1001', [fixture.item('document', `doc-${wikiId}`, { text: 'secret' })]));
    expectOk(await fixture.project(wikiId));
  }
  const result = expectOk(
    await fixture.service.applyRestoreQuarantineDirective({
      ctx: fixture.ctx(),
      authorization: authFor(fixture) as never,
      directive: directiveFor(fixture) as never,
    }),
  );
  assert.equal(result.length, 2);
  assert.ok(result.every((state) => state.state === 'quarantined'));
  assert.equal(fixture.directiveStore.fixtureView('directive-1')?.persisted, 1);
  for (const wikiId of ['wiki-a', 'wiki-b']) {
    const view = fixture.store.fixtureView(wikiId);
    assert.equal(view?.quarantine.state, 'quarantined');
    assert.equal(view?.publicRows.length, 0);
    assert.equal(view?.closure.closed, true);
    assert.equal(view?.publicClosure?.closed, true);
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPublic({
          ctx: fixture.ctx(),
          wikiId,
          query: { text: 'secret' },
          includeVectors: true,
        }),
      { operation: 'queryCatalogPublic', refusal: 'not_published' },
    );
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.queryCatalogPrivate({
          ctx: fixture.ctx(),
          authority: fixture.authority(wikiId),
          wikiId,
          query: { text: 'secret' },
        }),
      { operation: 'queryCatalogPrivate', refusal: 'quarantined', subject: 'wiki' },
    );
  }
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '3001',
        items: [{ kind: 'document', itemId: 'restored-a', revision: 'r', payload: { text: 'fresh' } }],
      }),
    ),
  );
  const reconciled = expectOk(
    await fixture.service.reconcileWikiQuarantine({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(reconciled.state, 'active');
  assert.equal(fixture.store.fixtureView('wiki-a')?.quarantine.state, 'active');
  assert.equal(fixture.store.fixtureView('wiki-b')?.quarantine.state, 'quarantined');
  assert.deepEqual(fixture.directiveStore.quarantinedWikiIds(), ['wiki-b']);
  // Reconcile never projects public rows.
  assert.equal(fixture.store.fixtureView('wiki-a')?.publicRows.length, 0);
});

test('CAT-UT-94 invalid restore authorization sub-runs refuse forbidden with no mutation', async () => {
  const fixture = new CatalogFixture({ seedDirectoryOnProvision: true });
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  fixture.provisionWiki({ wikiId: 'wiki-b' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-a', { text: 'a' })]));
  expectOk(await fixture.project('wiki-a'));
  const before = captureState(fixture, 'wiki-a');
  const now = fixture.clock.now();
  const invalidAuths: unknown[] = [
    authFor(fixture, { affectedWikiIds: ['wiki-a'] }), // missing coverage
    authFor(fixture, { restoreId: 'restore-other' }), // mismatched restoreId
    authFor(fixture, { expiresAt: new Date(Date.parse(now) - 1000).toISOString() }), // expired
    authFor(fixture, { state: 'revoked' }), // inactive
    authFor(fixture, { authorityKind: 'tenant_user' }), // non-system-operator
    authFor(fixture, { affectedWikiIds: ['wiki-a', 'wiki-b', 'wiki-c'] }), // extra uncovered wiki
  ];
  for (const auth of invalidAuths) {
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.applyRestoreQuarantineDirective({
          ctx: fixture.ctx(),
          authorization: auth as never,
          directive: directiveFor(fixture) as never,
        }),
      {
        operation: 'applyRestoreQuarantineDirective',
        refusal: 'forbidden',
        subject: 'restore.authority',
      },
    );
    assert.deepEqual(captureState(fixture, 'wiki-a'), before);
    assert.equal(fixture.directiveStore.directiveCount(), 0);
  }
  // Malformed directive is validation_error, not forbidden.
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: authFor(fixture) as never,
        directive: directiveFor(fixture, { affectedWikiIds: [] }) as never,
      }),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'validation_error',
      field: 'directive.affectedWikiIds',
    },
  );
  assert.equal(fixture.directiveStore.directiveCount(), 0);
  // Missing authorization is also canonical forbidden restore.authority.
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        directive: directiveFor(fixture) as never,
      } as never),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
  );
  assert.equal(fixture.directiveStore.directiveCount(), 0);
});

test('restore directive partial per-wiki failure keeps prior wikis closed and retries', async () => {
  const fixture = new CatalogFixture({ seedDirectoryOnProvision: true });
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  fixture.provisionWiki({ wikiId: 'wiki-b' });
  for (const wikiId of ['wiki-a', 'wiki-b']) {
    expectOk(await fixture.index(wikiId, '1001', [fixture.item('document', `doc-${wikiId}`, { text: 'secret' })]));
    expectOk(await fixture.project(wikiId));
  }
  fixture.store.setHook('tenant.setQuarantine', (event) => {
    if (event.wikiId === 'wiki-b') throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: authFor(fixture) as never,
        directive: directiveFor(fixture) as never,
      }),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'upstream_unavailable',
      level: 'error',
    },
  );
  // Directive persisted -> both fail-closed; wiki-a tenant closure committed.
  assert.equal(await fixture.directiveStore.isQuarantined('wiki-a'), true);
  assert.equal(await fixture.directiveStore.isQuarantined('wiki-b'), true);
  assert.equal(fixture.store.fixtureView('wiki-a')?.quarantine.state, 'quarantined');
  assert.equal(fixture.store.fixtureView('wiki-a')?.publicRows.length, 0);
  fixture.store.clearHooks();
  const retried = expectOk(
    await fixture.service.applyRestoreQuarantineDirective({
      ctx: fixture.ctx(),
      authorization: authFor(fixture) as never,
      directive: directiveFor(fixture) as never,
    }),
  );
  assert.equal(retried.length, 2);
  assert.equal(fixture.store.fixtureView('wiki-b')?.quarantine.state, 'quarantined');
  assert.equal(fixture.store.fixtureView('wiki-b')?.publicRows.length, 0);
});

test('CAT-UT-48 reconcile export unavailable leaves quarantine and rows unchanged', async () => {
  const fixture = await setupQuarantined();
  const before = captureState(fixture, 'wiki-a');
  fixture.gnosis.enqueueSnapshot('wiki-a', { ok: false, refusal: 'upstream_unavailable' });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.reconcileWikiQuarantine({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'reconcileWikiQuarantine', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-UT-41/81 projection private decision preserves existing public rows', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'alpha' })]));
  expectOk(await fixture.project('wiki-a'));
  const before = captureState(fixture, 'wiki-a');
  await expectRefusedCall(
    fixture,
    () => fixture.project('wiki-a', { decision: 'private' }),
    { operation: 'projectPublicCatalog', refusal: 'not_published', subject: 'wiki-a' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assert.equal(fixture.store.fixtureView('wiki-a')?.publicRows.length, 1);
});
