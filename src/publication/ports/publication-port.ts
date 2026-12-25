import type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  EncryptionLevel,
  WikiAction,
  RestoreAuthorization,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  KeyCustodyPort,
  KeyRecord,
} from '../../identity-tenancy/ports/key-custody-port.ts';
import type {
  CatalogPort,
  CatalogRefusalName,
  PublicProjectionState,
  CatalogDeletionState,
  CatalogStateView,
} from '../../catalog/ports/catalog-port.ts';
import type {
  GnosisExportPort,
  SyncRefusalName,
  FeedCursor,
  ChangeBatchResult,
  Watermark,
} from '../../gnosis-sync/ports/gnosis-export-port.ts';
import type {
  BackupRepositoryPort,
  BackupRefusalName,
  PruneResult,
} from '../../backup/ports/backup-repository-port.ts';

export type {
  IdentityPort,
  KeyCustodyPort,
  CatalogPort,
  GnosisExportPort,
  BackupRepositoryPort,
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  EncryptionLevel,
  KeyRecord,
  WikiAction,
  RestoreAuthorization,
  CatalogRefusalName,
  PublicProjectionState,
  CatalogDeletionState,
  CatalogStateView,
  SyncRefusalName,
  FeedCursor,
  ChangeBatchResult,
  Watermark,
  BackupRefusalName,
  PruneResult,
};

export type PublicationOwnedRefusalName =
  | 'validation_error'
  | 'forbidden'
  | 'wiki_not_found'
  | 'not_published'
  | 'encryption_lift_required'
  | 'publication_irreversible'
  | 'resync_required'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'rate_limited'
  | 'payload_too_large'
  | 'internal_error';

export type PublicationRefusalName =
  | PublicationOwnedRefusalName
  | IdentityRefusalName
  | SyncRefusalName
  | CatalogRefusalName
  | BackupRefusalName;

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: PublicationRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };

export type PublicationState = 'private' | 'published';

export type PublicationGatePath =
  | 'searchability'
  | 'discoverability'
  | 'citability'
  | 'citation'
  | 'vector_egress'
  | 'reference';

export type PublicPublicationGatePath =
  | 'searchability'
  | 'reference'
  | 'citation'
  | 'vector_egress';

export interface PublicClosureRecord {
  readonly state: 'closed' | 'open';
  readonly tombstoned: boolean;
  readonly reason?: 'deletion' | 'restore_quarantine';
  readonly publicationRevision: number;
  readonly closedAt?: string;
  readonly tombstoneId?: string;
}

export type PublicationPendingPhase =
  | 'awaiting_confirmation'
  | 'cancellation_window';

export interface PublicationPendingTransition {
  readonly transitionId: string;
  readonly phase: PublicationPendingPhase;
  readonly requestedAt: string;
  readonly requestedByAccountId: string;
  readonly confirmedAt?: string;
  readonly publishAfter?: string;
  readonly cancelledAt?: string;
}

export interface PublicProjectionRecord {
  readonly state: 'none' | 'pending' | 'projected' | 'withdrawn';
  readonly watermark?: Watermark;
  readonly projectedAt?: string;
}

export type FactSheetState = 'none' | 'pending' | 'ready' | 'withdrawn';

export interface FactSheetRecord {
  readonly state: FactSheetState;
  readonly factSheetRef?: string;
  readonly watermark?: Watermark;
  readonly projectedAt?: string;
}

export interface PublicationRecord {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly state: PublicationState;
  readonly encryptionLevel: EncryptionLevel;
  readonly revision: number;
  readonly publishedAt?: string;
  readonly publishedByAccountId?: string;
  readonly pendingTransition: PublicationPendingTransition | null;
  readonly closure: PublicClosureRecord;
  readonly publicProjection: PublicProjectionRecord;
  readonly factSheet: FactSheetRecord;
  readonly deletion: DeletionSweepStatus | null;
  readonly updatedAt: string;
}

export type DeletionStepName =
  | 'discovery_withdrawal'
  | 'interlink_resolution_fence'
  | 'catalog_delete'
  | 'backup_generations'
  | 'tenant_deletion_request'
  | 'tenant_deletion_finalize';

export type DeletionStepStatus = 'pending' | 'done' | 'failed';

