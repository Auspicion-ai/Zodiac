import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPublicationFixture,
  makeAuthority,
  makeContext,
} from './fixtures.ts';
import {
  assertLogsClean,
  captureState,
  expectOk,
  expectRefused,
  publishWiki,
} from './helpers.ts';

test('PUB-UT-01/02 getPublicationState default private and published', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-1' });
  const before = captureState(f);
  const fresh = expectOk(await f.publication.getPublicationState({ ctx, authority, wikiId: 'wiki-1' }));
  assert.equal(fresh.state, 'private');
  assert.equal(fresh.encryptionLevel, 'public');
  assert.equal(fresh.revision, 1);
  assert.equal(fresh.closure.state, 'closed');
  assert.equal(fresh.pendingTransition, null);
  assert.equal(fresh.publicProjection.state, 'none');
  assert.equal(fresh.factSheet.state, 'none');
  assert.equal(fresh.deletion, null);
  assert.equal(captureState(f), before, 'default query must not mutate');

  const { authority: owner, record } = await publishWiki(f, 'wiki-1');
  const published = expectOk(await f.publication.getPublicationState({ ctx, authority: owner, wikiId: 'wiki-1' }));
  assert.equal(published.state, 'published');
  assert.equal(published.closure.state, 'open');
  assert.equal(published.publicProjection.state, 'projected');
  assert.equal(published.factSheet.state, 'ready');
  assert.equal(record.state, 'published');
  assert.equal('payload' in published, false);
  assertLogsClean(f);
});

test('PUB-UT-03/80 two-step publish brake, pending state and projection', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-pub' });
  const requested = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-pub',
      to: 'published',
      step: 'request',
    }),
  );
  assert.equal(requested.state, 'private');
  assert.equal(requested.pendingTransition?.phase, 'awaiting_confirmation');
  const transitionId = requested.pendingTransition?.transitionId;
  assert.ok(transitionId);

  const gate = await expectRefused(
    f,
    () => f.publication.checkPublicationGate({
      ctx,
      authority,
      wikiId: 'wiki-pub',
      path: 'searchability',
    }),
    {
      operation: 'checkPublicationGate',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'path',
      subject: 'wiki-pub',
    },
  );
  assert.equal(gate.ok, false);

  const confirmed = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-pub',
      to: 'published',
      step: 'confirm',
      transitionId,
    }),
  );
  assert.equal(confirmed.pendingTransition?.phase, 'cancellation_window');
  assert.equal(
    confirmed.pendingTransition?.publishAfter,
    '2026-06-02T00:00:00.000Z',
  );
  assert.equal(f.catalog.projectCount, 0);

  f.clock.advanceSeconds(86400);
  const completed = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-pub',
      to: 'published',
      step: 'complete',
      transitionId,
    }),
  );
  assert.equal(completed.state, 'published');
  assert.equal(completed.pendingTransition, null);
  assert.equal(completed.closure.state, 'open');
  assert.equal(completed.publicProjection.state, 'projected');
  assert.equal(completed.factSheet.state, 'ready');
  assert.equal(f.catalog.projectCount, 1);
  assert.equal(f.solomon.calls.length, 0);
  const events = f.logger.entries.map((e) => e.event);
  assert.ok(events.includes('publication.transition_requested'));
  assert.ok(events.includes('publication.transition_confirmed'));
  assert.ok(events.includes('publication.transition_committed'));
  assert.ok(events.includes('publication.projection_projected'));
  assertLogsClean(f);
});

test('PUB-UT-04 repeat publish complete is idempotent', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority, record } = await publishWiki(f, 'wiki-idem');
  const before = captureState(f);
  const repeated = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-idem',
      to: 'published',
      step: 'complete',
    }),
  );
  assert.deepEqual(repeated, record);
  assert.equal(captureState(f), before);
  assert.equal(f.catalog.projectCount, 1);
  assert.equal(f.solomon.calls.length, 0);
});

test('PUB-UT-05/06/07 authority and public gates allowed paths', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-gates');
  for (const path of [
    'searchability',
    'discoverability',
    'citability',
    'citation',
    'vector_egress',
    'reference',
  ] as const) {
    const decision = expectOk(
      await f.publication.checkPublicationGate({ ctx, authority, wikiId: 'wiki-gates', path }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.path, path);
    assert.ok(decision.publicationRevision >= 1);
  }
  for (const path of ['searchability', 'reference', 'citation', 'vector_egress'] as const) {
    const decision = expectOk(
      await f.publication.checkPublicPublicationGate({ ctx, wikiId: 'wiki-gates', path }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.path, path);
  }
  const availability = expectOk(
    await f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-gates' }),
  );
  assert.equal(availability.publiclyAvailable, true);
  const tombstone = expectOk(
    await f.publication.getPublicationTombstone({ ctx, wikiId: 'wiki-gates' }),
  );
  assert.equal(tombstone.tombstoned, false);
  assert.equal(tombstone.publicationRevision, availability.publicationRevision);
});

test('PUB-UT-08 reproject updates projection/fact sheet and revision', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority, record } = await publishWiki(f, 'wiki-reproj');
  const updated = expectOk(
    await f.publication.reprojectPublishedWiki({ ctx, authority, wikiId: 'wiki-reproj' }),
  );
  assert.equal(updated.revision, record.revision + 1);
  assert.equal(updated.publicProjection.state, 'projected');
  assert.equal(updated.factSheet.state, 'ready');
  assert.equal(updated.publicProjection.watermark, 'wm-proj-2');
  assert.equal(f.catalog.projectCount, 2);
  assert.ok(f.logger.entries.some((e) => e.event === 'publication.projection_projected'));
});

