import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryPublicationStore } from '../../src/publication/store/in-memory-publication-store.ts';
import { createPublicationFixture, makeBatch, makeContext } from './fixtures.ts';
import { expectOk, publishWiki } from './helpers.ts';
import { assertNotificationBoundsParity } from './notification-bounds-cases.ts';

test('PGPUB-F04 in-memory notification batch bounds parity (D-30 canonical caps)', async () => {
  const store = new InMemoryPublicationStore();
  await assertNotificationBoundsParity(store, 'mem-f04');
});

test('PGPUB-F04 service rows cap forwards bounds, keeps feed durable and logs notification refusal non-fatally', async () => {
  const f = createPublicationFixture({
    limitOverrides: { publication_event_log_rows_max: 2 },
  });
  const wikiId = 'wiki-f04-service-rows';
  const ctx = makeContext();
  const { authority } = await publishWiki(f, wikiId);

  const pullWithEvent = async (cursor: string, kind: string) => {
    f.gnosis.scriptBatch(
      wikiId,
      makeBatch(wikiId, [{ cursor, kind }], cursor),
    );
    return expectOk(
      await f.publication.pullPublishedChanges({ ctx, authority, wikiId }),
    );
  };
  await pullWithEvent('svc-cur-1', 'document.changed');
  await pullWithEvent('svc-cur-2', 'document.changed');
  const third = await pullWithEvent('svc-cur-3', 'document.changed');
  // rowsMax=2 also bounds the outbox, so the feed retains the latest two
  // events while the third event is still appended durably.
  assert.deepEqual(
    third.events.map((event) => event.cursor),
    ['svc-cur-2', 'svc-cur-3'],
  );
  assert.equal(third.nextCursor, 'svc-cur-3');

  // Notification save for batch 3 exceeded rowsMax=2 while batches 1 & 2 are
  // pending: refused, non-fatal, and feed events remain durable.
  const batchesAfterRefusal = await f.store.loadNotificationBatches(wikiId);
  assert.deepEqual(
    batchesAfterRefusal.map((batch) => batch.batchId),
    ['batch-000001', 'batch-000002'],
  );
  const feed = await f.store.loadFeed(wikiId);
  assert.equal(feed.headCursor, 'svc-cur-3');
  assert.deepEqual(
    feed.events.map((event) => event.cursor),
    ['svc-cur-2', 'svc-cur-3'],
  );
  const notificationFailureLogs = f.logger.entries.filter(
    (entry) =>
      entry.event === 'publication.feed_refused' &&
      entry.refusal === 'internal_error' &&
      entry.field === 'notificationBatch' &&
      entry.level === 'error' &&
      entry.subject === wikiId,
  );
  assert.equal(notificationFailureLogs.length, 1);
  assert.equal(
    f.logger.entries.some(
      (entry) => entry.refusal === 'payload_too_large' && entry.field === 'notificationBatch',
    ),
    false,
    'service logs the notification failure as internal_error as designed',
  );

  // Deliver the oldest batch through the service, then a new feed event's
  // notification batch prunes it and succeeds.
  f.clock.advanceSeconds(f.composition.limits.notificationBatchDelaySeconds() + 1);
  const deliveredPage = expectOk(
    await f.publication.pullNotificationBatches({
      ctx,
      authority,
      wikiId,
      limit: 1,
    }),
  );
  assert.equal(deliveredPage.batches.length, 1);
  assert.equal(deliveredPage.batches[0]?.batchId, 'batch-000001');
  assert.ok(deliveredPage.batches[0]?.deliveredAt);

  const fourth = await pullWithEvent('svc-cur-4', 'document.changed');
  assert.equal(fourth.nextCursor, 'svc-cur-4');
  const batchesAfterPrune = await f.store.loadNotificationBatches(wikiId);
  assert.equal(batchesAfterPrune.length, 2);
  assert.equal(batchesAfterPrune[0]?.batchId, 'batch-000002');
  assert.equal(batchesAfterPrune[1]?.batchId, 'batch-000004');
  assert.equal(
    batchesAfterPrune.some((batch) => batch.batchId === 'batch-000001'),
    false,
  );
  const finalFeed = await f.store.loadFeed(wikiId);
  assert.equal(finalFeed.headCursor, 'svc-cur-4');
  assert.deepEqual(
    finalFeed.events.map((event) => event.cursor),
    ['svc-cur-3', 'svc-cur-4'],
  );
});

test('PGPUB-F04 service bytes cap forwards bounds and keeps event append non-fatal', async () => {
  // 200 bytes fits the single outbox event (~179 bytes) but not the
  // notification batch wrapping it (~332 bytes).
  const f = createPublicationFixture({
    limitOverrides: { publication_event_log_bytes_max: 200 },
  });
  const wikiId = 'wiki-f04-service-bytes';
  const ctx = makeContext();
  const { authority } = await publishWiki(f, wikiId);
  f.gnosis.scriptBatch(
    wikiId,
    makeBatch(wikiId, [{ cursor: 'svc-bytes-1', kind: 'document.changed' }], 'svc-bytes-1'),
  );
  const pulled = expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId }),
  );
  assert.equal(pulled.events.length, 1);
  const feed = await f.store.loadFeed(wikiId);
  assert.equal(feed.headCursor, 'svc-bytes-1');
  assert.equal(feed.events.length, 1);
  assert.deepEqual(await f.store.loadNotificationBatches(wikiId), []);
  assert.ok(
    f.logger.entries.some(
      (entry) =>
        entry.event === 'publication.feed_refused' &&
        entry.refusal === 'internal_error' &&
        entry.field === 'notificationBatch' &&
        entry.level === 'error',
    ),
  );
});
