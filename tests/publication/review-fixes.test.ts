import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPublicationFixture,
  makeAuthority,
  makeBatch,
  makeContext,
  makeRestoreAuthorization,
  TestClock,
} from './fixtures.ts';
import {
  assertLogsClean,
  captureState,
  expectOk,
  expectRefused,
  publishWiki,
} from './helpers.ts';
import { SlidingWindowRateLimiter } from '../../src/publication/bounds/rate-limiter.ts';
import { createDefaultLimits } from '../../src/publication/bounds/limits-adapter.ts';
import {
  derivePublicationDeletionGate,
  isPublicationDeletionGate,
  verifyPublicationDeletionGate,
} from '../../src/publication/composition.ts';
import * as publicationIndex from '../../src/publication/index.ts';
import {
  derivePublicationDeletionGate as deriveFromPort,
  isPublicationDeletionGate as isFromPort,
  verifyPublicationDeletionGate as verifyFromPort,
} from '../../src/publication/ports/publication-port.ts';
import type { DeletionSweepStatus, PublicationDeletionGate } from '../../src/publication/ports/publication-port.ts';

test('PublicationDeletionGate runtime provenance rejects forged and cloned gates', () => {
  const status: DeletionSweepStatus = {
    wikiId: 'wiki-gate',
    tenantId: 'tenant-gate',
    sweepId: 'sweep-gate',
    state: 'requested',
    requestedAt: '2026-06-01T00:00:00.000Z',
    retentionWindowDays: 30,
    earliestFinalizeAt: '2026-07-01T00:00:00.000Z',
    gateClosed: true,
    sweepInitialized: true,
    steps: [
      {
        step: 'catalog_delete',
        status: 'pending',
        attempts: 0,
      },
    ],
    catalogPublicRowsWithdrawn: false,
    privateRowsPurged: false,
    discoveryWithdrawn: false,
    tombstonePropagation: 'pending',
    completionBlockedBy: ['retention_window'],
  };
  const gate = derivePublicationDeletionGate(status);
  assert.equal(gate.__brand, 'PublicationDeletionGate');
  assert.equal(gate.publicationState, 'deletion_pending');
  assert.equal(gate.source, 'publication_deletion_sweep');
  assert.equal(Object.isFrozen(gate), true);
  assert.equal(isPublicationDeletionGate(gate), true);
  assert.equal(verifyPublicationDeletionGate(gate), true);
  assert.throws(
    () => {
      (gate as unknown as { wikiId: string }).wikiId = 'wiki-tampered';
    },
    TypeError,
  );
  assert.throws(
    () => {
      (gate as unknown as { tenantId: string }).tenantId = 'tenant-tampered';
    },
    TypeError,
  );
  assert.throws(
    () => {
      Object.defineProperty(gate, 'wikiId', { value: 'wiki-tampered' });
    },
    TypeError,
  );
  assert.equal(gate.wikiId, 'wiki-gate');
  assert.equal(gate.tenantId, 'tenant-gate');
  assert.equal(isPublicationDeletionGate(gate), true);
  assert.equal(verifyPublicationDeletionGate(gate), true);

  const forged: PublicationDeletionGate = {
    __brand: 'PublicationDeletionGate',
    wikiId: 'wiki-gate',
    tenantId: 'tenant-gate',
    publicationState: 'deletion_pending',
    gateClosed: true,
    sweepInitialized: true,
    sweepId: 'sweep-gate',
    source: 'publication_deletion_sweep',
  };
  assert.equal(isPublicationDeletionGate(forged), false);
  assert.equal(verifyPublicationDeletionGate(forged), false);
  const cloned = { ...gate };
  assert.equal(isPublicationDeletionGate(cloned), false);
  assert.equal(verifyPublicationDeletionGate(cloned), false);
  assert.equal(isPublicationDeletionGate(null), false);
  assert.equal(isPublicationDeletionGate(undefined), false);
  assert.equal(isPublicationDeletionGate('PublicationDeletionGate'), false);
  // Provenance is independent of field well-formedness.
  const malformedDerived = derivePublicationDeletionGate({} as never);
  assert.equal(Object.isFrozen(malformedDerived), true);
  assert.equal(isPublicationDeletionGate(malformedDerived), true);
  // Validator exports are available from port/index/composition paths.
  assert.equal(publicationIndex.isPublicationDeletionGate, isPublicationDeletionGate);
  assert.equal(publicationIndex.verifyPublicationDeletionGate, verifyPublicationDeletionGate);
  assert.equal(publicationIndex.derivePublicationDeletionGate, derivePublicationDeletionGate);
  assert.equal(isFromPort, isPublicationDeletionGate);
  assert.equal(verifyFromPort, verifyPublicationDeletionGate);
  assert.equal(deriveFromPort, derivePublicationDeletionGate);
});