test('PUB-UT-09/10/11/12 citation and fact sheet ready and pending states', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  await publishWiki(f, 'wiki-cite');
  const citation = expectOk(await f.publication.gateCitation({ ctx, wikiId: 'wiki-cite' }));
  assert.equal(citation.factSheetState, 'ready');
  assert.equal(citation.citable, true);
  assert.ok(citation.factSheetRef.length > 0);
  const sheet = expectOk(await f.publication.getPublicFactSheet({ ctx, wikiId: 'wiki-cite' }));
  assert.equal(sheet.state, 'ready');
  assert.equal(sheet.citable, true);
  assert.equal(sheet.factSheetRef, citation.factSheetRef);
  assert.equal('facts' in sheet, false);
  assert.equal('counts' in sheet, false);

  const f2 = createPublicationFixture();
  const ctx2 = makeContext();
  const authority2 = makeAuthority({ wikiId: 'wiki-pending' });
  const requested = expectOk(
    await f2.publication.transitionPublication({
      ctx: ctx2,
      authority: authority2,
      wikiId: 'wiki-pending',
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId = requested.pendingTransition?.transitionId ?? '';
  expectOk(
    await f2.publication.transitionPublication({
      ctx: ctx2,
      authority: authority2,
      wikiId: 'wiki-pending',
      to: 'published',
      step: 'confirm',
      transitionId,
    }),
  );
  f2.clock.advanceSeconds(86400);
  f2.catalog.projectMode = 'unavailable';
  const published = expectOk(
    await f2.publication.transitionPublication({
      ctx: ctx2,
      authority: authority2,
      wikiId: 'wiki-pending',
      to: 'published',
      step: 'complete',
      transitionId,
    }),
  );
  assert.equal(published.state, 'published');
  assert.equal(published.publicProjection.state, 'pending');
  assert.equal(published.factSheet.state, 'pending');
  const pendingCitation = expectOk(await f2.publication.gateCitation({ ctx: ctx2, wikiId: 'wiki-pending' }));
  assert.equal(pendingCitation.factSheetState, 'pending');
  assert.equal(pendingCitation.citable, false);
  const pendingSheet = expectOk(await f2.publication.getPublicFactSheet({ ctx: ctx2, wikiId: 'wiki-pending' }));
  assert.equal(pendingSheet.state, 'pending');
  assert.equal(pendingSheet.citable, false);
  assert.ok(
    f2.logger.entries.some(
      (e) =>
        e.event === 'publication.projection_deferred' &&
        e.operation === 'transitionPublication' &&
        e.refusal === 'upstream_unavailable' &&
        e.level === 'error',
    ),
  );
  // D-26: vector egress is independent from citation/fact-sheet state.
  const vector = expectOk(
    await f2.publication.checkPublicPublicationGate({
      ctx: ctx2,
      wikiId: 'wiki-pending',
      path: 'vector_egress',
    }),
  );
  assert.equal(vector.allowed, true);
  await expectRefused(
    f2,
    () => f2.publication.checkPublicPublicationGate({
      ctx: ctx2,
      wikiId: 'wiki-pending',
      path: 'citation',
    }),
    {
      operation: 'checkPublicPublicationGate',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'path',
      subject: 'wiki-pending',
    },
  );
});

test('PUB-UT-31/32/33/36 discovery advertise, vectors, idempotency and record read', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-disc');
  const absent = expectOk(
    await f.discovery.getDiscoveryRecord({ ctx, authority, wikiId: 'wiki-disc' }),
  );
  assert.equal(absent.state, 'not_advertised');
  const beforeRead = captureState(f);
  await f.discovery.getDiscoveryRecord({ ctx, authority, wikiId: 'wiki-disc' });
  assert.equal(captureState(f), beforeRead, 'reading absent discovery record is side-effect free');

  const advertised = expectOk(
    await f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-disc',
      advertiseVectors: false,
    }),
  );
  assert.equal(advertised.state, 'advertised');
  assert.equal(advertised.advertiseVectors, false);
  assert.equal(f.solomon.advertiseCalls('wiki-disc'), 1);
  assert.ok(f.logger.entries.some((e) => e.event === 'discovery.advertised'));

  const repeated = expectOk(
    await f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-disc',
      advertiseVectors: false,
    }),
  );
  assert.equal(repeated.state, 'advertised');
  assert.equal(f.solomon.advertiseCalls('wiki-disc'), 1, 'idempotent advertise makes zero extra calls');

  const withVectors = expectOk(
    await f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-disc',
      advertiseVectors: true,
    }),
  );
  assert.equal(withVectors.advertiseVectors, true);
  assert.equal(f.solomon.advertiseCalls('wiki-disc'), 2);
  const record = expectOk(
    await f.discovery.getDiscoveryRecord({ ctx, authority, wikiId: 'wiki-disc' }),
  );
  assert.equal(record.state, 'advertised');
  assert.equal(record.advertiseVectors, true);
  assert.equal('embeddings' in record, false);
  assert.equal('counts' in record, false);
});

