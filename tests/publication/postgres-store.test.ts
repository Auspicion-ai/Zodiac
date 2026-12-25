import { after, before, beforeEach, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import type { Pool as PgPool } from 'pg';
import {
  PostgresPublicationStore,
  createPostgresPublicationStore,
  type PostgresPublicationStoreOptions,
} from '../../src/publication/store/postgres-publication-store.ts';
import {
  type AppendOutboxInput,
  type BeginDeletionInput,
  type NotificationBatch,
  type Outcome,
  type PublicationRecord,
  type PublicationStoreAdapter,
  type DeletionSweepStep,
  type DiscoveryAdvertisementRecord,
  type RestoreGateClosureDirective,
} from '../../src/publication/index.ts';
import {
  createPublicationComposition,
  assertProductionComposition,
} from '../../src/publication/composition.ts';
import { createHttpSolomonClient } from '../../src/publication/discovery/solomon-client.ts';
import { InMemorySolomonClient } from '../../src/publication/discovery/solomon-client.ts';
import { defaultPublicationRecord } from '../../src/publication/one-way-publication/record.ts';
import { InMemoryPublicationStore } from '../../src/publication/store/in-memory-publication-store.ts';
import {
  FixtureBackup,
  FixtureCatalog,
  FixtureFaults,
  FixtureGnosis,
  FixtureIdentity,
  FixtureKeyCustody,
  FixtureRateLimiter,
  FixtureTimeout,
  TestClock,
  TestIds,
  makeAuthority,
  makeBatch,
  makeContext,
  makeRestoreAuthorization,
} from './fixtures.ts';
import { buildStoreIdValidationCases } from './store-id-cases.ts';
import { assertNotificationBoundsParity } from './notification-bounds-cases.ts';
import { expectOk, expectRefusal } from './helpers.ts';

const POSTGRES_URL = process.env.ZODIAC_TEST_POSTGRES_URL;
const SKIP =
  typeof POSTGRES_URL === 'string' && POSTGRES_URL.length > 0
    ? false
    : 'ZODIAC_TEST_POSTGRES_URL is not set';

function pgTest(name: string, fn: () => Promise<void> | void): void {
  nodeTest(name, { skip: SKIP }, async () => {
    await fn();
  });
}

let pool: Pool | undefined;
let store: PostgresPublicationStore;
let schema = '';
const tablePrefix = 'publication';
const T0 = '2026-06-01T00:00:00.000Z';
const T1 = '2026-06-01T00:01:00.000Z';
const T2 = '2026-06-01T00:02:00.000Z';
const T3 = '2026-06-01T00:03:00.000Z';

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function tableName(suffix: string): string {
  return `${quoteIdentifier(schema)}.${quoteIdentifier(`${tablePrefix}${suffix}`)}`;
}

async function capturePgState(): Promise<string> {
  assert.ok(pool);
  const suffixes = [
    '_records',
    '_feeds',
    '_notifications',
    '_discoveries',
    '_restore_directives',
    '_restore_markers',
  ];
  const parts: string[] = [];
  for (const suffix of suffixes) {
    const result = await pool.query(
      `SELECT to_jsonb(t)::text AS row FROM ${tableName(suffix)} t ORDER BY 1`,
    );
    parts.push(
      `${suffix}:${result.rows
        .map((row: { row: string }) => row.row)
        .join('|')}`,
    );
  }
  return parts.join('\n');
}

function makePublishedRecord(wikiId: string, revision: number): PublicationRecord {
  const base = defaultPublicationRecord({
    wikiId,
    tenantId: 'tenant-1',
    encryptionLevel: 'public',
    now: T0,
  });
  return {
    ...base,
    state: 'published',
    revision,
    publishedAt: T0,
    publishedByAccountId: 'acct-1',
    pendingTransition: null,
    closure: {
      state: 'open',
      tombstoned: false,
      publicationRevision: revision,
    },
    publicProjection: { state: 'projected', projectedAt: T0 },
    factSheet: { state: 'ready', factSheetRef: `fact-${wikiId}`, projectedAt: T0 },
    deletion: null,
    updatedAt: T0,
  };
}

function makeSteps(now = T0): DeletionSweepStep[] {
  return [
    { step: 'discovery_withdrawal', status: 'done', attempts: 0, updatedAt: now },
    {
      step: 'interlink_resolution_fence',
      status: 'pending',
      attempts: 0,
      blockedBy: 'tombstone_propagation',
      updatedAt: now,
    },
    { step: 'catalog_delete', status: 'pending', attempts: 0, updatedAt: now },
    {
      step: 'backup_generations',
      status: 'pending',
      attempts: 0,
      blockedBy: 'retention_window',
      updatedAt: now,
    },
    {
      step: 'tenant_deletion_request',
      status: 'pending',
      attempts: 0,
      updatedAt: now,
    },
    {
      step: 'tenant_deletion_finalize',
      status: 'pending',
      attempts: 0,
      blockedBy: 'retention_window',
      updatedAt: now,
    },
  ];
}

function makeBeginDeletion(
  wikiId: string,
  overrides: Partial<BeginDeletionInput> = {},
): BeginDeletionInput {
  return {
    wikiId,
    tenantId: 'tenant-1',
    expectedRevision: 1,
    encryptionLevel: 'public',
    sweepId: `sweep-${wikiId}`,
    tombstoneId: `tomb-${wikiId}`,
    requestedAt: T0,
    retentionWindowDays: 30,
    earliestFinalizeAt: '2026-07-01T00:00:00.000Z',
    steps: makeSteps(),
    closure: { state: 'open', tombstoned: false, publicationRevision: 1 },
    discoveryWithdrawn: true,
    completionBlockedBy: ['retention_window', 'tombstone_propagation'],
    ...overrides,
  };
}

function makeNotification(
  wikiId: string,
  batchId: string,
  createdAt: string,
): NotificationBatch {
  const deliverAfter = new Date(Date.parse(createdAt) + 300 * 1000).toISOString();
  return {
    batchId,
    wikiId,
    events: [
      {
        wikiId,
        cursor: `${batchId}-cursor` as never,
        sequence: 1,
        kind: 'document.changed',
        enqueuedAt: createdAt,
        releasedAt: createdAt,
      },
    ],
    createdAt,
    deliverAfter,
  };
}

before(async () => {
  if (SKIP) return;
  schema = `pub_test_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
  pool = new Pool({ connectionString: POSTGRES_URL });
  store = new PostgresPublicationStore({ pool, schema });
  await store.initialize();
});

after(async () => {
  if (!pool) return;
  try {
    await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
  } finally {
    await pool.end();
  }
});

beforeEach(async () => {
  if (!pool) return;
  const tables = [
    tableName('_records'),
    tableName('_feeds'),
    tableName('_notifications'),
    tableName('_discoveries'),
    tableName('_restore_directives'),
    tableName('_restore_markers'),
  ];
  await pool.query(`TRUNCATE TABLE ${tables.join(', ')} RESTART IDENTITY`);
});

nodeTest('production composition guard accepts PostgresPublicationStore plus HttpSolomonClient', () => {
  const fakePool = {
    connect: async () => {
      throw new Error('not called');
    },
    query: async () => {
      throw new Error('not called');
    },
  } as unknown as PgPool;
  const options: PostgresPublicationStoreOptions = {
    pool: fakePool,
    schema: 'public',
  };
  const pgStore = createPostgresPublicationStore(options);
  assert.equal(pgStore.kind, 'postgres');
  const solomon = createHttpSolomonClient({ baseUrl: 'http://127.0.0.1:1' });
  assert.doesNotThrow(() =>
    assertProductionComposition({ store: pgStore, solomonClient: solomon }),
  );
  const composition = createPublicationComposition({
    identity: {} as never,
    keyCustody: {} as never,
    catalog: {} as never,
    gnosisExport: {} as never,
    backup: {} as never,
    store: pgStore,
    solomonClient: solomon,
    environment: 'production',
  });
  assert.ok(composition.publication);
  assert.ok(composition.discovery);
  assert.equal(composition.store.kind, 'postgres');
});

pgTest('schema initialization is idempotent and validates schema/table identifiers', async () => {
  assert.ok(pool);
  await store.initialize();
  await store.initialize();
  const tables = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename LIKE $2`,
    [schema, `${tablePrefix}_%`],
  );
  assert.equal(tables.rows.length, 6);
  assert.equal(store.kind, 'postgres');

  assert.throws(
    () => new PostgresPublicationStore({ pool, schema: 'bad-schema' }),
    /schema/,
  );
  assert.throws(
    () => new PostgresPublicationStore({ pool, schema: 'public; DROP TABLE x' }),
    /schema/,
  );
  assert.throws(
    () => new PostgresPublicationStore({ pool, tablePrefix: '1bad' }),
    /table prefix/,
  );
  assert.throws(
    () => new PostgresPublicationStore({ pool, tablePrefix: 'a'.repeat(63) }),
    /table/,
  );
  assert.throws(
    () => new PostgresPublicationStore({} as PostgresPublicationStoreOptions),
    /pg\.Pool or a connectionString/,
  );
  assert.throws(
    () => new PostgresPublicationStore({ connectionString: '' }),
    /connectionString/,
  );
  for (const invalid of [0, -1, 1.5, 30_001, Number.NaN]) {
    assert.throws(
      () => new PostgresPublicationStore({ pool, schema, lockTimeoutMs: invalid }),
      /lockTimeoutMs/,
    );
    assert.throws(
      () =>
        new PostgresPublicationStore({ pool, schema, statementTimeoutMs: invalid }),
      /statementTimeoutMs/,
    );
  }
  assert.doesNotThrow(
    () =>
      new PostgresPublicationStore({
        pool,
        schema,
        lockTimeoutMs: 1000,
        statementTimeoutMs: 30_000,
      }),
  );
  const missingSchema = new PostgresPublicationStore({
    pool,
    schema: `missing_${Math.random().toString(36).slice(2, 8)}`,
    createSchema: false,
  });
  await assert.rejects(() => missingSchema.initialize());
});

pgTest('records persist across store instances with revision conflict fencing', async () => {
  assert.ok(pool);
  const wikiId = 'wiki-record';
  const record = defaultPublicationRecord({
    wikiId,
    tenantId: 'tenant-1',
    encryptionLevel: 'public',
    now: T0,
  });
  const saved = expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  assert.deepEqual(saved, record);
  assert.deepEqual(await store.load(wikiId), record);

  expectRefusal(
    await store.saveRecord({
      wikiId,
      expectedRevision: 0,
      record: { ...record, revision: 2 },
    }),
    'validation_error',
    { field: 'attempt' },
  );
  assert.deepEqual(await store.load(wikiId), record);

  expectRefusal(
    await store.saveRecord({
      wikiId: 'wiki-absent',
      expectedRevision: 2,
      record: { ...record, wikiId: 'wiki-absent' },
    }),
    'validation_error',
    { field: 'attempt' },
  );
  assert.equal(await store.load('wiki-absent'), null);
  assert.equal(await store.load('wiki-unknown'), null);

  const second = new PostgresPublicationStore({ pool, schema });
  await second.initialize();
  assert.deepEqual(await second.load(wikiId), record);
  const next = { ...record, revision: 2, updatedAt: T1 };
  expectOk(await second.saveRecord({ wikiId, expectedRevision: 1, record: next }));
  assert.deepEqual(await store.load(wikiId), next);
  expectRefusal(
    await store.saveRecord({ wikiId, expectedRevision: 1, record: next }),
    'validation_error',
    { field: 'attempt' },
  );

  const owned = createPostgresPublicationStore({
    connectionString: POSTGRES_URL as string,
    schema,
  });
  await owned.initialize();
  await owned.initialize();
  const ownedRecord = defaultPublicationRecord({
    wikiId: 'wiki-owned-pool',
    tenantId: 'tenant-1',
    encryptionLevel: 'public',
    now: T0,
  });
  expectOk(
    await owned.saveRecord({
      wikiId: 'wiki-owned-pool',
      expectedRevision: 1,
      record: ownedRecord,
    }),
  );
  assert.deepEqual(await store.load('wiki-owned-pool'), ownedRecord);
  await owned.close();
  expectRefusal(
    await owned.saveRecord({
      wikiId: 'wiki-owned-pool',
      expectedRevision: 1,
      record: ownedRecord,
    }),
    'internal_error',
    { field: 'store' },
  );
});

