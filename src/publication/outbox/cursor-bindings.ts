import type {
  FeedCursor,
  Outcome,
} from '../ports/publication-port.ts';
import type { CursorBinding } from '../ports/publication-store-adapter.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';

const CURSOR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@+=~-]*$/;

export function isWellFormedCursor(value: unknown): value is FeedCursor {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 256 &&
    CURSOR_PATTERN.test(value)
  );
}

function compactFeedBindings(input: {
  readonly bindings: ReadonlyMap<string, CursorBinding>;
  readonly retainedCursors: ReadonlySet<FeedCursor>;
  readonly headCursor: FeedCursor;
  readonly previousHead?: FeedCursor;
  readonly maxPrunedSequence?: number;
  readonly rowsMax: number;
  readonly bytesMax?: number;
}): CursorBinding[] {
  const retained: CursorBinding[] = [];
  const pruned: Array<{ readonly binding: CursorBinding; readonly order: number }> = [];
  let order = 0;
  const maxPrunedSequence = input.maxPrunedSequence ?? 0;
  for (const [cursor, binding] of input.bindings) {
    const isCurrentHead = cursor === input.headCursor;
    const isRetainedEventCursor = input.retainedCursors.has(cursor as FeedCursor);
    const isSafePreviousHead =
      input.previousHead !== undefined &&
      cursor === input.previousHead &&
      binding.sequence >= maxPrunedSequence;
    const shouldBeRetained =
      isCurrentHead || isRetainedEventCursor || isSafePreviousHead;
    const normalized =
      binding.retained === shouldBeRetained
        ? binding
        : { ...binding, retained: shouldBeRetained };
    if (shouldBeRetained) retained.push(normalized);
    else pruned.push({ binding: normalized, order });
    order += 1;
  }
  // Retained bindings are structurally bounded by the bounded event window plus
  // the current head and (when still safe relative to the retained event log)
  // the immediately previous head binding (at most 2 head bindings). Older
  // head-only/orphan bindings and pruned event cursors are demoted to pruned
  // and capped (both count and, when supplied, bytes) so repeated head-only
  // nextCursor batches cannot grow stored bindings without bound while an
  // empty/head-only batch's nextCursor stays valid for the next incremental
  // pull.
  pruned.sort(
    (a, b) => b.binding.sequence - a.binding.sequence || b.order - a.order,
  );
  const cap = Math.max(input.rowsMax * 2, 64);
  const keptPruned: CursorBinding[] = [];
  // JSON array framing bytes for '[' and ']'; each added element contributes
  // its own serialized bytes plus one comma separator after the first.
  let usedBytes = 2;
  for (const entry of pruned) {
    if (keptPruned.length >= cap) break;
    if (input.bytesMax !== undefined) {
      const bindingBytes = Buffer.byteLength(JSON.stringify(entry.binding), 'utf8');
      const separatorBytes = keptPruned.length > 0 ? 1 : 0;
      if (usedBytes + bindingBytes + separatorBytes > input.bytesMax) {
        break;
      }
      usedBytes += bindingBytes + separatorBytes;
    }
    keptPruned.push(entry.binding);
  }
  return [...retained, ...keptPruned].sort((a, b) => a.sequence - b.sequence);
}

export function normalizeFeedBindings(input: {
  readonly bindings: ReadonlyMap<string, CursorBinding>;
  readonly retainedCursors: ReadonlySet<FeedCursor>;
  readonly headCursor: FeedCursor;
  readonly previousHead?: FeedCursor;
  readonly maxPrunedSequence?: number;
  readonly rowsMax: number;
  readonly bytesMax?: number;
}): CursorBinding[] {
  return compactFeedBindings(input);
}

export class CursorValidator {
  validate(input: {
    readonly wikiId: string;
    readonly since: FeedCursor | undefined;
    readonly bindings: readonly CursorBinding[];
  }): Outcome<'ok'> {
    if (input.since === undefined) return okOutcome('ok');
    if (!isWellFormedCursor(input.since)) {
      return refuseOutcome('cursor_invalid', {
        field: 'cursor',
        subject: input.wikiId,
      });
    }
    const binding = input.bindings.find(
      (candidate) => candidate.wikiId === input.wikiId && candidate.cursor === input.since,
    );
    if (!binding) {
      return refuseOutcome('cursor_invalid', {
        field: 'cursor',
        subject: input.wikiId,
      });
    }
    if (!binding.retained) {
      return refuseOutcome('resync_required', {
        field: 'cursor',
        subject: input.wikiId,
      });
    }
    return okOutcome('ok');
  }
}
