import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CatalogFixture,
  emptyChangeBatch,
  makeSnapshot,
  okSnapshot,
} from './fixtures.ts';
import {
  assertLogsClean,
  captureState,
  expectOk,
  expectRefusal,
  expectRefusedCall,
} from './helpers.ts';
import { StorageUnavailableError } from '../../src/catalog/errors/refusal-mapping.ts';
import { MAX_RETENTION_WINDOW_DAYS } from '../../src/catalog/bounds/limits.ts';
import { validateRestoreQuarantineDirective } from '../../src/catalog/authority/restore-authority-gate.ts';
import { validateConfig, validateQuerySpec } from '../../src/catalog/index/item-validator.ts';
import { getLimitNumber } from '../../src/shared/canonical.ts';

function makeAuth(
  fixture: CatalogFixture,
  overrides: Record<string, unknown> = {},
  register = true,
): Record<string, unknown> {
  const now = fixture.clock.now();
  const auth = {
    restoreAuthorityId: 'restore-auth-1',
    restoreId: 'restore-1',
    affectedWikiIds: ['wiki-a'],
    authorityKind: 'system_operator',
    issuedAt: now,
    expiresAt: new Date(Date.parse(now) + 3600_000).toISOString(),
    state: 'active',
    ...overrides,
  };
  if (register) fixture.restoreVerifier.issue(auth as never);
  return auth;
}

function makeDirective(
  fixture: CatalogFixture,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    directiveId: 'directive-1',
    restoreId: 'restore-1',
    affectedWikiIds: ['wiki-a'],
    restoreRef: 'restore-opaque-1',
    issuedBy: 'operator-1',
    issuedAt: fixture.clock.now(),
    ...overrides,
  };
}

async function indexedProjected(fixture: CatalogFixture, wikiId = 'wiki-a') {
  fixture.provisionWiki({ wikiId });
  expectOk(
    await fixture.index(wikiId, '1001', [
      fixture.item('document', `doc-${wikiId}`, { text: 'alpha-term' }, { embedding: [1, 0] }),
    ]),
  );
  expectOk(await fixture.project(wikiId));
}

test('CAT-W2-01 deleted/tombstoned wiki refuses quarantine and reconcile without mutation', async () => {
  const fixture = new CatalogFixture();
  await indexedProjected(fixture);
  expectOk(
    await fixture.service.deleteWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const afterDelete = captureState(fixture, 'wiki-a');
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'tombstoned');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.quarantineWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'quarantineWikiCatalog', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.reconcileWikiQuarantine({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'reconcileWikiQuarantine', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), afterDelete);
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'tombstoned');

  // Finalize + reconcile: tombstone/closure stay closed, directory stays forgotten.
  fixture.clock.advanceDays(30);
  expectOk(
    await fixture.service.finalizeWikiCatalogDeletion({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const afterFinalize = captureState(fixture, 'wiki-a');
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'forgotten');
  assert.equal(fixture.store.fixtureView('wiki-a')?.quarantine.state, 'active');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.reconcileWikiQuarantine({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'reconcileWikiQuarantine', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.quarantineWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'quarantineWikiCatalog', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), afterFinalize);
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'forgotten');
  assert.equal(fixture.store.fixtureView('wiki-a')?.closure.closed, true);
});