export type DeletionCompletionBlocker =
  | 'retention_window'
  | 'tombstone_propagation'
  | 'step_pending'
  | 'step_failed';

export interface DeletionSweepStep {
  readonly step: DeletionStepName;
  readonly status: DeletionStepStatus;
  readonly attempts: number;
  readonly lastRefusal?: PublicationRefusalName;
  readonly blockedBy?: DeletionCompletionBlocker;
  readonly updatedAt?: string;
}

export type DeletionSweepState = 'requested' | 'in_progress' | 'complete';
export type TombstonePropagationState = 'pending' | 'propagated' | 'recorded_lazy';

export interface DeletionSweepStatus {
  readonly sweepId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly state: DeletionSweepState;
  readonly requestedAt: string;
  readonly completedAt?: string;
  readonly retentionWindowDays: number;
  readonly earliestFinalizeAt: string;
  readonly gateClosed: boolean;
  readonly sweepInitialized: boolean;
  readonly steps: readonly DeletionSweepStep[];
  readonly catalogPublicRowsWithdrawn: boolean;
  readonly privateRowsPurged: boolean;
  readonly discoveryWithdrawn: boolean;
  readonly tombstonePropagation: TombstonePropagationState;
  readonly tombstoneAuditRef?: string;
  readonly completionBlockedBy: readonly DeletionCompletionBlocker[];
  readonly keyState?: KeyRecord['state'];
}

export interface PublicationDeletionGate {
  readonly __brand: 'PublicationDeletionGate';
  readonly wikiId: string;
  readonly tenantId: string;
  readonly publicationState: 'private' | 'published' | 'deletion_pending';
  readonly gateClosed: boolean;
  readonly sweepInitialized: boolean;
  readonly sweepId?: string;
  readonly source: 'publication_deletion_sweep';
}

// Module-private runtime provenance and immutable field snapshot: structural
// fields alone are forgeable and mutable objects could pass a WeakSet-only
// check after tampering. Only gates constructed by derivePublicationDeletionGate
// are recorded, frozen, and bound to the canonical field snapshot in the
// WeakMap; verification requires provenance plus exact field equality.
const derivedPublicationDeletionGates = new WeakSet<object>();
const derivedPublicationDeletionGateSnapshots = new WeakMap<object, PublicationDeletionGate>();

export function derivePublicationDeletionGate(
  status: DeletionSweepStatus,
): PublicationDeletionGate {
  const raw = status as unknown as Record<string, unknown> | null;
  const wikiId = raw && typeof raw.wikiId === 'string' ? raw.wikiId : '';
  const tenantId = raw && typeof raw.tenantId === 'string' ? raw.tenantId : '';
  const steps = raw && Array.isArray(raw.steps) ? raw.steps : [];
  const sweepInitialized = raw?.sweepInitialized === true && steps.length > 0;
  const gateClosed = raw?.gateClosed === true;
  const publicationState: 'private' | 'published' | 'deletion_pending' =
    gateClosed && sweepInitialized ? 'deletion_pending' : 'private';
  const sweepId = raw && typeof raw.sweepId === 'string' ? raw.sweepId : undefined;
  const gate: PublicationDeletionGate = Object.freeze({
    __brand: 'PublicationDeletionGate',
    wikiId,
    tenantId,
    publicationState,
    gateClosed,
    sweepInitialized,
    ...(sweepId !== undefined ? { sweepId } : {}),
    source: 'publication_deletion_sweep',
  });
  const snapshot: PublicationDeletionGate = Object.freeze({
    __brand: gate.__brand,
    wikiId: gate.wikiId,
    tenantId: gate.tenantId,
    publicationState: gate.publicationState,
    gateClosed: gate.gateClosed,
    sweepInitialized: gate.sweepInitialized,
    ...(gate.sweepId !== undefined ? { sweepId: gate.sweepId } : {}),
    source: gate.source,
  });
  derivedPublicationDeletionGates.add(gate);
  derivedPublicationDeletionGateSnapshots.set(gate, snapshot);
  return gate;
}

