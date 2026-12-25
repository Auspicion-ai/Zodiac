import type {
  NotificationBatch,
  NotificationBatchPage,
  Outcome,
  PublicationRefusalName,
  PublishedChangeEvent,
} from '../ports/publication-port.ts';
import type { PublicationStoreAdapter } from '../ports/publication-store-adapter.ts';
import type { PublicationIdSource } from '../bounds/clock.ts';
import { addSecondsIso } from '../bounds/clock.ts';
import { okOutcome, refuseOutcome, sanitizeRefusal } from '../errors/refusal-mapping.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';

export class NotificationBatcher {
  readonly #store: PublicationStoreAdapter;
  readonly #ids: PublicationIdSource;
  readonly #limits: LimitsAdapter;

  constructor(
    store: PublicationStoreAdapter,
    ids: PublicationIdSource,
    limits: LimitsAdapter,
  ) {
    this.#store = store;
    this.#ids = ids;
    this.#limits = limits;
  }

  async batch(input: {
    readonly wikiId: string;
    readonly events: readonly PublishedChangeEvent[];
    readonly now: string;
  }): Promise<Outcome<NotificationBatch>> {
    const batch: NotificationBatch = {
      batchId: this.#ids.next('batch'),
      wikiId: input.wikiId,
      events: input.events.map((event) => ({
        wikiId: event.wikiId,
        cursor: event.cursor,
        sequence: event.sequence,
        kind: event.kind,
        ...(event.revision !== undefined ? { revision: event.revision } : {}),
        enqueuedAt: event.enqueuedAt,
        releasedAt: event.releasedAt,
      })),
      createdAt: input.now,
      deliverAfter: addSecondsIso(input.now, this.#limits.notificationBatchDelaySeconds()),
    };
    try {
      const result = await this.#store.saveNotificationBatch(batch, {
        rowsMax: this.#limits.publicationEventLogRowsMax(),
        bytesMax: this.#limits.publicationEventLogBytesMax(),
      });
      if (!result.ok) {
        return refuseOutcome(sanitizeRefusal(result.refusal, 'internal_error'), {
          ...(result.field !== undefined ? { field: result.field } : {}),
          subject: input.wikiId,
        });
      }
      return okOutcome(result.value);
    } catch {
      return refuseOutcome('internal_error', {
        field: 'notificationBatch',
        subject: input.wikiId,
      });
    }
  }

  async pull(input: {
    readonly wikiId: string;
    readonly limit: number;
    readonly now: string;
  }): Promise<Outcome<NotificationBatchPage>> {
    let batches: readonly NotificationBatch[];
    try {
      batches = await this.#store.loadNotificationBatches(input.wikiId);
    } catch {
      return refuseOutcome('internal_error', {
        field: 'notificationBatch',
        subject: input.wikiId,
      });
    }
    const nowMs = Date.parse(input.now);
    const due = batches
      .filter(
        (batch) =>
          batch.deliveredAt === undefined &&
          Date.parse(batch.deliverAfter) <= nowMs,
      )
      .sort((a, b) => {
        const cmp = Date.parse(a.createdAt) - Date.parse(b.createdAt);
        return cmp !== 0 ? cmp : a.batchId.localeCompare(b.batchId);
      });
    const selected = due.slice(0, input.limit);
    if (selected.length === 0) {
      return okOutcome({ batches: [] });
    }
    let delivered: readonly NotificationBatch[];
    try {
      const marked = await this.#store.markNotificationDeliveries({
        wikiId: input.wikiId,
        batchIds: selected.map((batch) => batch.batchId),
        deliveredAt: input.now,
      });
      if (!marked.ok) {
        return refuseOutcome(sanitizeRefusal(marked.refusal, 'internal_error'), {
          field: 'notificationBatch',
          subject: input.wikiId,
        });
      }
      delivered = marked.value;
    } catch {
      return refuseOutcome('internal_error', {
        field: 'notificationBatch',
        subject: input.wikiId,
      });
    }
    return okOutcome({
      batches: delivered,
      ...(due.length > selected.length && delivered.length > 0
        ? { nextBatchCursor: delivered[delivered.length - 1]?.batchId }
        : {}),
    });
  }
}