test('PUB-REV4-01 rate limiter keys without correlationId and evicts expired buckets', async () => {
  const clock = new TestClock('2026-06-01T00:00:00.000Z');
  const limiter = new SlidingWindowRateLimiter(clock, () => 2);
  const base = { operation: 'gateCitation', wikiId: 'wiki-rate-real', principalId: 'acct-1' };
  expectOk(await limiter.check({ ...base, correlationId: 'corr-1' }));
  expectOk(await limiter.check({ ...base, correlationId: 'corr-2' }));
  const denied = await limiter.check({ ...base, correlationId: 'corr-3' });
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.refusal, 'rate_limited');
    assert.equal(denied.field, 'rateLimit');
  }
  assert.equal(limiter.bucketCount(), 1, 'distinct correlation ids share one stable bucket');
  clock.advanceSeconds(61);
  expectOk(await limiter.check({ ...base, correlationId: 'corr-4' }));

  // Bounded memory: many principals do not remain tracked after the window.
  const memoryClock = new TestClock('2026-06-01T00:00:00.000Z');
  const memoryLimiter = new SlidingWindowRateLimiter(memoryClock, () => 5);
  for (let i = 0; i < 50; i += 1) {
    expectOk(await memoryLimiter.check({
      operation: 'checkPublicAvailability',
      wikiId: 'wiki-mem',
      principalId: `acct-${i}`,
      correlationId: `corr-${i}`,
    }));
  }
  assert.equal(memoryLimiter.bucketCount(), 50);
  memoryClock.advanceSeconds(61);
  expectOk(await memoryLimiter.check({
    operation: 'checkPublicAvailability',
    wikiId: 'wiki-mem',
    principalId: 'acct-fresh',
    correlationId: 'corr-fresh',
  }));
  assert.equal(memoryLimiter.bucketCount(), 1, 'expired buckets are evicted on check');
});

test('PUB-REV4-02 reproject propagates store faults without compensating catalog delete', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-reproj-fault');
  const projectsBefore = f.catalog.projectCount;
  let loads = 0;
  f.setStoreFaultHook('load', ({ wikiId }) => {
    if (wikiId === 'wiki-reproj-fault') {
      loads += 1;
      if (loads === 2) return { fail: true, refusal: 'internal_error' };
    }
    return undefined;
  });
  const loadFault = await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({ ctx, authority, wikiId: 'wiki-reproj-fault' }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'internal_error',
      field: 'store',
      level: 'error',
      subject: 'wiki-reproj-fault',
    },
  );
  assert.equal(loadFault.ok, false);
  assert.equal(f.catalog.projectCount, projectsBefore + 1);
  assert.equal(f.catalog.deleteCount, 0, 'store fault must not trigger compensating catalog delete');
  f.clearStoreFaultHooks('load');

  f.setStoreFaultHook('saveRecord', ({ wikiId }) => {
    if (wikiId === 'wiki-reproj-fault') return { fail: true, refusal: 'internal_error' };
    return undefined;
  });
  const saveFault = await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({ ctx, authority, wikiId: 'wiki-reproj-fault' }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'internal_error',
      field: 'store',
      level: 'error',
      subject: 'wiki-reproj-fault',
    },
  );
  assert.equal(saveFault.ok, false);
  assert.equal(f.catalog.deleteCount, 0, 'save store fault must not trigger catalog delete');
  f.clearStoreFaultHooks('saveRecord');
});

