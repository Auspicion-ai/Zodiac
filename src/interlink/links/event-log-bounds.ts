import type { PublishedChangeEvent } from '../../publication/ports/publication-port.ts';
import { isIsoDateString } from '../../shared/validation.ts';
import type { InterlinkLimitsAdapter } from '../bounds/limits-adapter.ts';
import type { PublishedCursor } from '../ports/interlink-port.ts';
import {
  safeGet,
  safeGetOk,
  safeKeys,
  safePlainObject,
  type ValidationResult,
  valid,
  validationFailure,
} from '../errors/input-validation.ts';
import { refuse } from '../errors/refusal-mapping.ts';

export interface EventLogBounds {
  rowsMax(): number;
  bytesMax(): number;
}

export class EventLogBoundsImpl implements EventLogBounds {
  readonly #limits: InterlinkLimitsAdapter;

  constructor(limits: InterlinkLimitsAdapter) {
    this.#limits = limits;
  }

  rowsMax(): number {
    return this.#limits.publicationEventLogRowsMax();
  }

  bytesMax(): number {
    return this.#limits.publicationEventLogBytesMax();
  }
}

export interface ChangeEventLimits {
  publicationEventLogRowsMax(): number;
  publicationEventLogBytesMax(): number;
  jsonRequestBodyBytesMax(): number;
}

const EVENT_KEYS = [
  'wikiId',
  'cursor',
  'sequence',
  'kind',
  'revision',
  'enqueuedAt',
  'releasedAt',
] as const;
const EVENT_REQUIRED = ['wikiId', 'cursor', 'sequence', 'kind', 'enqueuedAt', 'releasedAt'] as const;

export function validatePublishedChangeEvents(input: {
  readonly rawEvents: unknown;
  readonly expectedWikiId: string;
  readonly limits: ChangeEventLimits;
}): ValidationResult<readonly PublishedChangeEvent[]> {
  const { rawEvents, expectedWikiId, limits } = input;
  if (!Array.isArray(rawEvents)) return validationFailure('events');
  if (rawEvents.length > limits.publicationEventLogRowsMax()) {
    return validationFailure('events', 'payload_too_large');
  }
  const maxFieldBytes = limits.jsonRequestBodyBytesMax();
  const maxBytes = limits.publicationEventLogBytesMax();
  const out: PublishedChangeEvent[] = [];
  let totalBytes = 2;
  let previousSequence = 0;

  for (let index = 0; index < rawEvents.length; index += 1) {
    const raw = rawEvents[index];
    const event = safePlainObject(raw);
    if (!event) return validationFailure('events');
    const keys = safeKeys(event);
    if (!keys) return validationFailure('events');
    const allowed = new Set<string>(EVENT_KEYS);
    for (const key of keys) {
      if (!allowed.has(key)) return validationFailure('events');
      if (!safeGetOk(event, key).ok) return validationFailure('events');
    }
    for (const key of EVENT_REQUIRED) {
      if (!keys.includes(key)) return validationFailure('events');
    }
    const wikiId = safeGet(event, 'wikiId');
    const cursor = safeGet(event, 'cursor');
    const sequence = safeGet(event, 'sequence');
    const kind = safeGet(event, 'kind');
    const revision = safeGet(event, 'revision');
    const enqueuedAt = safeGet(event, 'enqueuedAt');
    const releasedAt = safeGet(event, 'releasedAt');

    if (typeof wikiId !== 'string' || wikiId.length === 0 || wikiId !== expectedWikiId) {
      return validationFailure('events');
    }
    if (typeof cursor !== 'string' || cursor.trim().length === 0 || /[\0\r\n]/.test(cursor)) {
      return validationFailure('events');
    }
    if (Buffer.byteLength(cursor, 'utf8') > maxFieldBytes) {
      return validationFailure('events', 'payload_too_large');
    }
    if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence <= 0) {
      return validationFailure('events');
    }
    if (sequence <= previousSequence) return validationFailure('events');
    previousSequence = sequence;
    if (typeof kind !== 'string' || kind.trim().length === 0) {
      return validationFailure('events');
    }
    if (Buffer.byteLength(kind, 'utf8') > maxFieldBytes) {
      return validationFailure('events', 'payload_too_large');
    }
    if (revision !== undefined) {
      if (typeof revision !== 'string') return validationFailure('events');
      if (Buffer.byteLength(revision, 'utf8') > maxFieldBytes) {
        return validationFailure('events', 'payload_too_large');
      }
    }
    if (!isIsoDateString(enqueuedAt) || !isIsoDateString(releasedAt)) {
      return validationFailure('events');
    }
    const sanitized: PublishedChangeEvent = {
      wikiId,
      cursor: cursor as PublishedCursor,
      sequence,
      kind,
      ...(revision !== undefined ? { revision } : {}),
      enqueuedAt,
      releasedAt,
    };
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(sanitized), 'utf8');
    } catch {
      return validationFailure('events');
    }
    totalBytes += bytes + (index > 0 ? 1 : 0);
    if (totalBytes > maxBytes) return validationFailure('events', 'payload_too_large');
    out.push(sanitized);
  }
  return valid(out);
}

export function mapEventValidationFailure(
  failure: { readonly ok: false; readonly refusal: string; readonly field?: string },
  subject?: string,
): ReturnType<typeof refuse> {
  const refusal = failure.refusal === 'payload_too_large' ? 'payload_too_large' : 'internal_error';
  return refuse(refusal, {
    ...(failure.field !== undefined ? { field: failure.field } : {}),
    ...(subject !== undefined ? { subject } : {}),
  });
}
