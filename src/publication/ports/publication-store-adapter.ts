import type {
  ChangeBatchResult,
  DeletionCompletionBlocker,
  DeletionStepName,
  DeletionStepStatus,
  DeletionSweepState,
  DeletionSweepStatus,
  DeletionSweepStep,
  DiscoveryAdvertisementRecord,
  EncryptionLevel,
  FeedBaseline,
  FeedCursor,
  KeyRecord,
  NotificationBatch,
  Outcome,
  PublicationRecord,
  PublicationRefusalName,
  PublishedChangeEvent,
  PublicClosureRecord,
  RestoreGateClosureDirective,
  TombstonePropagationState,
} from './publication-port.ts';

export interface StoredOutboxEvent {
  readonly wikiId: string;
  readonly cursor: FeedCursor;
  readonly sequence: number;
  readonly kind: string;
  readonly revision?: string;
  readonly enqueuedAt: string;
  readonly releasedAt: string;
}

export interface CursorBinding {
  readonly wikiId: string;
  readonly cursor: FeedCursor;
  readonly sequence: number;
  readonly retained: boolean;
}

export interface StoredFeedState {
  readonly headCursor: FeedCursor | null;
  readonly sequence: number;
  readonly events: readonly StoredOutboxEvent[];
  readonly cursorBindings: readonly CursorBinding[];
}

export interface BeginDeletionInput {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly expectedRevision: number;
  readonly encryptionLevel: EncryptionLevel;
  readonly sweepId: string;
  readonly tombstoneId: string;
  readonly requestedAt: string;
  readonly retentionWindowDays: number;
  readonly earliestFinalizeAt: string;
  readonly steps: readonly DeletionSweepStep[];
  readonly closure: PublicClosureRecord;
  readonly discoveryWithdrawn: boolean;
  readonly completionBlockedBy: readonly DeletionCompletionBlocker[];
}

export interface SaveSweepStepInput {
  readonly wikiId: string;
  readonly expectedRevision: number;
  readonly expectedStepAttempts: number;
  readonly step: DeletionStepName;
  readonly status: DeletionStepStatus;
  readonly attempts: number;
  readonly lastRefusal?: PublicationRefusalName;
  readonly blockedBy?: DeletionCompletionBlocker;
  readonly updatedAt: string;
  readonly patch?: {
    readonly catalogPublicRowsWithdrawn?: boolean;
    readonly privateRowsPurged?: boolean;
    readonly discoveryWithdrawn?: boolean;
    readonly tombstonePropagation?: TombstonePropagationState;
    readonly tombstoneAuditRef?: string;
    readonly keyState?: KeyRecord['state'];
  };
  readonly statusPatch?: {
    readonly state?: DeletionSweepState;
    readonly completedAt?: string;
    readonly completionBlockedBy?: readonly DeletionCompletionBlocker[];
    readonly tombstonePropagation?: TombstonePropagationState;
    readonly tombstoneAuditRef?: string;
  };
}

export interface AppendOutboxInput {
  readonly wikiId: string;
  readonly expectedHead: FeedCursor | null;
  readonly batch: ChangeBatchResult;
  readonly now: string;
  readonly rowsMax: number;
  readonly bytesMax: number;
  readonly releaseDelaySeconds: number;
  readonly since?: FeedCursor;
}

export interface AppendOutboxResult {
  readonly headCursor: FeedCursor;
  readonly sequence: number;
  readonly appendedEvents: readonly PublishedChangeEvent[];
  readonly prunedCursors: readonly FeedCursor[];
  readonly changed: boolean;
}

export interface ReplaceFeedBaselineInput {
  readonly wikiId: string;
  readonly expectedHead: FeedCursor | null;
  readonly batch: ChangeBatchResult;
  readonly now: string;
  readonly rowsMax: number;
  readonly bytesMax: number;
  readonly releaseDelaySeconds: number;
}

export interface ReplaceFeedBaselineResult {
  readonly baseline: FeedBaseline;
  readonly events: readonly PublishedChangeEvent[];
}

export interface CloseWikiForRestoreInput {
  readonly wikiId: string;
  readonly restoreId: string;
  readonly closedAt: string;
}

export interface NotificationBatchBounds {
  readonly rowsMax: number;
  readonly bytesMax: number;
}

export type PublicationStoreFaultPoint =
  | 'load'
  | 'saveRecord'
  | 'beginDeletion'
  | 'saveSweepStep'
  | 'appendOutbox'
  | 'replaceFeedBaseline'
  | 'saveNotificationBatch'
  | 'markNotificationDelivered'
  | 'saveDiscovery'
  | 'closeWikiForRestore'
  | 'releaseWikiRestoreClosure'
  | 'saveRestoreClosureDirective';