test('CAT-W2-01 quarantine then delete still fences reconcile; quarantine never downgrades tombstone', async () => {
  const fixture = new CatalogFixture();
  await indexedProjected(fixture);
  expectOk(
    await fixture.service.quarantineWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  expectOk(
    await fixture.service.deleteWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const before = captureState(fixture, 'wiki-a');
  assert.equal(fixture.store.fixtureView('wiki-a')?.deletion.tombstoneActive, true);
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'tombstoned');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.reconcileWikiQuarantine({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'reconcileWikiQuarantine', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.quarantineWikiCatalog({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
      }),
    { operation: 'quarantineWikiCatalog', refusal: 'wiki_not_found', subject: 'wiki-a' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
});

test('CAT-W2-02 directive-1 release then directive-2 re-quarantines; directory-inactive retry', async () => {
  const fixture = new CatalogFixture({ seedDirectoryOnProvision: true });
  await indexedProjected(fixture);

  expectOk(
    await fixture.service.applyRestoreQuarantineDirective({
      ctx: fixture.ctx(),
      authorization: makeAuth(fixture) as never,
      directive: makeDirective(fixture) as never,
    }),
  );
  fixture.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '2001',
        items: [{ kind: 'document', itemId: 'doc-2', revision: 'r2', payload: { text: 'fresh' } }],
      }),
    ),
  );
  expectOk(
    await fixture.service.reconcileWikiQuarantine({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(await fixture.directiveStore.isQuarantined('wiki-a'), false);
  assert.equal(fixture.directiveStore.quarantinedWikiIds().length, 0);

  // New directive after release must be able to quarantine again.
  const auth2 = makeAuth(fixture, { restoreAuthorityId: 'restore-auth-2', restoreId: 'restore-2' });
  const directive2 = makeDirective(fixture, {
    directiveId: 'directive-2',
    restoreId: 'restore-2',
  });
  expectOk(
    await fixture.service.applyRestoreQuarantineDirective({
      ctx: fixture.ctx(),
      authorization: auth2 as never,
      directive: directive2 as never,
    }),
  );
  assert.equal(await fixture.directiveStore.isQuarantined('wiki-a'), true);
  assert.equal(fixture.store.fixtureView('wiki-a')?.quarantine.state, 'quarantined');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: 'fresh' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'quarantined', subject: 'wiki' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'fresh' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );

  // Directory inactive: directive store still enforces fail-closed quarantine;
  // retry after directory is active applies the tenant closure.
  const fixture2 = new CatalogFixture({ seedDirectoryOnProvision: true });
  await indexedProjected(fixture2, 'wiki-a');
  fixture2.directory.setState('wiki-a', 'forgotten');
  const auth3 = makeAuth(fixture2, { restoreAuthorityId: 'restore-auth-3', restoreId: 'restore-3' });
  const directive3 = makeDirective(fixture2, {
    directiveId: 'directive-3',
    restoreId: 'restore-3',
  });
  expectOk(
    await fixture2.service.applyRestoreQuarantineDirective({
      ctx: fixture2.ctx(),
      authorization: auth3 as never,
      directive: directive3 as never,
    }),
  );
  assert.equal(await fixture2.directiveStore.isQuarantined('wiki-a'), true);
  await expectRefusedCall(
    fixture2,
    () =>
      fixture2.service.queryCatalogPrivate({
        ctx: fixture2.ctx(),
        authority: fixture2.authority('wiki-a'),
        wikiId: 'wiki-a',
        query: { text: 'alpha-term' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'quarantined', subject: 'wiki' },
  );
  await expectRefusedCall(
    fixture2,
    () =>
      fixture2.service.queryCatalogPublic({
        ctx: fixture2.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'alpha-term' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
  fixture2.seedDirectory('wiki-a');
  expectOk(
    await fixture2.service.applyRestoreQuarantineDirective({
      ctx: fixture2.ctx(),
      authorization: auth3 as never,
      directive: directive3 as never,
    }),
  );
  assert.equal(fixture2.store.fixtureView('wiki-a')?.quarantine.state, 'quarantined');
  assert.equal(fixture2.store.fixtureView('wiki-a')?.publicRows.length, 0);
});

test('CAT-W2-02 partial per-wiki directive-2 failure after release stays fail-closed and retries idempotently', async () => {
  const fixture = new CatalogFixture({ seedDirectoryOnProvision: true });
  await indexedProjected(fixture, 'wiki-a');
  await indexedProjected(fixture, 'wiki-b');
  const auth1 = makeAuth(fixture, {
    restoreAuthorityId: 'restore-auth-first',
    affectedWikiIds: ['wiki-a', 'wiki-b'],
  });
  const firstDirective = makeDirective(fixture, {
    directiveId: 'directive-first',
    affectedWikiIds: ['wiki-a', 'wiki-b'],
  });
  expectOk(
    await fixture.service.applyRestoreQuarantineDirective({
      ctx: fixture.ctx(),
      authorization: auth1 as never,
      directive: firstDirective as never,
    }),
  );
  for (const wikiId of ['wiki-a', 'wiki-b']) {
    fixture.gnosis.enqueueSnapshot(
      wikiId,
      okSnapshot(
        makeSnapshot({
          wikiId,
          watermark: '2001',
          items: [{ kind: 'document', itemId: `fresh-${wikiId}`, revision: 'r', payload: { text: 'fresh' } }],
        }),
      ),
    );
    expectOk(
      await fixture.service.reconcileWikiQuarantine({
        ctx: fixture.ctx(),
        authority: fixture.authority(wikiId),
        wikiId,
      }),
    );
  }
  assert.equal(fixture.directiveStore.quarantinedWikiIds().length, 0);
  const auth = makeAuth(fixture, { affectedWikiIds: ['wiki-a', 'wiki-b'] });
  const directive = makeDirective(fixture, {
    directiveId: 'directive-partial',
    restoreId: 'restore-1',
    affectedWikiIds: ['wiki-a', 'wiki-b'],
  });
  fixture.store.setHook('tenant.setQuarantine', (event) => {
    if (event.wikiId === 'wiki-b') throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: auth as never,
        directive: directive as never,
      }),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'upstream_unavailable',
      level: 'error',
    },
  );
  assert.equal(await fixture.directiveStore.isQuarantined('wiki-a'), true);
  assert.equal(await fixture.directiveStore.isQuarantined('wiki-b'), true);
  assert.equal(fixture.store.fixtureView('wiki-a')?.quarantine.state, 'quarantined');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPrivate({
        ctx: fixture.ctx(),
        authority: fixture.authority('wiki-b'),
        wikiId: 'wiki-b',
        query: { text: 'alpha-term' },
      }),
    { operation: 'queryCatalogPrivate', refusal: 'quarantined', subject: 'wiki' },
  );
  fixture.store.clearHooks();
  expectOk(
    await fixture.service.applyRestoreQuarantineDirective({
      ctx: fixture.ctx(),
      authorization: auth as never,
      directive: directive as never,
    }),
  );
  assert.equal(fixture.store.fixtureView('wiki-a')?.quarantine.state, 'quarantined');
  assert.equal(fixture.store.fixtureView('wiki-b')?.quarantine.state, 'quarantined');
  assert.equal(fixture.store.fixtureView('wiki-b')?.publicRows.length, 0);
});

test('CAT-W2-03 forged/tampered/revoked/unavailable/missing restore authorization is forbidden', async () => {
  const fixture = new CatalogFixture({ seedDirectoryOnProvision: true });
  await indexedProjected(fixture);
  const before = captureState(fixture, 'wiki-a');

  const forged = makeAuth(fixture, { restoreAuthorityId: 'forged-auth' }, false);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: forged as never,
        directive: makeDirective(fixture) as never,
      }),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
  );

  const issued = makeAuth(fixture, { restoreAuthorityId: 'tamper-auth' });
  const tampered = {
    ...issued,
    expiresAt: new Date(Date.parse(fixture.clock.now()) + 7200_000).toISOString(),
  };
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: tampered as never,
        directive: makeDirective(fixture) as never,
      }),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
  );

  const revoked = makeAuth(fixture, { restoreAuthorityId: 'revoked-auth' });
  fixture.restoreVerifier.revoke('revoked-auth');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: revoked as never,
        directive: makeDirective(fixture) as never,
      }),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
  );

  const unavailable = makeAuth(fixture, { restoreAuthorityId: 'unavailable-auth' });
  fixture.restoreVerifier.unavailable = true;
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: unavailable as never,
        directive: makeDirective(fixture) as never,
      }),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'forbidden',
      subject: 'restore.authority',
    },
  );
  fixture.restoreVerifier.unavailable = false;

  assert.equal(fixture.directiveStore.directiveCount(), 0);
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);

  // Missing verifier seam fails closed even for structurally valid authorization.
  const missing = new CatalogFixture({
    seedDirectoryOnProvision: true,
    restoreAuthorizationVerifier: null,
  });
  await indexedProjected(missing);
  const beforeMissing = captureState(missing, 'wiki-a');
  const auth = makeAuth(missing, { restoreAuthorityId: 'missing-auth' }, false);
  await expectRefusedCall(
    missing,
    () =>
      missing.service.applyRestoreQuarantineDirective({
        ctx: missing.ctx(),
        authorization: auth as never,
        directive: makeDirective(missing) as never,
      }),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'forbidden',
      subject: 'restore.authority',
      level: 'warn',
    },
  );
  assert.equal(missing.directiveStore.directiveCount(), 0);
  assert.deepEqual(captureState(missing, 'wiki-a'), beforeMissing);

  // Control: issued authorization verifies and applies.
  const control = makeAuth(fixture, { restoreAuthorityId: 'valid-auth' });
  expectOk(
    await fixture.service.applyRestoreQuarantineDirective({
      ctx: fixture.ctx(),
      authorization: control as never,
      directive: makeDirective(fixture) as never,
    }),
  );
  assert.equal(fixture.directiveStore.directiveCount(), 1);
  assertLogsClean(fixture);
});

