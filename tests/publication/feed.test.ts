import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPublicationFixture,
  makeAuthority,
  makeBatch,
  makeContext,
  type PublicationFixture,
} from './fixtures.ts';
import {
  captureState,
  expectOk,
  expectRefused,
  publishWiki,
} from './helpers.ts';

async function publishedWithBatch(
  f: PublicationFixture,
  wikiId: string,
  events: readonly { cursor: string; kind: string; revision?: string }[],
  nextCursor: string,
) {
  const { authority } = await publishWiki(f, wikiId);
  f.gnosis.scriptBatch(wikiId, makeBatch(wikiId, events, nextCursor));
  return { ctx: makeContext(), authority };
}

test('PUB-UT-14/18/155/156 real-time outbox feed and delayed notification batch', async () => {
  const f = createPublicationFixture();
  const { ctx, authority } = await publishedWithBatch(
    f,
    'wiki-feed',
    [
      { cursor: 'cur-000001', kind: 'document.changed', revision: 'r1' },
      { cursor: 'cur-000002', kind: 'fact.changed', revision: 'r2' },
    ],
    'cur-000002',
  );
  const t0 = f.clock.now();
  const batch = expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-feed' }),
  );
  assert.equal(batch.events.length, 2);
  assert.equal(batch.events[0]?.sequence, 1);
  assert.equal(batch.events[1]?.sequence, 2);
  assert.equal(batch.events[0]?.releasedAt, t0);
  assert.equal(batch.events[1]?.releasedAt, t0);
  assert.equal(batch.events[0]?.enqueuedAt, t0);
  assert.equal(batch.nextCursor, 'cur-000002');
  assert.equal(batch.hasMore, false);
  assert.equal('payload' in (batch.events[0] as object), false);
  assert.equal(f.gnosis.calls[0]?.hasSince, false);

  const notificationsAtT0 = expectOk(
    await f.publication.pullNotificationBatches({ ctx, authority, wikiId: 'wiki-feed' }),
  );
  assert.equal(notificationsAtT0.batches.length, 0, 'notification delay not elapsed at t0');
  f.clock.advanceSeconds(1);
  const notificationsAt1 = expectOk(
    await f.publication.pullNotificationBatches({ ctx, authority, wikiId: 'wiki-feed' }),
  );
  assert.equal(notificationsAt1.batches.length, 0);
  f.clock.advanceSeconds(300);
  const notificationsAt301 = expectOk(
    await f.publication.pullNotificationBatches({ ctx, authority, wikiId: 'wiki-feed' }),
  );
  assert.equal(notificationsAt301.batches.length, 1);
  const nb = notificationsAt301.batches[0];
  assert.ok(nb);
  assert.equal(nb.deliverAfter, '2026-06-02T00:05:00.000Z');
  assert.ok(nb.deliveredAt);
  assert.equal(nb.events.length, 2);
  assert.equal('payload' in (nb.events[0] as object), false);
  const notificationsAgain = expectOk(
    await f.publication.pullNotificationBatches({ ctx, authority, wikiId: 'wiki-feed' }),
  );
  assert.equal(notificationsAgain.batches.length, 0, 'delivered marking is idempotent');
  assert.ok(f.logger.entries.some((e) => e.event === 'publication.notification_batch_streamed'));
});

test('PUB-UT-15/16 feed pagination and up-to-date cursor without mutation', async () => {
  const f = createPublicationFixture();
  const { ctx, authority } = await publishedWithBatch(
    f,
    'wiki-page',
    [
      { cursor: 'cur-000001', kind: 'document.changed' },
      { cursor: 'cur-000002', kind: 'document.changed' },
    ],
    'cur-000002',
  );
  const first = expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-page', limit: 1 }),
  );
  assert.equal(first.events.length, 1);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, 'cur-000001');
  const second = expectOk(
    await f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-page',
      since: 'cur-000001' as never,
      limit: 1,
    }),
  );
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0]?.cursor, 'cur-000002');
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, 'cur-000002');
  const before = captureState(f);
  const upToDate = expectOk(
    await f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-page',
      since: 'cur-000002' as never,
    }),
  );
  assert.equal(upToDate.events.length, 0);
  assert.equal(upToDate.hasMore, false);
  assert.equal(upToDate.nextCursor, 'cur-000002');
  assert.equal(captureState(f), before, 'up-to-date pull must not mutate outbox');
  const head = (await f.store.loadFeed('wiki-page')).headCursor;
  assert.ok(head);
  const upToHead = expectOk(
    await f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-page',
      since: head as never,
    }),
  );
  assert.equal(upToHead.events.length, 0);
  assert.equal(upToHead.nextCursor, head);
});