test('PUB-REV4-03 close-release-close revalidates closure and re-closes published wiki', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-restore-replay');
  const authorization = makeRestoreAuthorization({
    restoreId: 'restore-replay',
    affectedWikiIds: ['wiki-restore-replay'],
  });
  const first = expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-replay',
      affectedWikiIds: ['wiki-restore-replay'],
    }),
  );
  assert.equal(first.complete, true);
  const released = expectOk(
    await f.publication.releaseRestorePublicGate({
      ctx,
      authority,
      restoreId: 'restore-replay',
      wikiId: 'wiki-restore-replay',
    }),
  );
  assert.equal(released.released, true);
  assert.equal(released.closureState, 'open');
  expectOk(
    await f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-restore-replay' }),
  );
  f.clock.advanceSeconds(1);
  const reclosed = expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-replay',
      affectedWikiIds: ['wiki-restore-replay'],
    }),
  );
  assert.equal(reclosed.complete, true);
  assert.deepEqual(reclosed.closedWikiIds, ['wiki-restore-replay']);
  assert.deepEqual(reclosed.pendingWikiIds, []);
  assert.notEqual(reclosed.persistedAt, first.persistedAt);
  const record = await f.store.load('wiki-restore-replay');
  assert.equal(record?.closure.state, 'closed');
  assert.equal(record?.closure.reason, 'restore_quarantine');
  await expectRefused(
    f,
    () => f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-restore-replay' }),
    {
      operation: 'checkPublicAvailability',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-restore-replay',
    },
  );
  const beforeIdempotent = captureState(f);
  const again = expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-replay',
      affectedWikiIds: ['wiki-restore-replay'],
    }),
  );
  assert.equal(again.persistedAt, reclosed.persistedAt);
  assert.equal(captureState(f), beforeIdempotent);
});

test('PUB-REV4-04 release verifies restoreId marker and refuses wrong restoreId without mutation', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-restore-id');
  const authorization = makeRestoreAuthorization({
    restoreId: 'restore-A',
    affectedWikiIds: ['wiki-restore-id'],
  });
  expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-A',
      affectedWikiIds: ['wiki-restore-id'],
    }),
  );
  const catalogCallsBefore = f.catalog.count('getCatalogState', 'wiki-restore-id');
  await expectRefused(
    f,
    () => f.publication.releaseRestorePublicGate({
      ctx,
      authority,
      restoreId: 'restore-B',
      wikiId: 'wiki-restore-id',
    }),
    {
      operation: 'releaseRestorePublicGate',
      event: 'publication.gate_refused',
      refusal: 'validation_error',
      field: 'restoreId',
      subject: 'wiki-restore-id',
    },
  );
  assert.equal((await f.store.load('wiki-restore-id'))?.closure.state, 'closed');
  assert.equal(f.catalog.count('getCatalogState', 'wiki-restore-id'), catalogCallsBefore);
  const released = expectOk(
    await f.publication.releaseRestorePublicGate({
      ctx,
      authority,
      restoreId: 'restore-A',
      wikiId: 'wiki-restore-id',
    }),
  );
  assert.equal(released.released, true);
});

test('PUB-REV4-05 release of unassigned restore closure preserves tenant binding and no-op release mutates nothing', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authorization = makeRestoreAuthorization({
    restoreId: 'restore-unassigned',
    affectedWikiIds: ['wiki-unassigned'],
  });
  expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-unassigned',
      affectedWikiIds: ['wiki-unassigned'],
    }),
  );
  const created = await f.store.load('wiki-unassigned');
  assert.equal(created?.tenantId, 'unassigned');
  const before = captureState(f);
  const result = expectOk(
    await f.publication.releaseRestorePublicGate({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-unassigned', tenantId: 'tenant-1' }),
      restoreId: 'restore-unassigned',
      wikiId: 'wiki-unassigned',
    }),
  );
  assert.equal(result.released, false);
  assert.equal(result.closureState, 'closed');
  assert.equal(captureState(f), before, 'released:false must not mutate tenant or closure');
  assert.equal((await f.store.load('wiki-unassigned'))?.tenantId, 'unassigned');

  const pub = await publishWiki(f, 'wiki-tenant-preserve');
  const pubAuth = makeRestoreAuthorization({
    restoreId: 'restore-tenant',
    affectedWikiIds: ['wiki-tenant-preserve'],
  });
  expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: pubAuth,
      restoreId: 'restore-tenant',
      affectedWikiIds: ['wiki-tenant-preserve'],
    }),
  );
  const reopened = expectOk(
    await f.publication.releaseRestorePublicGate({
      ctx,
      authority: pub.authority,
      restoreId: 'restore-tenant',
      wikiId: 'wiki-tenant-preserve',
    }),
  );
  assert.equal(reopened.released, true);
  const preserved = await f.store.load('wiki-tenant-preserve');
  assert.equal(preserved?.tenantId, 'tenant-1');
  assert.equal(preserved?.closure.state, 'open');
});

