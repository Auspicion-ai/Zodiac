import type {
  DiscoveryAdvertisementRecord,
  NotificationBatch,
  Outcome,
  PublicationRecord,
  RestoreGateClosureDirective,
} from '../../src/publication/ports/publication-port.ts';
import type { PublicationStoreAdapter } from '../../src/publication/ports/publication-store-adapter.ts';
import { makeBatch } from './fixtures.ts';

export interface StoreIdValidationCase {
  readonly name: string;
  readonly field: string;
  readonly call: () => Promise<Outcome<unknown>>;
}

export interface StoreIdValidationOptions {
  readonly wikiId: string;
  readonly record: PublicationRecord;
  readonly notification: NotificationBatch;
  readonly discovery: DiscoveryAdvertisementRecord;
  readonly directive: RestoreGateClosureDirective;
  readonly now: string;
  readonly later: string;
}

const NUL = '\u0000';

const BAD_KEYS: readonly { readonly label: string; readonly value: unknown }[] = [
  { label: 'number', value: 123 },
  { label: 'null', value: null },
  { label: 'undefined', value: undefined },
  { label: 'NUL', value: `bad${NUL}key` },
];

const BAD_EXPECTED_HEADS: readonly { readonly label: string; readonly value: unknown }[] = [
  { label: 'number', value: 123 },
  { label: 'undefined', value: undefined },
  { label: 'NUL', value: `bad${NUL}head` },
];

const BAD_SINCE: readonly { readonly label: string; readonly value: unknown }[] = [
  { label: 'number', value: 123 },
  { label: 'null', value: null },
  { label: 'NUL', value: `bad${NUL}since` },
];

/**
 * Build the R04 id/cursor malformed-input matrix shared by the in-memory and
 * live Postgres parity tests. Every case is expected to return canonical
 * validation_error with the named safe field token before hooks/transactions.
 */
