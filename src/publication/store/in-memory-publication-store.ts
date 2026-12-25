import type {
  DeletionSweepStatus,
  DiscoveryAdvertisementRecord,
  FeedBaseline,
  FeedCursor,
  NotificationBatch,
  Outcome,
  PublicationRecord,
  PublishedChangeEvent,
  RestoreGateClosureDirective,
} from '../ports/publication-port.ts';
import type {
  AppendOutboxInput,
  AppendOutboxResult,
  BeginDeletionInput,
  CloseWikiForRestoreInput,
  NotificationBatchBounds,
  PublicationStoreAdapter,
  PublicationStoreFaultContext,
  PublicationStoreFaultHook,
  PublicationStoreFaultPoint,
  PublicationStoreFaultResult,
  PublicationStoreSnapshot,
  ReplaceFeedBaselineInput,
  ReplaceFeedBaselineResult,
  SaveSweepStepInput,
  StoredFeedState,
  StoredOutboxEvent,
  CursorBinding,
} from '../ports/publication-store-adapter.ts';
import { okOutcome, refuseOutcome, sanitizeRefusal } from '../errors/refusal-mapping.ts';
import { defaultPublicationRecord } from '../one-way-publication/record.ts';
import { normalizeFeedBindings } from '../outbox/cursor-bindings.ts';
import {
  planNotificationBatchSave,
  resolveNotificationBatchBounds,
} from '../notifications/batch-bounds.ts';
import {
  checkStoreKeyPaths,
  isJsonSafeStoreKey,
  jsonSafeRefusal,
  readOwnDataPath,
  storeFieldRefusal,
  validateJsonSafeObject,
  type StoreKeyPathCheck,
} from './json-safe.ts';

interface InternalState {
  records: Map<string, PublicationRecord>;
  feeds: Map<string, StoredFeedState>;
  notifications: Map<string, NotificationBatch[]>;
  discoveries: Map<string, DiscoveryAdvertisementRecord>;
  directives: Map<string, RestoreGateClosureDirective>;
  restoreMarkers: Set<string>;
}

function cloneState(state: InternalState): InternalState {
  return {
    records: structuredClone(state.records),
    feeds: structuredClone(state.feeds),
    notifications: structuredClone(state.notifications),
    discoveries: structuredClone(state.discoveries),
    directives: structuredClone(state.directives),
    restoreMarkers: new Set(state.restoreMarkers),
  };
}

function defaultFeed(): StoredFeedState {
  return { headCursor: null, sequence: 0, events: [], cursorBindings: [] };
}

function markerKey(restoreId: string, wikiId: string): string {
  return `${restoreId}\u0000${wikiId}`;
}

function eventBytes(events: readonly StoredOutboxEvent[]): number {
  return Buffer.byteLength(JSON.stringify(events), 'utf8');
}

const WIKI_ID_CHECK: StoreKeyPathCheck = { path: ['wikiId'], field: 'wikiId' };
const RESTORE_ID_CHECK: StoreKeyPathCheck = {
  path: ['restoreId'],
  field: 'restoreId',
};
const BATCH_ID_CHECK: StoreKeyPathCheck = {
  path: ['batchId'],
  field: 'batchId',
};

function validateBatchIdentity(
  batch: unknown,
): Outcome<never> | undefined {
  if (batch === null || typeof batch !== 'object' || Array.isArray(batch)) {
    return storeFieldRefusal('batch');
  }
  const value = batch as Record<string, unknown>;
  if (!isJsonSafeStoreKey(value.wikiId)) return storeFieldRefusal('batch');
  if (!Array.isArray(value.events)) return storeFieldRefusal('batch');
  for (const event of value.events) {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      return storeFieldRefusal('batch');
    }
    if (!isJsonSafeStoreKey((event as Record<string, unknown>).cursor)) {
      return storeFieldRefusal('batch');
    }
  }
  if (!isJsonSafeStoreKey(value.nextCursor)) return storeFieldRefusal('batch');
  return undefined;
}

function validateNotificationEvents(
  events: unknown,
): Outcome<never> | undefined {
  if (!Array.isArray(events)) return storeFieldRefusal('batch');
  for (const event of events) {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      return storeFieldRefusal('batch');
    }
    if (!isJsonSafeStoreKey((event as Record<string, unknown>).cursor)) {
      return storeFieldRefusal('batch');
    }
  }
  return undefined;
}

function precheckBatchIds(input: unknown): Outcome<never> | undefined {
  const read = readOwnDataPath(input, ['batchIds']);
  if (!read.readable || !read.present) return undefined;
  try {
    if (!Array.isArray(read.value)) return storeFieldRefusal('batchIds');
    const list = read.value as unknown[];
    // Proxy get traps may throw on `length`; catch and fail closed with the
    // canonical field token rather than letting a raw error escape.
    const length = Reflect.get(list, 'length') as unknown;
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0
    ) {
      return storeFieldRefusal('batchIds');
    }
    for (let index = 0; index < length; index += 1) {
      const item = readOwnDataPath(list, [String(index)]);
      if (!item.readable || !item.present) return undefined;
      if (!isJsonSafeStoreKey(item.value)) return storeFieldRefusal('batchIds');
    }
    return undefined;
  } catch {
    return storeFieldRefusal('batchIds');
  }
}

