import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPublicationFixture,
  makeBatch,
  makeContext,
} from './fixtures.ts';
import {
  assertLogsClean,
  captureState,
  expectOk,
  expectRefused,
  publishWiki,
} from './helpers.ts';
import type {
  PublicationRecord,
  PublishedChangeBatch,
} from '../../src/publication/ports/publication-port.ts';
import type {
  PublicationStoreSnapshot,
  StoredFeedState,
} from '../../src/publication/ports/publication-store-adapter.ts';

test('public published feed happy path, baseline and side-effect-free pagination', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-public-feed');
  f.gnosis.scriptBatch(
    'wiki-public-feed',
    makeBatch(
      'wiki-public-feed',
      [
        { cursor: 'cur-000001', kind: 'document.changed', revision: 'r1' },
        { cursor: 'cur-000002', kind: 'fact.changed', revision: 'r2' },
      ],
      'cur-000002',
    ),
  );

  const emptyBaseline = expectOk(
    await f.publication.getPublicPublishedFeedBaseline({ ctx, wikiId: 'wiki-public-feed' }),
  );
  assert.deepEqual(emptyBaseline, {
    wikiId: 'wiki-public-feed',
    headCursor: null,
    sequence: 0,
  });

  const callsBeforeRead = f.gnosis.calls.length;
  const beforeRead = captureState(f);
  const empty = expectOk(
    await f.publication.pullPublicPublishedChanges({ ctx, wikiId: 'wiki-public-feed' }),
  );
  assert.equal(empty.events.length, 0);
  assert.equal(empty.nextCursor, null);
  assert.equal(empty.hasMore, false);
  assert.equal(f.gnosis.calls.length, callsBeforeRead, 'public read must not ingest upstream');
  assert.equal(captureState(f), beforeRead, 'public read must be side-effect-free');

  // Ingest once through the authority-scoped feed path to populate the durable outbox.
  expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-public-feed' }),
  );
  const t0 = f.clock.now();

  const baseline = expectOk(
    await f.publication.getPublicPublishedFeedBaseline({ ctx, wikiId: 'wiki-public-feed' }),
  );
  assert.deepEqual(baseline, {
    wikiId: 'wiki-public-feed',
    headCursor: 'cur-000002',
    sequence: 2,
  });

  const callsAfterIngest = f.gnosis.calls.length;
  const beforePublicRead = captureState(f);
  const logsBefore = f.logger.entries.length;
  const batch = expectOk(
    await f.publication.pullPublicPublishedChanges({ ctx, wikiId: 'wiki-public-feed' }),
  );
  assert.equal(batch.wikiId, 'wiki-public-feed');
  assert.equal(batch.events.length, 2);
  assert.equal(batch.events[0]?.sequence, 1);
  assert.equal(batch.events[1]?.sequence, 2);
  assert.equal(batch.events[0]?.releasedAt, t0);
  assert.equal(batch.events[0]?.enqueuedAt, t0);
  assert.equal(batch.nextCursor, 'cur-000002');
  assert.equal(batch.hasMore, false);
  assert.equal('payload' in (batch.events[0] as object), false);
  assert.equal(
    JSON.stringify(batch).includes('RAW-PAYLOAD-SECRET'),
    false,
    'raw upstream payload must never be exposed or logged',
  );
  assert.equal(f.gnosis.calls.length, callsAfterIngest, 'public read must not call gnosis');
  assert.equal(captureState(f), beforePublicRead, 'public read must not mutate durable state');
  assert.equal(f.logger.entries.length, logsBefore, 'successful read emits no refusal logs');

  const first = expectOk(
    await f.publication.pullPublicPublishedChanges({
      ctx,
      wikiId: 'wiki-public-feed',
      limit: 1,
    }),
  );
  assert.equal(first.events.length, 1);
  assert.equal(first.nextCursor, 'cur-000001');
  assert.equal(first.hasMore, true);
  const second = expectOk(
    await f.publication.pullPublicPublishedChanges({
      ctx,
      wikiId: 'wiki-public-feed',
      since: 'cur-000001' as never,
      limit: 1,
    }),
  );
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0]?.cursor, 'cur-000002');
  assert.equal(second.nextCursor, 'cur-000002');
  assert.equal(second.hasMore, false);
  const upToDate = expectOk(
    await f.publication.pullPublicPublishedChanges({
      ctx,
      wikiId: 'wiki-public-feed',
      since: 'cur-000002' as never,
    }),
  );
  assert.equal(upToDate.events.length, 0);
  assert.equal(upToDate.nextCursor, 'cur-000002');
  assert.equal(upToDate.hasMore, false);
  assert.equal(captureState(f), beforePublicRead, 'pagination never mutates outbox state');
  assert.equal(
    (await f.store.loadFeed('wiki-public-feed')).headCursor,
    'cur-000002',
    'public baseline/read never reset the feed',
  );
  assertLogsClean(f, ['RAW-PAYLOAD-SECRET']);
});