test('CAT-W2-04 public read revalidates local closure/projection/directory and binds locator', async () => {
  const fixture = new CatalogFixture();
  await indexedProjected(fixture);
  const locator = fixture.store.lookupRegisteredLocator('wiki-a');
  assert.ok(locator);
  await assert.rejects(
    fixture.store.withPublicReader(
      { tenantId: locator.tenantId, databaseId: 'db-wrong-locator' },
      'wiki-a',
      (tx) => tx.query((q) => q.checkPublicClosure('wiki-a')),
    ),
  );

  // Local closure/deletion mirror flipped between gate precheck and read.
  const closureRace = new CatalogFixture();
  await indexedProjected(closureRace);
  let fired = false;
  closureRace.gate.onCall = async (call) => {
    if (call.method === 'checkAvailability' && !fired) {
      fired = true;
      await closureRace.store.withTenant(closureRace.authority('wiki-a'), (tx) =>
        tx.query(async (q) => {
          await q.setPublicClosure('wiki-a', {
            closed: true,
            reason: 'deleting',
            updatedAt: closureRace.clock.now(),
          });
          await q.setDeletion('wiki-a', {
            tombstoneActive: true,
            deletionRequestedAt: closureRace.clock.now(),
          });
        }),
      );
    }
  };
  await expectRefusedCall(
    closureRace,
    () =>
      closureRace.service.queryCatalogPublic({
        ctx: closureRace.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'alpha-term' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );

  // Directory tombstoned between gate precheck and directory lookup.
  const dirRace = new CatalogFixture();
  await indexedProjected(dirRace);
  let dirFired = false;
  dirRace.gate.onCall = async (call) => {
    if (call.method === 'checkAvailability' && !dirFired) {
      dirFired = true;
      dirRace.directory.setState('wiki-a', 'tombstoned');
    }
  };
  await expectRefusedCall(
    dirRace,
    () =>
      dirRace.service.queryCatalogPublic({
        ctx: dirRace.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'alpha-term' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );

  // Projection state cleared between gate precheck and read transaction.
  const projRace = new CatalogFixture();
  await indexedProjected(projRace);
  let projFired = false;
  projRace.gate.onCall = async (call) => {
    if (call.method === 'checkAvailability' && !projFired) {
      projFired = true;
      await projRace.store.withTenant(projRace.authority('wiki-a'), (tx) =>
        tx.query((q) => q.setProjection('wiki-a', { projected: false })),
      );
    }
  };
  await expectRefusedCall(
    projRace,
    () =>
      projRace.service.queryCatalogPublic({
        ctx: projRace.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'alpha-term' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );

  // Directory flipped on the post-gate check discards the selected page.
  const postRace = new CatalogFixture();
  await indexedProjected(postRace);
  let availCalls = 0;
  postRace.gate.onCall = async (call) => {
    if (call.method === 'checkAvailability') {
      availCalls += 1;
      if (availCalls === 2) postRace.directory.setState('wiki-a', 'tombstoned');
    }
  };
  await expectRefusedCall(
    postRace,
    () =>
      postRace.service.queryCatalogPublic({
        ctx: postRace.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'alpha-term' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
});

test('CAT-W2-05 reconcile keeps public closure closed/absent and projection fenced until re-projection', async () => {
  const never = new CatalogFixture();
  never.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await never.index('wiki-a', '1001', [never.item('document', 'doc-1', { text: 'never' })]));
  expectOk(
    await never.service.quarantineWikiCatalog({
      ctx: never.ctx(),
      authority: never.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  never.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '2001',
        items: [{ kind: 'document', itemId: 'doc-2', revision: 'r', payload: { text: 'never-2' } }],
      }),
    ),
  );
  expectOk(
    await never.service.reconcileWikiQuarantine({
      ctx: never.ctx(),
      authority: never.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const neverView = never.store.fixtureView('wiki-a');
  assert.equal(neverView?.quarantine.state, 'active');
  assert.equal(neverView?.projection.projected, false);
  assert.notEqual(neverView?.publicClosure?.closed, false);
  await expectRefusedCall(
    never,
    () =>
      never.service.queryCatalogPublic({
        ctx: never.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'never' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );

  const published = new CatalogFixture();
  await indexedProjected(published);
  expectOk(
    await published.service.quarantineWikiCatalog({
      ctx: published.ctx(),
      authority: published.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  published.gnosis.enqueueSnapshot(
    'wiki-a',
    okSnapshot(
      makeSnapshot({
        wikiId: 'wiki-a',
        watermark: '3001',
        items: [{ kind: 'document', itemId: 'doc-3', revision: 'r', payload: { text: 'republished-term' } }],
      }),
    ),
  );
  expectOk(
    await published.service.reconcileWikiQuarantine({
      ctx: published.ctx(),
      authority: published.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  const publishedView = published.store.fixtureView('wiki-a');
  assert.equal(publishedView?.publicClosure?.closed, true);
  assert.equal(publishedView?.projection.projected, false);
  assert.equal(publishedView?.publicRows.length, 0);
  await expectRefusedCall(
    published,
    () =>
      published.service.queryCatalogPublic({
        ctx: published.ctx(),
        wikiId: 'wiki-a',
        query: { text: 'republished-term' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
  // Publication re-projection reopens the public tier.
  expectOk(await published.project('wiki-a'));
  const query = expectOk(
    await published.service.queryCatalogPublic({
      ctx: published.ctx(),
      wikiId: 'wiki-a',
      query: { text: 'republished-term' },
    }),
  );
  assert.equal(query.total, 1);
});

test('CAT-W2-06 field tokens are sanitized/bounded for canary/path/newline/oversize keys', async () => {
  const fixture = new CatalogFixture();
  await indexedProjected(fixture);
  const before = captureState(fixture, 'wiki-a');
  const badKeys = [
    'TOKEN-CANARY-ALPHA-9931',
    '../../etc/passwd',
    'evil\nkey',
    'x'.repeat(300),
    'CANARYKEY9931',
  ];
  for (const key of badKeys) {
    const start = fixture.logger.entries.length;
    const outcome = await fixture.service.indexCatalogItems({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      watermark: '1002' as never,
      format: 'provident-graph/1',
      formatVersion: 1,
      mode: 'snapshot',
      items: [fixture.item('document', 'doc-2', { text: 'b' })],
      [key]: true,
    } as never);
    expectRefusal(outcome, 'validation_error', { field: 'validation.unknown_key' });
    assert.ok(!outcome.ok && outcome.field !== undefined && outcome.field.length <= 64);
    const newRefusals = fixture.logger.entries
      .slice(start)
      .filter((entry) => entry.event === 'catalog.refusal');
    assert.equal(newRefusals.length, 1);
    const log = newRefusals[0];
    assert.equal(log?.field, 'validation.unknown_key');
    assert.ok((log?.field?.length ?? 0) <= 64);
  }
  // Query-spec and authority extra keys use the same bounded generic token.
  const startQ = fixture.logger.entries.length;
  const queryOutcome = await fixture.service.queryCatalogPrivate({
    ctx: fixture.ctx(),
    authority: fixture.authority('wiki-a'),
    wikiId: 'wiki-a',
    query: { text: 'alpha', 'TOKEN-CANARY-ALPHA-9931': 'x' },
  } as never);
  expectRefusal(queryOutcome, 'validation_error', { field: 'validation.unknown_key' });
  assert.equal(
    fixture.logger.entries.slice(startQ).filter((e) => e.event === 'catalog.refusal')[0]?.field,
    'validation.unknown_key',
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.reconcileWikiQuarantine({
        ctx: fixture.ctx(),
        authority: { ...fixture.authority('wiki-a'), '/home/secret': 'x' } as never,
        wikiId: 'wiki-a',
      }),
    { operation: 'reconcileWikiQuarantine', refusal: 'validation_error', field: 'validation.unknown_key' },
  );
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: makeAuth(fixture, { restoreAuthorityId: 'field-auth' }),
        directive: { ...makeDirective(fixture, { directiveId: 'field-directive' }), CANARYKEY9931: true },
      } as never),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'validation_error',
      field: 'validation.unknown_key',
    },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assertLogsClean(fixture, [...badKeys, 'evil\nkey']);
  const serialized = JSON.stringify(fixture.logger.entries);
  assert.equal(serialized.includes('TOKEN-CANARY'), false);
  assert.equal(serialized.includes('passwd'), false);
});

test('CAT-W2-07 directory failure and optimistic commit conflict leave store+directory unchanged', async () => {
  const fixture = new CatalogFixture();
  await indexedProjected(fixture);
  const before = captureState(fixture, 'wiki-a');

  fixture.directory.setMutationHook('remember', () => {
    throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () => fixture.index('wiki-a', '1002', [fixture.item('document', 'doc-2', { text: 'b' })]),
    { operation: 'indexCatalogItems', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.directory.setMutationHook('remember', null);

  // Optimistic commit conflict after directory remember must compensate directory.
  fixture.clock.advanceMs(1000);
  fixture.store.setHook('tenant.upsertItems', () => {
    fixture.store.fixtureBumpVersion();
  });
  await expectRefusedCall(
    fixture,
    () => fixture.index('wiki-a', '1002', [fixture.item('document', 'doc-2', { text: 'b' })]),
    { operation: 'indexCatalogItems', refusal: 'upstream_unavailable', level: 'error' },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.store.clearHooks();

  // Directory tombstone failure during deletion rolls back store + directory.
  fixture.directory.setMutationHook('tombstone', () => {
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
  fixture.directory.setMutationHook('tombstone', null);

  // Directive-store persist failure leaves directive/store unchanged.
  fixture.directiveStore.setPersistHook(() => {
    throw new StorageUnavailableError();
  });
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: makeAuth(fixture, { restoreAuthorityId: 'persist-fail-auth' }),
        directive: makeDirective(fixture, { directiveId: 'persist-fail-directive' }),
      } as never),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'upstream_unavailable',
      level: 'error',
    },
  );
  assert.equal(fixture.directiveStore.directiveCount(), 0);
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  fixture.directiveStore.setPersistHook(null);
});

test('CAT-W2-08 finalize forgets directory and tenant-drop composition is wired', async () => {
  const fixture = new CatalogFixture();
  await indexedProjected(fixture);
  fixture.clock.advanceDays(1);
  expectOk(
    await fixture.service.deleteWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'tombstoned');
  fixture.clock.advanceDays(30);
  const finalized = expectOk(
    await fixture.service.finalizeWikiCatalogDeletion({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(finalized.privateRowsPurged, true);
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'forgotten');
  // Repeat sweep preserves forgotten and reports truthful purge state.
  const swept = expectOk(
    await fixture.service.deleteWikiCatalog({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(swept.privateRowsPurged, true);
  assert.equal(fixture.directory.entry('wiki-a')?.state, 'forgotten');

  // Tenant-drop composition forget signal on a separate wiki.
  await indexedProjected(fixture, 'wiki-drop');
  assert.equal(fixture.directory.entry('wiki-drop')?.state, 'active');
  await fixture.service.forgetDirectoryOnTenantDrop('wiki-drop');
  assert.equal(fixture.directory.entry('wiki-drop')?.state, 'forgotten');
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.queryCatalogPublic({
        ctx: fixture.ctx(),
        wikiId: 'wiki-drop',
        query: { text: 'alpha-term' },
      }),
    { operation: 'queryCatalogPublic', refusal: 'not_published' },
  );
});

test('CAT-W2-09 inbound envelope bound covers all port inputs incl apply restore directive', async () => {
  const fixture = new CatalogFixture({ seedDirectoryOnProvision: true });
  await indexedProjected(fixture);
  const max = getLimitNumber('json_request_body_bytes_max');
  const pad = 'p'.repeat(max + 1);
  const authority = fixture.authority('wiki-a');
  const baseOps: Array<{ operation: string; call: (extra: Record<string, unknown>) => Promise<unknown> }> = [
    { operation: 'indexCatalogItems', call: (extra) => fixture.service.indexCatalogItems({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', watermark: '1002', format: 'provident-graph/1', formatVersion: 1, mode: 'snapshot', items: [], ...extra } as never) },
    { operation: 'rebuildCatalog', call: (extra) => fixture.service.rebuildCatalog({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'syncCatalogChanges', call: (extra) => fixture.service.syncCatalogChanges({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'projectPublicCatalog', call: (extra) => fixture.service.projectPublicCatalog({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', decision: 'published', ...extra } as never) },
    { operation: 'queryCatalogPrivate', call: (extra) => fixture.service.queryCatalogPrivate({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', query: { text: 'alpha' }, ...extra } as never) },
    { operation: 'queryCatalogPublic', call: (extra) => fixture.service.queryCatalogPublic({ ctx: fixture.ctx(), wikiId: 'wiki-a', query: { text: 'alpha' }, ...extra } as never) },
    { operation: 'quarantineWikiCatalog', call: (extra) => fixture.service.quarantineWikiCatalog({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'applyRestoreQuarantineDirective', call: (extra) => fixture.service.applyRestoreQuarantineDirective({ ctx: fixture.ctx(), authorization: makeAuth(fixture), directive: makeDirective(fixture), ...extra } as never) },
    { operation: 'reconcileWikiQuarantine', call: (extra) => fixture.service.reconcileWikiQuarantine({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'markWikiDeleting', call: (extra) => fixture.service.markWikiDeleting({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'deleteWikiCatalog', call: (extra) => fixture.service.deleteWikiCatalog({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'finalizeWikiCatalogDeletion', call: (extra) => fixture.service.finalizeWikiCatalogDeletion({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
    { operation: 'getCatalogState', call: (extra) => fixture.service.getCatalogState({ ctx: fixture.ctx(), authority, wikiId: 'wiki-a', ...extra } as never) },
  ];
  const before = captureState(fixture, 'wiki-a');
  for (const op of baseOps) {
    await expectRefusedCall(
      fixture,
      () => op.call({ pad }) as never,
      { operation: op.operation, refusal: 'payload_too_large', field: 'envelope' },
    );
  }
  // Oversized directive affected list is refused payload_too_large, no mutation.
  const manyIds = Array.from({ length: 4000 }, (_, index) => `wiki-oversize-${index}-${'x'.repeat(10)}`);
  await expectRefusedCall(
    fixture,
    () =>
      fixture.service.applyRestoreQuarantineDirective({
        ctx: fixture.ctx(),
        authorization: makeAuth(fixture, { affectedWikiIds: manyIds }),
        directive: makeDirective(fixture, { affectedWikiIds: manyIds }),
      } as never),
    {
      operation: 'applyRestoreQuarantineDirective',
      refusal: 'payload_too_large',
      field: 'envelope',
    },
  );
  assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  assert.equal(fixture.directiveStore.directiveCount(), 0);

  // Bounded directive list assertion even before serialization.
  const capDirective = {
    directiveId: 'dir-large',
    restoreId: 'restore-large',
    affectedWikiIds: Array.from({ length: 17000 }, () => 'a'),
    issuedBy: 'op',
    issuedAt: fixture.clock.now(),
  };
  const bounded = validateRestoreQuarantineDirective(capDirective);
  expectRefusal(bounded, 'payload_too_large', { field: 'envelope' });
});

test('CAT-W2-10 explicit embedding: undefined is normalized absent consistently', async () => {
  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  const payload = fixture.item('document', 'doc-1', { text: 'embed-undefined' });
  const withUndefined = { ...payload, embedding: undefined };
  const accepted = expectOk(await fixture.index('wiki-a', '1001', [withUndefined]));
  assert.equal(accepted.indexedDocuments, 1);
  const stored = fixture.store.fixtureView('wiki-a')?.privateRows[0];
  assert.ok(stored);
  assert.equal(Object.hasOwn(stored, 'embedding'), false);
  const spec = validateQuerySpec({ text: 'embed-undefined', embedding: undefined });
  const validatedSpec = expectOk(spec);
  assert.equal(Object.hasOwn(validatedSpec, 'embedding'), false);
  const queried = expectOk(
    await fixture.service.queryCatalogPrivate({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
      query: { text: 'embed-undefined', embedding: undefined } as never,
    }),
  );
  assert.equal(queried.total, 1);
  assert.equal(Object.hasOwn(queried.items[0] ?? {}, 'embedding'), false);
});

test('CAT-W2-12 retention date range and upstream cursor/hasMore validation', async () => {
  const maxConfig = validateConfig({ retentionWindowDays: MAX_RETENTION_WINDOW_DAYS });
  expectOk(maxConfig);
  for (const days of [
    MAX_RETENTION_WINDOW_DAYS + 1,
    1_000_000_000,
    Number.MAX_SAFE_INTEGER,
  ]) {
    expectRefusal(validateConfig({ retentionWindowDays: days }), 'validation_error', {
      field: 'config.retention_window_days',
    });
    const fixture = new CatalogFixture({ config: { retentionWindowDays: days } });
    fixture.provisionWiki({ wikiId: 'wiki-a' });
    const before = captureState(fixture, 'wiki-a');
    await expectRefusedCall(
      fixture,
      () =>
        fixture.service.deleteWikiCatalog({
          ctx: fixture.ctx(),
          authority: fixture.authority('wiki-a'),
          wikiId: 'wiki-a',
        }),
      {
        operation: 'deleteWikiCatalog',
        refusal: 'validation_error',
        field: 'config.retention_window_days',
        level: 'warn',
      },
    );
    assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  }

  const fixture = new CatalogFixture();
  fixture.provisionWiki({ wikiId: 'wiki-a' });
  expectOk(await fixture.index('wiki-a', '1001', [fixture.item('document', 'doc-1', { text: 'a' })]));
  const before = captureState(fixture, 'wiki-a');
  const malformedBatches: Array<Record<string, unknown>> = [
    { wikiId: 'wiki-a', nextCursor: '', events: [], hasMore: false },
    { wikiId: 'wiki-a', nextCursor: 'c'.repeat(4097), events: [], hasMore: false },
    { wikiId: 'wiki-a', nextCursor: 'feed\nbad', events: [], hasMore: false },
    { wikiId: 'wiki-a', nextCursor: 'feed-1', events: [] },
    { wikiId: 'wiki-a', nextCursor: 'feed-1', events: [], hasMore: 'false' },
  ];
  for (const batch of malformedBatches) {
    fixture.gnosis.enqueueChange('wiki-a', { ok: true, value: batch as never });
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
    assert.deepEqual(captureState(fixture, 'wiki-a'), before);
  }
  // Valid boolean hasMore accepted.
  fixture.gnosis.enqueueChange('wiki-a', {
    ok: true,
    value: {
      wikiId: 'wiki-a',
      nextCursor: 'feed-ok',
      events: [],
      hasMore: true,
    } as never,
  });
  const result = expectOk(
    await fixture.service.syncCatalogChanges({
      ctx: fixture.ctx(),
      authority: fixture.authority('wiki-a'),
      wikiId: 'wiki-a',
    }),
  );
  assert.equal(result.feedCursor, 'feed-ok');
  assert.equal(result.changed, false);
  void emptyChangeBatch;
});