pgTest('beginDeletion and saveSweepStep match reference construction and fencing', async () => {
  const wikiId = 'wiki-deletion';
  const begun = expectOk(await store.beginDeletion(makeBeginDeletion(wikiId)));
  assert.equal(begun.revision, 2);
  assert.equal(begun.tenantId, 'tenant-1');
  assert.equal(begun.encryptionLevel, 'public');
  assert.equal(begun.pendingTransition, null);
  assert.deepEqual(begun.closure, {
    state: 'closed',
    tombstoned: true,
    reason: 'deletion',
    publicationRevision: 2,
    closedAt: T0,
    tombstoneId: `tomb-${wikiId}`,
  });
  assert.deepEqual(begun.publicProjection, { state: 'withdrawn' });
  assert.deepEqual(begun.factSheet, { state: 'withdrawn' });
  assert.equal(begun.deletion?.sweepId, `sweep-${wikiId}`);
  assert.equal(begun.deletion?.state, 'requested');
  assert.equal(begun.deletion?.gateClosed, true);
  assert.equal(begun.deletion?.sweepInitialized, true);
  assert.equal(begun.deletion?.discoveryWithdrawn, true);
  assert.equal(begun.deletion?.tombstonePropagation, 'pending');
  assert.deepEqual(begun.deletion?.completionBlockedBy, [
    'retention_window',
    'tombstone_propagation',
  ]);
  assert.equal(begun.deletion?.steps.length, 6);

  const repeated = expectOk(
    await store.beginDeletion(
      makeBeginDeletion(wikiId, {
        expectedRevision: 999,
        sweepId: 'sweep-other',
        tombstoneId: 'tomb-other',
      }),
    ),
  );
  assert.deepEqual(repeated, begun, 'existing deletion is idempotent before revision check');

  expectRefusal(
    await store.beginDeletion(
      makeBeginDeletion('wiki-deletion-conflict', { expectedRevision: 2 }),
    ),
    'validation_error',
    { field: 'attempt' },
  );
  assert.equal(await store.load('wiki-deletion-conflict'), null);

  expectRefusal(
    await store.saveSweepStep({
      wikiId: 'wiki-no-deletion',
      expectedRevision: 1,
      expectedStepAttempts: 0,
      step: 'catalog_delete',
      status: 'done',
      attempts: 1,
      updatedAt: T1,
    }),
    'validation_error',
    { field: 'state' },
  );

  expectRefusal(
    await store.saveSweepStep({
      wikiId,
      expectedRevision: 1,
      expectedStepAttempts: 0,
      step: 'catalog_delete',
      status: 'done',
      attempts: 1,
      updatedAt: T1,
    }),
    'validation_error',
    { field: 'attempt' },
  );
  expectRefusal(
    await store.saveSweepStep({
      wikiId,
      expectedRevision: 2,
      expectedStepAttempts: 1,
      step: 'catalog_delete',
      status: 'done',
      attempts: 1,
      updatedAt: T1,
    }),
    'validation_error',
    { field: 'attempt' },
  );
  expectRefusal(
    await store.saveSweepStep({
      wikiId,
      expectedRevision: 2,
      expectedStepAttempts: 0,
      step: 'unknown_step' as never,
      status: 'done',
      attempts: 1,
      updatedAt: T1,
    }),
    'validation_error',
    { field: 'state' },
  );

  const progressed = expectOk(
    await store.saveSweepStep({
      wikiId,
      expectedRevision: 2,
      expectedStepAttempts: 0,
      step: 'catalog_delete',
      status: 'done',
      attempts: 1,
      updatedAt: T1,
      patch: { catalogPublicRowsWithdrawn: true, privateRowsPurged: true },
      statusPatch: { state: 'in_progress' },
    }),
  );
  assert.equal(progressed.state, 'in_progress');
  assert.equal(progressed.catalogPublicRowsWithdrawn, true);
  assert.equal(progressed.privateRowsPurged, true);
  assert.equal(
    progressed.steps.find((step) => step.step === 'catalog_delete')?.status,
    'done',
  );
  const afterStep = await store.load(wikiId);
  assert.equal(afterStep?.revision, 3);
  assert.equal(afterStep?.closure.publicationRevision, 3);

  const propagated = expectOk(
    await store.saveSweepStep({
      wikiId,
      expectedRevision: 3,
      expectedStepAttempts: 0,
      step: 'interlink_resolution_fence',
      status: 'done',
      attempts: 1,
      updatedAt: T2,
      statusPatch: {
        tombstonePropagation: 'recorded_lazy',
        tombstoneAuditRef: 'audit-safe-1',
        completionBlockedBy: ['retention_window'],
      },
    }),
  );
  assert.equal(propagated.tombstonePropagation, 'recorded_lazy');
  assert.equal(propagated.tombstoneAuditRef, 'audit-safe-1');
  assert.deepEqual(propagated.completionBlockedBy, ['retention_window']);

  const completed = expectOk(
    await store.saveSweepStep({
      wikiId,
      expectedRevision: 4,
      expectedStepAttempts: 1,
      step: 'interlink_resolution_fence',
      status: 'done',
      attempts: 2,
      updatedAt: T2,
      patch: { keyState: 'active' },
      statusPatch: { state: 'complete', completedAt: T2, completionBlockedBy: [] },
    }),
  );
  assert.equal(completed.state, 'complete');
  assert.equal(completed.completedAt, T2);
  assert.equal(completed.keyState, 'active');
  assert.deepEqual(completed.completionBlockedBy, []);
  const finalRecord = await store.load(wikiId);
  assert.equal(finalRecord?.revision, 5);
});