test('PUB-REV4-06 same-pull prune refuses resync_required with no append or notification mutation', async () => {
  const f = createPublicationFixture({
    limitOverrides: { publication_event_log_rows_max: 2 },
  });
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-same-prune');
  f.gnosis.scriptBatch(
    'wiki-same-prune',
    makeBatch('wiki-same-prune', [{ cursor: 'cur-000001', kind: 'document.changed' }], 'cur-000001'),
  );
  expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-same-prune' }),
  );
  assert.equal((await f.store.loadNotificationBatches('wiki-same-prune')).length, 1);
  const before = captureState(f);
  f.gnosis.scriptBatch(
    'wiki-same-prune',
    makeBatch(
      'wiki-same-prune',
      [
        { cursor: 'cur-000002', kind: 'document.changed' },
        { cursor: 'cur-000003', kind: 'document.changed' },
        { cursor: 'cur-000004', kind: 'document.changed' },
      ],
      'cur-000004',
    ),
  );
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-same-prune',
      since: 'cur-000001' as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'resync_required',
      field: 'cursor',
      subject: 'wiki-same-prune',
    },
  );
  assert.equal(captureState(f), before, 'pruned caller cursor must roll back append/notification');
  assert.equal((await f.store.loadNotificationBatches('wiki-same-prune')).length, 1);
  const feed = await f.store.loadFeed('wiki-same-prune');
  assert.equal(feed.headCursor, 'cur-000001');
  assert.equal(feed.events.length, 1);
});

test('PUB-REV4-07 notification batch delivery is atomic on second-mark failure', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-notif-atomic');
  f.gnosis.scriptBatch(
    'wiki-notif-atomic',
    makeBatch('wiki-notif-atomic', [{ cursor: 'cur-000001', kind: 'document.changed' }], 'cur-000001'),
  );
  expectOk(
    await f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-notif-atomic' }),
  );
  f.clock.advanceSeconds(100);
  f.gnosis.scriptBatch(
    'wiki-notif-atomic',
    makeBatch('wiki-notif-atomic', [{ cursor: 'cur-000002', kind: 'fact.changed' }], 'cur-000002'),
  );
  expectOk(
    await f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-notif-atomic',
      since: 'cur-000001' as never,
    }),
  );
  f.clock.advanceSeconds(301);
  const before = captureState(f);
  let marks = 0;
  f.setStoreFaultHook('markNotificationDelivered', () => {
    marks += 1;
    if (marks === 2) return { fail: true, refusal: 'internal_error' };
    return undefined;
  });
  await expectRefused(
    f,
    () => f.publication.pullNotificationBatches({
      ctx,
      authority,
      wikiId: 'wiki-notif-atomic',
      limit: 10,
    }),
    {
      operation: 'pullNotificationBatches',
      event: 'publication.feed_refused',
      refusal: 'internal_error',
      field: 'notificationBatch',
      level: 'error',
      subject: 'wiki-notif-atomic',
    },
  );
  assert.equal(captureState(f), before);
  const batches = await f.store.loadNotificationBatches('wiki-notif-atomic');
  assert.equal(batches.length, 2);
  assert.equal(batches.every((batch) => batch.deliveredAt === undefined), true);
  f.clearStoreFaultHooks('markNotificationDelivered');
  const retried = expectOk(
    await f.publication.pullNotificationBatches({
      ctx,
      authority,
      wikiId: 'wiki-notif-atomic',
      limit: 10,
    }),
  );
  assert.equal(retried.batches.length, 2);
  assert.equal(retried.batches.every((batch) => batch.deliveredAt !== undefined), true);
});