export function buildStoreIdValidationCases(
  target: PublicationStoreAdapter,
  options: StoreIdValidationOptions,
): StoreIdValidationCase[] {
  const { wikiId, record, notification, discovery, directive, now, later } = options;
  const cases: StoreIdValidationCase[] = [];
  const add = (
    name: string,
    field: string,
    call: () => Promise<Outcome<unknown>>,
  ): void => {
    cases.push({ name, field, call });
  };

  for (const bad of BAD_KEYS) {
    add(`saveRecord wikiId ${bad.label}`, 'wikiId', () =>
      target.saveRecord({
        wikiId: bad.value as never,
        expectedRevision: 1,
        record,
      }),
    );
    add(`saveRecord record.wikiId ${bad.label}`, 'wikiId', () =>
      target.saveRecord({
        wikiId,
        expectedRevision: 1,
        record: { ...record, wikiId: bad.value } as never,
      }),
    );
    add(`beginDeletion wikiId ${bad.label}`, 'wikiId', () =>
      target.beginDeletion({ wikiId: bad.value } as never),
    );
    add(`saveSweepStep wikiId ${bad.label}`, 'wikiId', () =>
      target.saveSweepStep({ wikiId: bad.value } as never),
    );
    add(`appendOutbox wikiId ${bad.label}`, 'wikiId', () =>
      target.appendOutbox({
        wikiId: bad.value,
        expectedHead: null,
        batch: makeBatch(wikiId, [], 'head-0'),
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      } as never),
    );
    add(`appendOutbox batch.wikiId ${bad.label}`, 'batch', () =>
      target.appendOutbox({
        wikiId,
        expectedHead: null,
        batch: { ...makeBatch(wikiId, [], 'head-0'), wikiId: bad.value },
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      } as never),
    );
    add(`appendOutbox event cursor ${bad.label}`, 'batch', () =>
      target.appendOutbox({
        wikiId,
        expectedHead: null,
        batch: makeBatch(
          wikiId,
          [{ cursor: bad.value as never, kind: 'document.changed' }],
          'head-0',
        ),
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      }),
    );
    add(`appendOutbox nextCursor ${bad.label}`, 'batch', () =>
      target.appendOutbox({
        wikiId,
        expectedHead: null,
        batch: makeBatch(wikiId, [], bad.value as never),
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      }),
    );
    add(`replaceFeedBaseline wikiId ${bad.label}`, 'wikiId', () =>
      target.replaceFeedBaseline({
        wikiId: bad.value,
        expectedHead: null,
        batch: makeBatch(wikiId, [], 'head-0'),
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      } as never),
    );
    add(`replaceFeedBaseline batch.wikiId ${bad.label}`, 'batch', () =>
      target.replaceFeedBaseline({
        wikiId,
        expectedHead: null,
        batch: { ...makeBatch(wikiId, [], 'head-0'), wikiId: bad.value },
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      } as never),
    );
    add(`replaceFeedBaseline event cursor ${bad.label}`, 'batch', () =>
      target.replaceFeedBaseline({
        wikiId,
        expectedHead: null,
        batch: makeBatch(
          wikiId,
          [{ cursor: bad.value as never, kind: 'document.changed' }],
          'head-0',
        ),
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      }),
    );
    add(`replaceFeedBaseline nextCursor ${bad.label}`, 'batch', () =>
      target.replaceFeedBaseline({
        wikiId,
        expectedHead: null,
        batch: makeBatch(wikiId, [], bad.value as never),
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      }),
    );
    add(`saveNotificationBatch wikiId ${bad.label}`, 'wikiId', () =>
      target.saveNotificationBatch({
        ...notification,
        wikiId: bad.value,
      } as never),
    );
    add(`saveNotificationBatch batchId ${bad.label}`, 'batchId', () =>
      target.saveNotificationBatch({
        ...notification,
        batchId: bad.value,
      } as never),
    );
    add(`saveNotificationBatch event cursor ${bad.label}`, 'batch', () =>
      target.saveNotificationBatch({
        ...notification,
        events: [{ cursor: bad.value, kind: 'document.changed' }],
      } as never),
    );
    add(`markNotificationDelivered wikiId ${bad.label}`, 'wikiId', () =>
      target.markNotificationDelivered({
        wikiId: bad.value,
        batchId: notification.batchId,
        deliveredAt: later,
      } as never),
    );
    add(`markNotificationDelivered batchId ${bad.label}`, 'batchId', () =>
      target.markNotificationDelivered({
        wikiId,
        batchId: bad.value,
        deliveredAt: later,
      } as never),
    );
    add(`markNotificationDeliveries wikiId ${bad.label}`, 'wikiId', () =>
      target.markNotificationDeliveries({
        wikiId: bad.value,
        batchIds: [notification.batchId],
        deliveredAt: later,
      } as never),
    );
    add(`markNotificationDeliveries batchIds ${bad.label}`, 'batchIds', () =>
      target.markNotificationDeliveries({
        wikiId,
        batchIds: bad.value,
        deliveredAt: later,
      } as never),
    );
    add(`markNotificationDeliveries batchIds element ${bad.label}`, 'batchIds', () =>
      target.markNotificationDeliveries({
        wikiId,
        batchIds: [bad.value],
        deliveredAt: later,
      } as never),
    );
    add(`saveDiscovery record.wikiId ${bad.label}`, 'wikiId', () =>
      target.saveDiscovery({
        record: { ...discovery, wikiId: bad.value } as never,
        expectedPublicationRevision: 1,
        requireNoDeletion: false,
      }),
    );
    add(`saveRestoreClosureDirective restoreId ${bad.label}`, 'restoreId', () =>
      target.saveRestoreClosureDirective({
        ...directive,
        restoreId: bad.value,
      } as never),
    );
    add(`closeWikiForRestore wikiId ${bad.label}`, 'wikiId', () =>
      target.closeWikiForRestore({
        wikiId: bad.value,
        restoreId: directive.restoreId,
        closedAt: now,
      } as never),
    );
    add(`closeWikiForRestore restoreId ${bad.label}`, 'restoreId', () =>
      target.closeWikiForRestore({
        wikiId,
        restoreId: bad.value,
        closedAt: now,
      } as never),
    );
    add(`releaseWikiRestoreClosure wikiId ${bad.label}`, 'wikiId', () =>
      target.releaseWikiRestoreClosure({
        wikiId: bad.value,
        restoreId: directive.restoreId,
        updatedAt: later,
      } as never),
    );
    add(`releaseWikiRestoreClosure restoreId ${bad.label}`, 'restoreId', () =>
      target.releaseWikiRestoreClosure({
        wikiId,
        restoreId: bad.value,
        updatedAt: later,
      } as never),
    );
    add(`listEventsAfter wikiId ${bad.label}`, 'wikiId', () =>
      target.listEventsAfter({ wikiId: bad.value, limit: 10 } as never),
    );
  }

  for (const bad of BAD_EXPECTED_HEADS) {
    add(`appendOutbox expectedHead ${bad.label}`, 'expectedHead', () =>
      target.appendOutbox({
        wikiId,
        expectedHead: bad.value,
        batch: makeBatch(wikiId, [], 'head-0'),
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      } as never),
    );
    add(`replaceFeedBaseline expectedHead ${bad.label}`, 'expectedHead', () =>
      target.replaceFeedBaseline({
        wikiId,
        expectedHead: bad.value,
        batch: makeBatch(wikiId, [], 'head-0'),
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      } as never),
    );
  }

  for (const bad of BAD_SINCE) {
    add(`appendOutbox since ${bad.label}`, 'since', () =>
      target.appendOutbox({
        wikiId,
        expectedHead: null,
        since: bad.value,
        batch: makeBatch(wikiId, [], 'head-0'),
        now,
        rowsMax: 10,
        bytesMax: 100000,
        releaseDelaySeconds: 0,
      } as never),
    );
    add(`listEventsAfter since ${bad.label}`, 'since', () =>
      target.listEventsAfter({
        wikiId,
        since: bad.value,
        limit: 10,
      } as never),
    );
  }

  const throwingBatchIds = new Proxy(['batch-proxy'], {
    get(target, property, receiver) {
      if (property === 'length') {
        throw new Error('RAW-BATCHIDS-PROXY-SECRET');
      }
      return Reflect.get(target, property, receiver);
    },
  });
  add('markNotificationDeliveries throwing batchIds length Proxy', 'batchIds', () =>
    target.markNotificationDeliveries({
      wikiId,
      batchIds: throwingBatchIds as never,
      deliveredAt: later,
    }),
  );

  return cases;
}