test('PGPUB-R01 empty pull nextCursor remains valid for the next incremental pull', async () => {
  const f = createPublicationFixture();
  const wikiId = 'wiki-r01-pull';
  const { authority } = await publishWiki(f, wikiId);
  const ctx = makeContext();
  f.gnosis.scriptBatch(wikiId, makeBatch(wikiId, [], 'head-0'));
  const empty = expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId }),
  );
  assert.equal(empty.events.length, 0);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextCursor, 'head-0');
  const feedAfterEmpty = await f.store.loadFeed(wikiId);
  assert.equal(feedAfterEmpty.headCursor, 'head-0');
  assert.equal(feedAfterEmpty.events.length, 0);

  f.gnosis.scriptBatch(
    wikiId,
    makeBatch(
      wikiId,
      [{ cursor: 'event-1', kind: 'document.changed' }],
      'head-1',
    ),
  );
  const next = expectOk(
    await f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId,
      since: empty.nextCursor as never,
    }),
  );
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0]?.cursor, 'event-1');
  assert.equal(next.hasMore, false);
  assert.equal(next.nextCursor, 'event-1');
  const feedAfterNext = await f.store.loadFeed(wikiId);
  assert.equal(feedAfterNext.headCursor, 'head-1');
  assert.equal(
    feedAfterNext.cursorBindings.find((binding) => binding.cursor === 'head-0')?.retained,
    true,
  );
});

test('PUB-UT-97/98/99 cursor validation before ingestion and no mutation', async () => {
  const f = createPublicationFixture({
    limitOverrides: { publication_event_log_rows_max: 2 },
  });
  const { ctx, authority } = await publishedWithBatch(
    f,
    'wiki-cur',
    [
      { cursor: 'cur-000001', kind: 'document.changed' },
      { cursor: 'cur-000002', kind: 'document.changed' },
      { cursor: 'cur-000003', kind: 'document.changed' },
      { cursor: 'cur-000004', kind: 'document.changed' },
    ],
    'cur-000004',
  );
  expectOk(await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-cur' }));
  const callsAfterPull = f.gnosis.calls.length;
  const before = captureState(f);
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-cur',
      since: 'bad/cursor' as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'cursor_invalid',
      field: 'cursor',
      subject: 'wiki-cur',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-cur',
      since: 'cur-foreign' as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'cursor_invalid',
      field: 'cursor',
      subject: 'wiki-cur',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-cur',
      since: 'cur-000001' as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'resync_required',
      field: 'cursor',
      subject: 'wiki-cur',
    },
  );
  assert.equal(f.gnosis.calls.length, callsAfterPull, 'invalid cursors make zero upstream calls');
  assert.equal(captureState(f), before);
  const feed = await f.store.loadFeed('wiki-cur');
  assert.ok(feed.events.length <= 2);
});

test('PUB-UT-139 event_emit fault rolls back outbox and retry ingests once', async () => {
  const f = createPublicationFixture();
  const { ctx, authority } = await publishedWithBatch(
    f,
    'wiki-emit',
    [{ cursor: 'cur-000001', kind: 'document.changed', revision: 'r1' }],
    'cur-000001',
  );
  const before = captureState(f);
  f.faults.inject('fault.publication.event_emit');
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-emit' }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'internal_error',
      field: 'eventLog',
      subject: 'wiki-emit',
    },
  );
  assert.equal(captureState(f), before);
  f.faults.clear('fault.publication.event_emit');
  f.gnosis.scriptBatch(
    'wiki-emit',
    makeBatch('wiki-emit', [{ cursor: 'cur-000001', kind: 'document.changed', revision: 'r1' }], 'cur-000001'),
  );
  const retried = expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-emit' }),
  );
  assert.equal(retried.events.length, 1);
  const feed = await f.store.loadFeed('wiki-emit');
  assert.equal(feed.events.length, 1);
  assert.equal(feed.sequence, 1);
});