test('PUB-REV4-08 hostile dependency refusal strings are mapped to canonical refusals without leak', async () => {
  const canaries = [
    'hostile_catalog_get_refusal_XYZ',
    'hostile_catalog_project_refusal_XYZ',
    'hostile_catalog_delete_refusal_XYZ',
    'hostile_gnosis_refusal_XYZ',
    'hostile_identity_refusal_XYZ',
    'hostile_backup_refusal_XYZ',
  ];
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-hostile-dep' });
  f.catalog.getStateMode = 'hostile';
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-hostile-dep',
      to: 'published',
      step: 'request',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'upstream_unavailable',
      field: 'catalog',
      level: 'error',
      subject: 'wiki-hostile-dep',
    },
  );
  f.catalog.getStateMode = 'ok';
  const { authority: pubAuth } = await publishWiki(f, 'wiki-hostile-dep');
  f.catalog.projectMode = 'hostile';
  await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({ ctx, authority: pubAuth, wikiId: 'wiki-hostile-dep' }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'upstream_unavailable',
      field: 'catalog',
      level: 'error',
      subject: 'wiki-hostile-dep',
    },
  );
  f.catalog.projectMode = 'ok';

  f.gnosis.fail('wiki-hostile-dep', 'hostile');
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({ ctx, authority: pubAuth, wikiId: 'wiki-hostile-dep' }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'upstream_unavailable',
      field: 'gnosis',
      level: 'error',
      subject: 'wiki-hostile-dep',
    },
  );
  f.gnosis.clearFailure('wiki-hostile-dep');

  f.identity.failMode = 'hostile_identity_refusal_XYZ';
  await expectRefused(
    f,
    () => f.publication.getPublicationState({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-hostile-id' }),
      wikiId: 'wiki-hostile-id',
    }),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'upstream_unavailable',
      field: 'authority',
      level: 'error',
      subject: 'wiki-hostile-id',
    },
  );
  f.identity.failMode = 'none';

  const f2 = createPublicationFixture();
  const { authority: bAuth } = await publishWiki(f2, 'wiki-hostile-backup');
  expectOk(
    await f2.publication.requestWikiDeletion({
      ctx: makeContext(),
      authority: bAuth,
      wikiId: 'wiki-hostile-backup',
    }),
  );
  f2.clock.advanceDays(30);
  expectOk(
    await f2.publication.recordTombstonePropagation({
      ctx: makeContext(),
      authority: bAuth,
      wikiId: 'wiki-hostile-backup',
      propagation: 'propagated',
    }),
  );
  f2.backup.failMode = 'hostile_backup_refusal_XYZ';
  const status = expectOk(
    await f2.publication.finalizeWikiDeletion({
      ctx: makeContext(),
      authority: bAuth,
      wikiId: 'wiki-hostile-backup',
    }),
  );
  assert.equal(
    status.steps.find((s) => s.step === 'backup_generations')?.lastRefusal,
    'upstream_unavailable',
  );
  assert.ok(
    f2.logger.entries.some(
      (entry) =>
        entry.event === 'publication.sweep_step_failed' &&
        entry.operation === 'finalizeWikiDeletion' &&
        entry.field === 'backup' &&
        entry.refusal === 'upstream_unavailable' &&
        entry.level === 'error',
    ),
  );
  assertLogsClean(f, canaries);
  assertLogsClean(f2, canaries);
  const allLogs = JSON.stringify([f.logger.entries, f2.logger.entries]);
  for (const canary of canaries) assert.equal(allLogs.includes(canary), false);
});

test('PUB-REV4-09 authority-free gating probes collapse client/private/unknown/deleted to not_published', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-collapse-deleted');
  expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-collapse-deleted' }),
  );
  const authClient = makeAuthority({
    wikiId: 'wiki-collapse-client',
    encryptionLevel: 'client_no_escrow',
  });
  expectOk(
    await f.publication.getPublicationState({
      ctx,
      authority: authClient,
      wikiId: 'wiki-collapse-client',
    }),
  );
  const wikiIds = ['wiki-collapse-private', 'wiki-collapse-unknown', 'wiki-collapse-deleted', 'wiki-collapse-client'];
  for (const wikiId of wikiIds) {
    for (const path of ['searchability', 'reference', 'citation', 'vector_egress'] as const) {
      await expectRefused(
        f,
        () => f.publication.checkPublicPublicationGate({ ctx, wikiId, path }),
        {
          operation: 'checkPublicPublicationGate',
          event: 'publication.gate_refused',
          refusal: 'not_published',
          field: 'path',
          subject: wikiId,
        },
      );
    }
    await expectRefused(
      f,
      () => f.publication.checkPublicAvailability({ ctx, wikiId }),
      {
        operation: 'checkPublicAvailability',
        event: 'publication.gate_refused',
        refusal: 'not_published',
        field: 'wikiId',
        subject: wikiId,
      },
    );
    if (wikiId === 'wiki-collapse-deleted') {
      const tombstone = expectOk(
        await f.publication.getPublicationTombstone({ ctx, wikiId }),
      );
      assert.equal(tombstone.tombstoned, true);
      assert.ok(tombstone.tombstoneId);
    } else {
      await expectRefused(
        f,
        () => f.publication.getPublicationTombstone({ ctx, wikiId }),
        {
          operation: 'getPublicationTombstone',
          event: 'publication.gate_refused',
          refusal: 'not_published',
          field: 'wikiId',
          subject: wikiId,
        },
      );
    }
    await expectRefused(
      f,
      () => f.publication.gateCitation({ ctx, wikiId }),
      {
        operation: 'gateCitation',
        event: 'publication.citation_refused',
        refusal: 'not_published',
        field: 'wikiId',
        subject: wikiId,
      },
    );
    await expectRefused(
      f,
      () => f.publication.getPublicFactSheet({ ctx, wikiId }),
      {
        operation: 'getPublicFactSheet',
        event: 'publication.citation_refused',
        refusal: 'not_published',
        field: 'wikiId',
        subject: wikiId,
      },
    );
  }
  // Authority-bearing gates still expose encryption_lift_required.
  await expectRefused(
    f,
    () => f.publication.checkPublicationGate({
      ctx,
      authority: authClient,
      wikiId: 'wiki-collapse-client',
      path: 'searchability',
    }),
    {
      operation: 'checkPublicationGate',
      event: 'publication.gate_refused',
      refusal: 'encryption_lift_required',
      field: 'path',
      subject: 'wiki-collapse-client',
    },
  );
});

