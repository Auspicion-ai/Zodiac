import assert from 'node:assert/strict';
import type {
  NotificationBatch,
  Outcome,
} from '../../src/publication/ports/publication-port.ts';
import type { PublicationStoreAdapter } from '../../src/publication/ports/publication-store-adapter.ts';
import { expectOk, expectRefusal } from './helpers.ts';

const T0 = '2026-06-01T00:00:00.000Z';
const T1 = '2026-06-01T00:01:00.000Z';
const T2 = '2026-06-01T00:02:00.000Z';
const T3 = '2026-06-01T00:03:00.000Z';
const LARGE_BYTES = 1_000_000;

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

function batchBytes(batch: NotificationBatch): number {
  return Buffer.byteLength(JSON.stringify(batch), 'utf8');
}

function arrayBytes(batches: readonly NotificationBatch[]): number {
  return (
    2 +
    batches.reduce((sum, batch) => sum + batchBytes(batch), 0) +
    (batches.length > 0 ? batches.length - 1 : 0)
  );
}

/**
 * Shared PGPUB-F04 parity matrix exercised by the always-run in-memory suite
 * and the gated live Postgres suite. Asserts the architect-ruled D-30
 * notification batch bounds semantics: duplicate idempotency before pruning,
 * oldest-delivered pruning in insertion order, pending/undelivered refusal with
 * canonical payload_too_large field notificationBatch and no mutation, byte-cap
 * pruning/refusal, default canonical bounds, invalid-bound fail-closed, and
 * fault hooks applying before work.
 */