test('PUB-UT-34/35 withdrawal during deletion and idempotency', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-withdraw');
  expectOk(
    await f.discovery.advertiseWiki({ ctx, authority, wikiId: 'wiki-withdraw', advertiseVectors: true }),
  );
  const status = expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-withdraw' }),
  );
  assert.equal(status.gateClosed, true);
  const pending = expectOk(
    await f.discovery.getDiscoveryRecord({ ctx, authority, wikiId: 'wiki-withdraw' }),
  );
  assert.equal(pending.state, 'withdraw_pending');
  const withdrawn = expectOk(
    await f.discovery.withdrawWiki({ ctx, authority, wikiId: 'wiki-withdraw' }),
  );
  assert.equal(withdrawn.state, 'withdrawn');
  assert.ok(withdrawn.withdrawnAt);
  assert.equal(f.solomon.withdrawCalls('wiki-withdraw'), 1);
  const again = expectOk(
    await f.discovery.withdrawWiki({ ctx, authority, wikiId: 'wiki-withdraw' }),
  );
  assert.equal(again.state, 'withdrawn');
  assert.equal(f.solomon.withdrawCalls('wiki-withdraw'), 1);
  assert.ok(f.logger.entries.some((e) => e.event === 'discovery.withdrawn'));
});

test('PUB-UT-21 private never-published deletion makes zero Solomon calls', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-private' });
  const status = expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-private' }),
  );
  assert.equal(
    status.steps.find((s) => s.step === 'discovery_withdrawal')?.status,
    'done',
  );
  assert.equal(status.discoveryWithdrawn, true);
  const swept = expectOk(
    await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-private' }),
  );
  assert.equal(swept.discoveryWithdrawn, true);
  assert.equal(f.solomon.calls.length, 0);
  const record = expectOk(
    await f.discovery.getDiscoveryRecord({ ctx, authority, wikiId: 'wiki-private' }),
  );
  assert.equal(record.state, 'not_advertised');
  const withdrawn = expectOk(
    await f.discovery.withdrawWiki({ ctx, authority, wikiId: 'wiki-private' }),
  );
  assert.equal(withdrawn.state, 'not_advertised');
  assert.equal(f.solomon.calls.length, 0);
});

test('PUB-UT-164/170 D-23 private wikis are not externally indexed and publication surfaces carry no counts', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const privateAuth = makeAuthority({ wikiId: 'wiki-private-index' });
  const privateState = expectOk(
    await f.publication.getPublicationState({
      ctx,
      authority: privateAuth,
      wikiId: 'wiki-private-index',
    }),
  );
  assert.equal(privateState.state, 'private');
  assert.equal(f.catalog.projectCount, 0, 'reading private state must not project');
  const beforeProject = f.catalog.projectCount;
  await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({
      ctx,
      authority: privateAuth,
      wikiId: 'wiki-private-index',
    }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-private-index',
    },
  );
  assert.equal(f.catalog.projectCount, beforeProject, 'private reproject makes zero catalog calls');

  const { authority } = await publishWiki(f, 'wiki-public-index');
  const gate = expectOk(
    await f.publication.checkPublicPublicationGate({
      ctx,
      wikiId: 'wiki-public-index',
      path: 'searchability',
    }),
  );
  const citation = expectOk(
    await f.publication.gateCitation({ ctx, wikiId: 'wiki-public-index' }),
  );
  const availability = expectOk(
    await f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-public-index' }),
  );
  const tombstone = expectOk(
    await f.publication.getPublicationTombstone({ ctx, wikiId: 'wiki-public-index' }),
  );
  const surfaces = JSON.stringify({ gate, citation, availability, tombstone, authority });
  assert.equal(surfaces.includes('"total"'), false);
  assert.equal(surfaces.includes('"count"'), false);
  assert.equal(surfaces.includes('"counts"'), false);
  assert.equal(surfaces.includes('"embedding"'), false);
  assert.equal(surfaces.includes('"payload"'), false);
});

test('PUB-UT-13/37 availability and tombstone active and deleted', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-tomb');
  const active = expectOk(
    await f.publication.getPublicationTombstone({ ctx, wikiId: 'wiki-tomb' }),
  );
  assert.equal(active.tombstoned, false);
  assert.equal(active.tenantId, 'tenant-1');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-tomb' }));
  const tomb = expectOk(
    await f.publication.getPublicationTombstone({ ctx, wikiId: 'wiki-tomb' }),
  );
  assert.equal(tomb.tombstoned, true);
  assert.ok(tomb.tombstoneId);
  assert.ok(tomb.tombstonedAt);
  assert.ok(tomb.publicationRevision >= 2);
});