test('PUB-REV4-10 revision-only advertise race returns not_published field wikiId warn', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-adv-rev-race');
  f.solomon.afterAdvertise = () => {
    f.store.mutateRecordForTest('wiki-adv-rev-race', (record) => ({
      ...record,
      revision: record.revision + 1,
    }));
  };
  const logStart = f.logger.entries.length;
  const outcome = await f.discovery.advertiseWiki({
    ctx,
    authority,
    wikiId: 'wiki-adv-rev-race',
    advertiseVectors: false,
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.refusal, 'not_published');
    assert.equal(outcome.field, 'wikiId');
    assert.equal(outcome.subject, 'wiki-adv-rev-race');
  }
  const logs = f.logger.entries.slice(logStart);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.event, 'discovery.advertise_refused');
  assert.equal(logs[0]?.refusal, 'not_published');
  assert.equal(logs[0]?.field, 'wikiId');
  assert.equal(logs[0]?.level, 'warn');
  assert.equal(f.solomon.withdrawCalls('wiki-adv-rev-race'), 1);
  assert.equal(await f.store.loadDiscovery('wiki-adv-rev-race'), null);
});

test('PUB-REV4-11 advertise compensation withdraw failure persists withdraw_pending and retries on deletion', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-adv-comp-fail');
  f.solomon.afterAdvertise = () => {
    f.store.mutateRecordForTest('wiki-adv-comp-fail', (record) => ({
      ...record,
      revision: record.revision + 1,
    }));
  };
  f.solomon.failWithdrawOnly = true;
  const logStart = f.logger.entries.length;
  const outcome = await f.discovery.advertiseWiki({
    ctx,
    authority,
    wikiId: 'wiki-adv-comp-fail',
    advertiseVectors: false,
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.refusal, 'not_published');
    assert.equal(outcome.field, 'wikiId');
  }
  const logs = f.logger.entries.slice(logStart);
  assert.ok(logs.some((e) => e.event === 'discovery.advertise_refused' && e.level === 'warn'));
  assert.ok(
    logs.some(
      (e) =>
        e.event === 'discovery.withdraw_refused' &&
        e.operation === 'advertiseWiki' &&
        e.refusal === 'upstream_unavailable' &&
        e.level === 'error',
    ),
  );
  const pending = await f.store.loadDiscovery('wiki-adv-comp-fail');
  assert.equal(pending?.state, 'withdraw_pending');
  assert.equal(pending?.lastRefusal, 'upstream_unavailable');
  const record = await f.store.load('wiki-adv-comp-fail');
  assert.equal(pending?.publicationRevision, record?.revision);

  f.solomon.failWithdrawOnly = false;
  f.solomon.afterAdvertise = undefined;
  expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-adv-comp-fail' }),
  );
  const swept = expectOk(
    await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-adv-comp-fail' }),
  );
  assert.equal(swept.discoveryWithdrawn, true);
  assert.equal((await f.store.loadDiscovery('wiki-adv-comp-fail'))?.state, 'withdrawn');
  assert.equal(f.solomon.withdrawCalls('wiki-adv-comp-fail'), 2);
});

