import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Pool as PgPool } from 'pg';
import { InMemoryPublicationStore } from '../../src/publication/store/in-memory-publication-store.ts';
import {
  PostgresPublicationStore,
  attachOwnedPoolErrorListener,
} from '../../src/publication/store/postgres-publication-store.ts';
import { defaultPublicationRecord } from '../../src/publication/one-way-publication/record.ts';
import type {
  DiscoveryAdvertisementRecord,
  NotificationBatch,
  Outcome,
  PublicationRecord,
  RestoreGateClosureDirective,
} from '../../src/publication/ports/publication-port.ts';
import type { CursorBinding } from '../../src/publication/ports/publication-store-adapter.ts';
import { normalizeFeedBindings } from '../../src/publication/outbox/cursor-bindings.ts';
import {
  validateJsonSafe,
  validateJsonSafeObject,
} from '../../src/publication/store/json-safe.ts';
import { makeBatch } from './fixtures.ts';
import { buildStoreIdValidationCases } from './store-id-cases.ts';
import { expectOk, expectRefusal } from './helpers.ts';

const T0 = '2026-06-01T00:00:00.000Z';
const T1 = '2026-06-01T00:01:00.000Z';
const T2 = '2026-06-01T00:02:00.000Z';
const T3 = '2026-06-01T00:03:00.000Z';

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