function bindingsMap(bindings: readonly CursorBinding[]): Map<string, CursorBinding> {
  const map = new Map<string, CursorBinding>();
  for (const binding of bindings) map.set(binding.cursor, binding);
  return map;
}

function applyFeedBounds(input: {
  readonly wikiId: string;
  readonly headCursor: FeedCursor;
  readonly events: StoredOutboxEvent[];
  readonly bindings: Map<string, CursorBinding>;
  readonly rowsMax: number;
  readonly bytesMax: number;
}): {
  readonly events: StoredOutboxEvent[];
  readonly prunedCursors: FeedCursor[];
  readonly maxPrunedSequence: number;
} {
  const events = [...input.events];
  const prunedCursors: FeedCursor[] = [];
  let maxPrunedSequence = 0;
  while (
    events.length > 0 &&
    (events.length > input.rowsMax || eventBytes(events) > input.bytesMax)
  ) {
    const oldest = events.shift();
    if (!oldest) break;
    prunedCursors.push(oldest.cursor);
    maxPrunedSequence = Math.max(maxPrunedSequence, oldest.sequence);
    if (oldest.cursor !== input.headCursor) {
      const existing = input.bindings.get(oldest.cursor);
      if (existing) {
        input.bindings.set(oldest.cursor, { ...existing, retained: false });
      }
    }
  }
  return { events, prunedCursors, maxPrunedSequence };
}

function makeEvent(input: {
  readonly wikiId: string;
  readonly cursor: FeedCursor;
  readonly sequence: number;
  readonly kind: string;
  readonly revision?: string;
  readonly now: string;
  readonly releaseDelaySeconds: number;
}): StoredOutboxEvent {
  const releasedAt = new Date(
    Date.parse(input.now) + input.releaseDelaySeconds * 1000,
  ).toISOString();
  return {
    wikiId: input.wikiId,
    cursor: input.cursor,
    sequence: input.sequence,
    kind: input.kind,
    ...(input.revision !== undefined ? { revision: input.revision } : {}),
    enqueuedAt: input.now,
    releasedAt,
  };
}