test('public published feed and baseline collapse unknown/private/deleting/deleted/client-encrypted to not_published', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();

  const expectCollapsed = async (wikiId: string) => {
    await expectRefused(
      f,
      () => f.publication.pullPublicPublishedChanges({ ctx, wikiId }),
      {
        operation: 'pullPublicPublishedChanges',
        event: 'publication.feed_refused',
        refusal: 'not_published',
        field: 'wikiId',
        subject: wikiId,
      },
    );
    await expectRefused(
      f,
      () => f.publication.getPublicPublishedFeedBaseline({ ctx, wikiId }),
      {
        operation: 'getPublicPublishedFeedBaseline',
        event: 'publication.feed_refused',
        refusal: 'not_published',
        field: 'wikiId',
        subject: wikiId,
      },
    );
  };

  await expectCollapsed('wiki-unknown-public');

  await publishWiki(f, 'wiki-private-public');
  f.store.mutateRecordForTest('wiki-private-public', (record) => ({
    ...record,
    state: 'private',
    closure: { ...record.closure, state: 'closed' },
  }));
  await expectCollapsed('wiki-private-public');

  const { authority: pendingAuthority } = await publishWiki(f, 'wiki-pending-public');
  f.store.mutateRecordForTest('wiki-pending-public', (record) => ({
    ...record,
    state: 'published',
    pendingTransition: {
      transitionId: 'transition-pending',
      phase: 'awaiting_confirmation',
      requestedAt: f.clock.now(),
      requestedByAccountId: 'acct-wiki-pending-public',
    },
  }));
  await expectCollapsed('wiki-pending-public');
  void pendingAuthority;

  const { authority: deletingAuthority } = await publishWiki(f, 'wiki-deleting-public');
  expectOk(
    await f.publication.requestWikiDeletion({
      ctx,
      authority: deletingAuthority,
      wikiId: 'wiki-deleting-public',
    }),
  );
  await expectCollapsed('wiki-deleting-public');

  await publishWiki(f, 'wiki-deleted-public');
  f.store.mutateRecordForTest('wiki-deleted-public', (record) => ({
    ...record,
    closure: {
      state: 'closed',
      tombstoned: true,
      reason: 'deletion',
      publicationRevision: record.revision,
      closedAt: f.clock.now(),
      tombstoneId: 'tomb-deleted-public',
    },
  }));
  await expectCollapsed('wiki-deleted-public');

  await publishWiki(f, 'wiki-client-public');
  f.store.mutateRecordForTest('wiki-client-public', (record) => ({
    ...record,
    encryptionLevel: 'client_escrow_wrapped',
  }));
  await expectCollapsed('wiki-client-public');

  assertLogsClean(f);
});

test('public published feed validates cursors before reading and never mutates on refusal', async () => {
  const f = createPublicationFixture({
    limitOverrides: { publication_event_log_rows_max: 2 },
  });
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-public-cursor');
  f.gnosis.scriptBatch(
    'wiki-public-cursor',
    makeBatch(
      'wiki-public-cursor',
      [
        { cursor: 'cur-000001', kind: 'document.changed' },
        { cursor: 'cur-000002', kind: 'document.changed' },
        { cursor: 'cur-000003', kind: 'document.changed' },
        { cursor: 'cur-000004', kind: 'document.changed' },
      ],
      'cur-000004',
    ),
  );
  expectOk(
    await f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-public-cursor',
    }),
  );
  const callsAfterIngest = f.gnosis.calls.length;
  const before = captureState(f);

  await expectRefused(
    f,
    () =>
      f.publication.pullPublicPublishedChanges({
        ctx,
        wikiId: 'wiki-public-cursor',
        since: 'bad/cursor' as never,
      }),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'cursor_invalid',
      field: 'cursor',
      subject: 'wiki-public-cursor',
    },
  );
  await expectRefused(
    f,
    () =>
      f.publication.pullPublicPublishedChanges({
        ctx,
        wikiId: 'wiki-public-cursor',
        since: 'cur-foreign' as never,
      }),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'cursor_invalid',
      field: 'cursor',
      subject: 'wiki-public-cursor',
    },
  );
  await expectRefused(
    f,
    () =>
      f.publication.pullPublicPublishedChanges({
        ctx,
        wikiId: 'wiki-public-cursor',
        since: 'cur-000001' as never,
      }),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'resync_required',
      field: 'cursor',
      subject: 'wiki-public-cursor',
    },
  );
  assert.equal(f.gnosis.calls.length, callsAfterIngest);
  assert.equal(captureState(f), before);

  const bounded = expectOk(
    await f.publication.pullPublicPublishedChanges({ ctx, wikiId: 'wiki-public-cursor' }),
  );
  assert.ok(bounded.events.length <= 2, 'D-30 row cap honored by durable feed page');
  assert.equal(captureState(f), before, 'successful bounded read is side-effect-free');
});