test('PUB-UT-100/17/73 stale head retention floor and baseline reset', async () => {
  const f = createPublicationFixture();
  const { ctx, authority } = await publishedWithBatch(
    f,
    'wiki-resync',
    [{ cursor: 'cur-000001', kind: 'document.changed' }],
    'cur-000001',
  );
  expectOk(await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-resync' }));
  const head = (await f.store.loadFeed('wiki-resync')).headCursor;
  assert.equal(head, 'cur-000001');
  f.gnosis.refuseSinceCursor('wiki-resync', 'cur-000001');
  const beforeStale = captureState(f);
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-resync' }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'resync_required',
      field: 'cursor',
      subject: 'wiki-resync',
    },
  );
  assert.equal(captureState(f), beforeStale);

  f.gnosis.clearFailure('wiki-resync');
  f.gnosis.clearFailure;
  f.gnosis.scriptBatch(
    'wiki-resync',
    makeBatch('wiki-resync', [{ cursor: 'cur-000010', kind: 'fact.changed' }], 'cur-000010'),
  );
  const callsBeforeResync = f.gnosis.calls.length;
  const baseline = expectOk(
    await f.publication.resyncPublishedFeed({ ctx, authority, wikiId: 'wiki-resync' }),
  );
  assert.equal(baseline.headCursor, 'cur-000010');
  assert.equal(baseline.sequence, 1);
  const resyncCall = f.gnosis.calls[callsBeforeResync];
  assert.ok(resyncCall);
  assert.equal(resyncCall.hasSince, false, 'resync must never pass stale since');
  assert.ok(f.logger.entries.some((e) => e.event === 'publication.feed_baseline_reset'));
  f.gnosis.refuseSinceCursor('wiki-resync', 'cur-000001');
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-resync',
      since: 'cur-000001' as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'cursor_invalid',
      field: 'cursor',
      subject: 'wiki-resync',
    },
  );
});

test('PUB-UT-107 resync upstream unavailable leaves stale state untouched', async () => {
  const f = createPublicationFixture();
  const { ctx, authority } = await publishedWithBatch(
    f,
    'wiki-resync-fail',
    [{ cursor: 'cur-000001', kind: 'document.changed' }],
    'cur-000001',
  );
  expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-resync-fail' }),
  );
  const before = captureState(f);
  f.gnosis.fail('wiki-resync-fail', 'upstream_unavailable');
  await expectRefused(
    f,
    () => f.publication.resyncPublishedFeed({ ctx, authority, wikiId: 'wiki-resync-fail' }),
    {
      operation: 'resyncPublishedFeed',
      event: 'publication.feed_refused',
      refusal: 'upstream_unavailable',
      field: 'gnosis',
      level: 'error',
      subject: 'wiki-resync-fail',
    },
  );
  assert.equal(captureState(f), before);
  f.gnosis.clearFailure('wiki-resync-fail');
  const feed = await f.store.loadFeed('wiki-resync-fail');
  assert.equal(feed.headCursor, 'cur-000001');
  assert.equal(feed.events.length, 1);
});