test('PUB-REV4-12 tenant finalize waits for discovery/catalog/backup/request prerequisites', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-pre-disc');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-pre-disc' }));
  f.clock.advanceDays(30);
  expectOk(
    await f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-pre-disc',
      propagation: 'propagated',
    }),
  );
  f.solomon.failWithdrawOnly = true;
  const discoveryFailed = expectOk(
    await f.publication.finalizeWikiDeletion({ ctx, authority, wikiId: 'wiki-pre-disc' }),
  );
  assert.equal(discoveryFailed.steps.find((s) => s.step === 'discovery_withdrawal')?.status, 'failed');
  const tf1 = discoveryFailed.steps.find((s) => s.step === 'tenant_deletion_finalize');
  assert.equal(tf1?.status, 'pending');
  assert.equal(tf1?.blockedBy, 'step_pending');
  assert.equal(f.identity.count('finalizeTenantDeletion'), 0);
  assert.equal(f.keyCustody.calls.filter((c) => c === 'getKeyRecord').length, 0);
  f.solomon.failWithdrawOnly = false;
  const discoveryRetried = expectOk(
    await f.publication.finalizeWikiDeletion({ ctx, authority, wikiId: 'wiki-pre-disc' }),
  );
  assert.equal(discoveryRetried.state, 'complete');
  assert.equal(f.identity.count('finalizeTenantDeletion'), 1);

  const f2 = createPublicationFixture();
  const ctx2 = makeContext();
  const { authority: auth2 } = await publishWiki(f2, 'wiki-pre-cat');
  expectOk(await f2.publication.requestWikiDeletion({ ctx: ctx2, authority: auth2, wikiId: 'wiki-pre-cat' }));
  f2.clock.advanceDays(30);
  expectOk(
    await f2.publication.recordTombstonePropagation({
      ctx: ctx2,
      authority: auth2,
      wikiId: 'wiki-pre-cat',
      propagation: 'propagated',
    }),
  );
  f2.catalog.deleteMode = 'unavailable';
  const catalogFailed = expectOk(
    await f2.publication.finalizeWikiDeletion({ ctx: ctx2, authority: auth2, wikiId: 'wiki-pre-cat' }),
  );
  assert.equal(catalogFailed.steps.find((s) => s.step === 'catalog_delete')?.status, 'failed');
  const tf2 = catalogFailed.steps.find((s) => s.step === 'tenant_deletion_finalize');
  assert.equal(tf2?.status, 'pending');
  assert.equal(tf2?.blockedBy, 'step_pending');
  assert.equal(f2.identity.count('finalizeTenantDeletion'), 0);
  assert.equal(f2.keyCustody.calls.filter((c) => c === 'getKeyRecord').length, 0);
  f2.catalog.deleteMode = 'ok';
  const catalogRetried = expectOk(
    await f2.publication.finalizeWikiDeletion({ ctx: ctx2, authority: auth2, wikiId: 'wiki-pre-cat' }),
  );
  assert.equal(catalogRetried.state, 'complete');
  assert.equal(f2.identity.count('finalizeTenantDeletion'), 1);
});

test('PUB-REV4-13 logger honors log_detail_bytes_max override', async () => {
  const f = createPublicationFixture({ limitOverrides: { log_detail_bytes_max: 48 } });
  f.logger.emit({
    level: 'warn',
    subsystem: 'publication',
    event: 'publication.gate_refused',
    operation: 'test',
    refusal: 'not_published',
    requestId: 'req-1',
    correlationId: 'corr-1',
    subject: 'wiki-log',
    field: 'path',
    detail: { state: 'x'.repeat(200), path: 'y'.repeat(200), unknown: 'z' },
  });
  const entry = f.logger.entries[f.logger.entries.length - 1];
  assert.ok(entry);
  assert.ok(Buffer.byteLength(JSON.stringify(entry.detail), 'utf8') <= 48);
  assert.equal(entry.detail.unknown, undefined);
});

