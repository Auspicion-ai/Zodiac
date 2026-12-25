import { getLimitNumber } from '../../shared/canonical.ts';
import { isPlainObject } from '../../shared/validation.ts';
import type {
  ChangeBatchResult,
  ChangeEvent,
  FaultSeam,
  FeedCursor,
  OperationContext,
  SyncWireClient,
} from '../ports/gnosis-export-port.ts';
import { mapWireRefusal, raiseRefusal } from '../errors/refusal-mapping.ts';
import {
  assertMaxDepth,
  assertNoUnknownKeys,
  deepCloneFreeze,
  isNonEmptyString,
  MAX_WIRE_DEPTH,
  serializedJsonBytes,
} from '../wire/wire-shapes.ts';
import {
  compareUpstreamCursors,
  FeedCursorCodec,
  type DecodedFeedCursor,
} from './feed-cursor.ts';

export interface ChangeFeedPullInput {
  readonly ctx: OperationContext;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly since: DecodedFeedCursor | null;
}

export interface ChangeFeedClientDeps {
  readonly wire: SyncWireClient;
  readonly faults: FaultSeam;
  readonly codec: FeedCursorCodec;
}

const CHANGES_SUBJECT = 'changes';

export class ChangeFeedClient {
  readonly #wire: SyncWireClient;
  readonly #faults: FaultSeam;
  readonly #codec: FeedCursorCodec;

  constructor(deps: ChangeFeedClientDeps) {
    this.#wire = deps.wire;
    this.#faults = deps.faults;
    this.#codec = deps.codec;
  }