export interface PublicationStoreFaultContext {
  readonly point: PublicationStoreFaultPoint;
  readonly wikiId?: string;
  readonly restoreId?: string;
  readonly step?: DeletionStepName;
  readonly batchId?: string;
}

export type PublicationStoreFaultResult =
  | void
  | {
      readonly fail: true;
      readonly refusal?: PublicationRefusalName;
      readonly field?: string;
    };

export type PublicationStoreFaultHook = (
  context: PublicationStoreFaultContext,
) => PublicationStoreFaultResult | Promise<PublicationStoreFaultResult>;

export interface PublicationStoreSnapshot {
  readonly version: 1;
  readonly records: readonly [string, PublicationRecord][];
  readonly feeds: readonly [string, StoredFeedState][];
  readonly notifications: readonly [string, readonly NotificationBatch[]][];
  readonly discoveries: readonly [string, DiscoveryAdvertisementRecord][];
  readonly directives: readonly [string, RestoreGateClosureDirective][];
  readonly restoreMarkers: readonly string[];
}

export interface PublicationStoreAdapter {
  readonly kind: 'in_memory_reference' | 'postgres' | (string & {});
  load(wikiId: string): Promise<PublicationRecord | null>;
  saveRecord(input: {
    readonly wikiId: string;
    readonly expectedRevision: number;
    readonly record: PublicationRecord;
  }): Promise<Outcome<PublicationRecord>>;
  beginDeletion(input: BeginDeletionInput): Promise<Outcome<PublicationRecord>>;
  saveSweepStep(input: SaveSweepStepInput): Promise<Outcome<DeletionSweepStatus>>;
  loadFeed(wikiId: string): Promise<StoredFeedState>;
  appendOutbox(input: AppendOutboxInput): Promise<Outcome<AppendOutboxResult>>;
  replaceFeedBaseline(input: ReplaceFeedBaselineInput): Promise<Outcome<ReplaceFeedBaselineResult>>;
  listEventsAfter(input: {
    readonly wikiId: string;
    readonly since?: FeedCursor;
    readonly limit: number;
  }): Promise<Outcome<{ readonly events: readonly PublishedChangeEvent[]; readonly hasMore: boolean }>>;
  loadNotificationBatches(wikiId: string): Promise<readonly NotificationBatch[]>;
  saveNotificationBatch(
    batch: NotificationBatch,
    bounds?: NotificationBatchBounds,
  ): Promise<Outcome<NotificationBatch>>;
  markNotificationDelivered(input: {
    readonly wikiId: string;
    readonly batchId: string;
    readonly deliveredAt: string;
  }): Promise<Outcome<NotificationBatch>>;
  markNotificationDeliveries(input: {
    readonly wikiId: string;
    readonly batchIds: readonly string[];
    readonly deliveredAt: string;
  }): Promise<Outcome<readonly NotificationBatch[]>>;
  loadDiscovery(wikiId: string): Promise<DiscoveryAdvertisementRecord | null>;
  saveDiscovery(input: {
    readonly record: DiscoveryAdvertisementRecord;
    readonly expectedPublicationRevision: number;
    readonly requireNoDeletion: boolean;
  }): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  loadRestoreDirective(restoreId: string): Promise<RestoreGateClosureDirective | null>;
  saveRestoreClosureDirective(
    directive: RestoreGateClosureDirective,
  ): Promise<Outcome<RestoreGateClosureDirective>>;
  closeWikiForRestore(input: CloseWikiForRestoreInput): Promise<Outcome<PublicationRecord>>;
  isRestoreClosed(restoreId: string, wikiId: string): Promise<boolean>;
  releaseWikiRestoreClosure(input: {
    readonly wikiId: string;
    readonly restoreId: string;
    readonly updatedAt: string;
  }): Promise<Outcome<PublicationRecord>>;
  /** Optional synchronous test-only seams; durable adapters need not implement. */
  exportSnapshot?(): PublicationStoreSnapshot;
  importSnapshot?(snapshot: PublicationStoreSnapshot): void;
  setFaultHook(point: PublicationStoreFaultPoint, hook: PublicationStoreFaultHook): void;
  clearFaultHooks(point?: PublicationStoreFaultPoint): void;
  mutateRecordForTest?(
    wikiId: string,
    mutator: (record: PublicationRecord) => PublicationRecord,
  ): void;
}

export type PublicationStore = PublicationStoreAdapter;