test('public published feed enforces limit, body, rate and D-30 byte bounds', async () => {
  const f = createPublicationFixture({
    limitOverrides: {
      publication_event_log_rows_max: 100,
      publication_event_log_bytes_max: 300,
    },
  });
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-public-limits');
  f.gnosis.scriptBatch(
    'wiki-public-limits',
    makeBatch(
      'wiki-public-limits',
      [
        { cursor: 'cur-000001', kind: 'document.changed', revision: 'revision-0001-aaaaaaaaaaaaaaaa' },
        { cursor: 'cur-000002', kind: 'document.changed', revision: 'revision-0002-bbbbbbbbbbbbbbbb' },
        { cursor: 'cur-000003', kind: 'document.changed', revision: 'revision-0003-cccccccccccccccc' },
      ],
      'cur-000003',
    ),
  );
  expectOk(
    await f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-public-limits',
    }),
  );
  const before = captureState(f);

  for (const limit of [0, 101, 1.5, '50']) {
    await expectRefused(
      f,
      () =>
        f.publication.pullPublicPublishedChanges({
          ctx,
          wikiId: 'wiki-public-limits',
          limit: limit as never,
        }),
      {
        operation: 'pullPublicPublishedChanges',
        event: 'publication.feed_refused',
        refusal: 'validation_error',
        field: 'limit',
        subject: 'wiki-public-limits',
      },
    );
  }

  await expectRefused(
    f,
    () =>
      f.publication.pullPublicPublishedChanges({
        ctx,
        wikiId: 'wiki-public-limits',
        blob: 'x'.repeat(70_000),
      } as never),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'payload_too_large',
      field: 'body',
      subject: 'wiki-public-limits',
    },
  );

  f.rateLimiter.deny = true;
  await expectRefused(
    f,
    () => f.publication.pullPublicPublishedChanges({ ctx, wikiId: 'wiki-public-limits' }),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'rate_limited',
      field: 'rateLimit',
      subject: 'wiki-public-limits',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicPublishedFeedBaseline({ ctx, wikiId: 'wiki-public-limits' }),
    {
      operation: 'getPublicPublishedFeedBaseline',
      event: 'publication.feed_refused',
      refusal: 'rate_limited',
      field: 'rateLimit',
      subject: 'wiki-public-limits',
    },
  );
  f.rateLimiter.deny = false;

  const bounded = expectOk(
    await f.publication.pullPublicPublishedChanges({
      ctx,
      wikiId: 'wiki-public-limits',
      limit: 100,
    }),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(bounded.events), 'utf8') <= 300);
  assert.equal(captureState(f), before);
  assertLogsClean(f);
});