export class InMemoryPublicationStore implements PublicationStoreAdapter {
  readonly kind = 'in_memory_reference' as const;
  #state: InternalState = {
    records: new Map(),
    feeds: new Map(),
    notifications: new Map(),
    discoveries: new Map(),
    directives: new Map(),
    restoreMarkers: new Set(),
  };
  readonly #hooks = new Map<PublicationStoreFaultPoint, PublicationStoreFaultHook>();

  constructor(snapshot?: PublicationStoreSnapshot) {
    if (snapshot !== undefined) this.importSnapshot(snapshot);
  }

  async #callHook(
    point: PublicationStoreFaultPoint,
    context: Omit<PublicationStoreFaultContext, 'point'>,
  ): Promise<PublicationStoreFaultResult | undefined> {
    const hook = this.#hooks.get(point);
    if (!hook) return undefined;
    return await hook({ point, ...context });
  }

  async #transaction<T>(
    point: PublicationStoreFaultPoint,
    context: Omit<PublicationStoreFaultContext, 'point'>,
    fn: () => Outcome<T> | Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    let hookResult: PublicationStoreFaultResult | undefined;
    try {
      hookResult = await this.#callHook(point, context);
    } catch {
      return refuseOutcome('internal_error', { field: 'store' });
    }
    if (hookResult !== undefined && 'fail' in hookResult && hookResult.fail) {
      return refuseOutcome(sanitizeRefusal(hookResult.refusal, 'internal_error'), {
        field: hookResult.field ?? 'store',
      });
    }
    const snapshot = cloneState(this.#state);
    try {
      const result = await fn();
      if (!result.ok) {
        this.#state = snapshot;
      }
      return result;
    } catch {
      this.#state = snapshot;
      return refuseOutcome('internal_error', { field: 'store' });
    }
  }

  async load(wikiId: string): Promise<PublicationRecord | null> {
    if (!isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store load unavailable');
    }
    const hook = this.#hooks.get('load');
    if (hook) {
      try {
        const res = await hook({ point: 'load', wikiId });
        if (res !== undefined && 'fail' in res && res.fail) {
          throw new Error('publication store load unavailable');
        }
      } catch {
        throw new Error('publication store load unavailable');
      }
    }
    const record = this.#state.records.get(wikiId);
    return record ? structuredClone(record) : null;
  }

  async saveRecord(input: {
    readonly wikiId: string;
    readonly expectedRevision: number;
    readonly record: PublicationRecord;
  }): Promise<Outcome<PublicationRecord>> {
    const recordWikiCheck: StoreKeyPathCheck = {
      path: ['record', 'wikiId'],
      field: 'wikiId',
    };
    const checks = [WIKI_ID_CHECK, recordWikiCheck];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'record');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    if (
      input.record === null ||
      typeof input.record !== 'object' ||
      Array.isArray(input.record)
    ) {
      return storeFieldRefusal('record');
    }
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#transaction('saveRecord', { wikiId: input.wikiId }, () => {
      const current = this.#state.records.get(input.wikiId);
      const currentRevision = current?.revision ?? 1;
      if (currentRevision !== input.expectedRevision) {
        return refuseOutcome('validation_error', { field: 'attempt' });
      }
      const saved = structuredClone(input.record);
      this.#state.records.set(input.wikiId, saved);
      return okOutcome(structuredClone(saved));
    });
  }

  async beginDeletion(input: BeginDeletionInput): Promise<Outcome<PublicationRecord>> {
    const precheck = checkStoreKeyPaths(input, [WIKI_ID_CHECK], false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, [WIKI_ID_CHECK], true);
    if (postcheck) return postcheck;
    return this.#transaction('beginDeletion', { wikiId: input.wikiId }, () => {
      const current = this.#state.records.get(input.wikiId);
      if (current?.deletion) {
        return okOutcome(structuredClone(current));
      }
      const base =
        current ??
        defaultPublicationRecord({
          wikiId: input.wikiId,
          tenantId: input.tenantId,
          encryptionLevel: input.encryptionLevel,
          now: input.requestedAt,
        });
      if (base.revision !== input.expectedRevision) {
        return refuseOutcome('validation_error', { field: 'attempt' });
      }
      const revision = base.revision + 1;
      const closure = {
        ...input.closure,
        state: 'closed' as const,
        tombstoned: true,
        reason: 'deletion' as const,
        publicationRevision: revision,
        closedAt: input.requestedAt,
        tombstoneId: input.tombstoneId,
      };
      const deletion = {
        sweepId: input.sweepId,
        wikiId: input.wikiId,
        tenantId: base.tenantId,
        state: 'requested' as const,
        requestedAt: input.requestedAt,
        retentionWindowDays: input.retentionWindowDays,
        earliestFinalizeAt: input.earliestFinalizeAt,
        gateClosed: true,
        sweepInitialized: true,
        steps: structuredClone(input.steps),
        catalogPublicRowsWithdrawn: false,
        privateRowsPurged: false,
        discoveryWithdrawn: input.discoveryWithdrawn,
        tombstonePropagation: 'pending' as const,
        completionBlockedBy: [...input.completionBlockedBy],
      };
      const next: PublicationRecord = {
        ...base,
        encryptionLevel: input.encryptionLevel,
        revision,
        pendingTransition: null,
        closure,
        publicProjection: { state: 'withdrawn' },
        factSheet: base.factSheet.factSheetRef
          ? { state: 'withdrawn', factSheetRef: base.factSheet.factSheetRef }
          : { state: 'withdrawn' },
        deletion,
        updatedAt: input.requestedAt,
      };
      this.#state.records.set(input.wikiId, structuredClone(next));
      return okOutcome(structuredClone(next));
    });
  }

  async saveSweepStep(input: SaveSweepStepInput): Promise<Outcome<DeletionSweepStatus>> {
    const precheck = checkStoreKeyPaths(input, [WIKI_ID_CHECK], false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, [WIKI_ID_CHECK], true);
    if (postcheck) return postcheck;
    return this.#transaction(
      'saveSweepStep',
      { wikiId: input.wikiId, step: input.step },
      () => {
        const current = this.#state.records.get(input.wikiId);
        if (!current || !current.deletion) {
          return refuseOutcome('validation_error', { field: 'state' });
        }
        if (current.revision !== input.expectedRevision) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const deletion = current.deletion;
        const existingStep = deletion.steps.find((s) => s.step === input.step);
        if (!existingStep) {
          return refuseOutcome('validation_error', { field: 'state' });
        }
        if (existingStep.attempts !== input.expectedStepAttempts) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const nextStep = {
          step: input.step,
          status: input.status,
          attempts: input.attempts,
          ...(input.lastRefusal !== undefined ? { lastRefusal: input.lastRefusal } : {}),
          ...(input.blockedBy !== undefined ? { blockedBy: input.blockedBy } : {}),
          updatedAt: input.updatedAt,
        };
        const steps = deletion.steps.map((step) =>
          step.step === input.step ? nextStep : step,
        );
        const patch = input.patch ?? {};
        const statusPatch = input.statusPatch ?? {};
        const nextPropagation = statusPatch.tombstonePropagation ?? patch.tombstonePropagation ?? deletion.tombstonePropagation;
        let nextAuditRef = statusPatch.tombstoneAuditRef ?? patch.tombstoneAuditRef ?? deletion.tombstoneAuditRef;
        if (nextPropagation === 'propagated' && statusPatch.tombstoneAuditRef === undefined && patch.tombstoneAuditRef === undefined) {
          nextAuditRef = undefined;
        }
        const revision = current.revision + 1;
        const closure = {
          ...current.closure,
          publicationRevision: revision,
        };
        const nextDeletion = {
          ...deletion,
          state: statusPatch.state ?? deletion.state,
          ...(statusPatch.completedAt !== undefined
            ? { completedAt: statusPatch.completedAt }
            : deletion.completedAt !== undefined
              ? { completedAt: deletion.completedAt }
              : {}),
          steps,
          catalogPublicRowsWithdrawn:
            patch.catalogPublicRowsWithdrawn ?? deletion.catalogPublicRowsWithdrawn,
          privateRowsPurged: patch.privateRowsPurged ?? deletion.privateRowsPurged,
          discoveryWithdrawn: patch.discoveryWithdrawn ?? deletion.discoveryWithdrawn,
          tombstonePropagation: nextPropagation,
          ...(nextAuditRef !== undefined ? { tombstoneAuditRef: nextAuditRef } : {}),
          completionBlockedBy: statusPatch.completionBlockedBy
            ? [...statusPatch.completionBlockedBy]
            : deletion.completionBlockedBy,
          ...(patch.keyState !== undefined
            ? { keyState: patch.keyState }
            : deletion.keyState !== undefined
              ? { keyState: deletion.keyState }
              : {}),
        };
        const next: PublicationRecord = {
          ...current,
          revision,
          closure,
          deletion: nextDeletion,
          updatedAt: input.updatedAt,
        };
        this.#state.records.set(input.wikiId, structuredClone(next));
        return okOutcome(structuredClone(nextDeletion));
      },
    );
  }

  async loadFeed(wikiId: string): Promise<StoredFeedState> {
    if (!isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store unavailable');
    }
    const feed = this.#state.feeds.get(wikiId) ?? defaultFeed();
    return structuredClone(feed);
  }

  async appendOutbox(input: AppendOutboxInput): Promise<Outcome<AppendOutboxResult>> {
    const checks: readonly StoreKeyPathCheck[] = [
      WIKI_ID_CHECK,
      { path: ['expectedHead'], field: 'expectedHead', allowNull: true },
      { path: ['since'], field: 'since', allowUndefined: true },
    ];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'batch');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    const batchCheck = validateBatchIdentity(input.batch);
    if (batchCheck) return batchCheck;
    return this.#transaction<AppendOutboxResult>('appendOutbox', { wikiId: input.wikiId }, () => {
      const current = this.#state.feeds.get(input.wikiId) ?? defaultFeed();
      if (current.headCursor !== input.expectedHead) {
        return refuseOutcome('validation_error', { field: 'attempt' });
      }
      const eventMap = new Map<string, StoredOutboxEvent>();
      for (const event of current.events) eventMap.set(event.cursor, structuredClone(event));
      const bindings = bindingsMap(current.cursorBindings);
      let sequence = current.sequence;
      const newEvents: StoredOutboxEvent[] = [];
      for (const raw of input.batch.events) {
        const cursor = raw.cursor as unknown as FeedCursor;
        if (bindings.has(cursor)) continue;
        sequence += 1;
        const event = makeEvent({
          wikiId: input.wikiId,
          cursor,
          sequence,
          kind: raw.kind,
          ...(typeof raw.revision === 'string' ? { revision: raw.revision } : {}),
          now: input.now,
          releaseDelaySeconds: input.releaseDelaySeconds,
        });
        newEvents.push(event);
        eventMap.set(cursor, event);
        bindings.set(cursor, {
          wikiId: input.wikiId,
          cursor,
          sequence,
          retained: true,
        });
      }
      const nextHead = input.batch.nextCursor as unknown as FeedCursor;
      const headChanged = current.headCursor !== nextHead;
      if (newEvents.length === 0 && !headChanged) {
        const unchanged: AppendOutboxResult = {
          headCursor: nextHead,
          sequence: current.sequence,
          appendedEvents: [],
          prunedCursors: [],
          changed: false,
        };
        return okOutcome(unchanged);
      }
      bindings.set(nextHead, {
        wikiId: input.wikiId,
        cursor: nextHead,
        sequence,
        retained: true,
      });
      const bounded = applyFeedBounds({
        wikiId: input.wikiId,
        headCursor: nextHead,
        events: [...eventMap.values()].sort((a, b) => a.sequence - b.sequence),
        bindings,
        rowsMax: input.rowsMax,
        bytesMax: input.bytesMax,
      });
      const retainedCursors = new Set(bounded.events.map((e) => e.cursor));
      const previousHead =
        current.headCursor !== null && current.headCursor !== nextHead
          ? current.headCursor
          : undefined;
      const nextFeed: StoredFeedState = {
        headCursor: nextHead,
        sequence,
        events: bounded.events,
        cursorBindings: normalizeFeedBindings({
          bindings,
          retainedCursors,
          headCursor: nextHead,
          ...(previousHead !== undefined ? { previousHead } : {}),
          maxPrunedSequence: bounded.maxPrunedSequence,
          rowsMax: input.rowsMax,
          bytesMax: input.bytesMax,
        }),
      };
      if (input.since !== undefined) {
        const sinceBinding = nextFeed.cursorBindings.find(
          (binding) => binding.cursor === input.since,
        );
        if (!sinceBinding || !sinceBinding.retained) {
          return refuseOutcome('resync_required', { field: 'cursor' });
        }
      }
      this.#state.feeds.set(input.wikiId, structuredClone(nextFeed));
      const appendedEvents: PublishedChangeEvent[] = newEvents
        .filter((event) => retainedCursors.has(event.cursor))
        .map((event) => ({
          wikiId: event.wikiId,
          cursor: event.cursor,
          sequence: event.sequence,
          kind: event.kind,
          ...(event.revision !== undefined ? { revision: event.revision } : {}),
          enqueuedAt: event.enqueuedAt,
          releasedAt: event.releasedAt,
        }));
      const result: AppendOutboxResult = {
        headCursor: nextHead,
        sequence,
        appendedEvents,
        prunedCursors: bounded.prunedCursors,
        changed: true,
      };
      return okOutcome(result);
    });
  }

  async replaceFeedBaseline(
    input: ReplaceFeedBaselineInput,
  ): Promise<Outcome<ReplaceFeedBaselineResult>> {
    const checks: readonly StoreKeyPathCheck[] = [
      WIKI_ID_CHECK,
      { path: ['expectedHead'], field: 'expectedHead', allowNull: true },
    ];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'batch');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    const batchCheck = validateBatchIdentity(input.batch);
    if (batchCheck) return batchCheck;
    return this.#transaction<ReplaceFeedBaselineResult>('replaceFeedBaseline', { wikiId: input.wikiId }, () => {
      const current = this.#state.feeds.get(input.wikiId) ?? defaultFeed();
      if (current.headCursor !== input.expectedHead) {
        return refuseOutcome('validation_error', { field: 'attempt' });
      }
      const bindings = new Map<string, CursorBinding>();
      const eventMap = new Map<string, StoredOutboxEvent>();
      let sequence = 0;
      for (const raw of input.batch.events) {
        const cursor = raw.cursor as unknown as FeedCursor;
        if (bindings.has(cursor)) continue;
        sequence += 1;
        const event = makeEvent({
          wikiId: input.wikiId,
          cursor,
          sequence,
          kind: raw.kind,
          ...(typeof raw.revision === 'string' ? { revision: raw.revision } : {}),
          now: input.now,
          releaseDelaySeconds: input.releaseDelaySeconds,
        });
        eventMap.set(cursor, event);
        bindings.set(cursor, {
          wikiId: input.wikiId,
          cursor,
          sequence,
          retained: true,
        });
      }
      const nextHead = input.batch.nextCursor as unknown as FeedCursor;
      bindings.set(nextHead, {
        wikiId: input.wikiId,
        cursor: nextHead,
        sequence,
        retained: true,
      });
      const bounded = applyFeedBounds({
        wikiId: input.wikiId,
        headCursor: nextHead,
        events: [...eventMap.values()].sort((a, b) => a.sequence - b.sequence),
        bindings,
        rowsMax: input.rowsMax,
        bytesMax: input.bytesMax,
      });
      for (const old of current.cursorBindings) {
        if (old.retained) continue;
        if (!bindings.has(old.cursor)) bindings.set(old.cursor, { ...old });
      }
      const retainedCursors = new Set(bounded.events.map((e) => e.cursor));
      const nextFeed: StoredFeedState = {
        headCursor: nextHead,
        sequence,
        events: bounded.events,
        cursorBindings: normalizeFeedBindings({
          bindings,
          retainedCursors,
          headCursor: nextHead,
          rowsMax: input.rowsMax,
          bytesMax: input.bytesMax,
        }),
      };
      this.#state.feeds.set(input.wikiId, structuredClone(nextFeed));
      const baseline: FeedBaseline = {
        wikiId: input.wikiId,
        headCursor: nextHead,
        sequence,
      };
      return okOutcome({ baseline, events: bounded.events });
    });
  }

  async listEventsAfter(input: {
    readonly wikiId: string;
    readonly since?: FeedCursor;
    readonly limit: number;
  }): Promise<Outcome<{ readonly events: readonly PublishedChangeEvent[]; readonly hasMore: boolean }>> {
    const checks: readonly StoreKeyPathCheck[] = [
      WIKI_ID_CHECK,
      { path: ['since'], field: 'since', allowUndefined: true },
    ];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    const feed = this.#state.feeds.get(input.wikiId) ?? defaultFeed();
    let sinceSequence = 0;
    if (input.since !== undefined) {
      const binding = feed.cursorBindings.find((b) => b.cursor === input.since);
      if (!binding) return refuseOutcome('cursor_invalid', { field: 'cursor' });
      if (!binding.retained) return refuseOutcome('resync_required', { field: 'cursor' });
      sinceSequence = binding.sequence;
    }
    const filtered = feed.events.filter((event) => event.sequence > sinceSequence);
    const page = filtered.slice(0, input.limit).map((event) => ({
      wikiId: event.wikiId,
      cursor: event.cursor,
      sequence: event.sequence,
      kind: event.kind,
      ...(event.revision !== undefined ? { revision: event.revision } : {}),
      enqueuedAt: event.enqueuedAt,
      releasedAt: event.releasedAt,
    }));
    return okOutcome({
      events: page,
      hasMore: filtered.length > input.limit,
    });
  }

  async loadNotificationBatches(wikiId: string): Promise<readonly NotificationBatch[]> {
    if (!isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store unavailable');
    }
    const batches = this.#state.notifications.get(wikiId) ?? [];
    return structuredClone(batches);
  }

  async saveNotificationBatch(
    batch: NotificationBatch,
    bounds?: NotificationBatchBounds,
  ): Promise<Outcome<NotificationBatch>> {
    const checks = [WIKI_ID_CHECK, BATCH_ID_CHECK];
    const precheck = checkStoreKeyPaths(batch, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<NotificationBatch>(batch, 'batch');
    if (!checked.ok) return jsonSafeRefusal(checked);
    batch = checked.value;
    const postcheck = checkStoreKeyPaths(batch, checks, true);
    if (postcheck) return postcheck;
    const eventsCheck = validateNotificationEvents(batch.events);
    if (eventsCheck) return eventsCheck;
    const boundsOutcome = resolveNotificationBatchBounds(bounds);
    if (!boundsOutcome.ok) return boundsOutcome;
    const resolvedBounds = boundsOutcome.value;
    return this.#transaction('saveNotificationBatch', { wikiId: batch.wikiId }, () => {
      const existing = this.#state.notifications.get(batch.wikiId) ?? [];
      const plan = planNotificationBatchSave(existing, batch, resolvedBounds);
      if (plan.kind === 'duplicate') {
        return okOutcome(structuredClone(plan.duplicate));
      }
      if (plan.kind === 'refused') {
        return refuseOutcome('payload_too_large', { field: 'notificationBatch' });
      }
      const next = [...plan.keptBatches, structuredClone(batch)];
      this.#state.notifications.set(batch.wikiId, next);
      return okOutcome(structuredClone(batch));
    });
  }

  async markNotificationDelivered(input: {
    readonly wikiId: string;
    readonly batchId: string;
    readonly deliveredAt: string;
  }): Promise<Outcome<NotificationBatch>> {
    const checks = [WIKI_ID_CHECK, BATCH_ID_CHECK];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#transaction(
      'markNotificationDelivered',
      { wikiId: input.wikiId },
      () => {
        const existing = this.#state.notifications.get(input.wikiId) ?? [];
        const index = existing.findIndex((b) => b.batchId === input.batchId);
        if (index < 0) {
          return refuseOutcome('validation_error', { field: 'batchId' });
        }
        const current = existing[index];
        if (!current) return refuseOutcome('validation_error', { field: 'batchId' });
        if (current.deliveredAt !== undefined) {
          return okOutcome(structuredClone(current));
        }
        const updated: NotificationBatch = { ...current, deliveredAt: input.deliveredAt };
        const next = [...existing];
        next[index] = updated;
        this.#state.notifications.set(input.wikiId, next);
        return okOutcome(structuredClone(updated));
      },
    );
  }

  async markNotificationDeliveries(input: {
    readonly wikiId: string;
    readonly batchIds: readonly string[];
    readonly deliveredAt: string;
  }): Promise<Outcome<readonly NotificationBatch[]>> {
    const precheckWiki = checkStoreKeyPaths(input, [WIKI_ID_CHECK], false);
    if (precheckWiki) return precheckWiki;
    const precheckIds = precheckBatchIds(input);
    if (precheckIds) return precheckIds;
    const checked = validateJsonSafeObject<typeof input>(input, 'batch');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheckWiki = checkStoreKeyPaths(input, [WIKI_ID_CHECK], true);
    if (postcheckWiki) return postcheckWiki;
    if (
      !Array.isArray(input.batchIds) ||
      !input.batchIds.every((batchId) => isJsonSafeStoreKey(batchId))
    ) {
      return storeFieldRefusal('batchIds');
    }
    if (input.batchIds.length === 0) return okOutcome([]);
    const snapshot = cloneState(this.#state);
    try {
      const existing = this.#state.notifications.get(input.wikiId) ?? [];
      const next = [...existing];
      const results: NotificationBatch[] = [];
      for (const batchId of input.batchIds) {
        const fail = await this.#callHook('markNotificationDelivered', {
          wikiId: input.wikiId,
          batchId,
        });
        if (fail !== undefined && 'fail' in fail && fail.fail) {
          this.#state = snapshot;
          return refuseOutcome(sanitizeRefusal(fail.refusal, 'internal_error'), {
            field: fail.field ?? 'store',
          });
        }
        const index = next.findIndex((b) => b.batchId === batchId);
        if (index < 0) {
          this.#state = snapshot;
          return refuseOutcome('validation_error', { field: 'batchId' });
        }
        const current = next[index];
        if (!current) {
          this.#state = snapshot;
          return refuseOutcome('validation_error', { field: 'batchId' });
        }
        if (current.deliveredAt !== undefined) {
          results.push(structuredClone(current));
          continue;
        }
        const updated: NotificationBatch = { ...current, deliveredAt: input.deliveredAt };
        next[index] = updated;
        results.push(structuredClone(updated));
      }
      this.#state.notifications.set(input.wikiId, next);
      return okOutcome(results);
    } catch {
      this.#state = snapshot;
      return refuseOutcome('internal_error', { field: 'store' });
    }
  }

  async loadDiscovery(wikiId: string): Promise<DiscoveryAdvertisementRecord | null> {
    if (!isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store unavailable');
    }
    const record = this.#state.discoveries.get(wikiId);
    return record ? structuredClone(record) : null;
  }

  async saveDiscovery(input: {
    readonly record: DiscoveryAdvertisementRecord;
    readonly expectedPublicationRevision: number;
    readonly requireNoDeletion: boolean;
  }): Promise<Outcome<DiscoveryAdvertisementRecord>> {
    const recordWikiCheck: StoreKeyPathCheck = {
      path: ['record', 'wikiId'],
      field: 'wikiId',
    };
    const checks = [recordWikiCheck];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'record');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    if (
      input.record === null ||
      typeof input.record !== 'object' ||
      Array.isArray(input.record)
    ) {
      return storeFieldRefusal('record');
    }
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#transaction(
      'saveDiscovery',
      { wikiId: input.record.wikiId },
      () => {
        const publication = this.#state.records.get(input.record.wikiId);
        if (!publication) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        if (publication.revision !== input.expectedPublicationRevision) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        if (
          input.requireNoDeletion &&
          (publication.deletion !== null ||
            publication.state !== 'published' ||
            publication.closure.state !== 'open' ||
            publication.closure.tombstoned)
        ) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const saved = structuredClone(input.record);
        this.#state.discoveries.set(input.record.wikiId, saved);
        return okOutcome(structuredClone(saved));
      },
    );
  }

  async loadRestoreDirective(restoreId: string): Promise<RestoreGateClosureDirective | null> {
    if (!isJsonSafeStoreKey(restoreId)) {
      throw new Error('publication store unavailable');
    }
    const directive = this.#state.directives.get(restoreId);
    return directive ? structuredClone(directive) : null;
  }

  async saveRestoreClosureDirective(
    directive: RestoreGateClosureDirective,
  ): Promise<Outcome<RestoreGateClosureDirective>> {
    const checks = [RESTORE_ID_CHECK];
    const precheck = checkStoreKeyPaths(directive, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<RestoreGateClosureDirective>(
      directive,
      'directive',
    );
    if (!checked.ok) return jsonSafeRefusal(checked);
    directive = checked.value;
    const postcheck = checkStoreKeyPaths(directive, checks, true);
    if (postcheck) return postcheck;
    return this.#transaction(
      'saveRestoreClosureDirective',
      { restoreId: directive.restoreId },
      () => {
        this.#state.directives.set(directive.restoreId, structuredClone(directive));
        return okOutcome(structuredClone(directive));
      },
    );
  }

  async closeWikiForRestore(
    input: CloseWikiForRestoreInput,
  ): Promise<Outcome<PublicationRecord>> {
    const checks = [WIKI_ID_CHECK, RESTORE_ID_CHECK];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#transaction(
      'closeWikiForRestore',
      { wikiId: input.wikiId, restoreId: input.restoreId },
      () => {
        const marker = markerKey(input.restoreId, input.wikiId);
        const existing = this.#state.records.get(input.wikiId);
        const currentlyClosed = !existing
          ? false
          : existing.deletion !== null ||
            existing.closure.tombstoned ||
            (existing.closure.state === 'closed' &&
              existing.closure.reason === 'restore_quarantine');
        if (this.#state.restoreMarkers.has(marker)) {
          if (existing && currentlyClosed) return okOutcome(structuredClone(existing));
          if (!existing) {
            const created = defaultPublicationRecord({
              wikiId: input.wikiId,
              tenantId: 'unassigned',
              encryptionLevel: 'public',
              now: input.closedAt,
            });
            this.#state.records.set(input.wikiId, structuredClone(created));
            return okOutcome(structuredClone(created));
          }
          // Stale marker after a release/reopen: fall through and re-close.
        }
        if (existing && (existing.deletion !== null || existing.closure.tombstoned)) {
          this.#state.restoreMarkers.add(marker);
          return okOutcome(structuredClone(existing));
        }
        if (
          existing &&
          existing.closure.state === 'closed' &&
          existing.closure.reason === 'restore_quarantine'
        ) {
          this.#state.restoreMarkers.add(marker);
          return okOutcome(structuredClone(existing));
        }
        if (existing) {
          const revision = existing.revision + 1;
          const next: PublicationRecord = {
            ...existing,
            revision,
            closure: {
              state: 'closed',
              tombstoned: false,
              reason: 'restore_quarantine',
              publicationRevision: revision,
              closedAt: input.closedAt,
            },
            updatedAt: input.closedAt,
          };
          this.#state.records.set(input.wikiId, structuredClone(next));
          this.#state.restoreMarkers.add(marker);
          return okOutcome(structuredClone(next));
        }
        const base = defaultPublicationRecord({
          wikiId: input.wikiId,
          tenantId: 'unassigned',
          encryptionLevel: 'public',
          now: input.closedAt,
        });
        const revision = base.revision + 1;
        const next: PublicationRecord = {
          ...base,
          revision,
          closure: {
            state: 'closed',
            tombstoned: false,
            reason: 'restore_quarantine',
            publicationRevision: revision,
            closedAt: input.closedAt,
          },
          updatedAt: input.closedAt,
        };
        this.#state.records.set(input.wikiId, structuredClone(next));
        this.#state.restoreMarkers.add(marker);
        return okOutcome(structuredClone(next));
      },
    );
  }

  async isRestoreClosed(restoreId: string, wikiId: string): Promise<boolean> {
    if (!isJsonSafeStoreKey(restoreId) || !isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store unavailable');
    }
    return this.#state.restoreMarkers.has(markerKey(restoreId, wikiId));
  }

  async releaseWikiRestoreClosure(input: {
    readonly wikiId: string;
    readonly restoreId: string;
    readonly updatedAt: string;
  }): Promise<Outcome<PublicationRecord>> {
    const checks = [WIKI_ID_CHECK, RESTORE_ID_CHECK];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#transaction(
      'releaseWikiRestoreClosure',
      { wikiId: input.wikiId, restoreId: input.restoreId },
      () => {
        const existing = this.#state.records.get(input.wikiId);
        if (!existing) {
          return refuseOutcome('wiki_not_found', { field: 'wikiId', subject: input.wikiId });
        }
        const marker = markerKey(input.restoreId, input.wikiId);
        if (!this.#state.restoreMarkers.has(marker)) {
          return refuseOutcome('validation_error', {
            field: 'restoreId',
            subject: input.wikiId,
          });
        }
        if (
          existing.state !== 'published' ||
          existing.deletion !== null ||
          existing.closure.tombstoned ||
          existing.closure.state !== 'closed' ||
          existing.closure.reason !== 'restore_quarantine'
        ) {
          // no-op release (e.g. private or tombstoned): no record/marker mutation
          return okOutcome(structuredClone(existing));
        }
        this.#state.restoreMarkers.delete(marker);
        const otherMarkerRemains = [
          ...this.#state.restoreMarkers,
        ].some((key) => key.endsWith(`\u0000${input.wikiId}`));
        if (otherMarkerRemains) {
          // Another overlapping restore still holds this wiki closed.
          return okOutcome(structuredClone(existing));
        }
        const revision = existing.revision + 1;
        const next: PublicationRecord = {
          ...existing,
          revision,
          closure: {
            state: 'open',
            tombstoned: false,
            publicationRevision: revision,
          },
          updatedAt: input.updatedAt,
        };
        this.#state.records.set(input.wikiId, structuredClone(next));
        return okOutcome(structuredClone(next));
      },
    );
  }

  exportSnapshot(): PublicationStoreSnapshot {
    return {
      version: 1,
      records: [...this.#state.records.entries()].map(([k, v]) => [k, structuredClone(v)]),
      feeds: [...this.#state.feeds.entries()].map(([k, v]) => [k, structuredClone(v)]),
      notifications: [...this.#state.notifications.entries()].map(([k, v]) => [k, structuredClone(v)]),
      discoveries: [...this.#state.discoveries.entries()].map(([k, v]) => [k, structuredClone(v)]),
      directives: [...this.#state.directives.entries()].map(([k, v]) => [k, structuredClone(v)]),
      restoreMarkers: [...this.#state.restoreMarkers],
    };
  }

  importSnapshot(snapshot: PublicationStoreSnapshot): void {
    if (snapshot === null || typeof snapshot !== 'object' || snapshot.version !== 1) {
      throw new Error('invalid publication store snapshot');
    }
    const records = new Map<string, PublicationRecord>();
    for (const [key, record] of snapshot.records) {
      records.set(key, structuredClone(record));
    }
    const feeds = new Map<string, StoredFeedState>();
    for (const [key, feed] of snapshot.feeds) {
      feeds.set(key, structuredClone(feed));
    }
    const notifications = new Map<string, NotificationBatch[]>();
    for (const [key, batches] of snapshot.notifications) {
      notifications.set(key, structuredClone([...batches]));
    }
    const discoveries = new Map<string, DiscoveryAdvertisementRecord>();
    for (const [key, record] of snapshot.discoveries) {
      discoveries.set(key, structuredClone(record));
    }
    const directives = new Map<string, RestoreGateClosureDirective>();
    for (const [key, directive] of snapshot.directives) {
      directives.set(key, structuredClone(directive));
    }
    this.#state = {
      records,
      feeds,
      notifications,
      discoveries,
      directives,
      restoreMarkers: new Set(snapshot.restoreMarkers),
    };
  }

  setFaultHook(point: PublicationStoreFaultPoint, hook: PublicationStoreFaultHook): void {
    this.#hooks.set(point, hook);
  }

  clearFaultHooks(point?: PublicationStoreFaultPoint): void {
    if (point === undefined) this.#hooks.clear();
    else this.#hooks.delete(point);
  }

  mutateRecordForTest(
    wikiId: string,
    mutator: (record: PublicationRecord) => PublicationRecord,
  ): void {
    const current = this.#state.records.get(wikiId);
    if (!current) return;
    this.#state.records.set(wikiId, structuredClone(mutator(structuredClone(current))));
  }
}
