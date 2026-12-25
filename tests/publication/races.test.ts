import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPublicationFixture,
  makeAuthority,
  makeContext,
} from './fixtures.ts';
import {
  captureState,
  expectOk,
  expectRefused,
  publishWiki,
} from './helpers.ts';

test('advertise-vs-delete delete-first refuses not_published with zero Solomon calls', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-ad-del');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-ad-del' }));
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-ad-del',
      advertiseVectors: false,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-ad-del',
    },
  );
  assert.equal(f.solomon.advertiseCalls('wiki-ad-del'), 0);
  assert.equal(await f.store.loadDiscovery('wiki-ad-del').then((r) => r?.state), 'withdraw_pending');
});

test('advertise conflict between Solomon success and save compensates withdraw', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-ad-race');
  f.solomon.afterAdvertise = () => {
    f.store.mutateRecordForTest('wiki-ad-race', (record) => ({
      ...record,
      revision: record.revision + 1,
      closure: {
        ...record.closure,
        state: 'closed',
        tombstoned: true,
        reason: 'deletion',
      },
    }));
  };
  const before = captureState(f);
  const logStart = f.logger.entries.length;
  const outcome = await f.discovery.advertiseWiki({
    ctx,
    authority,
    wikiId: 'wiki-ad-race',
    advertiseVectors: false,
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.refusal, 'not_published');
    assert.equal(outcome.field, 'wikiId');
    assert.equal(outcome.subject, 'wiki-ad-race');
  }
  const logs = f.logger.entries.slice(logStart);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.event, 'discovery.advertise_refused');
  assert.equal(logs[0]?.level, 'warn');
  assert.equal(f.solomon.withdrawCalls('wiki-ad-race'), 1);
  assert.equal(await f.store.loadDiscovery('wiki-ad-race'), null);
  // Only the injected concurrent mutation changed the store; no advertisement saved.
  assert.notEqual(captureState(f), before);
});

test('reproject stale save compensates deleteWikiCatalog and returns not_published', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-proj-race');
  f.catalog.onProject = () => {
    f.store.mutateRecordForTest('wiki-proj-race', (record) => ({
      ...record,
      revision: record.revision + 1,
    }));
  };
  const before = await f.store.load('wiki-proj-race');
  const logStart = f.logger.entries.length;
  const outcome = await f.publication.reprojectPublishedWiki({
    ctx,
    authority,
    wikiId: 'wiki-proj-race',
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.refusal, 'not_published');
    assert.equal(outcome.field, 'revision');
    assert.equal(outcome.subject, 'wiki-proj-race');
  }
  const logs = f.logger.entries.slice(logStart);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.event, 'publication.projection_refused');
  assert.equal(logs[0]?.operation, 'reprojectPublishedWiki');
  assert.equal(logs[0]?.refusal, 'not_published');
  assert.equal(logs[0]?.field, 'revision');
  assert.equal(f.catalog.deleteCount, 1);
  const after = await f.store.load('wiki-proj-race');
  assert.equal(after?.revision, (before?.revision ?? 0) + 1);
  assert.equal(after?.publicProjection.state, 'projected');
  assert.equal(after?.factSheet.watermark, before?.factSheet.watermark);
});

test('projection-vs-delete fence serializes projection then deletion without reinsert', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-fence');
  let releaseProjection: () => void = () => {};
  const projectGate = new Promise<void>((resolve) => {
    releaseProjection = resolve;
  });
  let enteredProjection = false;
  f.catalog.onProject = async () => {
    enteredProjection = true;
    await projectGate;
  };
  const reprojectPromise = f.publication.reprojectPublishedWiki({
    ctx,
    authority,
    wikiId: 'wiki-fence',
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(enteredProjection, true);
  const deletionPromise = f.publication.requestWikiDeletion({
    ctx,
    authority,
    wikiId: 'wiki-fence',
  });
  releaseProjection();
  const [reprojected, deletion] = await Promise.all([reprojectPromise, deletionPromise]);
  assert.equal(reprojected.ok, true);
  assert.equal(deletion.ok, true);
  const swept = expectOk(
    await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-fence' }),
  );
  assert.equal(swept.catalogPublicRowsWithdrawn, true);
  const record = await f.store.load('wiki-fence');
  assert.equal(record?.closure.state, 'closed');
  assert.equal(record?.publicProjection.state, 'withdrawn');
  assert.equal(f.catalog.deleteCount, 1);
  await expectRefused(
    f,
    () => f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-fence' }),
    {
      operation: 'checkPublicAvailability',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-fence',
    },
  );
});

test('deletion between availability pre-check and catalog query invalidates revision', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-rev');
  const pre = expectOk(
    await f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-rev' }),
  );
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-rev' }));
  await expectRefused(
    f,
    () => f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-rev' }),
    {
      operation: 'checkPublicAvailability',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-rev',
    },
  );
  const record = await f.store.load('wiki-rev');
  assert.ok(record);
  assert.ok(record.revision > pre.publicationRevision);
});

test('concurrent publish requests serialize on per-wiki fence', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-conc-pub' });
  const [first, second] = await Promise.all([
    f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-conc-pub',
      to: 'published',
      step: 'request',
    }),
    f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-conc-pub',
      to: 'published',
      step: 'request',
    }),
  ]);
  const okCount = [first, second].filter((o) => o.ok).length;
  assert.equal(okCount, 1);
  const refused = [first, second].find((o) => !o.ok);
  assert.ok(refused && !refused.ok);
  if (refused && !refused.ok) {
    assert.equal(refused.refusal, 'validation_error');
    assert.equal(refused.field, 'transition');
  }
  const record = await f.store.load('wiki-conc-pub');
  assert.equal(record?.pendingTransition?.phase, 'awaiting_confirmation');
  assert.ok(
    f.logger.entries.some(
      (e) =>
        e.event === 'publication.transition_refused' &&
        e.operation === 'transitionPublication' &&
        e.field === 'transition' &&
        e.level === 'warn',
    ),
  );
});

test('catalog unavailable and quarantined precheck on publish request are inert', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-pre' });
  f.catalog.getStateMode = 'unavailable';
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-pre',
      to: 'published',
      step: 'request',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'upstream_unavailable',
      field: 'catalog',
      level: 'error',
      subject: 'wiki-pre',
    },
  );
  f.catalog.getStateMode = 'quarantined';
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-pre',
      to: 'published',
      step: 'request',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'quarantined',
      field: 'catalog',
      subject: 'wiki-pre',
    },
  );
  assert.equal(await f.store.load('wiki-pre'), null);
  f.catalog.getStateMode = 'ok';
  const requested = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-pre',
      to: 'published',
      step: 'request',
    }),
  );
  assert.equal(requested.pendingTransition?.phase, 'awaiting_confirmation');
});

test('identity unavailability propagates as upstream_unavailable with no mutation', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-idfail' });
  f.identity.failMode = 'throw';
  await expectRefused(
    f,
    () => f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-idfail' }),
    {
      operation: 'requestWikiDeletion',
      event: 'publication.deletion_refused',
      refusal: 'upstream_unavailable',
      field: 'identity',
      level: 'error',
      subject: 'wiki-idfail',
    },
  );
  assert.equal(await f.store.load('wiki-idfail'), null);
});