test('PUB-UT-157/158/159/104 D-30 row and byte caps prune with resync rebuild', async () => {
  const f = createPublicationFixture({
    limitOverrides: { publication_event_log_rows_max: 2 },
  });
  const { ctx, authority } = await publishedWithBatch(
    f,
    'wiki-cap',
    [
      { cursor: 'cur-000001', kind: 'document.changed', revision: 'rev-1' },
      { cursor: 'cur-000002', kind: 'document.changed', revision: 'rev-2' },
      { cursor: 'cur-000003', kind: 'document.changed', revision: 'rev-3' },
      { cursor: 'cur-000004', kind: 'document.changed', revision: 'rev-4' },
    ],
    'cur-000004',
  );
  expectOk(await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-cap' }));
  const feed = await f.store.loadFeed('wiki-cap');
  assert.ok(feed.events.length <= 2);
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-cap',
      since: 'cur-000001' as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'resync_required',
      field: 'cursor',
      subject: 'wiki-cap',
    },
  );
  f.gnosis.scriptBatch(
    'wiki-cap',
    makeBatch('wiki-cap', [{ cursor: 'cur-000020', kind: 'document.changed' }], 'cur-000020'),
  );
  const baseline = expectOk(
    await f.publication.resyncPublishedFeed({ ctx, authority, wikiId: 'wiki-cap' }),
  );
  assert.equal(baseline.headCursor, 'cur-000020');
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-cap',
      since: 'cur-000001' as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'resync_required',
      field: 'cursor',
      subject: 'wiki-cap',
    },
  );
  const after = await f.store.loadFeed('wiki-cap');
  assert.ok(after.events.length <= 2);

  const bytesFixture = createPublicationFixture({
    limitOverrides: {
      publication_event_log_rows_max: 100,
      publication_event_log_bytes_max: 260,
    },
  });
  const p2 = await publishedWithBatch(
    bytesFixture,
    'wiki-bytes',
    [
      { cursor: 'cur-000001', kind: 'document.changed', revision: 'revision-0001-aaaaaaaaaaaaaaaa' },
      { cursor: 'cur-000002', kind: 'document.changed', revision: 'revision-0002-bbbbbbbbbbbbbbbb' },
      { cursor: 'cur-000003', kind: 'document.changed', revision: 'revision-0003-cccccccccccccccc' },
    ],
    'cur-000003',
  );
  expectOk(
    await bytesFixture.publication.pullPublishedChanges({
      ctx: p2.ctx,
      authority: p2.authority,
      wikiId: 'wiki-bytes',
    }),
  );
  const byteFeed = await bytesFixture.store.loadFeed('wiki-bytes');
  assert.ok(Buffer.byteLength(JSON.stringify(byteFeed.events), 'utf8') <= 260);
  const evicted = (await bytesFixture.store.exportSnapshot()).feeds
    .find(([key]) => key === 'wiki-bytes')?.[1].cursorBindings
    .filter((b) => !b.retained)
    .map((b) => b.cursor);
  assert.ok(evicted && evicted.length > 0);
  await expectRefused(
    bytesFixture,
    () => bytesFixture.publication.pullPublishedChanges({
      ctx: p2.ctx,
      authority: p2.authority,
      wikiId: 'wiki-bytes',
      since: evicted[0] as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'resync_required',
      field: 'cursor',
      subject: 'wiki-bytes',
    },
  );
});

test('PUB-UT-105 notification batch pagination and independent real-time stream', async () => {
  const f = createPublicationFixture();
  const { ctx, authority } = await publishedWithBatch(
    f,
    'wiki-notif',
    [{ cursor: 'cur-000001', kind: 'document.changed' }],
    'cur-000001',
  );
  const t0 = f.clock.now();
  expectOk(await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-notif' }));
  f.clock.advanceSeconds(100);
  f.gnosis.scriptBatch(
    'wiki-notif',
    makeBatch('wiki-notif', [{ cursor: 'cur-000002', kind: 'fact.changed' }], 'cur-000002'),
  );
  const feed2 = expectOk(
    await f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-notif',
      since: 'cur-000001' as never,
    }),
  );
  assert.equal(feed2.events.length, 1);
  assert.equal(feed2.events[0]?.cursor, 'cur-000002');
  assert.equal(feed2.events[0]?.releasedAt, f.clock.now());
  f.clock.advanceSeconds(301);
  const page1 = expectOk(
    await f.publication.pullNotificationBatches({ ctx, authority, wikiId: 'wiki-notif', limit: 1 }),
  );
  assert.equal(page1.batches.length, 1);
  assert.ok(page1.nextBatchCursor);
  assert.equal(page1.batches[0]?.createdAt, t0);
  const page2 = expectOk(
    await f.publication.pullNotificationBatches({ ctx, authority, wikiId: 'wiki-notif', limit: 1 }),
  );
  assert.equal(page2.batches.length, 1);
  assert.equal(page2.batches[0]?.createdAt, '2026-06-02T00:01:40.000Z');
  const page3 = expectOk(
    await f.publication.pullNotificationBatches({ ctx, authority, wikiId: 'wiki-notif', limit: 1 }),
  );
  assert.equal(page3.batches.length, 0);
});