export async function assertNotificationBoundsParity(
  store: PublicationStoreAdapter,
  prefix: string,
): Promise<void> {
  // Rows cap: pending batches cannot be pruned; refusal leaves state unchanged.
  const rowsWiki = `${prefix}-rows`;
  const b1 = makeNotification(rowsWiki, 'batch-1', T0);
  const b2 = makeNotification(rowsWiki, 'batch-2', T1);
  const b3 = makeNotification(rowsWiki, 'batch-3', T2);
  const rowsBounds = { rowsMax: 2, bytesMax: LARGE_BYTES };
  expectOk(await store.saveNotificationBatch(b1, rowsBounds));
  expectOk(await store.saveNotificationBatch(b2, rowsBounds));
  const beforeRowsRefusal = await store.loadNotificationBatches(rowsWiki);
  assert.deepEqual(beforeRowsRefusal.map((b) => b.batchId), ['batch-1', 'batch-2']);
  expectRefusal(
    await store.saveNotificationBatch(b3, rowsBounds),
    'payload_too_large',
    { field: 'notificationBatch' },
  );
  assert.deepEqual(
    await store.loadNotificationBatches(rowsWiki),
    beforeRowsRefusal,
    'rows refusal must not mutate or prune state',
  );

  // After marking the oldest delivered, the new save prunes it and succeeds.
  expectOk(
    await store.markNotificationDelivered({
      wikiId: rowsWiki,
      batchId: 'batch-1',
      deliveredAt: T3,
    }),
  );
  expectOk(await store.saveNotificationBatch(b3, rowsBounds));
  const afterPrune = await store.loadNotificationBatches(rowsWiki);
  assert.deepEqual(afterPrune.map((b) => b.batchId), ['batch-2', 'batch-3']);
  assert.equal(afterPrune[0]?.deliveredAt, undefined);
  assert.equal(afterPrune[1]?.batchId, 'batch-3');

  // Duplicate batchId is idempotent and performs no pruning even with bounds
  // that would refuse a new batch.
  const duplicate = expectOk(
    await store.saveNotificationBatch(
      { ...b2, events: [], createdAt: T3, deliverAfter: T3 },
      { rowsMax: 1, bytesMax: 1 },
    ),
  );
  assert.equal(duplicate.batchId, 'batch-2');
  assert.deepEqual(duplicate, afterPrune[0]);
  assert.deepEqual(
    await store.loadNotificationBatches(rowsWiki),
    afterPrune,
    'duplicate save must not mutate or prune state',
  );

  // Pending batches are never pruned even when older than delivered batches;
  // pruning scans insertion order for delivered batches only.
  const pendingWiki = `${prefix}-pending`;
  const p1 = makeNotification(pendingWiki, 'pending-1', T0);
  const d2 = makeNotification(pendingWiki, 'delivered-2', T1);
  const p3 = makeNotification(pendingWiki, 'pending-3', T2);
  expectOk(await store.saveNotificationBatch(p1, rowsBounds));
  expectOk(await store.saveNotificationBatch(d2, rowsBounds));
  expectOk(
    await store.markNotificationDelivered({
      wikiId: pendingWiki,
      batchId: 'delivered-2',
      deliveredAt: T3,
    }),
  );
  expectOk(await store.saveNotificationBatch(p3, rowsBounds));
  const pendingAfter = await store.loadNotificationBatches(pendingWiki);
  assert.deepEqual(
    pendingAfter.map((b) => b.batchId),
    ['pending-1', 'pending-3'],
    'only oldest delivered batch is pruned; undelivered order is preserved',
  );
  assert.equal(pendingAfter[0]?.deliveredAt, undefined);
  assert.equal(pendingAfter[1]?.deliveredAt, undefined);

  // Bytes cap: prune oldest delivered when the new batch fits after pruning.
  const bytesWiki = `${prefix}-bytes`;
  const oldDelivered = makeNotification(bytesWiki, 'old-delivered', T0);
  const newFit = makeNotification(bytesWiki, 'new-fit', T1);
  expectOk(await store.saveNotificationBatch(oldDelivered));
  expectOk(
    await store.markNotificationDelivered({
      wikiId: bytesWiki,
      batchId: 'old-delivered',
      deliveredAt: T3,
    }),
  );
  const fitCap = arrayBytes([newFit]);
  assert.ok(fitCap > 0);
  expectOk(
    await store.saveNotificationBatch(newFit, {
      rowsMax: 10,
      bytesMax: fitCap,
    }),
  );
  const bytesAfter = await store.loadNotificationBatches(bytesWiki);
  assert.deepEqual(bytesAfter.map((b) => b.batchId), ['new-fit']);
  assert.ok(
    Buffer.byteLength(JSON.stringify(bytesAfter), 'utf8') <= fitCap,
    'retained JSON array must fit the byte cap',
  );

  // Bytes cap: a batch that itself exceeds the cap is refused; a refused
  // transaction must not prune delivered batches either.
  const bytesRefuseWiki = `${prefix}-bytes-refuse`;
  const keepDelivered = makeNotification(bytesRefuseWiki, 'keep-delivered', T0);
  const tooBig = makeNotification(bytesRefuseWiki, 'too-big', T1);
  expectOk(await store.saveNotificationBatch(keepDelivered));
  expectOk(
    await store.markNotificationDelivered({
      wikiId: bytesRefuseWiki,
      batchId: 'keep-delivered',
      deliveredAt: T3,
    }),
  );
  const beforeBytesRefusal = await store.loadNotificationBatches(bytesRefuseWiki);
  const refusalCap = arrayBytes([tooBig]) - 1;
  assert.ok(refusalCap > 0);
  expectRefusal(
    await store.saveNotificationBatch(tooBig, {
      rowsMax: 10,
      bytesMax: refusalCap,
    }),
    'payload_too_large',
    { field: 'notificationBatch' },
  );
  assert.deepEqual(
    await store.loadNotificationBatches(bytesRefuseWiki),
    beforeBytesRefusal,
    'byte refusal must not prune delivered state',
  );

  // Direct callers without bounds use canonical D-30 defaults (accepted).
  const defaultWiki = `${prefix}-default`;
  const defaultBatch = makeNotification(defaultWiki, 'default-batch', T0);
  expectOk(await store.saveNotificationBatch(defaultBatch));
  assert.deepEqual(await store.loadNotificationBatches(defaultWiki), [defaultBatch]);

  // Invalid bounds fail closed without mutation and without invoking getters.
  const invalidWiki = `${prefix}-invalid`;
  const valid = makeNotification(invalidWiki, 'valid', T0);
  const extra = makeNotification(invalidWiki, 'extra', T1);
  expectOk(await store.saveNotificationBatch(valid));
  const beforeInvalid = await store.loadNotificationBatches(invalidWiki);
  let getterCalls = 0;
  const throwingBounds = {
    get rowsMax(): number {
      getterCalls += 1;
      throw new Error('bounds-getter-boom');
    },
    bytesMax: 10,
  };
  const invalidBounds: unknown[] = [
    null,
    [],
    'bad',
    { rowsMax: 0, bytesMax: 10 },
    { rowsMax: 1, bytesMax: 0 },
    { rowsMax: -1, bytesMax: 10 },
    { rowsMax: 1.5, bytesMax: 10 },
    { rowsMax: Number.NaN, bytesMax: 10 },
    { rowsMax: Number.POSITIVE_INFINITY, bytesMax: 10 },
    { rowsMax: '1', bytesMax: 10 },
    { rowsMax: 1 },
    throwingBounds,
  ];
  for (const bad of invalidBounds) {
    const outcome: Outcome<NotificationBatch> = await store.saveNotificationBatch(
      extra,
      bad as never,
    );
    expectRefusal(outcome, 'validation_error', { field: 'notificationBatch' });
    assert.deepEqual(
      await store.loadNotificationBatches(invalidWiki),
      beforeInvalid,
      'invalid bounds must not mutate state',
    );
  }
  assert.equal(getterCalls, 1, 'throwing bounds getter is caught, not thrown');

  // Existing saveNotificationBatch fault hook still applies before work.
  const hookWiki = `${prefix}-hook`;
  const hookDelivered = makeNotification(hookWiki, 'hook-delivered', T0);
  const hookNew = makeNotification(hookWiki, 'hook-new', T1);
  expectOk(await store.saveNotificationBatch(hookDelivered, rowsBounds));
  expectOk(
    await store.markNotificationDelivered({
      wikiId: hookWiki,
      batchId: 'hook-delivered',
      deliveredAt: T3,
    }),
  );
  const beforeHook = await store.loadNotificationBatches(hookWiki);
  store.setFaultHook('saveNotificationBatch', () => ({
    fail: true,
    refusal: 'internal_error',
  }));
  try {
    expectRefusal(
      await store.saveNotificationBatch(hookNew, { rowsMax: 1, bytesMax: LARGE_BYTES }),
      'internal_error',
      { field: 'store' },
    );
    assert.deepEqual(
      await store.loadNotificationBatches(hookWiki),
      beforeHook,
      'fault hook refusal must not prune or insert',
    );
  } finally {
    store.clearFaultHooks('saveNotificationBatch');
  }
  expectOk(
    await store.saveNotificationBatch(hookNew, { rowsMax: 1, bytesMax: LARGE_BYTES }),
  );
  assert.deepEqual(
    (await store.loadNotificationBatches(hookWiki)).map((b) => b.batchId),
    ['hook-new'],
  );
}