export function isPublicationDeletionGate(
  gate: unknown,
): gate is PublicationDeletionGate {
  if (
    typeof gate !== 'object' ||
    gate === null ||
    !derivedPublicationDeletionGates.has(gate)
  ) {
    return false;
  }
  const expected = derivedPublicationDeletionGateSnapshots.get(gate);
  if (!expected) return false;
  try {
    const candidate = gate as PublicationDeletionGate;
    return (
      candidate.__brand === expected.__brand &&
      candidate.wikiId === expected.wikiId &&
      candidate.tenantId === expected.tenantId &&
      candidate.publicationState === expected.publicationState &&
      candidate.gateClosed === expected.gateClosed &&
      candidate.sweepInitialized === expected.sweepInitialized &&
      candidate.sweepId === expected.sweepId &&
      candidate.source === expected.source
    );
  } catch {
    return false;
  }
}

export function verifyPublicationDeletionGate(gate: unknown): boolean {
  return isPublicationDeletionGate(gate);
}

export interface PublicationGateDecision {
  readonly allowed: true;
  readonly wikiId: string;
  readonly path: PublicationGatePath;
  readonly publicationRevision: number;
}

export interface PublicAvailabilityDecision {
  readonly publiclyAvailable: true;
  readonly wikiId: string;
  readonly publicationRevision: number;
}

export interface CitationGateDecision {
  readonly wikiId: string;
  readonly factSheetRef: string;
  readonly factSheetState: 'pending' | 'ready';
  readonly citable: boolean;
  readonly publicationRevision: number;
}

export interface PublicFactSheet {
  readonly wikiId: string;
  readonly factSheetRef: string;
  readonly state: 'pending' | 'ready';
  readonly citable: boolean;
  readonly watermark?: Watermark;
  readonly projectedAt?: string;
  readonly publicationRevision: number;
}

export interface PublicationTombstoneRecord {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly tombstoned: boolean;
  readonly tombstoneId?: string;
  readonly tombstonedAt?: string;
  readonly publicationRevision: number;
}

export interface PublishedChangeEvent {
  readonly wikiId: string;
  readonly cursor: FeedCursor;
  readonly sequence: number;
  readonly kind: string;
  readonly revision?: string;
  readonly enqueuedAt: string;
  readonly releasedAt: string;
}

export interface PublishedChangeBatch {
  readonly wikiId: string;
  readonly events: readonly PublishedChangeEvent[];
  readonly nextCursor: FeedCursor | null;
  readonly hasMore: boolean;
}

export interface NotificationBatch {
  readonly batchId: string;
  readonly wikiId: string;
  readonly events: readonly PublishedChangeEvent[];
  readonly createdAt: string;
  readonly deliverAfter: string;
  readonly deliveredAt?: string;
}

export interface NotificationBatchPage {
  readonly batches: readonly NotificationBatch[];
  readonly nextBatchCursor?: string;
}

export interface FeedBaseline {
  readonly wikiId: string;
  readonly headCursor: FeedCursor;
  readonly sequence: number;
}

export interface RestoreGateClosureDirective {
  readonly directiveId: string;
  readonly restoreId: string;
  readonly affectedWikiIds: readonly string[];
  readonly closedWikiIds: readonly string[];
  readonly pendingWikiIds: readonly string[];
  readonly complete: boolean;
  readonly persistedAt: string;
}

export interface ReleaseRestorePublicGateResult {
  readonly restoreId: string;
  readonly wikiId: string;
  readonly closureState: 'closed' | 'open';
  readonly released: boolean;
}

export type DiscoveryAdvertisementState =
  | 'not_advertised'
  | 'advertised'
  | 'withdraw_pending'
  | 'withdrawn';

export interface DiscoveryAdvertisementRecord {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly state: DiscoveryAdvertisementState;
  readonly advertiseVectors: boolean;
  readonly publicationRevision: number;
  readonly advertisedAt?: string;
  readonly withdrawnAt?: string;
  readonly lastRefusal?: PublicationRefusalName;
}

export interface GetPublicationStateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export type PublicationTransitionStep = 'request' | 'confirm' | 'cancel' | 'complete';

export interface TransitionPublicationInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly to: PublicationState;
  readonly step: PublicationTransitionStep;
  readonly transitionId?: string;
}

export interface CheckPublicationGateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly path: PublicationGatePath;
}

export interface CheckPublicPublicationGateInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
  readonly path: PublicPublicationGatePath;
}

export interface CheckPublicAvailabilityInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
}

export interface GetPublicationTombstoneInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
}

export interface RecordTombstonePropagationInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly propagation: 'propagated' | 'recorded_lazy';
  readonly auditRef?: string;
}

export interface ReprojectPublishedWikiInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface GateCitationInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
}

export interface GetPublicFactSheetInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
}

export interface PullPublishedChangesInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly since?: FeedCursor;
  readonly limit?: number;
}

export interface PullPublicPublishedChangesInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
  readonly since?: FeedCursor;
  readonly limit?: number;
}

export interface GetPublicPublishedFeedBaselineInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
}

export interface PublicPublishedFeedBaseline {
  readonly wikiId: string;
  readonly headCursor: FeedCursor | null;
  readonly sequence: number;
}

export interface ResyncPublishedFeedInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface PullNotificationBatchesInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly limit?: number;
}

export interface RequestWikiDeletionInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface RunDeletionSweepInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface FinalizeWikiDeletionInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface GetDeletionSweepStatusInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface ClosePublicGatesForRestoreInput {
  readonly ctx: OperationContext;
  readonly restoreAuthorization: RestoreAuthorization;
  readonly restoreId: string;
  readonly affectedWikiIds: readonly string[];
}

export interface ReleaseRestorePublicGateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly restoreId: string;
  readonly wikiId: string;
}

export interface PublicationPort {
  getPublicationState(input: GetPublicationStateInput): Promise<Outcome<PublicationRecord>>;
  transitionPublication(input: TransitionPublicationInput): Promise<Outcome<PublicationRecord>>;
  checkPublicationGate(input: CheckPublicationGateInput): Promise<Outcome<PublicationGateDecision>>;
  checkPublicPublicationGate(input: CheckPublicPublicationGateInput): Promise<Outcome<PublicationGateDecision>>;
  checkPublicAvailability(input: CheckPublicAvailabilityInput): Promise<Outcome<PublicAvailabilityDecision>>;
  getPublicationTombstone(input: GetPublicationTombstoneInput): Promise<Outcome<PublicationTombstoneRecord>>;
  recordTombstonePropagation(input: RecordTombstonePropagationInput): Promise<Outcome<DeletionSweepStatus>>;
  reprojectPublishedWiki(input: ReprojectPublishedWikiInput): Promise<Outcome<PublicationRecord>>;
  gateCitation(input: GateCitationInput): Promise<Outcome<CitationGateDecision>>;
  getPublicFactSheet(input: GetPublicFactSheetInput): Promise<Outcome<PublicFactSheet>>;
  pullPublishedChanges(input: PullPublishedChangesInput): Promise<Outcome<PublishedChangeBatch>>;
  pullPublicPublishedChanges(input: PullPublicPublishedChangesInput): Promise<Outcome<PublishedChangeBatch>>;
  getPublicPublishedFeedBaseline(
    input: GetPublicPublishedFeedBaselineInput,
  ): Promise<Outcome<PublicPublishedFeedBaseline>>;
  resyncPublishedFeed(input: ResyncPublishedFeedInput): Promise<Outcome<FeedBaseline>>;
  pullNotificationBatches(input: PullNotificationBatchesInput): Promise<Outcome<NotificationBatchPage>>;
  requestWikiDeletion(input: RequestWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  runDeletionSweep(input: RunDeletionSweepInput): Promise<Outcome<DeletionSweepStatus>>;
  finalizeWikiDeletion(input: FinalizeWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  getDeletionSweepStatus(input: GetDeletionSweepStatusInput): Promise<Outcome<DeletionSweepStatus>>;
  closePublicGatesForRestore(input: ClosePublicGatesForRestoreInput): Promise<Outcome<RestoreGateClosureDirective>>;
  releaseRestorePublicGate(input: ReleaseRestorePublicGateInput): Promise<Outcome<ReleaseRestorePublicGateResult>>;
}

export type {
  AdvertiseWikiInput,
  WithdrawWikiInput,
  GetDiscoveryRecordInput,
  DiscoveryPort,
} from './discovery-port.ts';