pgTest('appendOutbox dedupes, prunes, fences head, enforces since/rows/bytes and lists pages', async () => {
  const wikiId = 'wiki-feed';
  const firstBatch = makeBatch(
    wikiId,
    [
      { cursor: 'cur-1', kind: 'document.changed', revision: 'r1' },
      { cursor: 'cur-2', kind: 'fact.changed' },
    ],
    'cur-2',
  );
  const first = expectOk(
    await store.appendOutbox({
      wikiId,
      expectedHead: null,
      batch: firstBatch,
      now: T0,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  assert.equal(first.headCursor, 'cur-2');
  assert.equal(first.sequence, 2);
  assert.equal(first.changed, true);
  assert.deepEqual(first.prunedCursors, []);
  assert.equal(first.appendedEvents.length, 2);
  assert.equal(first.appendedEvents[0]?.sequence, 1);
  assert.equal(first.appendedEvents[0]?.revision, 'r1');
  assert.equal(first.appendedEvents[0]?.releasedAt, T0);
  assert.equal(first.appendedEvents[1]?.sequence, 2);
  assert.equal(first.appendedEvents[1]?.revision, undefined);
  assert.equal('payload' in (first.appendedEvents[0] as object), false);

  const feed1 = await store.loadFeed(wikiId);
  assert.equal(feed1.headCursor, 'cur-2');
  assert.equal(feed1.sequence, 2);
  assert.equal(feed1.events.length, 2);
  assert.deepEqual(
    feed1.cursorBindings.map((binding) => [binding.cursor, binding.sequence, binding.retained]),
    [
      ['cur-1', 1, true],
      ['cur-2', 2, true],
    ],
  );

  const deduped = expectOk(
    await store.appendOutbox({
      wikiId,
      expectedHead: 'cur-2' as never,
      batch: firstBatch,
      now: T1,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  assert.equal(deduped.changed, false);
  assert.equal(deduped.sequence, 2);
  assert.deepEqual(deduped.appendedEvents, []);
  assert.deepEqual(await store.loadFeed(wikiId), feed1);

  const headOnly = expectOk(
    await store.appendOutbox({
      wikiId,
      expectedHead: 'cur-2' as never,
      batch: makeBatch(
        wikiId,
        [{ cursor: 'cur-2', kind: 'fact.changed' }],
        'cur-3',
      ),
      now: T1,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  assert.equal(headOnly.changed, true);
  assert.equal(headOnly.headCursor, 'cur-3');
  assert.equal(headOnly.sequence, 2);
  assert.deepEqual(headOnly.appendedEvents, []);

  const page1 = expectOk(
    await store.listEventsAfter({ wikiId, limit: 1 }),
  );
  assert.equal(page1.events.length, 1);
  assert.equal(page1.events[0]?.cursor, 'cur-1');
  assert.equal(page1.hasMore, true);
  const page2 = expectOk(
    await store.listEventsAfter({ wikiId, since: 'cur-1' as never, limit: 1 }),
  );
  assert.equal(page2.events.length, 1);
  assert.equal(page2.events[0]?.cursor, 'cur-2');
  assert.equal(page2.hasMore, false);
  expectRefusal(
    await store.listEventsAfter({ wikiId, since: 'foreign' as never, limit: 10 }),
    'cursor_invalid',
    { field: 'cursor' },
  );
  const upToDate = expectOk(
    await store.listEventsAfter({ wikiId, since: 'cur-3' as never, limit: 10 }),
  );
  assert.deepEqual(upToDate, { events: [], hasMore: false });

  expectRefusal(
    await store.appendOutbox({
      wikiId,
      expectedHead: 'stale-head' as never,
      batch: makeBatch(wikiId, [], 'stale-head'),
      now: T1,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
    'validation_error',
    { field: 'attempt' },
  );

  const pruneWiki = 'wiki-prune';
  const pruned = expectOk(
    await store.appendOutbox({
      wikiId: pruneWiki,
      expectedHead: null,
      batch: makeBatch(
        pruneWiki,
        [
          { cursor: 'p-1', kind: 'document.changed' },
          { cursor: 'p-2', kind: 'document.changed' },
          { cursor: 'p-3', kind: 'document.changed' },
        ],
        'p-4',
      ),
      now: T0,
      rowsMax: 2,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  assert.deepEqual(pruned.prunedCursors, ['p-1']);
  assert.deepEqual(
    pruned.appendedEvents.map((event) => event.cursor),
    ['p-2', 'p-3'],
  );
  const prunedFeed = await store.loadFeed(pruneWiki);
  assert.deepEqual(
    prunedFeed.events.map((event) => event.cursor),
    ['p-2', 'p-3'],
  );
  assert.equal(
    prunedFeed.cursorBindings.find((binding) => binding.cursor === 'p-1')?.retained,
    false,
  );
  expectRefusal(
    await store.listEventsAfter({ wikiId: pruneWiki, since: 'p-1' as never, limit: 10 }),
    'resync_required',
    { field: 'cursor' },
  );
  const beforePruneRefusal = await store.loadFeed(pruneWiki);
  expectRefusal(
    await store.appendOutbox({
      wikiId: pruneWiki,
      expectedHead: 'p-4' as never,
      batch: makeBatch(
        pruneWiki,
        [{ cursor: 'p-5', kind: 'document.changed' }],
        'p-5',
      ),
      now: T1,
      rowsMax: 2,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
      since: 'p-1' as never,
    }),
    'resync_required',
    { field: 'cursor' },
  );
  assert.deepEqual(
    await store.loadFeed(pruneWiki),
    beforePruneRefusal,
    'since refusal must roll back feed append',
  );

  const bytesWiki = 'wiki-bytes';
  const longKind = 'k'.repeat(200);
  const bytesResult = expectOk(
    await store.appendOutbox({
      wikiId: bytesWiki,
      expectedHead: null,
      batch: makeBatch(
        bytesWiki,
        [
          { cursor: 'b-1', kind: longKind },
          { cursor: 'b-2', kind: longKind },
        ],
        'b-3',
      ),
      now: T0,
      rowsMax: 100,
      bytesMax: 500,
      releaseDelaySeconds: 0,
    }),
  );
  assert.equal(bytesResult.prunedCursors.length, 1);
  const bytesFeed = await store.loadFeed(bytesWiki);
  assert.ok(bytesFeed.events.length <= 1);
  assert.ok(
    Buffer.byteLength(JSON.stringify(bytesFeed.events), 'utf8') <= 500,
  );
});

pgTest('replaceFeedBaseline replaces head/events/bindings while preserving old pruned bindings', async () => {
  const wikiId = 'wiki-baseline';
  expectOk(
    await store.appendOutbox({
      wikiId,
      expectedHead: null,
      batch: makeBatch(
        wikiId,
        [
          { cursor: 'old-1', kind: 'document.changed' },
          { cursor: 'old-2', kind: 'document.changed' },
        ],
        'old-3',
      ),
      now: T0,
      rowsMax: 1,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  const before = await store.loadFeed(wikiId);
  assert.equal(before.headCursor, 'old-3');
  expectRefusal(
    await store.replaceFeedBaseline({
      wikiId,
      expectedHead: 'stale' as never,
      batch: makeBatch(wikiId, [{ cursor: 'new-1', kind: 'fact.changed' }], 'new-2'),
      now: T1,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
    'validation_error',
    { field: 'attempt' },
  );
  assert.deepEqual(await store.loadFeed(wikiId), before);

  const replaced = expectOk(
    await store.replaceFeedBaseline({
      wikiId,
      expectedHead: 'old-3' as never,
      batch: makeBatch(wikiId, [{ cursor: 'new-1', kind: 'fact.changed' }], 'new-2'),
      now: T1,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  assert.deepEqual(replaced.baseline, {
    wikiId,
    headCursor: 'new-2',
    sequence: 1,
  });
  assert.equal(replaced.events.length, 1);
  assert.equal(replaced.events[0]?.cursor, 'new-1');
  assert.equal(replaced.events[0]?.enqueuedAt, T1);

  const feed = await store.loadFeed(wikiId);
  assert.equal(feed.headCursor, 'new-2');
  assert.equal(feed.sequence, 1);
  assert.deepEqual(feed.events.map((event) => event.cursor), ['new-1']);
  assert.equal(
    feed.cursorBindings.find((binding) => binding.cursor === 'old-1')?.retained,
    false,
  );
  assert.equal(
    feed.cursorBindings.find((binding) => binding.cursor === 'old-2'),
    undefined,
  );
  assert.equal(
    feed.cursorBindings.find((binding) => binding.cursor === 'new-1')?.retained,
    true,
  );
  expectRefusal(
    await store.listEventsAfter({ wikiId, since: 'old-1' as never, limit: 10 }),
    'resync_required',
    { field: 'cursor' },
  );
  expectRefusal(
    await store.listEventsAfter({ wikiId, since: 'old-2' as never, limit: 10 }),
    'cursor_invalid',
    { field: 'cursor' },
  );
  const afterSince = expectOk(
    await store.listEventsAfter({ wikiId, since: 'new-1' as never, limit: 10 }),
  );
  assert.equal(afterSince.events.length, 0);
  assert.equal(afterSince.hasMore, false);
});

pgTest('PGPUB-F04 notification batch bounds parity (D-30 canonical caps)', async () => {
  await assertNotificationBoundsParity(store, 'pg-f04');
});

pgTest('notification save duplicate/order/delivery and batched atomic failure', async () => {
  const wikiId = 'wiki-notify';
  const b1 = makeNotification(wikiId, 'batch-1', T0);
  const b2 = makeNotification(wikiId, 'batch-2', T1);
  const b3 = makeNotification(wikiId, 'batch-3', T2);
  assert.deepEqual(expectOk(await store.saveNotificationBatch(b1)), b1);
  assert.deepEqual(expectOk(await store.saveNotificationBatch(b2)), b2);
  assert.deepEqual(expectOk(await store.saveNotificationBatch(b3)), b3);
  const duplicate = expectOk(
    await store.saveNotificationBatch({
      ...b1,
      events: [],
      deliverAfter: '2030-01-01T00:00:00.000Z',
    }),
  );
  assert.deepEqual(duplicate, b1);
  assert.deepEqual(
    (await store.loadNotificationBatches(wikiId)).map((batch) => batch.batchId),
    ['batch-1', 'batch-2', 'batch-3'],
  );

  expectRefusal(
    await store.markNotificationDelivered({
      wikiId,
      batchId: 'missing',
      deliveredAt: T2,
    }),
    'validation_error',
    { field: 'batchId' },
  );

  const delivered1 = expectOk(
    await store.markNotificationDelivered({
      wikiId,
      batchId: 'batch-1',
      deliveredAt: T2,
    }),
  );
  assert.equal(delivered1.deliveredAt, T2);
  const repeat1 = expectOk(
    await store.markNotificationDelivered({
      wikiId,
      batchId: 'batch-1',
      deliveredAt: '2026-06-01T00:09:00.000Z',
    }),
  );
  assert.equal(repeat1.deliveredAt, T2);
  const duplicateAfterDelivery = expectOk(
    await store.saveNotificationBatch({ ...b1, createdAt: T1 }),
  );
  assert.equal(duplicateAfterDelivery.deliveredAt, T2);

  let hookCalls = 0;
  store.setFaultHook('markNotificationDelivered', () => {
    hookCalls += 1;
    return undefined;
  });
  assert.deepEqual(
    expectOk(
      await store.markNotificationDeliveries({
        wikiId,
        batchIds: [],
        deliveredAt: T2,
      }),
    ),
    [],
  );
  assert.equal(hookCalls, 0);
  store.clearFaultHooks('markNotificationDelivered');

  const batched = expectOk(
    await store.markNotificationDeliveries({
      wikiId,
      batchIds: ['batch-1', 'batch-2'],
      deliveredAt: T2,
    }),
  );
  assert.equal(batched.length, 2);
  assert.equal(batched[0]?.deliveredAt, T2);
  assert.equal(batched[1]?.deliveredAt, T2);
  const afterBatch = await store.loadNotificationBatches(wikiId);
  assert.equal(afterBatch[1]?.deliveredAt, T2);
  assert.equal(afterBatch[2]?.deliveredAt, undefined);

  const b4 = makeNotification(wikiId, 'batch-4', T2);
  const b5 = makeNotification(wikiId, 'batch-5', T2);
  expectOk(await store.saveNotificationBatch(b4));
  expectOk(await store.saveNotificationBatch(b5));

  expectRefusal(
    await store.markNotificationDeliveries({
      wikiId,
      batchIds: ['batch-3', 'missing'],
      deliveredAt: T2,
    }),
    'validation_error',
    { field: 'batchId' },
  );
  assert.equal(
    (await store.loadNotificationBatches(wikiId)).find((b) => b.batchId === 'batch-3')
      ?.deliveredAt,
    undefined,
  );

  let attempts = 0;
  store.setFaultHook('markNotificationDelivered', () => {
    attempts += 1;
    if (attempts === 2) {
      return { fail: true, refusal: 'internal_error' };
    }
    return undefined;
  });
  expectRefusal(
    await store.markNotificationDeliveries({
      wikiId,
      batchIds: ['batch-4', 'batch-5'],
      deliveredAt: T2,
    }),
    'internal_error',
    { field: 'store' },
  );
  const afterFailure = await store.loadNotificationBatches(wikiId);
  assert.equal(afterFailure.find((b) => b.batchId === 'batch-4')?.deliveredAt, undefined);
  assert.equal(afterFailure.find((b) => b.batchId === 'batch-5')?.deliveredAt, undefined);
  store.clearFaultHooks('markNotificationDelivered');

  const retried = expectOk(
    await store.markNotificationDeliveries({
      wikiId,
      batchIds: ['batch-4', 'batch-5'],
      deliveredAt: T2,
    }),
  );
  assert.equal(retried.every((batch) => batch.deliveredAt === T2), true);
  assert.deepEqual(
    (await store.loadNotificationBatches(wikiId)).map((batch) => batch.batchId),
    ['batch-1', 'batch-2', 'batch-3', 'batch-4', 'batch-5'],
  );
});

pgTest('discovery save enforces publication revision and no-deletion gates', async () => {
  const wikiId = 'wiki-discovery';
  assert.equal(await store.loadDiscovery(wikiId), null);
  const absentRecord = defaultPublicationRecord({
    wikiId,
    tenantId: 'tenant-1',
    encryptionLevel: 'public',
    now: T0,
  });
  const discovery: DiscoveryAdvertisementRecord = {
    wikiId,
    tenantId: 'tenant-1',
    state: 'advertised',
    advertiseVectors: true,
    publicationRevision: 5,
    advertisedAt: T0,
  };
  expectRefusal(
    await store.saveDiscovery({
      record: discovery,
      expectedPublicationRevision: 5,
      requireNoDeletion: true,
    }),
    'validation_error',
    { field: 'attempt' },
  );

  const published = makePublishedRecord(wikiId, 5);
  expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record: published }),
  );
  expectRefusal(
    await store.saveDiscovery({
      record: discovery,
      expectedPublicationRevision: 4,
      requireNoDeletion: true,
    }),
    'validation_error',
    { field: 'attempt' },
  );
  const saved = expectOk(
    await store.saveDiscovery({
      record: discovery,
      expectedPublicationRevision: 5,
      requireNoDeletion: true,
    }),
  );
  assert.deepEqual(saved, discovery);
  assert.deepEqual(await store.loadDiscovery(wikiId), discovery);

  const privateWiki = 'wiki-discovery-private';
  expectOk(
    await store.saveRecord({
      wikiId: privateWiki,
      expectedRevision: 1,
      record: { ...absentRecord, wikiId: privateWiki },
    }),
  );
  const privateDiscovery: DiscoveryAdvertisementRecord = {
    ...discovery,
    wikiId: privateWiki,
    publicationRevision: 1,
  };
  expectRefusal(
    await store.saveDiscovery({
      record: privateDiscovery,
      expectedPublicationRevision: 1,
      requireNoDeletion: true,
    }),
    'validation_error',
    { field: 'attempt' },
  );
  expectOk(
    await store.saveDiscovery({
      record: privateDiscovery,
      expectedPublicationRevision: 1,
      requireNoDeletion: false,
    }),
  );

  const deletingWiki = 'wiki-discovery-deleting';
  expectOk(
    await store.saveRecord({
      wikiId: deletingWiki,
      expectedRevision: 1,
      record: makePublishedRecord(deletingWiki, 1),
    }),
  );
  expectOk(await store.beginDeletion(makeBeginDeletion(deletingWiki)));
  const deletingRecord = await store.load(deletingWiki);
  assert.equal(deletingRecord?.revision, 2);
  expectRefusal(
    await store.saveDiscovery({
      record: { ...discovery, wikiId: deletingWiki, publicationRevision: 2 },
      expectedPublicationRevision: 2,
      requireNoDeletion: true,
    }),
    'validation_error',
    { field: 'attempt' },
  );
  const savedDeleting = expectOk(
    await store.saveDiscovery({
      record: { ...discovery, wikiId: deletingWiki, publicationRevision: 2 },
      expectedPublicationRevision: 2,
      requireNoDeletion: false,
    }),
  );
  assert.equal(savedDeleting.wikiId, deletingWiki);

  const closedWiki = 'wiki-discovery-closed';
  expectOk(
    await store.saveRecord({
      wikiId: closedWiki,
      expectedRevision: 1,
      record: {
        ...makePublishedRecord(closedWiki, 3),
        closure: { state: 'closed', tombstoned: false, publicationRevision: 3 },
      },
    }),
  );
  expectRefusal(
    await store.saveDiscovery({
      record: { ...discovery, wikiId: closedWiki, publicationRevision: 3 },
      expectedPublicationRevision: 3,
      requireNoDeletion: true,
    }),
    'validation_error',
    { field: 'attempt' },
  );
});

pgTest('restore closure directives, markers, close/release idempotency and no-op release', async () => {
  const restoreId = 'restore-1';
  assert.equal(await store.loadRestoreDirective(restoreId), null);
  assert.equal(await store.isRestoreClosed(restoreId, 'wiki-r1'), false);

  const created = expectOk(
    await store.closeWikiForRestore({
      wikiId: 'wiki-r1',
      restoreId,
      closedAt: T0,
    }),
  );
  assert.equal(created.tenantId, 'unassigned');
  assert.equal(created.encryptionLevel, 'public');
  assert.equal(created.state, 'private');
  assert.equal(created.revision, 2);
  assert.deepEqual(created.closure, {
    state: 'closed',
    tombstoned: false,
    reason: 'restore_quarantine',
    publicationRevision: 2,
    closedAt: T0,
  });
  assert.equal(await store.isRestoreClosed(restoreId, 'wiki-r1'), true);
  assert.equal(await store.isRestoreClosed('restore-other', 'wiki-r1'), false);
  const repeated = expectOk(
    await store.closeWikiForRestore({
      wikiId: 'wiki-r1',
      restoreId,
      closedAt: T1,
    }),
  );
  assert.deepEqual(repeated, created);

  const publishedWiki = 'wiki-r2';
  expectOk(
    await store.saveRecord({
      wikiId: publishedWiki,
      expectedRevision: 1,
      record: makePublishedRecord(publishedWiki, 1),
    }),
  );
  const closedPublished = expectOk(
    await store.closeWikiForRestore({
      wikiId: publishedWiki,
      restoreId,
      closedAt: T1,
    }),
  );
  assert.equal(closedPublished.state, 'published');
  assert.equal(closedPublished.revision, 2);
  assert.equal(closedPublished.closure.reason, 'restore_quarantine');
  assert.equal(closedPublished.closure.closedAt, T1);
  assert.equal(await store.isRestoreClosed(restoreId, publishedWiki), true);

  const tombstonedWiki = 'wiki-r3';
  expectOk(
    await store.saveRecord({
      wikiId: tombstonedWiki,
      expectedRevision: 1,
      record: makePublishedRecord(tombstonedWiki, 1),
    }),
  );
  expectOk(await store.beginDeletion(makeBeginDeletion(tombstonedWiki)));
  const tombstonedBefore = await store.load(tombstonedWiki);
  const closedTombstoned = expectOk(
    await store.closeWikiForRestore({
      wikiId: tombstonedWiki,
      restoreId,
      closedAt: T2,
    }),
  );
  assert.deepEqual(closedTombstoned, tombstonedBefore);
  assert.equal(await store.isRestoreClosed(restoreId, tombstonedWiki), true);

  const released = expectOk(
    await store.releaseWikiRestoreClosure({
      wikiId: publishedWiki,
      restoreId,
      updatedAt: T2,
    }),
  );
  assert.equal(released.revision, 3);
  assert.deepEqual(released.closure, {
    state: 'open',
    tombstoned: false,
    publicationRevision: 3,
  });
  assert.equal(released.updatedAt, T2);
  assert.equal(await store.isRestoreClosed(restoreId, publishedWiki), false);
  expectRefusal(
    await store.releaseWikiRestoreClosure({
      wikiId: 'wiki-r-absent',
      restoreId,
      updatedAt: T2,
    }),
    'wiki_not_found',
    { field: 'wikiId', subject: 'wiki-r-absent' },
  );
  const reopenedAgain = expectOk(
    await store.closeWikiForRestore({
      wikiId: publishedWiki,
      restoreId,
      closedAt: T2,
    }),
  );
  assert.equal(reopenedAgain.revision, 4);
  assert.equal(reopenedAgain.closure.state, 'closed');
  assert.equal(reopenedAgain.closure.reason, 'restore_quarantine');
  assert.equal(await store.isRestoreClosed(restoreId, publishedWiki), true);

  // Stale marker after an external reopen: close re-closes instead of trusting the marker.
  const staleWiki = 'wiki-r-stale';
  expectOk(
    await store.saveRecord({
      wikiId: staleWiki,
      expectedRevision: 1,
      record: makePublishedRecord(staleWiki, 1),
    }),
  );
  expectOk(
    await store.closeWikiForRestore({ wikiId: staleWiki, restoreId, closedAt: T0 }),
  );
  const reopened = await store.load(staleWiki);
  assert.equal(reopened?.revision, 2);
  expectOk(
    await store.saveRecord({
      wikiId: staleWiki,
      expectedRevision: 2,
      record: {
        ...makePublishedRecord(staleWiki, 3),
        updatedAt: T1,
      },
    }),
  );
  assert.equal(await store.isRestoreClosed(restoreId, staleWiki), true);
  const reclosed = expectOk(
    await store.closeWikiForRestore({
      wikiId: staleWiki,
      restoreId,
      closedAt: T2,
    }),
  );
  assert.equal(reclosed.revision, 4);
  assert.equal(reclosed.closure.state, 'closed');
  assert.equal(reclosed.closure.reason, 'restore_quarantine');

  const privateWiki = 'wiki-r4';
  const closedPrivate = expectOk(
    await store.closeWikiForRestore({ wikiId: privateWiki, restoreId, closedAt: T0 }),
  );
  const noopRelease = expectOk(
    await store.releaseWikiRestoreClosure({
      wikiId: privateWiki,
      restoreId,
      updatedAt: T2,
    }),
  );
  assert.deepEqual(noopRelease, closedPrivate);
  assert.equal(noopRelease.closure.state, 'closed');
  assert.equal(await store.isRestoreClosed(restoreId, privateWiki), true);

  const directive: RestoreGateClosureDirective = {
    directiveId: 'directive-1',
    restoreId,
    affectedWikiIds: ['wiki-r1', 'wiki-r2'],
    closedWikiIds: ['wiki-r1'],
    pendingWikiIds: ['wiki-r2'],
    complete: false,
    persistedAt: T0,
  };
  assert.deepEqual(expectOk(await store.saveRestoreClosureDirective(directive)), directive);
  assert.deepEqual(await store.loadRestoreDirective(restoreId), directive);
  const completed: RestoreGateClosureDirective = {
    ...directive,
    closedWikiIds: ['wiki-r1', 'wiki-r2'],
    pendingWikiIds: [],
    complete: true,
    persistedAt: T1,
  };
  expectOk(await store.saveRestoreClosureDirective(completed));
  const second = new PostgresPublicationStore({ pool: pool as Pool, schema });
  assert.deepEqual(await second.loadRestoreDirective(restoreId), completed);
});

pgTest('production-style service flow persists publication, feed, notifications, discovery and deletion', async () => {
  const clock = new TestClock(T0);
  const ids = new TestIds();
  const faults = new FixtureFaults();
  const timeout = new FixtureTimeout();
  const rateLimiter = new FixtureRateLimiter();
  const identity = new FixtureIdentity();
  const keyCustody = new FixtureKeyCustody();
  const catalog = new FixtureCatalog();
  const gnosis = new FixtureGnosis();
  const backup = new FixtureBackup();
  const solomon = new InMemorySolomonClient();
  const composition = createPublicationComposition({
    identity: identity as never,
    keyCustody: keyCustody as never,
    catalog: catalog as never,
    gnosisExport: gnosis as never,
    backup: backup as never,
    store,
    solomonClient: solomon,
    clock,
    ids,
    rateLimiter,
    faults,
    timeout,
  });
  const ctx = makeContext();
  const wikiId = 'wiki-flow';
  const authority = makeAuthority({ wikiId });

  const requested = expectOk(
    await composition.publication.transitionPublication({
      ctx,
      authority,
      wikiId,
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId = requested.pendingTransition?.transitionId ?? '';
  assert.ok(transitionId);
  expectOk(
    await composition.publication.transitionPublication({
      ctx,
      authority,
      wikiId,
      to: 'published',
      step: 'confirm',
      transitionId,
    }),
  );
  clock.advanceSeconds(composition.limits.publicationConfirmDelaySeconds());
  const published = expectOk(
    await composition.publication.transitionPublication({
      ctx,
      authority,
      wikiId,
      to: 'published',
      step: 'complete',
      transitionId,
    }),
  );
  assert.equal(published.state, 'published');
  assert.equal(catalog.projectCount, 1);
  const storedPublished = await store.load(wikiId);
  assert.equal(storedPublished?.state, 'published');
  assert.equal(storedPublished?.publicProjection.state, 'projected');

  gnosis.scriptBatch(
    wikiId,
    makeBatch(wikiId, [{ cursor: 'flow-cur-1', kind: 'document.changed' }], 'flow-cur-1'),
  );
  const pulled = expectOk(
    await composition.publication.pullPublishedChanges({ ctx, authority, wikiId }),
  );
  assert.equal(pulled.events.length, 1);
  assert.equal(pulled.events[0]?.cursor, 'flow-cur-1');
  const feed = await store.loadFeed(wikiId);
  assert.equal(feed.headCursor, 'flow-cur-1');
  assert.equal(feed.events.length, 1);

  clock.advanceSeconds(
    composition.limits.notificationBatchDelaySeconds() + 1,
  );
  const notifications = expectOk(
    await composition.publication.pullNotificationBatches({
      ctx,
      authority,
      wikiId,
      limit: 10,
    }),
  );
  assert.equal(notifications.batches.length, 1);
  assert.ok(notifications.batches[0]?.deliveredAt);
  const storedNotifications = await store.loadNotificationBatches(wikiId);
  assert.equal(storedNotifications.length, 1);
  assert.ok(storedNotifications[0]?.deliveredAt);

  const advertised = expectOk(
    await composition.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId,
      advertiseVectors: true,
    }),
  );
  assert.equal(advertised.state, 'advertised');
  assert.equal((await store.loadDiscovery(wikiId))?.state, 'advertised');

  const deletion = expectOk(
    await composition.publication.requestWikiDeletion({
      ctx,
      authority,
      wikiId,
    }),
  );
  assert.equal(deletion.retentionWindowDays, 30);
  assert.equal(deletion.earliestFinalizeAt, '2026-07-02T00:05:01.000Z');
  const deletedRecord = await store.load(wikiId);
  assert.equal(deletedRecord?.closure.tombstoned, true);
  assert.equal(deletedRecord?.deletion?.sweepId, deletion.sweepId);
  const swept = expectOk(
    await composition.publication.runDeletionSweep({ ctx, authority, wikiId }),
  );
  assert.equal(swept.tombstonePropagation, 'pending');
  assert.equal(
    swept.steps.find((step) => step.step === 'discovery_withdrawal')?.status,
    'done',
  );
  assert.equal(
    swept.steps.find((step) => step.step === 'backup_generations')?.status,
    'pending',
  );
  assert.equal(catalog.deleteCount, 1);
  assert.equal(identity.count('requestTenantDeletion'), 1);
  assert.equal(backup.count(), 0);

  const restoreWiki = 'wiki-flow-restore';
  const restoreAuthority = makeAuthority({ wikiId: restoreWiki });
  const request2 = expectOk(
    await composition.publication.transitionPublication({
      ctx,
      authority: restoreAuthority,
      wikiId: restoreWiki,
      to: 'published',
      step: 'request',
    }),
  );
  const transition2 = request2.pendingTransition?.transitionId ?? '';
  expectOk(
    await composition.publication.transitionPublication({
      ctx,
      authority: restoreAuthority,
      wikiId: restoreWiki,
      to: 'published',
      step: 'confirm',
      transitionId: transition2,
    }),
  );
  clock.advanceSeconds(composition.limits.publicationConfirmDelaySeconds());
  expectOk(
    await composition.publication.transitionPublication({
      ctx,
      authority: restoreAuthority,
      wikiId: restoreWiki,
      to: 'published',
      step: 'complete',
      transitionId: transition2,
    }),
  );
  const restoreId = 'restore-flow';
  const restoreAuth = makeRestoreAuthorization({
    restoreId,
    affectedWikiIds: [restoreWiki],
  });
  const closed = expectOk(
    await composition.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: restoreAuth,
      restoreId,
      affectedWikiIds: [restoreWiki],
    }),
  );
  assert.equal(closed.complete, true);
  assert.equal((await store.load(restoreWiki))?.closure.reason, 'restore_quarantine');
  const released = expectOk(
    await composition.publication.releaseRestorePublicGate({
      ctx,
      authority: restoreAuthority,
      restoreId,
      wikiId: restoreWiki,
    }),
  );
  assert.equal(released.released, true);
  assert.equal(released.closureState, 'open');
});

pgTest('concurrent saves and outbox appends serialize with one winner and no corruption', async () => {
  assert.ok(pool);
  const second = new PostgresPublicationStore({ pool, schema });
  await second.initialize();

  const wikiId = 'wiki-race-record';
  const base = makePublishedRecord(wikiId, 1);
  expectOk(await store.saveRecord({ wikiId, expectedRevision: 1, record: base }));
  const recordA: PublicationRecord = {
    ...base,
    revision: 2,
    tenantId: 'tenant-A',
    updatedAt: T1,
  };
  const recordB: PublicationRecord = {
    ...base,
    revision: 2,
    tenantId: 'tenant-B',
    updatedAt: T2,
  };
  const outcomes = await Promise.all([
    store.saveRecord({ wikiId, expectedRevision: 1, record: recordA }),
    second.saveRecord({ wikiId, expectedRevision: 1, record: recordB }),
  ]);
  const successes = outcomes.filter((outcome) => outcome.ok);
  const refusals = outcomes.filter((outcome) => !outcome.ok);
  assert.equal(successes.length, 1);
  assert.equal(refusals.length, 1);
  if (!refusals[0]?.ok) {
    assert.equal(refusals[0]?.refusal, 'validation_error');
    assert.equal(refusals[0]?.field, 'attempt');
  }
  const winner = successes[0]?.ok ? successes[0].value : undefined;
  assert.ok(winner);
  const loaded = await store.load(wikiId);
  assert.deepEqual(loaded, winner);
  assert.equal(loaded?.revision, 2);
  assert.ok(loaded?.tenantId === 'tenant-A' || loaded?.tenantId === 'tenant-B');

  const feedWiki = 'wiki-race-feed';
  const inputA: AppendOutboxInput = {
    wikiId: feedWiki,
    expectedHead: null,
    batch: makeBatch(feedWiki, [{ cursor: 'race-a', kind: 'document.changed' }], 'race-a'),
    now: T0,
    rowsMax: 10,
    bytesMax: 100000,
    releaseDelaySeconds: 0,
  };
  const inputB: AppendOutboxInput = {
    wikiId: feedWiki,
    expectedHead: null,
    batch: makeBatch(feedWiki, [{ cursor: 'race-b', kind: 'fact.changed' }], 'race-b'),
    now: T0,
    rowsMax: 10,
    bytesMax: 100000,
    releaseDelaySeconds: 0,
  };
  const appendOutcomes = await Promise.all([
    store.appendOutbox(inputA),
    second.appendOutbox(inputB),
  ]);
  const appendSuccesses = appendOutcomes.filter((outcome) => outcome.ok);
  const appendRefusals = appendOutcomes.filter((outcome) => !outcome.ok);
  assert.equal(appendSuccesses.length, 1);
  assert.equal(appendRefusals.length, 1);
  if (!appendRefusals[0]?.ok) {
    assert.equal(appendRefusals[0]?.refusal, 'validation_error');
    assert.equal(appendRefusals[0]?.field, 'attempt');
  }
  const winnerCursor = appendSuccesses[0]?.ok
    ? appendSuccesses[0].value.headCursor
    : undefined;
  assert.ok(winnerCursor === 'race-a' || winnerCursor === 'race-b');
  const raceFeed = await store.loadFeed(feedWiki);
  assert.equal(raceFeed.headCursor, winnerCursor);
  assert.equal(raceFeed.sequence, 1);
  assert.equal(raceFeed.events.length, 1);
  assert.equal(raceFeed.events[0]?.cursor, winnerCursor);
  assert.equal(
    raceFeed.cursorBindings.some(
      (binding) => binding.cursor === (winnerCursor === 'race-a' ? 'race-b' : 'race-a'),
    ),
    false,
  );
});

pgTest('parameterized SQL handles awkward ids without injection', async () => {
  assert.ok(pool);
  const awkwardWiki = `wiki-'; DROP TABLE ${tablePrefix}_records; --"\\é`;
  const awkwardCursor = `cur-'; SELECT pg_sleep(10); --"\\é`;
  const awkwardBatch = `batch-'; DROP TABLE ${tablePrefix}_notifications; --`;
  const awkwardRestore = `restore-'; DELETE FROM ${tablePrefix}_records; --`;

  const record = defaultPublicationRecord({
    wikiId: awkwardWiki,
    tenantId: 'tenant-1',
    encryptionLevel: 'public',
    now: T0,
  });
  expectOk(
    await store.saveRecord({ wikiId: awkwardWiki, expectedRevision: 1, record }),
  );
  assert.deepEqual(await store.load(awkwardWiki), record);

  const appended = expectOk(
    await store.appendOutbox({
      wikiId: awkwardWiki,
      expectedHead: null,
      batch: makeBatch(
        awkwardWiki,
        [
          { cursor: awkwardCursor, kind: 'document.changed' },
          { cursor: 'cur-second', kind: 'fact.changed' },
        ],
        'cur-second',
      ),
      now: T0,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  assert.equal(appended.sequence, 2);
  const afterAwkward = expectOk(
    await store.listEventsAfter({
      wikiId: awkwardWiki,
      since: awkwardCursor as never,
      limit: 10,
    }),
  );
  assert.equal(afterAwkward.events.length, 1);
  assert.equal(afterAwkward.events[0]?.cursor, 'cur-second');

  const notification = makeNotification(awkwardWiki, awkwardBatch, T0);
  expectOk(await store.saveNotificationBatch(notification));
  const delivered = expectOk(
    await store.markNotificationDelivered({
      wikiId: awkwardWiki,
      batchId: awkwardBatch,
      deliveredAt: T1,
    }),
  );
  assert.equal(delivered.deliveredAt, T1);
  assert.equal((await store.loadNotificationBatches(awkwardWiki))[0]?.batchId, awkwardBatch);

  expectOk(
    await store.closeWikiForRestore({
      wikiId: awkwardWiki,
      restoreId: awkwardRestore,
      closedAt: T1,
    }),
  );
  assert.equal(await store.isRestoreClosed(awkwardRestore, awkwardWiki), true);
  const directive: RestoreGateClosureDirective = {
    directiveId: `dir-'; --`,
    restoreId: awkwardRestore,
    affectedWikiIds: [awkwardWiki],
    closedWikiIds: [awkwardWiki],
    pendingWikiIds: [],
    complete: true,
    persistedAt: T1,
  };
  expectOk(await store.saveRestoreClosureDirective(directive));
  assert.deepEqual(await store.loadRestoreDirective(awkwardRestore), directive);

  const publicationAfter = await store.load(awkwardWiki);
  const discovery: DiscoveryAdvertisementRecord = {
    wikiId: awkwardWiki,
    tenantId: 'tenant-1',
    state: 'advertised',
    advertiseVectors: false,
    publicationRevision: publicationAfter?.revision ?? 0,
    advertisedAt: T1,
  };
  expectOk(
    await store.saveDiscovery({
      record: discovery,
      expectedPublicationRevision: publicationAfter?.revision ?? 0,
      requireNoDeletion: false,
    }),
  );
  assert.deepEqual(await store.loadDiscovery(awkwardWiki), discovery);

  const tables = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename LIKE $2 ORDER BY tablename`,
    [schema, `${tablePrefix}_%`],
  );
  assert.equal(tables.rows.length, 6);
  const recordCount = await pool.query(
    `SELECT count(*)::int AS count FROM ${tableName('_records')} WHERE wiki_id = $1`,
    [awkwardWiki],
  );
  assert.equal(recordCount.rows[0]?.count, 1);
});

pgTest('fail-closed database/fault errors return canonical store refusals', async () => {
  assert.ok(pool);
  const failingPool = {
    connect: async () => {
      throw new Error(
        'RAW-PG-CONNECT-SECRET postgres://user:secret@127.0.0.1/db table publication_records',
      );
    },
    query: async () => {
      throw new Error(
        'RAW-PG-QUERY-SECRET postgres://user:secret@127.0.0.1/db table publication_records',
      );
    },
  } as unknown as PgPool;
  const broken = new PostgresPublicationStore({
    pool: failingPool,
    schema: 'public',
  });
  const record = defaultPublicationRecord({
    wikiId: 'wiki-broken',
    tenantId: 'tenant-1',
    encryptionLevel: 'public',
    now: T0,
  });
  expectRefusal(
    await broken.saveRecord({ wikiId: 'wiki-broken', expectedRevision: 1, record }),
    'internal_error',
    { field: 'store' },
  );
  expectRefusal(
    await broken.markNotificationDeliveries({
      wikiId: 'wiki-broken',
      batchIds: ['batch-x'],
      deliveredAt: T0,
    }),
    'internal_error',
    { field: 'store' },
  );
  assert.deepEqual(
    expectOk(
      await broken.markNotificationDeliveries({
        wikiId: 'wiki-broken',
        batchIds: [],
        deliveredAt: T0,
      }),
    ),
    [],
  );
  const assertSanitizedRejection = async (
    call: () => Promise<unknown>,
    expectedMessage: string,
  ): Promise<void> => {
    await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, expectedMessage);
      assert.equal(error.message.includes('RAW-PG'), false);
      assert.equal(error.message.includes('postgres://'), false);
      assert.equal(error.message.includes('publication_records'), false);
      return true;
    });
  };
  await assertSanitizedRejection(
    () => broken.load('wiki-broken'),
    'publication store load unavailable',
  );
  await assertSanitizedRejection(
    () => broken.loadFeed('wiki-broken'),
    'publication store unavailable',
  );
  await assertSanitizedRejection(
    () => broken.loadNotificationBatches('wiki-broken'),
    'publication store unavailable',
  );
  await assertSanitizedRejection(
    () => broken.loadDiscovery('wiki-broken'),
    'publication store unavailable',
  );
  await assertSanitizedRejection(
    () => broken.loadRestoreDirective('restore-broken'),
    'publication store unavailable',
  );
  await assertSanitizedRejection(
    () => broken.isRestoreClosed('restore-broken', 'wiki-broken'),
    'publication store unavailable',
  );
  expectRefusal(
    await broken.listEventsAfter({ wikiId: 'wiki-broken', limit: 10 }),
    'internal_error',
    { field: 'store' },
  );

  store.setFaultHook('saveRecord', () => ({
    fail: true,
    refusal: 'internal_error',
  }));
  expectRefusal(
    await store.saveRecord({ wikiId: 'wiki-hook', expectedRevision: 1, record }),
    'internal_error',
    { field: 'store' },
  );
  assert.equal(await store.load('wiki-hook'), null);
  store.clearFaultHooks('saveRecord');

  store.setFaultHook('saveRecord', () => ({
    fail: true,
    refusal: 'validation_error',
    field: 'attempt',
  }));
  expectRefusal(
    await store.saveRecord({ wikiId: 'wiki-hook', expectedRevision: 1, record }),
    'validation_error',
    { field: 'attempt' },
  );
  store.clearFaultHooks();

  store.setFaultHook('load', () => ({ fail: true }));
  await assert.rejects(() => store.load('wiki-hook'), /load unavailable/);
  store.clearFaultHooks();

  store.setFaultHook('appendOutbox', () => ({
    fail: true,
    refusal: 'internal_error',
  }));
  expectRefusal(
    await store.appendOutbox({
      wikiId: 'wiki-hook-feed',
      expectedHead: null,
      batch: makeBatch('wiki-hook-feed', [{ cursor: 'h1', kind: 'document.changed' }], 'h1'),
      now: T0,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
    'internal_error',
    { field: 'store' },
  );
  store.clearFaultHooks();
  assert.deepEqual(await store.loadFeed('wiki-hook-feed'), {
    headCursor: null,
    sequence: 0,
    events: [],
    cursorBindings: [],
  });
});

pgTest('PGPUB-F01 Postgres binding state stays bounded across head-only nextCursor churn', async () => {
  const wikiId = 'wiki-pg-binding-bound';
  expectOk(
    await store.appendOutbox({
      wikiId,
      expectedHead: null,
      batch: makeBatch(
        wikiId,
        [
          { cursor: 'event-1', kind: 'document.changed' },
          { cursor: 'event-2', kind: 'fact.changed' },
        ],
        'head-0',
      ),
      now: T0,
      rowsMax: 2,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  let head = 'head-0';
  for (let index = 1; index <= 250; index += 1) {
    const nextHead = `head-${index}`;
    const result = expectOk(
      await store.appendOutbox({
        wikiId,
        expectedHead: head as never,
        batch: makeBatch(
          wikiId,
          [{ cursor: head, kind: 'document.changed' }],
          nextHead,
        ),
        now: T0,
        rowsMax: 2,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      }),
    );
    assert.equal(result.changed, true);
    assert.equal(result.headCursor, nextHead);
    head = nextHead;
  }
  const feed = await store.loadFeed(wikiId);
  const retained = feed.cursorBindings.filter((binding) => binding.retained);
  const pruned = feed.cursorBindings.filter((binding) => !binding.retained);
  const eventCursors = new Set(feed.events.map((event) => event.cursor));
  const retainedHeadBindings = retained.filter(
    (binding) => !eventCursors.has(binding.cursor),
  );
  assert.equal(retainedHeadBindings.length, 2, 'current + previous head retained');
  assert.equal(retained.length, feed.events.length + 2);
  assert.ok(pruned.length <= 64, `pruned bindings capped at 64, got ${pruned.length}`);
  assert.ok(
    feed.cursorBindings.length <= feed.events.length + 2 + 64,
    `total bindings bounded, got ${feed.cursorBindings.length}`,
  );
  const headBinding = feed.cursorBindings.find((binding) => binding.cursor === head);
  assert.equal(headBinding?.retained, true);
  const previousHeadBinding = feed.cursorBindings.find(
    (binding) => binding.cursor === 'head-249',
  );
  assert.equal(previousHeadBinding?.retained, true);
  for (const event of feed.events) {
    const binding = feed.cursorBindings.find(
      (candidate) => candidate.cursor === event.cursor,
    );
    assert.equal(binding?.retained, true);
    const page = expectOk(
      await store.listEventsAfter({
        wikiId,
        since: event.cursor,
        limit: 10,
      }),
    );
    assert.equal(page.events.every((entry) => entry.sequence > event.sequence), true);
  }
  const upToDate = expectOk(
    await store.listEventsAfter({ wikiId, since: head as never, limit: 10 }),
  );
  assert.deepEqual(upToDate, { events: [], hasMore: false });
  // A demoted head within the bounded pruned window is guaranteed present.
  assert.equal(pruned.length, 64);
  const demotedHead = pruned.find(
    (binding) =>
      binding.cursor.startsWith('head-') &&
      binding.cursor !== head &&
      binding.cursor !== 'head-249',
  );
  assert.ok(demotedHead, 'demoted head binding present in pruned cap');
  assert.equal(demotedHead.retained, false);
  expectRefusal(
    await store.listEventsAfter({
      wikiId,
      since: demotedHead.cursor,
      limit: 10,
    }),
    'resync_required',
    { field: 'cursor' },
  );
});

pgTest('PGPUB-R01 previous head remains valid for since across head-only and event batches', async () => {
  const wikiEvent = 'wiki-pg-r01-head-then-event';
  expectOk(
    await store.appendOutbox({
      wikiId: wikiEvent,
      expectedHead: null,
      batch: makeBatch(wikiEvent, [], 'head-0'),
      now: T0,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  const eventAppend = expectOk(
    await store.appendOutbox({
      wikiId: wikiEvent,
      expectedHead: 'head-0' as never,
      since: 'head-0' as never,
      batch: makeBatch(
        wikiEvent,
        [{ cursor: 'event-1', kind: 'document.changed' }],
        'head-1',
      ),
      now: T0,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  assert.deepEqual(
    eventAppend.appendedEvents.map((event) => event.cursor),
    ['event-1'],
  );
  const eventFeed = await store.loadFeed(wikiEvent);
  assert.equal(eventFeed.headCursor, 'head-1');
  assert.equal(
    eventFeed.cursorBindings.find((binding) => binding.cursor === 'head-0')?.retained,
    true,
  );
  const eventPage = expectOk(
    await store.listEventsAfter({
      wikiId: wikiEvent,
      since: 'head-0' as never,
      limit: 10,
    }),
  );
  assert.deepEqual(
    eventPage.events.map((event) => event.cursor),
    ['event-1'],
  );

  const wikiHeadOnly = 'wiki-pg-r01-head-only-watermark';
  expectOk(
    await store.appendOutbox({
      wikiId: wikiHeadOnly,
      expectedHead: null,
      batch: makeBatch(wikiHeadOnly, [], 'head-0'),
      now: T0,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  expectOk(
    await store.appendOutbox({
      wikiId: wikiHeadOnly,
      expectedHead: 'head-0' as never,
      since: 'head-0' as never,
      batch: makeBatch(wikiHeadOnly, [], 'head-1'),
      now: T0,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  expectOk(
    await store.appendOutbox({
      wikiId: wikiHeadOnly,
      expectedHead: 'head-1' as never,
      since: 'head-1' as never,
      batch: makeBatch(wikiHeadOnly, [], 'head-2'),
      now: T0,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  let headOnlyFeed = await store.loadFeed(wikiHeadOnly);
  assert.equal(headOnlyFeed.headCursor, 'head-2');
  assert.equal(
    headOnlyFeed.cursorBindings.filter((binding) => binding.retained).length,
    2,
  );
  assert.equal(
    headOnlyFeed.cursorBindings.find((binding) => binding.cursor === 'head-1')?.retained,
    true,
  );
  assert.equal(
    headOnlyFeed.cursorBindings.find((binding) => binding.cursor === 'head-0')?.retained,
    false,
  );
  expectRefusal(
    await store.listEventsAfter({
      wikiId: wikiHeadOnly,
      since: 'head-0' as never,
      limit: 10,
    }),
    'resync_required',
    { field: 'cursor' },
  );
  expectOk(
    await store.appendOutbox({
      wikiId: wikiHeadOnly,
      expectedHead: 'head-2' as never,
      since: 'head-2' as never,
      batch: makeBatch(wikiHeadOnly, [], 'head-3'),
      now: T0,
      rowsMax: 10,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  headOnlyFeed = await store.loadFeed(wikiHeadOnly);
  assert.equal(
    headOnlyFeed.cursorBindings.filter((binding) => binding.retained).length,
    2,
  );
  assert.equal(
    headOnlyFeed.cursorBindings.find((binding) => binding.cursor === 'head-2')?.retained,
    true,
  );
  assert.equal(
    headOnlyFeed.cursorBindings.find((binding) => binding.cursor === 'head-1')?.retained,
    false,
  );
  expectRefusal(
    await store.listEventsAfter({
      wikiId: wikiHeadOnly,
      since: 'head-1' as never,
      limit: 10,
    }),
    'resync_required',
    { field: 'cursor' },
  );

  const wikiPruned = 'wiki-pg-r01-pruned-safety';
  expectOk(
    await store.appendOutbox({
      wikiId: wikiPruned,
      expectedHead: null,
      batch: makeBatch(wikiPruned, [], 'head-0'),
      now: T0,
      rowsMax: 1,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  expectOk(
    await store.appendOutbox({
      wikiId: wikiPruned,
      expectedHead: 'head-0' as never,
      batch: makeBatch(
        wikiPruned,
        [
          { cursor: 'event-1', kind: 'document.changed' },
          { cursor: 'event-2', kind: 'document.changed' },
        ],
        'head-2',
      ),
      now: T0,
      rowsMax: 1,
      bytesMax: 100000,
      releaseDelaySeconds: 0,
    }),
  );
  const prunedFeed = await store.loadFeed(wikiPruned);
  assert.equal(
    prunedFeed.cursorBindings.find((binding) => binding.cursor === 'head-0')?.retained,
    false,
    'previous head demoted when a later event was pruned',
  );
  expectRefusal(
    await store.listEventsAfter({
      wikiId: wikiPruned,
      since: 'head-0' as never,
      limit: 10,
    }),
    'resync_required',
    { field: 'cursor' },
  );
});

pgTest('PGPUB-R01 pullPublishedChanges empty pull nextCursor remains valid for next since pull', async () => {
  const clock = new TestClock(T0);
  const ids = new TestIds();
  const faults = new FixtureFaults();
  const timeout = new FixtureTimeout();
  const rateLimiter = new FixtureRateLimiter();
  const identity = new FixtureIdentity();
  const keyCustody = new FixtureKeyCustody();
  const catalog = new FixtureCatalog();
  const gnosis = new FixtureGnosis();
  const backup = new FixtureBackup();
  const solomon = new InMemorySolomonClient();
  const composition = createPublicationComposition({
    identity: identity as never,
    keyCustody: keyCustody as never,
    catalog: catalog as never,
    gnosisExport: gnosis as never,
    backup: backup as never,
    store,
    solomonClient: solomon,
    clock,
    ids,
    rateLimiter,
    faults,
    timeout,
  });
  const ctx = makeContext();
  const wikiId = 'wiki-pg-r01-pull';
  const authority = makeAuthority({ wikiId });
  const requested = expectOk(
    await composition.publication.transitionPublication({
      ctx,
      authority,
      wikiId,
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId = requested.pendingTransition?.transitionId ?? '';
  assert.ok(transitionId);
  expectOk(
    await composition.publication.transitionPublication({
      ctx,
      authority,
      wikiId,
      to: 'published',
      step: 'confirm',
      transitionId,
    }),
  );
  clock.advanceSeconds(composition.limits.publicationConfirmDelaySeconds());
  expectOk(
    await composition.publication.transitionPublication({
      ctx,
      authority,
      wikiId,
      to: 'published',
      step: 'complete',
      transitionId,
    }),
  );

  gnosis.scriptBatch(wikiId, makeBatch(wikiId, [], 'head-0'));
  const empty = expectOk(
    await composition.publication.pullPublishedChanges({ ctx, authority, wikiId }),
  );
  assert.equal(empty.events.length, 0);
  assert.equal(empty.nextCursor, 'head-0');
  gnosis.scriptBatch(
    wikiId,
    makeBatch(
      wikiId,
      [{ cursor: 'event-1', kind: 'document.changed' }],
      'head-1',
    ),
  );
  const next = expectOk(
    await composition.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId,
      since: empty.nextCursor as never,
    }),
  );
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0]?.cursor, 'event-1');
  const feed = await store.loadFeed(wikiId);
  assert.equal(feed.headCursor, 'head-1');
  assert.equal(
    feed.cursorBindings.find((binding) => binding.cursor === 'head-0')?.retained,
    true,
  );
});

pgTest('PGPUB-F03 concurrent schema initialization serializes across different and identical prefixes', async () => {
  assert.ok(pool);
  const freshSchema = `pub_conc_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const prefixes = [
    'alt_a',
    'alt_b',
    'alt_c',
    'alt_d',
    'alt_e',
    'alt_f',
    'shared',
    'shared',
  ];
  try {
    const initializers = prefixes.map(
      (prefix) =>
        new PostgresPublicationStore({
          pool: pool as Pool,
          schema: freshSchema,
          tablePrefix: prefix,
        }),
    );
    await Promise.all(initializers.map((initializer) => initializer.initialize()));
    const tables = await pool.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = $1`,
      [freshSchema],
    );
    const names = tables.rows.map((row: { tablename: string }) => row.tablename);
    for (const prefix of new Set(prefixes)) {
      assert.equal(
        names.filter((name) => name.startsWith(`${prefix}_`)).length,
        6,
        `expected six tables for prefix ${prefix}`,
      );
    }
    assert.equal(names.length, new Set(prefixes).size * 6);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(freshSchema)} CASCADE`);
  }
});

pgTest('PGPUB-F05 Postgres release requires matching marker and honors overlapping restores', async () => {
  const wikiId = 'wiki-pg-overlap';
  expectOk(
    await store.saveRecord({
      wikiId,
      expectedRevision: 1,
      record: makePublishedRecord(wikiId, 1),
    }),
  );
  expectOk(
    await store.closeWikiForRestore({
      wikiId,
      restoreId: 'restore-A',
      closedAt: T0,
    }),
  );
  const beforeWrong = {
    record: await store.load(wikiId),
    a: await store.isRestoreClosed('restore-A', wikiId),
    b: await store.isRestoreClosed('restore-B', wikiId),
  };
  expectRefusal(
    await store.releaseWikiRestoreClosure({
      wikiId,
      restoreId: 'restore-B',
      updatedAt: T1,
    }),
    'validation_error',
    { field: 'restoreId' },
  );
  assert.deepEqual(await store.load(wikiId), beforeWrong.record);
  assert.equal(await store.isRestoreClosed('restore-A', wikiId), beforeWrong.a);
  assert.equal(await store.isRestoreClosed('restore-B', wikiId), beforeWrong.b);

  expectOk(
    await store.closeWikiForRestore({
      wikiId,
      restoreId: 'restore-C',
      closedAt: T1,
    }),
  );
  const revisionBefore = (await store.load(wikiId))?.revision;
  const releaseA = expectOk(
    await store.releaseWikiRestoreClosure({
      wikiId,
      restoreId: 'restore-A',
      updatedAt: T2,
    }),
  );
  assert.equal(releaseA.closure.state, 'closed');
  assert.equal(releaseA.closure.reason, 'restore_quarantine');
  assert.equal(releaseA.revision, revisionBefore);
  assert.equal(await store.isRestoreClosed('restore-A', wikiId), false);
  assert.equal(await store.isRestoreClosed('restore-C', wikiId), true);
  const releaseC = expectOk(
    await store.releaseWikiRestoreClosure({
      wikiId,
      restoreId: 'restore-C',
      updatedAt: T3,
    }),
  );
  assert.equal(releaseC.closure.state, 'open');
  assert.equal(releaseC.revision, (revisionBefore ?? 0) + 1);
  assert.equal(await store.isRestoreClosed('restore-C', wikiId), false);
  expectRefusal(
    await store.releaseWikiRestoreClosure({
      wikiId,
      restoreId: 'restore-C',
      updatedAt: T3,
    }),
    'validation_error',
    { field: 'restoreId' },
  );

  const tombWiki = 'wiki-pg-overlap-tomb';
  expectOk(
    await store.saveRecord({
      wikiId: tombWiki,
      expectedRevision: 1,
      record: makePublishedRecord(tombWiki, 1),
    }),
  );
  expectOk(await store.beginDeletion(makeBeginDeletion(tombWiki)));
  const closedTomb = expectOk(
    await store.closeWikiForRestore({
      wikiId: tombWiki,
      restoreId: 'restore-T',
      closedAt: T2,
    }),
  );
  const noopTomb = expectOk(
    await store.releaseWikiRestoreClosure({
      wikiId: tombWiki,
      restoreId: 'restore-T',
      updatedAt: T3,
    }),
  );
  assert.deepEqual(noopTomb, closedTomb);
  assert.equal(await store.isRestoreClosed('restore-T', tombWiki), true);
});

pgTest('PGPUB-F11 transactions use bounded lock_timeout and fail closed instead of hanging', async () => {
  assert.ok(pool);
  const wikiId = 'wiki-pg-lock-timeout';
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await blocker.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))',
      [`zodiac:publication:${schema}:${tablePrefix}:wiki:${wikiId}`],
    );
    const bounded = new PostgresPublicationStore({
      pool: pool as Pool,
      schema,
      tablePrefix,
      lockTimeoutMs: 150,
      statementTimeoutMs: 500,
    });
    await bounded.initialize();
    const record = defaultPublicationRecord({
      wikiId,
      tenantId: 'tenant-1',
      encryptionLevel: 'public',
      now: T0,
    });
    const started = Date.now();
    const outcome = await bounded.saveRecord({
      wikiId,
      expectedRevision: 1,
      record,
    });
    const elapsed = Date.now() - started;
    expectRefusal(outcome, 'internal_error', { field: 'store' });
    assert.ok(elapsed < 10_000, `lock wait must be bounded, took ${elapsed}ms`);
    await blocker.query('ROLLBACK');
  } finally {
    try {
      await blocker.query('ROLLBACK');
    } catch {
      // Transaction already rolled back.
    }
    blocker.release();
  }
  assert.equal(await store.load(wikiId), null);
});

pgTest('PGPUB-F09 Postgres enforces JSON-safe input contract and matches in-memory', async () => {
  assert.ok(pool);
  const memory = new InMemoryPublicationStore();
  const baseWiki = 'wiki-pg-f09-base';
  const base = makePublishedRecord(baseWiki, 1);
  expectOk(
    await store.saveRecord({
      wikiId: baseWiki,
      expectedRevision: 1,
      record: base,
    }),
  );
  expectOk(
    await memory.saveRecord({
      wikiId: baseWiki,
      expectedRevision: 1,
      record: base,
    }),
  );
  const pgBefore = await capturePgState();
  const memBefore = JSON.stringify(memory.exportSnapshot());
  const badWiki = 'wiki-pg-f09-bad';
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  class Instance {
    readonly value = 1;
  }
  let getterCalls = 0;
  const withGetter: Record<string, unknown> = { ...base };
  Object.defineProperty(withGetter, 'bad', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'x';
    },
  });
  let setterCalls = 0;
  const withSetter: Record<string, unknown> = { ...base };
  Object.defineProperty(withSetter, 'bad', {
    enumerable: true,
    set() {
      setterCalls += 1;
    },
  });
  const withNonEnumerable: Record<string, unknown> = { ...base };
  Object.defineProperty(withNonEnumerable, 'hidden', {
    value: 'x',
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const extraArrayProperty = [1];
  Object.defineProperty(extraArrayProperty, 'extra', {
    value: 'x',
    enumerable: true,
    configurable: true,
    writable: true,
  });
  class ArraySubclass extends Array<number> {}
  const arraySubclass = new ArraySubclass(1, 2);
  const protoMutatedArray = [1];
  Object.setPrototypeOf(protoMutatedArray, {});
  const revoked = Proxy.revocable({ ...base }, {});
  revoked.revoke();
  const throwingProxy = new Proxy(
    { ...base },
    {
      ownKeys() {
        throw new Error('RAW-PG-PROXY-SECRET');
      },
      getPrototypeOf() {
        throw new Error('RAW-PG-PROXY-SECRET');
      },
    },
  );
  const variants: Array<{ readonly name: string; readonly record: unknown }> = [
    { name: 'undefined property', record: { ...base, bad: undefined } },
    { name: 'undefined array element', record: { ...base, bad: [1, undefined] } },
    { name: 'sparse array hole', record: { ...base, bad: new Array(1) } },
    { name: 'NaN', record: { ...base, bad: Number.NaN } },
    { name: 'Infinity', record: { ...base, bad: Number.POSITIVE_INFINITY } },
    { name: 'BigInt', record: { ...base, bad: 1n } },
    { name: 'cyclic object', record: { ...base, bad: cyclic } },
    { name: 'function', record: { ...base, bad: () => 1 } },
    { name: 'symbol value', record: { ...base, bad: Symbol('x') } },
    { name: 'symbol key', record: { ...base, [Symbol('k')]: 'x' } },
    { name: 'Date', record: { ...base, bad: new Date(T0) } },
    { name: 'Map', record: { ...base, bad: new Map() } },
    { name: 'Set', record: { ...base, bad: new Set() } },
    { name: 'Buffer', record: { ...base, bad: Buffer.from('x') } },
    { name: 'typed array', record: { ...base, bad: new Uint8Array([1]) } },
    { name: 'class instance', record: { ...base, bad: new Instance() } },
    { name: 'getter', record: withGetter },
    { name: 'setter-only accessor', record: withSetter },
    { name: 'non-enumerable object property', record: withNonEnumerable },
    { name: 'extra array property', record: { ...base, bad: extraArrayProperty } },
    { name: 'array subclass', record: { ...base, bad: arraySubclass } },
    { name: 'proto-mutated array', record: { ...base, bad: protoMutatedArray } },
    { name: 'revoked Proxy', record: revoked.proxy },
    { name: 'throwing Proxy', record: throwingProxy },
    { name: 'NUL string value', record: { ...base, bad: 'x\u0000y' } },
    { name: 'NUL string key', record: { ...base, ['bad\u0000key']: 'x' } },
  ];

  for (const variant of variants) {
    const input = {
      wikiId: badWiki,
      expectedRevision: 1,
      record: variant.record as never,
    };
    const pgOutcome = await store.saveRecord(input);
    const memOutcome = await memory.saveRecord(input);
    expectRefusal(pgOutcome, 'validation_error', { field: 'record' });
    assert.deepEqual(pgOutcome, memOutcome, `parity for ${variant.name}`);
  }
  assert.equal(getterCalls, 0, 'accessor getter must not be invoked');
  assert.equal(setterCalls, 0, 'accessor setter must not be invoked');
  assert.equal(await store.load(badWiki), null);
  assert.equal(await memory.load(badWiki), null);
  assert.equal(await capturePgState(), pgBefore);
  assert.equal(JSON.stringify(memory.exportSnapshot()), memBefore);

  for (const raw of [null, [], undefined, 'string', 7] as unknown[]) {
    const pgOutcome = await store.saveRecord(raw as never);
    const memOutcome = await memory.saveRecord(raw as never);
    expectRefusal(pgOutcome, 'validation_error', { field: 'record' });
    assert.deepEqual(pgOutcome, memOutcome);
  }
  assert.equal(await capturePgState(), pgBefore);
  assert.equal(JSON.stringify(memory.exportSnapshot()), memBefore);

  const positiveWiki = 'wiki-pg-f09-positive';
  const shared = { token: 'shared' };
  const nullProtoObject = Object.create(null) as Record<string, unknown>;
  nullProtoObject.value = 2;
  const nullProtoArray = [1, 2];
  Object.setPrototypeOf(nullProtoArray, null);
  const positiveRecord = {
    ...makePublishedRecord(positiveWiki, 1),
    sharedLeft: shared,
    sharedRight: shared,
    nullProtoObject,
    nullProtoArray,
  } as unknown as PublicationRecord;
  const pgPositive = expectOk(
    await store.saveRecord({
      wikiId: positiveWiki,
      expectedRevision: 1,
      record: positiveRecord,
    }),
  );
  const memPositive = expectOk(
    await memory.saveRecord({
      wikiId: positiveWiki,
      expectedRevision: 1,
      record: positiveRecord,
    }),
  );
  assert.deepEqual(pgPositive, memPositive);
  for (const saved of [pgPositive, memPositive]) {
    const raw = saved as unknown as Record<string, unknown>;
    assert.deepEqual(raw.sharedLeft, { token: 'shared' });
    assert.deepEqual(raw.sharedRight, { token: 'shared' });
    assert.notEqual(raw.sharedLeft, raw.sharedRight);
    assert.deepEqual(raw.nullProtoObject, { value: 2 });
    assert.deepEqual(raw.nullProtoArray, [1, 2]);
  }
  assert.deepEqual(await store.load(positiveWiki), pgPositive);
  assert.deepEqual(await memory.load(positiveWiki), memPositive);

  const zeroWiki = 'wiki-pg-f09-zero';
  const zeroRecord = {
    ...makePublishedRecord(zeroWiki, 1),
    signedZero: -0,
    nested: { value: -0, z: 1, a: 2, m: 3 },
  } as unknown as PublicationRecord;
  const pgSaved = expectOk(
    await store.saveRecord({
      wikiId: zeroWiki,
      expectedRevision: 1,
      record: zeroRecord,
    }),
  );
  const memSaved = expectOk(
    await memory.saveRecord({
      wikiId: zeroWiki,
      expectedRevision: 1,
      record: zeroRecord,
    }),
  );
  assert.deepEqual(pgSaved, memSaved);
  for (const saved of [pgSaved, memSaved]) {
    const raw = saved as unknown as Record<string, unknown>;
    assert.equal(Object.is(raw.signedZero, 0), true);
    assert.equal(Object.is(raw.signedZero, -0), false);
    const nested = raw.nested as Record<string, unknown>;
    assert.equal(Object.is(nested.value, 0), true);
    assert.deepEqual(Object.keys(nested), ['value', 'z', 'a', 'm']);
  }
  const pgLoadedZero = await store.load(zeroWiki);
  const memLoadedZero = await memory.load(zeroWiki);
  assert.deepEqual(pgLoadedZero, pgSaved);
  assert.deepEqual(memLoadedZero, memSaved);
  assert.deepEqual(pgLoadedZero, memLoadedZero);
  const pgSavedNested = (
    pgSaved as unknown as Record<string, Record<string, unknown>>
  ).nested as Record<string, unknown> | undefined;
  assert.ok(pgSavedNested);
  pgSavedNested.value = 99;
  assert.equal(
    ((await store.load(zeroWiki)) as unknown as Record<string, Record<string, unknown>>)
      .nested?.value,
    0,
    'Postgres mutation return is isolated from stored state',
  );

  const batch = {
    batchId: 'batch-pg-f09-zero',
    wikiId: zeroWiki,
    events: [],
    createdAt: T0,
    deliverAfter: T1,
    signedZero: -0,
  } as unknown as NotificationBatch;
  const pgBatch = expectOk(await store.saveNotificationBatch(batch));
  const memBatch = expectOk(await memory.saveNotificationBatch(batch));
  assert.deepEqual(pgBatch, memBatch);
  assert.equal(
    Object.is((pgBatch as unknown as Record<string, unknown>).signedZero, 0),
    true,
  );
  assert.deepEqual(await store.loadNotificationBatches(zeroWiki), [pgBatch]);
  assert.deepEqual(await memory.loadNotificationBatches(zeroWiki), [memBatch]);

  const roundTripWiki = 'wiki-pg-f09-roundtrip';
  const normal = makePublishedRecord(roundTripWiki, 1);
  const pgRoundTrip = expectOk(
    await store.saveRecord({
      wikiId: roundTripWiki,
      expectedRevision: 1,
      record: normal,
    }),
  );
  const memRoundTrip = expectOk(
    await memory.saveRecord({
      wikiId: roundTripWiki,
      expectedRevision: 1,
      record: normal,
    }),
  );
  assert.deepEqual(pgRoundTrip, memRoundTrip);
  assert.deepEqual(await store.load(roundTripWiki), pgRoundTrip);
  assert.deepEqual(await memory.load(roundTripWiki), memRoundTrip);
});

pgTest('PGPUB-F09 Postgres mutating methods validate JSON-safe input before transactions like in-memory', async () => {
  assert.ok(pool);
  const memory = new InMemoryPublicationStore();
  const wikiId = 'wiki-pg-f09-matrix';
  const record = makePublishedRecord(wikiId, 1);
  expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  expectOk(
    await memory.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  const pgBefore = await capturePgState();
  const memBefore = JSON.stringify(memory.exportSnapshot());
  const notification: NotificationBatch = {
    batchId: 'batch-pg-f09-matrix',
    wikiId,
    events: [],
    createdAt: T0,
    deliverAfter: T1,
  };
  const discovery: DiscoveryAdvertisementRecord = {
    wikiId,
    tenantId: 'tenant-1',
    state: 'advertised',
    advertiseVectors: false,
    publicationRevision: 1,
    advertisedAt: T0,
  };
  const directive: RestoreGateClosureDirective = {
    directiveId: 'directive-pg-f09-matrix',
    restoreId: 'restore-pg-f09-matrix',
    affectedWikiIds: [wikiId],
    closedWikiIds: [wikiId],
    pendingWikiIds: [],
    complete: true,
    persistedAt: T0,
  };
  const buildCases = (
    target: PublicationStoreAdapter,
  ): Array<{
    readonly name: string;
    readonly field: string;
    readonly call: () => Promise<Outcome<unknown>>;
  }> => [
    {
      name: 'saveRecord',
      field: 'record',
      call: () =>
        target.saveRecord({
          wikiId,
          expectedRevision: 1,
          record,
          bad: undefined,
        } as never),
    },
    {
      name: 'beginDeletion',
      field: 'input',
      call: () => target.beginDeletion({ wikiId, bad: undefined } as never),
    },
    {
      name: 'saveSweepStep',
      field: 'input',
      call: () => target.saveSweepStep({ wikiId, bad: undefined } as never),
    },
    {
      name: 'appendOutbox',
      field: 'batch',
      call: () => target.appendOutbox({ wikiId, bad: undefined } as never),
    },
    {
      name: 'replaceFeedBaseline',
      field: 'batch',
      call: () =>
        target.replaceFeedBaseline({ wikiId, bad: undefined } as never),
    },
    {
      name: 'saveNotificationBatch',
      field: 'batch',
      call: () =>
        target.saveNotificationBatch({
          ...notification,
          bad: undefined,
        } as never),
    },
    {
      name: 'markNotificationDelivered',
      field: 'input',
      call: () =>
        target.markNotificationDelivered({
          wikiId,
          batchId: notification.batchId,
          deliveredAt: T1,
          bad: undefined,
        } as never),
    },
    {
      name: 'markNotificationDeliveries',
      field: 'batch',
      call: () =>
        target.markNotificationDeliveries({
          wikiId,
          batchIds: [notification.batchId],
          deliveredAt: T1,
          bad: undefined,
        } as never),
    },
    {
      name: 'saveDiscovery',
      field: 'record',
      call: () =>
        target.saveDiscovery({
          record: discovery,
          expectedPublicationRevision: 1,
          requireNoDeletion: false,
          bad: undefined,
        } as never),
    },
    {
      name: 'saveRestoreClosureDirective',
      field: 'directive',
      call: () =>
        target.saveRestoreClosureDirective({
          ...directive,
          bad: undefined,
        } as never),
    },
    {
      name: 'closeWikiForRestore',
      field: 'input',
      call: () =>
        target.closeWikiForRestore({
          wikiId,
          restoreId: 'restore-pg-f09-matrix',
          closedAt: T0,
          bad: undefined,
        } as never),
    },
    {
      name: 'releaseWikiRestoreClosure',
      field: 'input',
      call: () =>
        target.releaseWikiRestoreClosure({
          wikiId,
          restoreId: 'restore-pg-f09-matrix',
          updatedAt: T1,
          bad: undefined,
        } as never),
    },
  ];
  const pgCases = buildCases(store);
  const memCases = buildCases(memory);
  for (let index = 0; index < pgCases.length; index += 1) {
    const pgCase = pgCases[index];
    const memCase = memCases[index];
    assert.ok(pgCase && memCase);
    const pgOutcome = await pgCase.call();
    const memOutcome = await memCase.call();
    expectRefusal(pgOutcome, 'validation_error', { field: pgCase.field });
    assert.deepEqual(pgOutcome, memOutcome, `parity for ${pgCase.name}`);
  }
  assert.equal(await capturePgState(), pgBefore);
  assert.equal(JSON.stringify(memory.exportSnapshot()), memBefore);
  assert.equal((await store.loadFeed(wikiId)).events.length, 0);
  assert.deepEqual(await store.loadNotificationBatches(wikiId), []);
  assert.equal(await store.loadDiscovery(wikiId), null);
  assert.equal(await store.loadRestoreDirective('restore-pg-f09-matrix'), null);
  assert.equal(
    await store.isRestoreClosed('restore-pg-f09-matrix', wikiId),
    false,
  );
});

pgTest('PGPUB-F09 Postgres rejects NUL keys/cursors/ids and sanitizes read paths like in-memory', async () => {
  assert.ok(pool);
  const memory = new InMemoryPublicationStore();
  const wikiId = 'wiki-pg-f09-nul';
  const record = makePublishedRecord(wikiId, 1);
  expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  expectOk(
    await memory.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  const pgBefore = await capturePgState();
  const memBefore = JSON.stringify(memory.exportSnapshot());
  const nul = '\u0000';
  const buildNulCases = (
    target: PublicationStoreAdapter,
  ): Array<{
    readonly name: string;
    readonly field: string;
    readonly call: () => Promise<Outcome<unknown>>;
  }> => [
    {
      name: 'saveRecord wikiId NUL',
      field: 'wikiId',
      call: () =>
        target.saveRecord({
          wikiId: `wiki${nul}bad`,
          expectedRevision: 1,
          record: { ...record, wikiId: `wiki${nul}bad` },
        }),
    },
    {
      name: 'beginDeletion wikiId NUL',
      field: 'wikiId',
      call: () =>
        target.beginDeletion({ wikiId: `wiki${nul}bad` } as never),
    },
    {
      name: 'saveSweepStep wikiId NUL',
      field: 'wikiId',
      call: () =>
        target.saveSweepStep({ wikiId: `wiki${nul}bad` } as never),
    },
    {
      name: 'appendOutbox cursor NUL',
      field: 'batch',
      call: () =>
        target.appendOutbox({
          wikiId,
          expectedHead: null,
          batch: makeBatch(
            wikiId,
            [{ cursor: `cur${nul}bad`, kind: 'document.changed' }],
            'head-0',
          ),
          now: T0,
          rowsMax: 10,
          bytesMax: 100000,
          releaseDelaySeconds: 0,
        }),
    },
    {
      name: 'replaceFeedBaseline nextCursor NUL',
      field: 'batch',
      call: () =>
        target.replaceFeedBaseline({
          wikiId,
          expectedHead: null,
          batch: makeBatch(wikiId, [], `head${nul}bad`),
          now: T0,
          rowsMax: 10,
          bytesMax: 100000,
          releaseDelaySeconds: 0,
        }),
    },
    {
      name: 'saveNotificationBatch batchId NUL',
      field: 'batchId',
      call: () =>
        target.saveNotificationBatch({
          batchId: `batch${nul}bad`,
          wikiId,
          events: [],
          createdAt: T0,
          deliverAfter: T1,
        }),
    },
    {
      name: 'markNotificationDelivered batchId NUL',
      field: 'batchId',
      call: () =>
        target.markNotificationDelivered({
          wikiId,
          batchId: `batch${nul}bad`,
          deliveredAt: T1,
        }),
    },
    {
      name: 'markNotificationDeliveries batchId NUL',
      field: 'batchIds',
      call: () =>
        target.markNotificationDeliveries({
          wikiId,
          batchIds: [`batch${nul}bad`],
          deliveredAt: T1,
        }),
    },
    {
      name: 'saveDiscovery wikiId NUL',
      field: 'wikiId',
      call: () =>
        target.saveDiscovery({
          record: {
            wikiId: `wiki${nul}bad`,
            tenantId: 'tenant-1',
            state: 'advertised',
            advertiseVectors: false,
            publicationRevision: 1,
            advertisedAt: T0,
          },
          expectedPublicationRevision: 1,
          requireNoDeletion: false,
        }),
    },
    {
      name: 'saveRestoreClosureDirective restoreId NUL',
      field: 'restoreId',
      call: () =>
        target.saveRestoreClosureDirective({
          directiveId: 'directive-pg-f09-nul',
          restoreId: `restore${nul}bad`,
          affectedWikiIds: [wikiId],
          closedWikiIds: [wikiId],
          pendingWikiIds: [],
          complete: true,
          persistedAt: T0,
        }),
    },
    {
      name: 'closeWikiForRestore restoreId NUL',
      field: 'restoreId',
      call: () =>
        target.closeWikiForRestore({
          wikiId,
          restoreId: `restore${nul}bad`,
          closedAt: T0,
        }),
    },
    {
      name: 'releaseWikiRestoreClosure restoreId NUL',
      field: 'restoreId',
      call: () =>
        target.releaseWikiRestoreClosure({
          wikiId,
          restoreId: `restore${nul}bad`,
          updatedAt: T1,
        }),
    },
  ];
  const pgCases = buildNulCases(store);
  const memCases = buildNulCases(memory);
  for (let index = 0; index < pgCases.length; index += 1) {
    const pgCase = pgCases[index];
    const memCase = memCases[index];
    assert.ok(pgCase && memCase);
    const pgOutcome = await pgCase.call();
    const memOutcome = await memCase.call();
    expectRefusal(pgOutcome, 'validation_error', { field: pgCase.field });
    assert.deepEqual(pgOutcome, memOutcome, `parity for ${pgCase.name}`);
  }
  assert.equal(await capturePgState(), pgBefore);
  assert.equal(JSON.stringify(memory.exportSnapshot()), memBefore);

  let getterCalls = 0;
  const hostileListInput: Record<string, unknown> = {};
  Object.defineProperty(hostileListInput, 'wikiId', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return wikiId;
    },
  });
  hostileListInput.limit = 10;
  const listCalls = (
    target: PublicationStoreAdapter,
  ): Array<{ readonly field: string; readonly call: () => Promise<Outcome<unknown>> }> => [
    {
      field: 'wikiId',
      call: () => target.listEventsAfter({ wikiId: `wiki${nul}bad`, limit: 10 }),
    },
    {
      field: 'since',
      call: () =>
        target.listEventsAfter({
          wikiId,
          since: `cur${nul}bad` as never,
          limit: 10,
        }),
    },
    {
      field: 'input',
      call: () =>
        target.listEventsAfter({
          wikiId,
          since: undefined,
          limit: 10,
        } as never),
    },
    {
      field: 'since',
      call: () =>
        target.listEventsAfter({
          wikiId,
          since: 1n,
          limit: 10,
        } as never),
    },
    {
      field: 'input',
      call: () => target.listEventsAfter(hostileListInput as never),
    },
    {
      field: 'input',
      call: () => target.listEventsAfter(null as never),
    },
  ];
  const pgList = listCalls(store);
  const memList = listCalls(memory);
  for (let index = 0; index < pgList.length; index += 1) {
    const pgCall = pgList[index];
    const memCall = memList[index];
    assert.ok(pgCall && memCall);
    const pgOutcome = await pgCall.call();
    const memOutcome = await memCall.call();
    expectRefusal(pgOutcome, 'validation_error', { field: pgCall.field });
    assert.deepEqual(pgOutcome, memOutcome);
  }
  assert.equal(getterCalls, 0);
  const throwingProxy = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('RAW-PG-LIST-PROXY-SECRET');
      },
    },
  );
  const pgProxyOutcome = await store.listEventsAfter(throwingProxy as never);
  const memProxyOutcome = await memory.listEventsAfter(throwingProxy as never);
  expectRefusal(pgProxyOutcome, 'validation_error', { field: 'input' });
  assert.deepEqual(pgProxyOutcome, memProxyOutcome);
  assert.equal(await capturePgState(), pgBefore);
  assert.equal(JSON.stringify(memory.exportSnapshot()), memBefore);

  const assertSanitizedRead = async (
    call: () => Promise<unknown>,
    expectedMessage: string,
  ): Promise<void> => {
    await assert.rejects(call, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, expectedMessage);
      assert.equal(error.message.includes('\u0000'), false);
      assert.equal(error.message.includes('RAW-'), false);
      return true;
    });
  };
  let keyGetterCalls = 0;
  const hostileKey: Record<string, unknown> = {};
  Object.defineProperty(hostileKey, 'toString', {
    enumerable: true,
    get() {
      keyGetterCalls += 1;
      return () => 'x';
    },
  });
  const badKeys: unknown[] = [
    `wiki${nul}bad`,
    123,
    undefined,
    null,
    Symbol('bad-key'),
    hostileKey,
    { value: 'RAW-KEY-OBJECT' },
  ];
  for (const badKey of badKeys) {
    for (const target of [store, memory] as const) {
      await assertSanitizedRead(
        () => target.load(badKey as never),
        'publication store load unavailable',
      );
      await assertSanitizedRead(
        () => target.loadFeed(badKey as never),
        'publication store unavailable',
      );
      await assertSanitizedRead(
        () => target.loadNotificationBatches(badKey as never),
        'publication store unavailable',
      );
      await assertSanitizedRead(
        () => target.loadDiscovery(badKey as never),
        'publication store unavailable',
      );
      await assertSanitizedRead(
        () => target.loadRestoreDirective(badKey as never),
        'publication store unavailable',
      );
      await assertSanitizedRead(
        () => target.isRestoreClosed(badKey as never, wikiId),
        'publication store unavailable',
      );
      await assertSanitizedRead(
        () => target.isRestoreClosed('restore-pg-f09-nul', badKey as never),
        'publication store unavailable',
      );
    }
  }
  assert.equal(keyGetterCalls, 0);
});

pgTest('JSF-R04 Postgres validates string non-NUL ids/cursors with matching field tokens and parity like in-memory', async () => {
  assert.ok(pool);
  const memory = new InMemoryPublicationStore();
  const wikiId = 'wiki-pg-jsf-r04';
  const record = makePublishedRecord(wikiId, 1);
  expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  expectOk(
    await memory.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  const notification: NotificationBatch = {
    batchId: 'batch-pg-jsf-r04',
    wikiId,
    events: [],
    createdAt: T0,
    deliverAfter: T1,
  };
  expectOk(await store.saveNotificationBatch(notification));
  expectOk(await memory.saveNotificationBatch(notification));
  const discovery: DiscoveryAdvertisementRecord = {
    wikiId,
    tenantId: 'tenant-1',
    state: 'advertised',
    advertiseVectors: false,
    publicationRevision: 1,
    advertisedAt: T0,
  };
  const directive: RestoreGateClosureDirective = {
    directiveId: 'directive-pg-jsf-r04',
    restoreId: 'restore-pg-jsf-r04',
    affectedWikiIds: [wikiId],
    closedWikiIds: [wikiId],
    pendingWikiIds: [],
    complete: true,
    persistedAt: T0,
  };
  const pgBefore = await capturePgState();
  const memBefore = JSON.stringify(memory.exportSnapshot());
  const options = {
    wikiId,
    record,
    notification,
    discovery,
    directive,
    now: T0,
    later: T1,
  };
  const pgCases = buildStoreIdValidationCases(store, options);
  const memCases = buildStoreIdValidationCases(memory, options);
  assert.equal(pgCases.length, memCases.length);
  assert.ok(pgCases.length > 100, `expected broad R04 matrix, got ${pgCases.length}`);
  for (let index = 0; index < pgCases.length; index += 1) {
    const pgCase = pgCases[index];
    const memCase = memCases[index];
    assert.ok(pgCase && memCase);
    const pgOutcome = await pgCase.call();
    const memOutcome = await memCase.call();
    expectRefusal(pgOutcome, 'validation_error', { field: pgCase.field });
    assert.deepEqual(pgOutcome, memOutcome, `parity for ${pgCase.name}`);
  }
  assert.equal(await capturePgState(), pgBefore);
  assert.equal(JSON.stringify(memory.exportSnapshot()), memBefore);
  for (const target of [store, memory] as const) {
    await assert.rejects(
      () => target.load(123 as never),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'publication store load unavailable');
        return true;
      },
    );
  }
  assert.deepEqual(await store.load(wikiId), record);
  assert.deepEqual(await memory.load(wikiId), record);
  assert.deepEqual(await store.loadNotificationBatches(wikiId), [notification]);
  assert.deepEqual(await memory.loadNotificationBatches(wikiId), [notification]);
  assert.equal(await capturePgState(), pgBefore);
  assert.equal(JSON.stringify(memory.exportSnapshot()), memBefore);
});
