import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertProductionComposition,
  createPublicationComposition,
  PublicationProductionCompositionError,
} from '../../src/publication/composition.ts';
import { InMemoryPublicationStore } from '../../src/publication/store/in-memory-publication-store.ts';
import {
  PostgresPublicationStore,
  isProductionPublicationStore,
} from '../../src/publication/store/postgres-publication-store.ts';
import {
  HttpSolomonClient,
  InMemorySolomonClient,
  createHttpSolomonClient,
  isProductionSolomonClient,
} from '../../src/publication/discovery/solomon-client.ts';
import type { Pool as PgPool } from 'pg';
import { createDefaultLimits } from '../../src/publication/bounds/limits-adapter.ts';
import {
  createPublicationFixture,
  makeAuthority,
  makeBatch,
  makeContext,
  makeRestoreAuthorization,
} from './fixtures.ts';
import {
  captureState,
  expectOk,
  expectRefused,
  publishWiki,
} from './helpers.ts';

test('canonical limits defaults and configurable overrides are enforced', async () => {
  const defaults = createDefaultLimits();
  assert.equal(defaults.apiPageSizeDefault(), 50);
  assert.equal(defaults.apiPageSizeMax(), 100);
  assert.equal(defaults.jsonRequestBodyBytesMax(), 65536);
  assert.equal(defaults.logDetailBytesMax(), 4096);
  assert.equal(defaults.requestTimeoutSeconds(), 30);
  assert.equal(defaults.correlationIdBytesMax(), 128);
  assert.equal(defaults.rateLimitRequestsPerMinute(), 600);
  assert.equal(defaults.retentionWindowDays(), 30);
  assert.equal(defaults.publicationConfirmDelaySeconds(), 86400);
  assert.equal(defaults.changeEventMaxDelaySeconds(), 0);
  assert.equal(defaults.notificationBatchDelaySeconds(), 300);
  assert.equal(defaults.publicationEventLogRowsMax(), 10000);
  assert.equal(defaults.publicationEventLogBytesMax(), 67108864);
  assert.throws(() => createDefaultLimits({ unknown_limit: 1 }));
  assert.throws(() => createDefaultLimits({ retention_window_days: -1 }));

  const f = createPublicationFixture({
    limitOverrides: {
      retention_window_days: 7,
      publication_confirm_delay_seconds: 60,
      notification_batch_delay_seconds: 10,
    },
  });
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-config' });
  const requested = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-config',
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId = requested.pendingTransition?.transitionId ?? '';
  const confirmed = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-config',
      to: 'published',
      step: 'confirm',
      transitionId,
    }),
  );
  assert.equal(confirmed.pendingTransition?.publishAfter, '2026-06-01T00:01:00.000Z');
  f.clock.advanceSeconds(60);
  expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-config',
      to: 'published',
      step: 'complete',
      transitionId,
    }),
  );
  f.gnosis.scriptBatch(
    'wiki-config',
    makeBatch('wiki-config', [{ cursor: 'cur-000001', kind: 'document.changed' }], 'cur-000001'),
  );
  expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-config' }),
  );
  f.clock.advanceSeconds(10);
  const notifications = expectOk(
    await f.publication.pullNotificationBatches({ ctx, authority, wikiId: 'wiki-config' }),
  );
  assert.equal(notifications.batches.length, 1);
  const deletion = expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-config' }),
  );
  assert.equal(deletion.retentionWindowDays, 7);
  assert.equal(deletion.earliestFinalizeAt, '2026-06-08T00:01:10.000Z');
});

test('store adapter fault hooks roll back transactional writes', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-hook' });
  f.setStoreFaultHook('saveRecord', () => ({ fail: true, refusal: 'internal_error' }));
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-hook',
      to: 'published',
      step: 'request',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'internal_error',
      field: 'store',
      level: 'error',
      subject: 'wiki-hook',
    },
  );
  assert.equal(await f.store.load('wiki-hook'), null);
  f.clearStoreFaultHooks('saveRecord');
  const { authority: pubAuth } = await publishWiki(f, 'wiki-hook-feed');
  f.gnosis.scriptBatch(
    'wiki-hook-feed',
    makeBatch('wiki-hook-feed', [{ cursor: 'cur-000001', kind: 'document.changed' }], 'cur-000001'),
  );
  const before = captureState(f);
  f.setStoreFaultHook('appendOutbox', () => ({ fail: true, refusal: 'internal_error' }));
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority: pubAuth,
      wikiId: 'wiki-hook-feed',
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'internal_error',
      field: 'eventLog',
      level: 'error',
      subject: 'wiki-hook-feed',
    },
  );
  assert.equal(captureState(f), before);
  f.clearStoreFaultHooks('appendOutbox');

  const beforeDelete = captureState(f);
  f.setStoreFaultHook('beginDeletion', () => ({ fail: true, refusal: 'internal_error' }));
  await expectRefused(
    f,
    () => f.publication.requestWikiDeletion({
      ctx,
      authority: pubAuth,
      wikiId: 'wiki-hook-feed',
    }),
    {
      operation: 'requestWikiDeletion',
      event: 'publication.deletion_refused',
      refusal: 'internal_error',
      field: 'store',
      level: 'error',
      subject: 'wiki-hook-feed',
    },
  );
  assert.equal(captureState(f), beforeDelete);
});