test('PUB-REV4-14 throwing getters and Proxy inputs resolve to canonical refusals without rejecting', async () => {
  const f = createPublicationFixture();
  const authority = makeAuthority({ wikiId: 'wiki-proxy' });
  const throwingProxy = new Proxy({}, {
    get() {
      throw new Error('getter-boom');
    },
    ownKeys() {
      throw new Error('ownKeys-boom');
    },
    getPrototypeOf() {
      throw new Error('proto-boom');
    },
  });
  const proxyOutcome = await f.publication.getPublicationState(throwingProxy as never);
  assert.equal(proxyOutcome.ok, false);
  if (!proxyOutcome.ok) {
    assert.equal(proxyOutcome.refusal, 'validation_error');
  }

  const getterInput = {
    ctx: makeContext(),
    authority,
    get wikiId(): string {
      throw new Error('wikiId-getter-boom');
    },
  };
  const getterOutcome = await f.publication.getPublicationState(getterInput as never);
  assert.equal(getterOutcome.ok, false);
  if (!getterOutcome.ok) {
    assert.equal(getterOutcome.refusal, 'validation_error');
  }

  const ctxGetterInput = {
    ctx: {
      requestId: 'req-getter',
      get correlationId(): string {
        throw new Error('corr-getter-boom');
      },
      surface: 'internal',
    },
    authority: makeAuthority({ wikiId: 'wiki-proxy-ctx' }),
    wikiId: 'wiki-proxy-ctx',
  };
  const ctxOutcome = await f.publication.getPublicationState(ctxGetterInput as never);
  assert.equal(ctxOutcome.ok, false);
  if (!ctxOutcome.ok) {
    assert.equal(ctxOutcome.refusal, 'validation_error');
    assert.equal(ctxOutcome.field, 'correlationId');
  }

  const authorityProxy = new Proxy({}, {
    get() {
      throw new Error('authority-getter-boom');
    },
  });
  const authOutcome = await f.publication.getPublicationState({
    ctx: makeContext(),
    authority: authorityProxy as never,
    wikiId: 'wiki-proxy-auth',
  });
  assert.equal(authOutcome.ok, false);
  if (!authOutcome.ok) {
    assert.equal(authOutcome.refusal, 'validation_error');
  }
  assertLogsClean(f);
});

test('PUB-REV4-15 config overrides for fixed canonical limits are rejected', () => {
  assert.throws(() => createDefaultLimits({ change_event_max_delay_seconds: 5 }));
  assert.throws(() => createDefaultLimits({ change_event_max_delay_seconds: 0 }));
  const limits = createDefaultLimits();
  assert.equal(limits.changeEventMaxDelaySeconds(), 0);
  assert.equal(limits.gnosisChangeBatchEventsMax(), 1000);
  assert.equal(limits.gnosisChangeBatchBytesMax(), 16777216);
});

test('PUB-REV4-16 change batch event/byte bounds are enforced before append', async () => {
  const f = createPublicationFixture({
    limitOverrides: { gnosis_change_batch_events_max: 2 },
  });
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-batch-bound');
  f.gnosis.scriptBatch(
    'wiki-batch-bound',
    makeBatch(
      'wiki-batch-bound',
      [
        { cursor: 'cur-000001', kind: 'document.changed' },
        { cursor: 'cur-000002', kind: 'document.changed' },
        { cursor: 'cur-000003', kind: 'document.changed' },
      ],
      'cur-000003',
    ),
  );
  const before = captureState(f);
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-batch-bound' }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'payload_too_large',
      field: 'gnosis',
      subject: 'wiki-batch-bound',
    },
  );
  assert.equal(captureState(f), before);
  assert.equal((await f.store.loadNotificationBatches('wiki-batch-bound')).length, 0);

  const f2 = createPublicationFixture({
    limitOverrides: { gnosis_change_batch_bytes_max: 50 },
  });
  const ctx2 = makeContext();
  const { authority: auth2 } = await publishWiki(f2, 'wiki-batch-bytes');
  f2.gnosis.scriptBatch(
    'wiki-batch-bytes',
    makeBatch('wiki-batch-bytes', [{ cursor: 'cur-000001', kind: 'document.changed' }], 'cur-000001'),
  );
  const before2 = captureState(f2);
  await expectRefused(
    f2,
    () => f2.publication.pullPublishedChanges({ ctx: ctx2, authority: auth2, wikiId: 'wiki-batch-bytes' }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'payload_too_large',
      field: 'gnosis',
      subject: 'wiki-batch-bytes',
    },
  );
  assert.equal(captureState(f2), before2);
  f2.gnosis.scriptBatch(
    'wiki-batch-bytes',
    makeBatch('wiki-batch-bytes', [{ cursor: 'cur-000001', kind: 'document.changed' }], 'cur-000001'),
  );
  await expectRefused(
    f2,
    () => f2.publication.resyncPublishedFeed({ ctx: ctx2, authority: auth2, wikiId: 'wiki-batch-bytes' }),
    {
      operation: 'resyncPublishedFeed',
      event: 'publication.feed_refused',
      refusal: 'payload_too_large',
      field: 'gnosis',
      subject: 'wiki-batch-bytes',
    },
  );
  assert.equal(captureState(f2), before2);
});