test('JSF-R01/R02 json-safe helper rejects array subclasses/proto mutation and hostile property forms, accepts null-proto and shared references', () => {
  class ArraySubclass extends Array<number> {}
  const arraySubclass = new ArraySubclass(1, 2);
  const protoMutatedArray = [1];
  Object.setPrototypeOf(protoMutatedArray, {});
  const nullProtoArray = [1, 2];
  Object.setPrototypeOf(nullProtoArray, null);
  const extraArrayProperty = [1];
  Object.defineProperty(extraArrayProperty, 'extra', {
    value: 'x',
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const nonEnumerableProperty: Record<string, unknown> = { visible: 1 };
  Object.defineProperty(nonEnumerableProperty, 'hidden', {
    value: 2,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  let setterCalls = 0;
  const setterOnly: Record<string, unknown> = {};
  Object.defineProperty(setterOnly, 'bad', {
    enumerable: true,
    configurable: true,
    set() {
      setterCalls += 1;
    },
  });
  const revocable = Proxy.revocable({ value: 1 }, {});
  revocable.revoke();

  const negatives: Array<{
    readonly name: string;
    readonly value: unknown;
    readonly reason: string;
  }> = [
    { name: 'array subclass', value: arraySubclass, reason: 'non_plain_object' },
    {
      name: 'proto-mutated array',
      value: protoMutatedArray,
      reason: 'non_plain_object',
    },
    {
      name: 'setter-only accessor',
      value: setterOnly,
      reason: 'accessor_property',
    },
    {
      name: 'non-enumerable object property',
      value: nonEnumerableProperty,
      reason: 'non_enumerable_property',
    },
    {
      name: 'extra array property',
      value: extraArrayProperty,
      reason: 'extra_array_property',
    },
    {
      name: 'revoked Proxy',
      value: revocable.proxy,
      reason: 'unreadable_input',
    },
  ];
  for (const entry of negatives) {
    const result = validateJsonSafe(entry.value);
    assert.equal(result.ok, false, entry.name);
    if (!result.ok) {
      assert.equal(result.refusal, 'validation_error');
      assert.equal(result.field, 'input');
      assert.equal(result.reason, entry.reason, entry.name);
    }
  }
  assert.equal(setterCalls, 0, 'setter must never be invoked');

  const acceptedArray = validateJsonSafe(nullProtoArray);
  assert.equal(acceptedArray.ok, true);
  if (acceptedArray.ok) assert.deepEqual(acceptedArray.value, [1, 2]);

  const nullProtoObject = Object.create(null) as Record<string, unknown>;
  nullProtoObject.value = 1;
  const acceptedObject = validateJsonSafeObject(nullProtoObject);
  assert.equal(acceptedObject.ok, true);
  if (acceptedObject.ok) assert.deepEqual(acceptedObject.value, { value: 1 });

  const shared = { token: 'shared' };
  const acceptedShared = validateJsonSafeObject({ left: shared, right: shared });
  assert.equal(acceptedShared.ok, true);
  if (acceptedShared.ok) {
    assert.deepEqual(acceptedShared.value, {
      left: { token: 'shared' },
      right: { token: 'shared' },
    });
    const value = acceptedShared.value as Record<string, unknown>;
    assert.notEqual(value.left, value.right);
  }
});

test('JSF-R02 in-memory accepts null-prototype objects/arrays and shared non-cyclic references', async () => {
  const store = new InMemoryPublicationStore();
  const wikiId = 'wiki-jsf-r02-positive';
  const shared = { token: 'shared' };
  const nullProtoObject = Object.create(null) as Record<string, unknown>;
  nullProtoObject.value = 2;
  const nullProtoArray = [1, 2];
  Object.setPrototypeOf(nullProtoArray, null);
  const record = {
    ...makePublishedRecord(wikiId, 1),
    sharedLeft: shared,
    sharedRight: shared,
    nullProtoObject,
    nullProtoArray,
  } as unknown as PublicationRecord;
  const saved = expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  const raw = saved as unknown as Record<string, unknown>;
  assert.deepEqual(raw.sharedLeft, { token: 'shared' });
  assert.deepEqual(raw.sharedRight, { token: 'shared' });
  assert.notEqual(raw.sharedLeft, raw.sharedRight);
  assert.deepEqual(raw.nullProtoObject, { value: 2 });
  assert.deepEqual(raw.nullProtoArray, [1, 2]);
  assert.deepEqual(await store.load(wikiId), saved);
});

test('PGPUB-F01 in-memory binding state stays bounded across head-only nextCursor churn', async () => {
  const store = new InMemoryPublicationStore();
  const wikiId = 'wiki-binding-bound';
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
    assert.equal(result.sequence, 2);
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

test('PGPUB-R01 in-memory previous head remains valid for since across head-only and event batches', async () => {
  const store = new InMemoryPublicationStore();
  const wikiEvent = 'wiki-r01-head-then-event';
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

  const wikiHeadOnly = 'wiki-r01-head-only-watermark';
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

  const wikiPruned = 'wiki-r01-pruned-safety';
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

test('PGPUB-R02 compactFeedBindings bounds large pruned sets with single-pass byte budget', () => {
  const total = 5000;
  const bindings = new Map<string, CursorBinding>();
  for (let index = 0; index < total; index += 1) {
    const cursor = `head-${String(index).padStart(5, '0')}`;
    bindings.set(cursor, {
      wikiId: 'wiki-r02',
      cursor: cursor as never,
      sequence: index,
      retained: true,
    });
  }
  const headCursor = 'head-04999' as never;
  const countBounded = normalizeFeedBindings({
    bindings,
    retainedCursors: new Set(),
    headCursor,
    rowsMax: 10,
    bytesMax: 1_000_000,
  });
  const countPruned = countBounded.filter((binding) => !binding.retained);
  assert.equal(countPruned.length, 64);
  assert.equal(countBounded.length, 65);
  assert.equal(
    countBounded.find((binding) => binding.cursor === headCursor)?.retained,
    true,
  );
  assert.equal(
    countPruned[0]?.sequence,
    total - 2 - (64 - 1),
    'newest pruned bindings kept in sequence order',
  );

  const bytesMax = 50_000;
  const byteBounded = normalizeFeedBindings({
    bindings,
    retainedCursors: new Set(),
    headCursor,
    rowsMax: 5000,
    bytesMax,
  });
  const bytePruned = byteBounded.filter((binding) => !binding.retained);
  assert.equal(byteBounded.length, bytePruned.length + 1);
  assert.ok(bytePruned.length > 0);
  assert.ok(bytePruned.length < total - 1, 'large pruned set capped by bytes');
  assert.ok(
    bytePruned.length <= Math.max(5000 * 2, 64),
    'count cap still enforced',
  );
  assert.ok(
    Buffer.byteLength(JSON.stringify(bytePruned), 'utf8') <= bytesMax,
    'pruned bindings JSON stays within byte cap',
  );
  assert.equal(
    byteBounded.find((binding) => binding.cursor === headCursor)?.retained,
    true,
  );
});

test('PGPUB-F05 in-memory release requires matching marker and honors overlapping restores', async () => {
  const store = new InMemoryPublicationStore();
  const wikiId = 'wiki-overlap';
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
  const beforeWrong = JSON.stringify(store.exportSnapshot());
  expectRefusal(
    await store.releaseWikiRestoreClosure({
      wikiId,
      restoreId: 'restore-B',
      updatedAt: T1,
    }),
    'validation_error',
    { field: 'restoreId' },
  );
  assert.equal(JSON.stringify(store.exportSnapshot()), beforeWrong);
  assert.equal(await store.isRestoreClosed('restore-A', wikiId), true);
  assert.equal(await store.isRestoreClosed('restore-B', wikiId), false);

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

  const privateWiki = 'wiki-private-noop';
  const closedPrivate = expectOk(
    await store.closeWikiForRestore({
      wikiId: privateWiki,
      restoreId: 'restore-P',
      closedAt: T0,
    }),
  );
  const noop = expectOk(
    await store.releaseWikiRestoreClosure({
      wikiId: privateWiki,
      restoreId: 'restore-P',
      updatedAt: T1,
    }),
  );
  assert.deepEqual(noop, closedPrivate);
  assert.equal(await store.isRestoreClosed('restore-P', privateWiki), true);
  expectRefusal(
    await store.releaseWikiRestoreClosure({
      wikiId: privateWiki,
      restoreId: 'restore-other',
      updatedAt: T1,
    }),
    'validation_error',
    { field: 'restoreId' },
  );
});

test('PGPUB-F07 owned pool attaches a silent no-secret error listener', async () => {
  const emitter = new EventEmitter();
  attachOwnedPoolErrorListener(emitter as unknown as PgPool);
  assert.equal(emitter.listenerCount('error'), 1);
  assert.doesNotThrow(() =>
    emitter.emit(
      'error',
      new Error('RAW-PG-IDLE-SECRET postgres://user:secret@127.0.0.1/db'),
    ),
  );
  const owned = new PostgresPublicationStore({
    connectionString: 'postgres://127.0.0.1:1/unused',
    schema: 'public',
  });
  await owned.close();
});

test('PGPUB-F09 in-memory rejects non-JSON-safe record values with canonical validation_error and no mutation', async () => {
  const store = new InMemoryPublicationStore();
  const base = makePublishedRecord('wiki-f09-base', 1);
  expectOk(
    await store.saveRecord({
      wikiId: 'wiki-f09-base',
      expectedRevision: 1,
      record: base,
    }),
  );
  const before = JSON.stringify(store.exportSnapshot());
  const badWiki = 'wiki-f09-bad';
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
        throw new Error('RAW-PROXY-SECRET');
      },
      getPrototypeOf() {
        throw new Error('RAW-PROXY-SECRET');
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
    const outcome = await store.saveRecord({
      wikiId: badWiki,
      expectedRevision: 1,
      record: variant.record as never,
    });
    expectRefusal(outcome, 'validation_error', { field: 'record' });
    assert.equal(
      JSON.stringify(store.exportSnapshot()),
      before,
      `no mutation for ${variant.name}`,
    );
  }
  assert.equal(getterCalls, 0, 'accessor getter must not be invoked');
  assert.equal(setterCalls, 0, 'accessor setter must not be invoked');
  assert.equal(await store.load(badWiki), null);

  for (const raw of [null, [], undefined, 'string', 7] as unknown[]) {
    expectRefusal(await store.saveRecord(raw as never), 'validation_error', {
      field: 'record',
    });
  }
  assert.equal(JSON.stringify(store.exportSnapshot()), before);
});

test('PGPUB-F09 in-memory canonicalizes -0, preserves key order and returns canonical clones', async () => {
  const store = new InMemoryPublicationStore();
  const wikiId = 'wiki-f09-zero';
  const record = {
    ...makePublishedRecord(wikiId, 1),
    signedZero: -0,
    nested: { value: -0, z: 1, a: 2, m: 3 },
  } as unknown as PublicationRecord;
  const saved = expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  const savedRaw = saved as unknown as Record<string, unknown>;
  assert.equal(Object.is(savedRaw.signedZero, 0), true);
  assert.equal(Object.is(savedRaw.signedZero, -0), false);
  const savedNested = savedRaw.nested as Record<string, unknown>;
  assert.equal(Object.is(savedNested.value, 0), true);
  assert.deepEqual(Object.keys(savedNested), ['value', 'z', 'a', 'm']);
  const loaded = await store.load(wikiId);
  assert.deepEqual(loaded, saved);
  assert.equal(
    Object.is((loaded as unknown as Record<string, unknown>).signedZero, -0),
    false,
  );
  savedNested.value = 99;
  assert.equal(
    ((await store.load(wikiId)) as unknown as Record<string, Record<string, unknown>>)
      .nested?.value,
    0,
    'returned payload is a canonical clone isolated from stored state',
  );

  const batch = {
    batchId: 'batch-f09-zero',
    wikiId,
    events: [],
    createdAt: T0,
    deliverAfter: T1,
    signedZero: -0,
  } as unknown as NotificationBatch;
  const savedBatch = expectOk(await store.saveNotificationBatch(batch));
  assert.equal(
    Object.is((savedBatch as unknown as Record<string, unknown>).signedZero, 0),
    true,
  );
  assert.deepEqual(await store.loadNotificationBatches(wikiId), [savedBatch]);

  const roundTripWiki = 'wiki-f09-roundtrip';
  const normal = makePublishedRecord(roundTripWiki, 1);
  const normalSaved = expectOk(
    await store.saveRecord({
      wikiId: roundTripWiki,
      expectedRevision: 1,
      record: normal,
    }),
  );
  assert.deepEqual(await store.load(roundTripWiki), normalSaved);
  assert.deepEqual(normalSaved, normal);
});

test('PGPUB-F09 in-memory mutating methods validate JSON-safe input at entry before any mutation', async () => {
  const store = new InMemoryPublicationStore();
  const wikiId = 'wiki-f09-matrix';
  const record = makePublishedRecord(wikiId, 1);
  expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  const before = JSON.stringify(store.exportSnapshot());
  const notification: NotificationBatch = {
    batchId: 'batch-f09-matrix',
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
    directiveId: 'directive-f09-matrix',
    restoreId: 'restore-f09-matrix',
    affectedWikiIds: [wikiId],
    closedWikiIds: [wikiId],
    pendingWikiIds: [],
    complete: true,
    persistedAt: T0,
  };
  const cases: Array<{
    readonly name: string;
    readonly field: string;
    readonly call: () => Promise<Outcome<unknown>>;
  }> = [
    {
      name: 'saveRecord',
      field: 'record',
      call: () =>
        store.saveRecord({
          wikiId,
          expectedRevision: 1,
          record,
          bad: undefined,
        } as never),
    },
    {
      name: 'beginDeletion',
      field: 'input',
      call: () => store.beginDeletion({ wikiId, bad: undefined } as never),
    },
    {
      name: 'saveSweepStep',
      field: 'input',
      call: () => store.saveSweepStep({ wikiId, bad: undefined } as never),
    },
    {
      name: 'appendOutbox',
      field: 'batch',
      call: () => store.appendOutbox({ wikiId, bad: undefined } as never),
    },
    {
      name: 'replaceFeedBaseline',
      field: 'batch',
      call: () =>
        store.replaceFeedBaseline({ wikiId, bad: undefined } as never),
    },
    {
      name: 'saveNotificationBatch',
      field: 'batch',
      call: () =>
        store.saveNotificationBatch({
          ...notification,
          bad: undefined,
        } as never),
    },
    {
      name: 'markNotificationDelivered',
      field: 'input',
      call: () =>
        store.markNotificationDelivered({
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
        store.markNotificationDeliveries({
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
        store.saveDiscovery({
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
        store.saveRestoreClosureDirective({
          ...directive,
          bad: undefined,
        } as never),
    },
    {
      name: 'closeWikiForRestore',
      field: 'input',
      call: () =>
        store.closeWikiForRestore({
          wikiId,
          restoreId: 'restore-f09-matrix',
          closedAt: T0,
          bad: undefined,
        } as never),
    },
    {
      name: 'releaseWikiRestoreClosure',
      field: 'input',
      call: () =>
        store.releaseWikiRestoreClosure({
          wikiId,
          restoreId: 'restore-f09-matrix',
          updatedAt: T1,
          bad: undefined,
        } as never),
    },
  ];
  for (const entry of cases) {
    const outcome = await entry.call();
    expectRefusal(outcome, 'validation_error', { field: entry.field });
    assert.equal(
      JSON.stringify(store.exportSnapshot()),
      before,
      `no mutation for ${entry.name}`,
    );
  }
  assert.equal(await store.loadFeed(wikiId).then((feed) => feed.events.length), 0);
  assert.deepEqual(await store.loadNotificationBatches(wikiId), []);
  assert.equal(await store.loadDiscovery(wikiId), null);
  assert.equal(await store.loadRestoreDirective('restore-f09-matrix'), null);
  assert.equal(await store.isRestoreClosed('restore-f09-matrix', wikiId), false);
});

test('PGPUB-F09 in-memory rejects NUL keys/cursors/ids and sanitizes read paths consistently', async () => {
  const store = new InMemoryPublicationStore();
  const wikiId = 'wiki-f09-nul';
  const record = makePublishedRecord(wikiId, 1);
  expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  const before = JSON.stringify(store.exportSnapshot());
  const nul = '\u0000';
  const nulCases: Array<{
    readonly name: string;
    readonly field: string;
    readonly call: () => Promise<Outcome<unknown>>;
  }> = [
    {
      name: 'saveRecord wikiId NUL',
      field: 'wikiId',
      call: () =>
        store.saveRecord({
          wikiId: `wiki${nul}bad`,
          expectedRevision: 1,
          record: { ...record, wikiId: `wiki${nul}bad` },
        }),
    },
    {
      name: 'beginDeletion wikiId NUL',
      field: 'wikiId',
      call: () =>
        store.beginDeletion({
          wikiId: `wiki${nul}bad`,
        } as never),
    },
    {
      name: 'saveSweepStep wikiId NUL',
      field: 'wikiId',
      call: () =>
        store.saveSweepStep({
          wikiId: `wiki${nul}bad`,
        } as never),
    },
    {
      name: 'appendOutbox cursor NUL',
      field: 'batch',
      call: () =>
        store.appendOutbox({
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
        store.replaceFeedBaseline({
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
        store.saveNotificationBatch({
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
        store.markNotificationDelivered({
          wikiId,
          batchId: `batch${nul}bad`,
          deliveredAt: T1,
        }),
    },
    {
      name: 'markNotificationDeliveries batchId NUL',
      field: 'batchIds',
      call: () =>
        store.markNotificationDeliveries({
          wikiId,
          batchIds: [`batch${nul}bad`],
          deliveredAt: T1,
        }),
    },
    {
      name: 'saveDiscovery wikiId NUL',
      field: 'wikiId',
      call: () =>
        store.saveDiscovery({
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
        store.saveRestoreClosureDirective({
          directiveId: 'directive-f09-nul',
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
        store.closeWikiForRestore({
          wikiId,
          restoreId: `restore${nul}bad`,
          closedAt: T0,
        }),
    },
    {
      name: 'releaseWikiRestoreClosure restoreId NUL',
      field: 'restoreId',
      call: () =>
        store.releaseWikiRestoreClosure({
          wikiId,
          restoreId: `restore${nul}bad`,
          updatedAt: T1,
        }),
    },
  ];
  for (const entry of nulCases) {
    expectRefusal(await entry.call(), 'validation_error', {
      field: entry.field,
    });
    assert.equal(
      JSON.stringify(store.exportSnapshot()),
      before,
      `no mutation for ${entry.name}`,
    );
  }

  let getterCalls = 0;
  const hostileListInput = { ...({} as Record<string, unknown>) };
  Object.defineProperty(hostileListInput, 'wikiId', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return wikiId;
    },
  });
  hostileListInput.limit = 10;
  const listCases: Array<{
    readonly field: string;
    readonly call: () => Promise<Outcome<unknown>>;
  }> = [
    {
      field: 'wikiId',
      call: () => store.listEventsAfter({ wikiId: `wiki${nul}bad`, limit: 10 }),
    },
    {
      field: 'since',
      call: () =>
        store.listEventsAfter({
          wikiId,
          since: `cur${nul}bad` as never,
          limit: 10,
        }),
    },
    {
      field: 'input',
      call: () =>
        store.listEventsAfter({
          wikiId,
          since: undefined,
          limit: 10,
        } as never),
    },
    {
      field: 'since',
      call: () =>
        store.listEventsAfter({
          wikiId,
          since: 1n,
          limit: 10,
        } as never),
    },
    {
      field: 'input',
      call: () => store.listEventsAfter(hostileListInput as never),
    },
    {
      field: 'input',
      call: () => store.listEventsAfter(null as never),
    },
  ];
  for (const entry of listCases) {
    expectRefusal(await entry.call(), 'validation_error', { field: entry.field });
  }
  assert.equal(getterCalls, 0);
  const throwingProxy = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('RAW-LIST-PROXY-SECRET');
      },
    },
  );
  expectRefusal(
    await store.listEventsAfter(throwingProxy as never),
    'validation_error',
    { field: 'input' },
  );
  assert.equal(JSON.stringify(store.exportSnapshot()), before);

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
  const badKeys: unknown[] = [
    `wiki${nul}bad`,
    123,
    undefined,
    null,
    Symbol('bad-key'),
    { value: 'RAW-KEY-OBJECT' },
  ];
  for (const badKey of badKeys) {
    await assertSanitizedRead(
      () => store.load(badKey as never),
      'publication store load unavailable',
    );
    await assertSanitizedRead(
      () => store.loadFeed(badKey as never),
      'publication store unavailable',
    );
    await assertSanitizedRead(
      () => store.loadNotificationBatches(badKey as never),
      'publication store unavailable',
    );
    await assertSanitizedRead(
      () => store.loadDiscovery(badKey as never),
      'publication store unavailable',
    );
    await assertSanitizedRead(
      () => store.loadRestoreDirective(badKey as never),
      'publication store unavailable',
    );
    await assertSanitizedRead(
      () => store.isRestoreClosed(badKey as never, wikiId),
      'publication store unavailable',
    );
    await assertSanitizedRead(
      () => store.isRestoreClosed('restore-f09-nul', badKey as never),
      'publication store unavailable',
    );
  }
});

test('JSF-R04 in-memory mutating methods validate string non-NUL ids/cursors with matching field tokens and no mutation', async () => {
  const store = new InMemoryPublicationStore();
  const wikiId = 'wiki-jsf-r04';
  const record = makePublishedRecord(wikiId, 1);
  expectOk(
    await store.saveRecord({ wikiId, expectedRevision: 1, record }),
  );
  const notification: NotificationBatch = {
    batchId: 'batch-jsf-r04',
    wikiId,
    events: [],
    createdAt: T0,
    deliverAfter: T1,
  };
  expectOk(await store.saveNotificationBatch(notification));
  const discovery: DiscoveryAdvertisementRecord = {
    wikiId,
    tenantId: 'tenant-1',
    state: 'advertised',
    advertiseVectors: false,
    publicationRevision: 1,
    advertisedAt: T0,
  };
  const directive: RestoreGateClosureDirective = {
    directiveId: 'directive-jsf-r04',
    restoreId: 'restore-jsf-r04',
    affectedWikiIds: [wikiId],
    closedWikiIds: [wikiId],
    pendingWikiIds: [],
    complete: true,
    persistedAt: T0,
  };
  const before = JSON.stringify(store.exportSnapshot());
  const cases = buildStoreIdValidationCases(store, {
    wikiId,
    record,
    notification,
    discovery,
    directive,
    now: T0,
    later: T1,
  });
  assert.ok(cases.length > 100, `expected broad R04 matrix, got ${cases.length}`);
  for (const entry of cases) {
    expectRefusal(await entry.call(), 'validation_error', {
      field: entry.field,
    });
    assert.equal(
      JSON.stringify(store.exportSnapshot()),
      before,
      `no mutation for ${entry.name}`,
    );
  }
  await assert.rejects(
    () => store.load(123 as never),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'publication store load unavailable');
      return true;
    },
  );
  assert.deepEqual(await store.load(wikiId), record);
  assert.deepEqual(await store.loadNotificationBatches(wikiId), [notification]);
  assert.equal(JSON.stringify(store.exportSnapshot()), before);
});