test('in-memory reference adapter durable snapshot preserves records, closure, feed, notifications, discovery and directives', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-durable');
  expectOk(
    await f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-durable',
      advertiseVectors: true,
    }),
  );
  f.gnosis.scriptBatch(
    'wiki-durable',
    makeBatch('wiki-durable', [{ cursor: 'cur-000001', kind: 'document.changed' }], 'cur-000001'),
  );
  expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-durable' }),
  );
  const restoreAuth = makeRestoreAuthorization({
    restoreId: 'restore-durable',
    affectedWikiIds: ['wiki-durable'],
  });
  expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: restoreAuth,
      restoreId: 'restore-durable',
      affectedWikiIds: ['wiki-durable'],
    }),
  );
  const snapshot = f.exportStoreSnapshot();
  const cloned = new InMemoryPublicationStore(snapshot);
  const f2 = createPublicationFixture({
    store: cloned,
    solomon: new InMemorySolomonClient(),
  });
  const authority2 = makeAuthority({ wikiId: 'wiki-durable' });
  const state = expectOk(
    await f2.publication.getPublicationState({
      ctx,
      authority: authority2,
      wikiId: 'wiki-durable',
    }),
  );
  assert.equal(state.state, 'published');
  assert.equal(state.closure.state, 'closed');
  assert.equal(state.closure.reason, 'restore_quarantine');
  const discovery = expectOk(
    await f2.discovery.getDiscoveryRecord({
      ctx,
      authority: authority2,
      wikiId: 'wiki-durable',
    }),
  );
  assert.equal(discovery.state, 'advertised');
  assert.equal(discovery.advertiseVectors, true);
  const feed = await f2.store.loadFeed('wiki-durable');
  assert.equal(feed.events.length, 1);
  assert.equal(feed.headCursor, 'cur-000001');
  const notifications = await f2.store.loadNotificationBatches('wiki-durable');
  assert.equal(notifications.length, 1);
  const directive = await f2.store.loadRestoreDirective('restore-durable');
  assert.equal(directive?.complete, true);
  assert.equal(directive?.closedWikiIds[0], 'wiki-durable');
  // Tombstone after deletion also persists through snapshot.
  expectOk(
    await f2.publication.requestWikiDeletion({
      ctx,
      authority: authority2,
      wikiId: 'wiki-durable',
    }),
  );
  const tomb = expectOk(
    await f2.publication.getPublicationTombstone({ ctx, wikiId: 'wiki-durable' }),
  );
  assert.equal(tomb.tombstoned, true);
});

test('production composition guard rejects in-memory/spoofed/subclass adapters and accepts sealed instances', () => {
  assert.throws(
    () => createPublicationFixture({ environment: 'production' }),
    PublicationProductionCompositionError,
  );
  const fakePool = {
    connect: async () => {
      throw new Error('not called');
    },
    query: async () => {
      throw new Error('not called');
    },
  } as unknown as PgPool;
  const sealedStore = new PostgresPublicationStore({
    pool: fakePool,
    schema: 'public',
  });
  const sealedSolomon = createHttpSolomonClient({ baseUrl: 'http://127.0.0.1:1' });
  assert.equal(isProductionPublicationStore(sealedStore), true);
  assert.equal(isProductionSolomonClient(sealedSolomon), true);
  assert.doesNotThrow(() =>
    assertProductionComposition({ store: sealedStore, solomonClient: sealedSolomon }),
  );

  const store = new InMemoryPublicationStore();
  const solomon = new InMemorySolomonClient();
  assert.throws(
    () => assertProductionComposition({ store, solomonClient: solomon }),
    /durable non-reference/,
  );
  assert.throws(
    () => assertProductionComposition({ store, solomonClient: sealedSolomon }),
    /durable non-reference/,
  );
  assert.throws(
    () => assertProductionComposition({ store: sealedStore, solomonClient: solomon }),
    /real SolomonClient/,
  );

  // Spoofed plain objects and unknown kinds are rejected.
  assert.equal(isProductionPublicationStore({ kind: 'postgres' }), false);
  assert.equal(isProductionSolomonClient({ kind: 'solomon_http' }), false);
  assert.throws(
    () =>
      assertProductionComposition({
        store: { kind: 'postgres' } as never,
        solomonClient: sealedSolomon,
      }),
    /sealed PostgresPublicationStore/,
  );
  assert.throws(
    () =>
      assertProductionComposition({
        store: { kind: 'unknown_store' } as never,
        solomonClient: sealedSolomon,
      }),
    /sealed PostgresPublicationStore/,
  );
  assert.throws(
    () =>
      assertProductionComposition({
        store: sealedStore,
        solomonClient: { kind: 'solomon_http' } as never,
      }),
    /real SolomonClient/,
  );
  assert.throws(
    () =>
      assertProductionComposition({
        store: sealedStore,
        solomonClient: {
          kind: 'solomon_http',
          advertise: async () => ({ ok: true, value: undefined }),
          withdraw: async () => ({ ok: true, value: undefined }),
        } as never,
      }),
    /real SolomonClient/,
  );

  // Subclasses of real adapters are not sealed for production.
  class PostgresSubclass extends PostgresPublicationStore {}
  class Solomonsubclass extends HttpSolomonClient {}
  const subStore = new PostgresSubclass({ pool: fakePool, schema: 'public' });
  const subSolomon = new Solomonsubclass({ baseUrl: 'http://127.0.0.1:1' });
  assert.equal(isProductionPublicationStore(subStore), false);
  assert.equal(isProductionSolomonClient(subSolomon), false);
  assert.throws(
    () => assertProductionComposition({ store: subStore, solomonClient: sealedSolomon }),
    /sealed PostgresPublicationStore/,
  );
  assert.throws(
    () => assertProductionComposition({ store: sealedStore, solomonClient: subSolomon }),
    /real SolomonClient/,
  );

  const composition = createPublicationComposition({
    identity: {} as never,
    keyCustody: {} as never,
    catalog: {} as never,
    gnosisExport: {} as never,
    backup: {} as never,
    environment: 'reference',
  });
  assert.ok(composition.publication);
  assert.ok(composition.discovery);
});