  async pull(input: ChangeFeedPullInput): Promise<ChangeBatchResult> {
    const fault = this.#faults.isInjected('fault.gnosis.changes');
    if (fault.kind !== 'none') {
      if (fault.kind === 'retention_floor') {
        raiseRefusal('resync_required', {
          subject: CHANGES_SUBJECT,
          detail: { stage: 'wire', cause: 'retention_floor' },
        });
      }
      raiseRefusal('upstream_unavailable', {
        subject: 'gnosis.changes',
        detail: { stage: 'wire', cause: fault.kind === 'malformed_sse' ? 'protocol' : fault.kind },
      });
    }

    const sinceRaw = input.since?.upstreamCursor ?? null;
    const wireSince = sinceRaw === '' ? null : sinceRaw;
    const result = await this.#wire.requestChangeStream({
      ctx: input.ctx,
      wikiId: input.wikiId,
      since: wireSince,
    });

    if (result.kind === 'unavailable') {
      raiseRefusal('upstream_unavailable', {
        subject: 'gnosis.changes',
        detail: { stage: 'wire', cause: result.cause },
      });
    }
    if (result.kind === 'refusal') {
      raiseRefusal(result.refusal, {
        ...(result.field !== undefined ? { field: result.field } : {}),
        ...(result.subject !== undefined ? { subject: result.subject } : {}),
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
      });
    }
    if (result.kind === 'refused') {
      const refusal = mapWireRefusal({
        status: result.status,
        route: 'changes',
        upstreamRefusal: result.upstreamRefusal,
        hasCursor: wireSince !== null,
      });
      if (refusal === 'cursor_invalid') {
        raiseRefusal(refusal, {
          field: 'since',
          subject: CHANGES_SUBJECT,
          detail: { stage: 'wire' },
        });
      }
      if (refusal === 'wiki_not_found') {
        raiseRefusal(refusal, {
          field: 'wikiId',
          subject: 'wiki',
          detail: { stage: 'wire' },
        });
      }
      if (refusal === 'upstream_unavailable') {
        raiseRefusal(refusal, {
          subject: 'gnosis.changes',
          detail: { stage: 'wire', cause: `http_${result.status}` },
        });
      }
      if (refusal === 'resync_required') {
        raiseRefusal(refusal, {
          subject: CHANGES_SUBJECT,
          detail: { stage: 'wire', cause: 'retention_floor' },
        });
      }
      raiseRefusal(refusal, {
        field: 'events',
        subject: CHANGES_SUBJECT,
        detail: { stage: 'wire' },
      });
    }

    const body = result.body;
    let rawEvents: readonly unknown[];
    let hasMore = false;
    if (Array.isArray(body)) {
      rawEvents = body;
    } else if (isPlainObject(body) && Array.isArray(body['events'])) {
      assertNoUnknownKeys(body, ['events', 'hasMore'], 'events', CHANGES_SUBJECT);
      const rawHasMore = body['hasMore'];
      if (Object.hasOwn(body, 'hasMore') && typeof rawHasMore !== 'boolean') {
        raiseRefusal('validation_error', {
          field: 'events',
          subject: CHANGES_SUBJECT,
          detail: { stage: 'wire' },
        });
      }
      rawEvents = body['events'];
      hasMore = rawHasMore === true;
    } else {
      raiseRefusal('validation_error', {
        field: 'events',
        subject: CHANGES_SUBJECT,
        detail: { stage: 'wire' },
      });
    }

    const eventsMax = getLimitNumber('gnosis_change_batch_events_max');
    const bytesMax = getLimitNumber('gnosis_change_batch_bytes_max');
    const events: ChangeEvent[] = [];
    let bytes = 0;
    let lastRawCursor: string | null = null;

    for (const rawEvent of rawEvents) {
      if (events.length + 1 > eventsMax) {
        raiseRefusal('payload_too_large', {
          field: 'events',
          subject: CHANGES_SUBJECT,
          detail: { stage: 'batch', eventCount: events.length + 1 },
        });
      }
      if (!isPlainObject(rawEvent)) {
        raiseRefusal('validation_error', {
          field: 'event',
          subject: CHANGES_SUBJECT,
          detail: { stage: 'batch' },
        });
      }
      assertMaxDepth(rawEvent, MAX_WIRE_DEPTH, 'event', CHANGES_SUBJECT);
      assertNoUnknownKeys(
        rawEvent,
        ['cursor', 'kind', 'revision', 'payload'],
        'event',
        CHANGES_SUBJECT,
      );
      const rawCursor = rawEvent['cursor'];
      if (
        typeof rawCursor !== 'string' ||
        rawCursor.length === 0 ||
        Buffer.byteLength(rawCursor, 'utf8') > 2048 ||
        /[\0\r\n]/.test(rawCursor)
      ) {
        raiseRefusal('validation_error', {
          field: 'cursor',
          subject: CHANGES_SUBJECT,
          detail: { stage: 'batch' },
        });
      }
      const kind = rawEvent['kind'];
      if (!isNonEmptyString(kind)) {
        raiseRefusal('validation_error', {
          field: 'kind',
          subject: CHANGES_SUBJECT,
          detail: { stage: 'batch' },
        });
      }
      let revision: string | undefined;
      if (Object.hasOwn(rawEvent, 'revision') && rawEvent['revision'] !== undefined) {
        if (!isNonEmptyString(rawEvent['revision'])) {
          raiseRefusal('validation_error', {
            field: 'revision',
            subject: CHANGES_SUBJECT,
            detail: { stage: 'batch' },
          });
        }
        revision = rawEvent['revision'];
      }
      let payload: Readonly<Record<string, unknown>> = {};
      if (Object.hasOwn(rawEvent, 'payload') && rawEvent['payload'] !== undefined) {
        const rawPayload = rawEvent['payload'];
        if (!isPlainObject(rawPayload)) {
          raiseRefusal('validation_error', {
            field: 'payload',
            subject: CHANGES_SUBJECT,
            detail: { stage: 'batch' },
          });
        }
        assertMaxDepth(rawPayload, MAX_WIRE_DEPTH, 'payload', CHANGES_SUBJECT);
        payload = rawPayload;
      }

      const previousCursor = lastRawCursor ?? wireSince;
      if (
        previousCursor !== null &&
        compareUpstreamCursors(rawCursor, previousCursor) <= 0
      ) {
        raiseRefusal('validation_error', {
          field: 'cursor',
          subject: CHANGES_SUBJECT,
          detail: { stage: 'batch' },
        });
      }
      lastRawCursor = rawCursor;

      const eventBytes = serializedJsonBytes(rawEvent, 'event', CHANGES_SUBJECT);
      if (bytes + eventBytes > bytesMax) {
        raiseRefusal('payload_too_large', {
          field: 'bytes',
          subject: CHANGES_SUBJECT,
          detail: { stage: 'batch', bytes: bytes + eventBytes },
        });
      }
      bytes += eventBytes;

      const encodedCursor = this.#codec.encode({
        tenantId: input.tenantId,
        wikiId: input.wikiId,
        upstreamCursor: rawCursor,
      });
      events.push({
        cursor: encodedCursor,
        kind,
        ...(revision !== undefined ? { revision } : {}),
        payload: deepCloneFreeze(payload),
      });
    }

    let nextCursor: FeedCursor;
    if (events.length > 0) {
      nextCursor = events[events.length - 1]!.cursor;
    } else if (input.since !== null) {
      nextCursor = input.since.token;
    } else {
      nextCursor = this.#codec.encode({
        tenantId: input.tenantId,
        wikiId: input.wikiId,
        upstreamCursor: '',
      });
    }

    return {
      wikiId: input.wikiId,
      nextCursor,
      events,
      hasMore,
    };
  }
}