test('resync and notification state, authority and client-encryption refusals', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authPrivate = makeAuthority({ wikiId: 'wiki-resync-priv' });
  await expectRefused(
    f,
    () => f.publication.resyncPublishedFeed({ ctx, authority: authPrivate, wikiId: 'wiki-resync-priv' }),
    {
      operation: 'resyncPublishedFeed',
      event: 'publication.feed_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-resync-priv',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullNotificationBatches({ ctx, authority: authPrivate, wikiId: 'wiki-resync-priv' }),
    {
      operation: 'pullNotificationBatches',
      event: 'publication.feed_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-resync-priv',
    },
  );
  const authClient = makeAuthority({ wikiId: 'wiki-resync-client', encryptionLevel: 'client_escrow_wrapped' });
  await expectRefused(
    f,
    () => f.publication.resyncPublishedFeed({ ctx, authority: authClient, wikiId: 'wiki-resync-client' }),
    {
      operation: 'resyncPublishedFeed',
      event: 'publication.feed_refused',
      refusal: 'encryption_lift_required',
      field: 'encryptionLevel',
      subject: 'wiki-resync-client',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullNotificationBatches({ ctx, authority: authClient, wikiId: 'wiki-resync-client' }),
    {
      operation: 'pullNotificationBatches',
      event: 'publication.feed_refused',
      refusal: 'encryption_lift_required',
      field: 'encryptionLevel',
      subject: 'wiki-resync-client',
    },
  );
  const { authority } = await publishWiki(f, 'wiki-resync-auth');
  f.identity.denyAction('wiki-resync-auth', 'wiki.read');
  await expectRefused(
    f,
    () => f.publication.resyncPublishedFeed({ ctx, authority, wikiId: 'wiki-resync-auth' }),
    {
      operation: 'resyncPublishedFeed',
      event: 'publication.feed_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-resync-auth',
    },
  );
  f.identity.allowAction('wiki-resync-auth', 'wiki.read');
  await expectRefused(
    f,
    () => f.publication.resyncPublishedFeed({ ctx, authority, wikiId: 'wiki-resync-auth', extra: true } as never),
    {
      operation: 'resyncPublishedFeed',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-resync-auth',
    },
  );
});

test('feed private/pending/deleting/client-encrypted refusals', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authPrivate = makeAuthority({ wikiId: 'wiki-private-feed' });
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority: authPrivate,
      wikiId: 'wiki-private-feed',
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-private-feed',
    },
  );
  const authPending = makeAuthority({ wikiId: 'wiki-pending-feed' });
  expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority: authPending,
      wikiId: 'wiki-pending-feed',
      to: 'published',
      step: 'request',
    }),
  );
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority: authPending,
      wikiId: 'wiki-pending-feed',
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-pending-feed',
    },
  );
  const authClient = makeAuthority({ wikiId: 'wiki-client-feed', encryptionLevel: 'client_no_escrow' });
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority: authClient,
      wikiId: 'wiki-client-feed',
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'encryption_lift_required',
      field: 'encryptionLevel',
      subject: 'wiki-client-feed',
    },
  );
  const { authority: authDel } = await publishWiki(f, 'wiki-del-feed');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority: authDel, wikiId: 'wiki-del-feed' }));
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority: authDel,
      wikiId: 'wiki-del-feed',
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-del-feed',
    },
  );
});