test('public published feed never exposes private-wiki or cross-wiki events', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-public-only');
  f.gnosis.scriptBatch(
    'wiki-public-only',
    makeBatch(
      'wiki-public-only',
      [{ cursor: 'cur-000001', kind: 'document.changed', revision: 'r1' }],
      'cur-000001',
    ),
  );
  expectOk(
    await f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-public-only',
    }),
  );

  // Seed a private record with a feed to prove publication data is never exposed.
  f.store.mutateRecordForTest('wiki-public-only', (record) => record);
  const snapshot = f.store.exportSnapshot();
  const now = f.clock.now();
  const privateRecord: PublicationRecord = {
    wikiId: 'wiki-private-seeded',
    tenantId: 'tenant-1',
    state: 'private',
    encryptionLevel: 'public',
    revision: 1,
    pendingTransition: null,
    closure: { state: 'closed', tombstoned: false, publicationRevision: 1 },
    publicProjection: { state: 'none' },
    factSheet: { state: 'none' },
    deletion: null,
    updatedAt: now,
  };
  const privateFeed: StoredFeedState = {
    headCursor: 'cur-private-001' as never,
    sequence: 1,
    events: [
      {
        wikiId: 'wiki-private-seeded',
        cursor: 'cur-private-001' as never,
        sequence: 1,
        kind: 'private.secret.changed',
        enqueuedAt: now,
        releasedAt: now,
      },
    ],
    cursorBindings: [
      {
        wikiId: 'wiki-private-seeded',
        cursor: 'cur-private-001' as never,
        sequence: 1,
        retained: true,
      },
    ],
  };
  const seededSnapshot: PublicationStoreSnapshot = {
    ...snapshot,
    records: [...snapshot.records, ['wiki-private-seeded', privateRecord]],
    feeds: [...snapshot.feeds, ['wiki-private-seeded', privateFeed]],
  };
  f.store.importSnapshot(seededSnapshot);

  const before = captureState(f);
  const logsBefore = f.logger.entries.length;
  await expectRefused(
    f,
    () => f.publication.pullPublicPublishedChanges({ ctx, wikiId: 'wiki-private-seeded' }),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-private-seeded',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicPublishedFeedBaseline({ ctx, wikiId: 'wiki-private-seeded' }),
    {
      operation: 'getPublicPublishedFeedBaseline',
      event: 'publication.feed_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-private-seeded',
    },
  );
  assert.equal(captureState(f), before);
  const freshLogs = JSON.stringify(f.logger.entries.slice(logsBefore));
  assert.equal(freshLogs.includes('private.secret.changed'), false);
  assert.equal(freshLogs.includes('cur-private-001'), false);

  const publicBatch: PublishedChangeBatch = expectOk(
    await f.publication.pullPublicPublishedChanges({ ctx, wikiId: 'wiki-public-only' }),
  );
  assert.equal(publicBatch.events.length, 1);
  assert.equal(publicBatch.events[0]?.wikiId, 'wiki-public-only');
  assert.equal(JSON.stringify(publicBatch).includes('private.secret.changed'), false);
  assert.equal(JSON.stringify(publicBatch).includes('cur-private-001'), false);
  assertLogsClean(f);
});

test('public published feed rejects hostile/ctx/closed-shape inputs with canonical redacted logs', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  await publishWiki(f, 'wiki-public-hostile');

  await expectRefused(
    f,
    () =>
      f.publication.pullPublicPublishedChanges({
        ctx: makeContext({ correlationId: 'c'.repeat(129) }),
        wikiId: 'wiki-public-hostile',
      }),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'correlationId',
      subject: 'wiki-public-hostile',
    },
  );
  await expectRefused(
    f,
    () =>
      f.publication.getPublicPublishedFeedBaseline({
        ctx: makeContext({ requestId: 'r'.repeat(129) }),
        wikiId: 'wiki-public-hostile',
      }),
    {
      operation: 'getPublicPublishedFeedBaseline',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'requestId',
      subject: 'wiki-public-hostile',
    },
  );
  await expectRefused(
    f,
    () =>
      f.publication.pullPublicPublishedChanges({
        ctx: makeContext({ surface: 'carrier-pigeon' as never }),
        wikiId: 'wiki-public-hostile',
      }),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'surface',
      subject: 'wiki-public-hostile',
    },
  );
  await expectRefused(
    f,
    () =>
      f.publication.pullPublicPublishedChanges({
        ctx,
        wikiId: 'wiki-public-hostile',
        authority: { forged: true },
      } as never),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'authority',
      subject: 'wiki-public-hostile',
    },
  );
  await expectRefused(
    f,
    () =>
      f.publication.getPublicPublishedFeedBaseline({
        ctx,
        wikiId: 'wiki-public-hostile',
        since: 'cur-000001',
      } as never),
    {
      operation: 'getPublicPublishedFeedBaseline',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'since',
      subject: 'wiki-public-hostile',
    },
  );

  const cyclic: Record<string, unknown> = {
    ctx,
    wikiId: 'wiki-public-hostile',
  };
  cyclic.self = cyclic;
  await expectRefused(
    f,
    () => f.publication.pullPublicPublishedChanges(cyclic as never),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'body',
      subject: 'wiki-public-hostile',
    },
  );

  const hostileLimit = { ctx, wikiId: 'wiki-public-hostile', limit: 10n };
  await expectRefused(
    f,
    () => f.publication.pullPublicPublishedChanges(hostileLimit as never),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'body',
      subject: 'wiki-public-hostile',
    },
  );

  await expectRefused(
    f,
    () => f.publication.pullPublicPublishedChanges(null as never),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'input',
      subject: 'request',
    },
  );

  await expectRefused(
    f,
    () =>
      f.publication.pullPublicPublishedChanges({
        ctx,
        wikiId: '../private/path',
      }),
    {
      operation: 'pullPublicPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'wikiId',
      subject: 'request',
    },
  );
  assertLogsClean(f);
});