test('assertProductionComposition rejects malformed/hostile inputs with PublicationProductionCompositionError', () => {
  const fakePool = {
    connect: async () => {
      throw new Error('not called');
    },
    query: async () => {
      throw new Error('not called');
    },
  } as unknown as PgPool;
  const sealedStore = new PostgresPublicationStore({
    pool: fakePool,
    schema: 'public',
  });
  const sealedSolomon = createHttpSolomonClient({ baseUrl: 'http://127.0.0.1:1' });
  const expectCompositionError = (call: () => void): void => {
    assert.throws(call, (error: unknown) => {
      assert.ok(error instanceof PublicationProductionCompositionError);
      assert.equal(error instanceof TypeError, false);
      return true;
    });
  };

  expectCompositionError(() => assertProductionComposition(null as never));
  expectCompositionError(() => assertProductionComposition(undefined as never));
  expectCompositionError(() =>
    assertProductionComposition({ store: null, solomonClient: sealedSolomon } as never),
  );
  expectCompositionError(() =>
    assertProductionComposition({ store: undefined, solomonClient: sealedSolomon } as never),
  );
  expectCompositionError(() =>
    assertProductionComposition({ store: sealedStore, solomonClient: null } as never),
  );
  expectCompositionError(() =>
    assertProductionComposition({ store: sealedStore, solomonClient: undefined } as never),
  );

  const throwingStore = {
    get kind(): string {
      throw new Error('store-kind-boom');
    },
  };
  const throwingSolomon = {
    get kind(): string {
      throw new Error('solomon-kind-boom');
    },
  };
  expectCompositionError(() =>
    assertProductionComposition({
      store: throwingStore as never,
      solomonClient: sealedSolomon,
    }),
  );
  expectCompositionError(() =>
    assertProductionComposition({
      store: sealedStore,
      solomonClient: throwingSolomon as never,
    }),
  );

  const inputProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('input-proxy-boom');
      },
    },
  );
  expectCompositionError(() => assertProductionComposition(inputProxy as never));

  const storeProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('store-proxy-boom');
      },
      getPrototypeOf() {
        throw new Error('store-prototype-boom');
      },
    },
  );
  const solomonProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('solomon-proxy-boom');
      },
      getPrototypeOf() {
        throw new Error('solomon-prototype-boom');
      },
    },
  );
  expectCompositionError(() =>
    assertProductionComposition({
      store: storeProxy as never,
      solomonClient: sealedSolomon,
    }),
  );
  expectCompositionError(() =>
    assertProductionComposition({
      store: sealedStore,
      solomonClient: solomonProxy as never,
    }),
  );
  const wrappedSealedStore = new Proxy(sealedStore, {
    getPrototypeOf() {
      throw new Error('wrapped-store-prototype-boom');
    },
  });
  expectCompositionError(() =>
    assertProductionComposition({
      store: wrappedSealedStore as never,
      solomonClient: sealedSolomon,
    }),
  );
  const wrappedSealedSolomon = new Proxy(sealedSolomon, {
    getPrototypeOf() {
      throw new Error('wrapped-solomon-prototype-boom');
    },
  });
  expectCompositionError(() =>
    assertProductionComposition({
      store: sealedStore,
      solomonClient: wrappedSealedSolomon as never,
    }),
  );
});
