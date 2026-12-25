# L3 — `publication` component design

**Component:** `publication` (prefix `PUB`, wave 4)
**L2 contract:** `strata/L2/publication/interface.md`,
`strata/L2/publication/detailed-plan.md`
**Authority:** Canonical facts are in `strata/canonical/*.json`; all rulings
`D-01`–`D-30` are accepted (`strata/L1/decisions.md`).

## 1. Scope, responsibilities and boundaries

`publication` owns:

1. one-way publication truth (`private` | `published`, deletion exit) with
   D-18 two-step confirmation + 24h cancellation delay state
   (`publication_confirm_delay_seconds` default 86400);
2. D-25 encryption eligibility: client-encrypted wikis are backup-only and
   publication actions refuse canonical `encryption_lift_required`; after
   identity lifts encryption to `public`, normal rules apply;
3. the single gate for searchability/discoverability/citability/citation/
   references/vector egress, plus authority-free public gate
   `checkPublicPublicationGate` for `searchability`/`reference`/`citation`/
   `vector_egress` (D-26, aligned with interlink's `CrossInstanceTransportPort`,
   never substituting citation for `vector_egress`);
4. durable closure/tombstone state, `checkPublicAvailability` pre/post read
   check, `getPublicationTombstone` cross-tenant tombstone consultation and
   bounded propagation/audit recording (`recordTombstonePropagation`, D-29);
5. fenced public projection coordination via `CatalogPort` (D-23: private wikis
   not externally indexed; only published `public`-level rows in
   `public_catalog`; no count floor, no private contribution to external
   aggregates);
6. open fact-sheet/citation descriptors with `citable` true only when ready;
7. real-time transactional outbox change-event stream (`change_event_max_delay_seconds
   = 0`), pre-ingestion cursor validation, explicit `resyncPublishedFeed`
   baseline reset, batched notifications (`notification_batch_delay_seconds`
   default 300), bounded event log (`publication_event_log_rows_max = 10000`,
   `publication_event_log_bytes_max = 67108864`, D-19/D-30);
8. fenced deletion request/sweep/finalize/status with D-17 30-day default
   soft-delete window, hard-delete/key/repository rotation after window, early
   finalize `forbidden` `subject:'deletion.retention_window'`, D-29 durable
   tombstone/propagation completion semantics, and `derivePublicationDeletionGate`
   single-source projection;
9. D-27 restore public-gate closure `closePublicGatesForRestore` /
   `releaseRestorePublicGate` for all affected wikis under system/operator
   restore authority with durable directives, no cross-tenant transaction
   atomicity claim;
10. `DiscoveryPort` Solomon advertise/withdraw/read gated by publication,
    fenced and race-compensated.

Out of scope: catalog tables/indexing/query execution, Gnosis wire discipline,
backup repository/restore mechanics, ACL/encryption-lift operation/key custody/
tenant DB lifecycle, interlink reference store and `CrossInstanceTransportPort`,
external HTTP/MCP route/tool enumeration (`service-api`, D-24).

**Dependencies:** `IdentityPort`, `KeyCustodyPort` (metadata only),
`CatalogPort`, `GnosisExportPort`, `BackupRepositoryPort`.

**Consumers:** `interlink` (`PublicationPort` public gate/tombstone),
`service-api` (`PublicationPort`, `DiscoveryPort`,
`derivePublicationDeletionGate`).

## 2. File/module map

```text
publication/
  ports/publication-port.ts          PublicationPort contract/types
  ports/discovery-port.ts            DiscoveryPort contract/types
  authority/authority-gate.ts        action/wiki binding, system/operator restore authority
  keys/key-metadata-gate.ts          KeyCustodyPort.getKeyRecord metadata only
  state/publication-record.ts        record/pending-transition/closure/tombstone helpers
  state/publication-store.ts         tenant store, per-wiki fence, revision/attempt fencing
  state/transition-engine.ts         request/confirm/cancel/complete + delay
  state/public-closure.ts            durable closure/tombstone, availability/public gate
  state/publication-deletion-gate.ts derivePublicationDeletionGate single-source projection
  projection/public-projection.ts    fenced projectPublicCatalog + post-check/compensation
  projection/fact-sheet.ts           open fact-sheet/citation citable flag
  feed/outbox.ts                     transactional outbox rows, bounded log/prune/compact
  feed/change-event-feed.ts          pullPublishedChanges/resyncPublishedFeed/cursor validation
  feed/cursor-bindings.ts            durable bindings/retention floor
  feed/notification-batches.ts       batched notification path
  deletion/sweep-orchestrator.ts     request/run/finalize/status + tombstone propagation
  deletion/sweep-steps.ts            fenced discovery/catalog/tombstone/backup/tenant steps
  deletion/retention.ts              retention_window_days/earliestFinalizeAt/finalize guard
  deletion/tombstone-propagation.ts  durable tombstone + bounded audit/propagation state
  restore/restore-gate-closure.ts    close/release public gates for affected restore wikis
  discovery/advertisement-registry.ts advertisement/withdrawal record
  discovery/solomon-client.ts        Solomon outbound adapter (fault.discovery.advertise)
  errors/refusal-mapping.ts          canonical refusal/inert results
  logging/redacted-events.ts         structured redacted logs
  bounds/limits-adapter.ts           canonical limit reads
```

## 3. Planned TypeScript-style signatures

Public signatures are in `interface.md`. Internal components:

```ts
import type {
  IdentityPort, KeyCustodyPort, OperationContext, ResolvedAuthority,
  IdentityRefusalName, EncryptionLevel, KeyRecord, WikiAction,
  RestoreAuthorization,
} from '../../identity-tenancy/interface';
import type {
  CatalogPort, CatalogRefusalName, PublicProjectionState,
  CatalogDeletionState, CatalogStateView,
} from '../../catalog/interface';
import type {
  GnosisExportPort, SyncRefusalName, FeedCursor, ChangeBatchResult, Watermark,
} from '../../gnosis-sync/interface';
import type {
  BackupRepositoryPort, BackupRefusalName, PruneResult,
} from '../../backup/interface';
import type {
  Outcome, PublicationRefusalName, PublicationOwnedRefusalName,
  PublicationState, PublicationGatePath, PublicPublicationGatePath,
  PublicationRecord, PublicationPendingTransition, PublicClosureRecord,
  PublicationGateDecision, PublicAvailabilityDecision, CitationGateDecision,
  PublicFactSheet, PublicationTombstoneRecord, PublishedChangeEvent,
  PublishedChangeBatch, NotificationBatch, NotificationBatchPage, FeedBaseline,
  DeletionSweepStatus, DeletionSweepStep, DeletionStepName, DeletionStepStatus,
  DeletionCompletionBlocker, TombstonePropagationState, PublicationDeletionGate,
  RestoreGateClosureDirective, ReleaseRestorePublicGateResult,
  DiscoveryAdvertisementRecord, GetPublicationStateInput,
  TransitionPublicationInput, CheckPublicationGateInput,
  CheckPublicPublicationGateInput, CheckPublicAvailabilityInput,
  GetPublicationTombstoneInput, RecordTombstonePropagationInput,
  ReprojectPublishedWikiInput, GateCitationInput, GetPublicFactSheetInput,
  PullPublishedChangesInput, ResyncPublishedFeedInput,
  PullNotificationBatchesInput, RequestWikiDeletionInput,
  RunDeletionSweepInput, FinalizeWikiDeletionInput,
  GetDeletionSweepStatusInput, ClosePublicGatesForRestoreInput,
  ReleaseRestorePublicGateInput, AdvertiseWikiInput, WithdrawWikiInput,
  GetDiscoveryRecordInput, PublicationPort, DiscoveryPort,
} from '../ports/publication-port';
```

### 3.1 Ports, store, authority and validators

```ts
export interface PortDeps {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly catalog: CatalogPort;
  readonly gnosisExport: GnosisExportPort;
  readonly backup: BackupRepositoryPort;
  readonly store: PublicationStore;
  readonly logger: RedactedLogger;
  readonly clock: Clock;
  readonly limits: LimitsAdapter;
  readonly rateLimiter: RateLimiter;
  readonly fence: PerWikiFence;
  readonly discoveryClient: SolomonClient;
  readonly discoveryRegistry: DiscoveryRegistry;
}

export class PublicationService implements PublicationPort {
  constructor(private readonly deps: PortDeps) {}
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
  resyncPublishedFeed(input: ResyncPublishedFeedInput): Promise<Outcome<FeedBaseline>>;
  pullNotificationBatches(input: PullNotificationBatchesInput): Promise<Outcome<NotificationBatchPage>>;
  requestWikiDeletion(input: RequestWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  runDeletionSweep(input: RunDeletionSweepInput): Promise<Outcome<DeletionSweepStatus>>;
  finalizeWikiDeletion(input: FinalizeWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  getDeletionSweepStatus(input: GetDeletionSweepStatusInput): Promise<Outcome<DeletionSweepStatus>>;
  closePublicGatesForRestore(input: ClosePublicGatesForRestoreInput): Promise<Outcome<RestoreGateClosureDirective>>;
  releaseRestorePublicGate(input: ReleaseRestorePublicGateInput): Promise<Outcome<ReleaseRestorePublicGateResult>>;
}

export class DiscoveryService implements DiscoveryPort {
  constructor(private readonly deps: PortDeps) {}
  advertiseWiki(input: AdvertiseWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  withdrawWiki(input: WithdrawWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  getDiscoveryRecord(input: GetDiscoveryRecordInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
}

export interface Clock { now(): string; }
export interface RateLimiter {
  check(key: { operation: string; wikiId?: string; correlationId: string }): Promise<Outcome<void>>;
}
export interface LimitsAdapter {
  apiPageSizeDefault(): number;
  apiPageSizeMax(): number;
  jsonRequestBodyBytesMax(): number;
  logDetailBytesMax(): number;
  requestTimeoutSeconds(): number;
  correlationIdBytesMax(): number;
  rateLimitRequestsPerMinute(): number;
  retentionWindowDays(): number; // retention_window_days default 30
  publicationConfirmDelaySeconds(): number; // publication_confirm_delay_seconds default 86400
  changeEventMaxDelaySeconds(): number; // 0
  notificationBatchDelaySeconds(): number; // 300 default
  publicationEventLogRowsMax(): number; // 10000
  publicationEventLogBytesMax(): number; // 67108864
}
export interface PerWikiFence {
  run<T>(wikiId: string, fn: () => Promise<Outcome<T>>): Promise<Outcome<T>>;
}
export interface AuthorityGate {
  requireAction(input: {
    ctx: OperationContext; authority: ResolvedAuthority;
    wikiId?: string; action: WikiAction;
  }): Promise<Outcome<{ authority: ResolvedAuthority }>>;
  requireRestoreAuthority(input: {
    ctx: OperationContext;
    restoreAuthorization: RestoreAuthorization;
    restoreId: string;
    affectedWikiIds: readonly string[];
    now: string;
  }): Promise<Outcome<{ restoreAuthorization: RestoreAuthorization }>>;
  // Validates identity RestoreAuthorization: shape/keys, authorityKind 'system_operator',
  // state 'active', restoreId match, now <= expiresAt, non-empty unique affectedWikiIds
  // exactly equal to authorization.affectedWikiIds. Malformed -> validation_error field
  // restoreAuthorization; wrong kind/state/expired/mismatch/incomplete -> forbidden subject
  // restore.authority. No per-wiki ResolvedAuthority or caller boolean trusted.
}
export interface KeyMetadataGate {
  readMetadata(input: { ctx: OperationContext; authority: ResolvedAuthority }): Promise<Outcome<KeyRecord>>;
}
export class InputValidator {
  validateContext(ctx: OperationContext, limits: LimitsAdapter): Outcome<void>;
  validateClosedObject<T>(input: unknown, spec: ClosedShapeSpec): Outcome<T>;
  enforceBodyBound(input: unknown, maxBytes: number): Outcome<void>;
  validateLimit(limit: unknown, limits: LimitsAdapter): Outcome<number>;
  validateSafeRef(ref: unknown, field: string): Outcome<string>;
}
```

### 3.2 Store and state machines

```ts
export interface PublicationStore {
  load(wikiId: string): Promise<PublicationRecord | null>;
  saveRecord(input: {
    wikiId: string; expectedRevision: number; record: PublicationRecord;
  }): Promise<Outcome<PublicationRecord>>;
  beginDeletion(input: {
    wikiId: string; tenantId: string; sweepId: string; tombstoneId: string;
    requestedAt: string; retentionWindowDays: number; earliestFinalizeAt: string;
    steps: readonly DeletionSweepStep[];
    closure: PublicClosureRecord;
  }): Promise<Outcome<PublicationRecord>>; // idempotent if deletion exists
  saveSweepStep(input: {
    wikiId: string; expectedRevision: number; expectedStepAttempts: number;
    step: DeletionStepName; status: DeletionStepStatus; attempts: number;
    lastRefusal?: PublicationRefusalName; blockedBy?: DeletionCompletionBlocker;
    updatedAt: string;
    patch?: {
      catalogPublicRowsWithdrawn?: boolean; privateRowsPurged?: boolean;
      discoveryWithdrawn?: boolean; tombstonePropagation?: TombstonePropagationState;
      tombstoneAuditRef?: string; keyState?: KeyRecord['state'];
    };
  }): Promise<Outcome<DeletionSweepStatus>>; // stale expected revision/attempt -> validation_error field 'attempt'
  loadFeed(wikiId: string): Promise<{
    headCursor: FeedCursor | null; sequence: number;
    events: readonly StoredOutboxEvent[]; cursorBindings: readonly CursorBinding[];
  }>;
  appendOutbox(input: {
    wikiId: string; expectedHead: FeedCursor | null;
    batch: ChangeBatchResult; now: string;
    rowsMax: number; bytesMax: number;
  }): Promise<Outcome<{ headCursor: FeedCursor; sequence: number; prunedCursors: readonly FeedCursor[] }>>;
  replaceFeedBaseline(input: {
    wikiId: string; expectedHead: FeedCursor | null;
    baseline: FeedBaseline; events: readonly PublishedChangeEvent[];
    bindings: readonly CursorBinding[]; rowsMax: number; bytesMax: number;
  }): Promise<Outcome<FeedBaseline>>;
  listEventsAfter(input: {
    wikiId: string; since?: FeedCursor; limit: number;
  }): Promise<Outcome<{ events: readonly PublishedChangeEvent[]; hasMore: boolean }>>;
  loadNotificationBatches(wikiId: string): Promise<readonly NotificationBatch[]>;
  saveNotificationBatch(batch: NotificationBatch): Promise<Outcome<NotificationBatch>>;
  markNotificationDelivered(wikiId: string, batchId: string, deliveredAt: string): Promise<Outcome<NotificationBatch>>;
  loadDiscovery(wikiId: string): Promise<DiscoveryAdvertisementRecord | null>;
  saveDiscovery(input: {
    record: DiscoveryAdvertisementRecord; expectedPublicationRevision: number;
    requireNoDeletion: boolean;
  }): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  saveRestoreClosureDirective(directive: RestoreGateClosureDirective): Promise<Outcome<RestoreGateClosureDirective>>;
  closeWikiForRestore(input: {
    wikiId: string; restoreId: string; closure: PublicClosureRecord;
  }): Promise<Outcome<PublicationRecord>>;
  releaseWikiRestoreClosure(input: {
    wikiId: string; restoreId: string; updatedAt: string;
  }): Promise<Outcome<PublicationRecord>>;
}

export class TransitionEngine {
  transition(input: {
    ctx: OperationContext; authority: ResolvedAuthority; wikiId: string;
    to: PublicationState; step: 'request' | 'confirm' | 'cancel' | 'complete';
    transitionId?: string; record: PublicationRecord | null; now: string;
    confirmDelaySeconds: number;
  }): Promise<Outcome<PublicationRecord>>;
}
export class PublicClosure {
  open(record: PublicationRecord, now: string): PublicationRecord;
  closeAndTombstone(record: PublicationRecord, tombstoneId: string, now: string): PublicationRecord;
  closeForRestore(record: PublicationRecord, now: string): PublicationRecord;
  availability(record: PublicationRecord | null): Outcome<PublicAvailabilityDecision>;
  publicGate(record: PublicationRecord | null, path: PublicPublicationGatePath): Outcome<PublicationGateDecision>;
  tombstone(record: PublicationRecord | null): Outcome<PublicationTombstoneRecord>;
}
export class ProjectionCoordinator {
  precheckCatalog(input: { ctx: OperationContext; authority: ResolvedAuthority; wikiId: string }):
    Promise<Outcome<CatalogStateView>>;
  projectPublishedFenced(input: {
    ctx: OperationContext; authority: ResolvedAuthority;
    wikiId: string; expectedRevision: number;
  }): Promise<Outcome<{ projection: PublicProjectionState; record: PublicationRecord }>>;
  compensateDelete(input: { ctx: OperationContext; authority: ResolvedAuthority; wikiId: string }):
    Promise<Outcome<CatalogDeletionState>>;
}
export class FactSheetGate {
  citationDecision(record: PublicationRecord): Outcome<CitationGateDecision>;
  factSheet(record: PublicationRecord): Outcome<PublicFactSheet>;
}
export function derivePublicationDeletionGate(status: DeletionSweepStatus): PublicationDeletionGate;
// wikiId/tenantId from status; sweepInitialized = status.sweepInitialized && steps.length>0;
// gateClosed = status.gateClosed; publicationState = both ? 'deletion_pending':'private';
// sweepId = status.sweepId; source = 'publication_deletion_sweep'.
```

### 3.3 Outbox, feed, notifications, deletion and restore

```ts
export interface StoredOutboxEvent {
  readonly wikiId: string; readonly cursor: FeedCursor; readonly sequence: number;
  readonly kind: string; readonly revision?: string;
  readonly enqueuedAt: string; readonly releasedAt: string;
}
export interface CursorBinding {
  readonly wikiId: string; readonly cursor: FeedCursor;
  readonly sequence: number; readonly retained: boolean;
}
export class CursorValidator {
  validate(input: {
    wikiId: string; since: FeedCursor | undefined;
    bindings: readonly CursorBinding[];
  }): Outcome<'ok'>;
  // malformed/foreign/unbound -> cursor_invalid; bound but pruned -> resync_required
}
export class ChangeEventFeed {
  pull(input: {
    ctx: OperationContext; authority: ResolvedAuthority; wikiId: string;
    since?: FeedCursor; limit: number; record: PublicationRecord;
  }): Promise<Outcome<PublishedChangeBatch>>;
  resync(input: {
    ctx: OperationContext; authority: ResolvedAuthority;
    wikiId: string; record: PublicationRecord;
  }): Promise<Outcome<FeedBaseline>>;
}
export class NotificationBatcher {
  batch(input: {
    wikiId: string; events: readonly PublishedChangeEvent[];
    now: string; batchDelaySeconds: number;
  }): Promise<Outcome<NotificationBatch>>;
  pull(input: {
    ctx: OperationContext; authority: ResolvedAuthority;
    wikiId: string; limit: number; now: string;
  }): Promise<Outcome<NotificationBatchPage>>;
}
export class DeletionSweepOrchestrator {
  request(input: RequestWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  run(input: RunDeletionSweepInput): Promise<Outcome<DeletionSweepStatus>>;
  finalize(input: FinalizeWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  status(input: GetDeletionSweepStatusInput): Promise<Outcome<DeletionSweepStatus>>;
  recordTombstonePropagation(input: RecordTombstonePropagationInput): Promise<Outcome<DeletionSweepStatus>>;
}
export interface SweepStepOutcome {
  readonly step: DeletionStepName; readonly status: 'done' | 'failed' | 'pending';
  readonly refusal?: PublicationRefusalName; readonly blocker?: DeletionCompletionBlocker;
  readonly catalog?: CatalogDeletionState; readonly prune?: PruneResult;
  readonly keyState?: KeyRecord['state'];
}
export class SweepStepRunner {
  runStep(input: {
    ctx: OperationContext; authority: ResolvedAuthority;
    wikiId: string; tenantId: string; step: DeletionStepName;
    expectedRevision: number; expectedAttempts: number; now: string;
  }): Promise<SweepStepOutcome>;
}
export class RestoreGateClosure {
  closeAll(input: ClosePublicGatesForRestoreInput): Promise<Outcome<RestoreGateClosureDirective>>;
  release(input: ReleaseRestorePublicGateInput): Promise<Outcome<ReleaseRestorePublicGateResult>>;
}
export interface SolomonClient {
  advertise(input: {
    ctx: OperationContext; wikiId: string; publicationRevision: number;
    advertiseVectors: boolean; factSheetRef?: string;
  }): Promise<Outcome<void>>;
  withdraw(input: { ctx: OperationContext; wikiId: string }): Promise<Outcome<void>>;
}
```

## 4. State transitions and invariants

```text
(default) -> private [closure closed; pendingTransition null]
private --request--> private + pendingTransition(awaiting_confirmation)  [public level only]
pending(awaiting_confirmation) --confirm--> pendingTransition(cancellation_window, publishAfter=confirmedAt+delay)
pending(cancellation_window) --cancel before publishAfter--> private, pendingTransition null
pending(any) --cancel at/after publishAfter--> refused publication_irreversible subject publication.confirm_delay
pending(cancellation_window) --complete before publishAfter--> refused validation_error field publishAfter
pending(cancellation_window) --complete at/after publishAfter--> published, closure open, projection fenced
published --to private--> refused publication_irreversible
private --to private--> refused validation_error field to
client-encrypted --request/confirm/complete--> refused encryption_lift_required
deletion request --> closure closed+tombstoned(deletion), deletion fence, steps initialized, earliestFinalizeAt
restore closure --> closure closed(reason restore_quarantine) per affected wiki; durable directive
```

Invariants:
1. One publication truth/closure; no sibling second flag; gates and public reads
   consult it.
2. Published only after request+confirm+delay+complete; pending transition is
   not published and gates refuse `not_published`; published→private never.
3. Client-encrypted wikis never published/indexed/cited/referenced/discovered/
   vector-egressed; attempts refuse `encryption_lift_required`; lift is
   identity-owned; after lift normal rules apply.
4. Per-wiki fence serializes transition/projection/reprojection/advertise/
   withdraw/deletion/sweep/restore; conditional revision/attempt fencing backs
   it up; projection compensates delete on race; advertise compensates withdraw.
5. Deletion commits closure/tombstone/gate close before remote steps; public
   withdrawal immediate; retention window `retention_window_days` (30 default)
   gates backup purge/finalize; early finalize refuses `forbidden`
   `subject:'deletion.retention_window'`; sweep completion truthful with
   `completionBlockedBy` blockers.
6. Durable tombstone consulted by interlink; `recordTombstonePropagation`
   records `propagated` or `recorded_lazy` (with auditRef); interlink fence done
   only then; no interlink callback.
7. Discovery advertise only published public-level; private/pending/deleting
   `not_published`; client-encrypted `encryption_lift_required`;
   private-never-published deletion zero Solomon calls; failure keeps
   `withdraw_pending`, no false `withdrawn`.
8. Real-time outbox stream (`releasedAt` immediate, max delay 0); notifications
   batched (default 300s) and never delay events; cursor validated before
   ingestion (`cursor_invalid`/`resync_required` no mutation); baseline reset
   clears `since`; bounded log rows/bytes pruned/compacted; no unbounded store.
9. D-23: no external private indexing, no count floor, external aggregates have
   no private contribution; publication surfaces no aggregate counts.
10. Authority-free public gate/tombstone no target authority; paths exact,
    citation never substituted for `vector_egress`, no private/unknown oracle.
11. D-27 restore closure closes all affected wikis only when a validated
    identity `RestoreAuthorization` (`authorityKind:'system_operator'`,
    active, unexpired, matching `restoreId`, exact `affectedWikiIds` coverage)
    is supplied; per-wiki `ResolvedAuthority`/caller booleans are never trusted.
    Durable directives; partial fail-closed `complete:false`; no cross-tenant
    transaction atomicity claimed; release only after catalog reconciliation.
12. Deletion gate single-source `derivePublicationDeletionGate` bound to
    wiki/tenant, fail-closed malformed mapping.
13. Refusals inert/canonical/redacted; never-log list enforced; logs bounded.

## 5. Validation order and refusal contract

Canonical refusals only (`PublicationOwnedRefusalName` + propagated identity/
sync/catalog/backup refusals). Order:
1. Context bounds: correlationId/requestId > `correlation_id_bytes_max` ->
   `validation_error` field; body > `json_request_body_bytes_max` ->
   `payload_too_large` field `body`.
2. Closed-shape/types/enums/limits -> `validation_error` exact field.
3. Rate limit baseline `rate_limit_requests_per_minute` -> `rate_limited`.
4. Authority (authority-scoped): wiki binding, `authorizeAction` with
   `wiki.read`/`wiki.publish`/`wiki.delete`; invisible/missing ACL ->
   `wiki_not_found`; role/scope -> `forbidden`; identity refusals propagated.
   Restore gate closure validates identity `RestoreAuthorization`:
   shape/keys (`validation_error` field `restoreAuthorization`),
   `authorityKind:'system_operator'`, `state:'active'`, `restoreId` match,
   `now <= expiresAt`, non-empty unique `affectedWikiIds` exactly equal to
   `restoreAuthorization.affectedWikiIds`; otherwise `forbidden`
   `subject:'restore.authority'`, no mutation. No per-wiki authority accepted.
5. State/encryption/deletion fence: client-encrypted publication/egress/feed/
   advertise/citation/public gate -> `encryption_lift_required`; private/
   pending/deleting/deleted egress -> `not_published`; published->private
   `publication_irreversible`; private->private `validation_error` field `to`;
   bad transition step/transitionId -> `validation_error` field `transition`;
   complete early -> `validation_error` field `publishAfter`; cancel late ->
   `publication_irreversible` subject `publication.confirm_delay`; deletion
   record missing on sweep/finalize/status/withdraw -> `validation_error` field
   `state`; finalize before window -> `forbidden` subject
   `deletion.retention_window`.
6. Domain: catalog precheck `quarantined`/`upstream_unavailable`; cursor
   validation before ingestion (`cursor_invalid`/`resync_required`); D-30 caps;
   tombstone propagation/auditRef; restore affected wikis/authority; rate/body.
7. Mutate/remote under fence with `request_timeout_seconds`; dependency refusals
   leave publication state unchanged; post-commit projection failure returns ok
   record with `pending`; partial restore closure returns ok directive
   `complete:false`.

**Malformed/invalid behavior:** returns `{ok:false}` one canonical refusal with
exact field/subject, one structured redacted log, no mutation, no throw/stack.

**Happy behavior:** returns typed value, emits redacted info audit logs, never
leaks content/counts/secrets.

## 6. Structured log contract and never-log list

Refusal logs: `level` (`warn` client/state/cursor/floor/encryption/retention
refusals; `error` `upstream_unavailable`/`internal_error`/faults), `subsystem:
'publication'`, `event` (`publication.state_refused`, `publication.transition_refused`,
`publication.gate_refused`, `publication.projection_refused`,
`publication.citation_refused`, `publication.feed_refused`,
`publication.deletion_refused`, `publication.sweep_step_failed`,
`discovery.advertise_refused`, `discovery.withdraw_refused`,
`discovery.read_refused`), `operation`, canonical `refusal`,
`correlationId`/`requestId` within `correlation_id_bytes_max`, `subject`/`field`,
redacted `detail` serialized <= `log_detail_bytes_max`. Info events:
`publication.transition_requested`, `publication.transition_confirmed`,
`publication.transition_cancelled`, `publication.transition_committed`,
`publication.projection_projected`, `publication.deletion_requested`,
`publication.sweep_completed`, `publication.deletion_finalized`,
`publication.tombstone_propagated`, `publication.feed_baseline_reset`,
`publication.notification_batch_streamed`, `publication.restore_gates_closed`,
`publication.restore_gate_released`, `discovery.advertised`,
`discovery.withdrawn`; error `publication.projection_deferred`; restore
persistence failure uses error `publication.state_refused` with refusal
`internal_error`, field `affectedWikiIds`, subject failing wiki id.

Never log/return: passwords, device/capability tokens, cookies, capability
material, session refs, second-factor proofs, keys/escrow wrapped material, raw
host paths/DSNs/database locators/repository/Solomon URLs, request bodies, raw
Gnosis export/change payloads, catalog payloads/embeddings/facts, aggregate
counts, stack traces. All refusal/audit log events are the accepted set above;
no pending-decision logs or events exist.

## 7. Attack-vector mappings

| Global AV | Design controls |
| --- | --- |
| AV-01 | Allow-list log fields + `log_detail_bytes_max`; metadata-only key access; never-log list; no secrets in errors/store |
| AV-03 | Public gate/availability/citation collapse private/unknown/pending/deleting/deleted to identical `not_published`; authority ops bind wiki + `wiki_not_found`; no counts/content; client-encrypted `encryption_lift_required` |
| AV-04 | No count floor; private wikis not externally indexed; external aggregates no private contribution; no aggregate counts in publication surfaces (`D-23`) |
| AV-06 | Two-step confirm + cancellation delay D-18; `wiki.publish` authority; idempotent repeat; `publication_irreversible`; conditional revision commit under fence; client-encrypted `encryption_lift_required` |
| AV-07 | One-way; durable closure/tombstone before sweep; pre/post availability check; fenced projection + compensation; D-17 30-day window + early finalize `forbidden` subject `deletion.retention_window`; D-29 tombstone propagation/lazy audit; idempotent concurrent sweep |
| AV-08 | Discoverability gate + vector gate; private/pending/deleting `not_published`; client-encrypted `encryption_lift_required`; explicit `advertiseVectors`; private-never-published deletion zero Solomon calls; advertise/delete fence + compensating withdraw; failure `withdraw_pending` |
| AV-09 | Published public-level feed only; trigger metadata only; real-time outbox timing accepted/disclosed under EX-04; notifications batched separately; private/unknown identical; D-26 public gate no target authority |
| AV-10 | Closed shapes, body/correlation/log/timeout/rate/event-log row+byte caps, cursor pre-validation, deterministic baseline reset, bounded sweep/pulls, no recursion/unbounded queue, no uncaught throw |
| AV-17 | Publication exposes no route/tool; service-api owns D-24 surface; `surface` never grants authority; all mutations revalidate identity authority |
| AV-18 | Real-time outbox event timing disclosed/accepted (EX-04, D-19); batched notifications separate (default 300s); no caller cadence override; deterministic clocks; monotonic sequence/cursor |

Cross-references: `strata/L1/attack-surface-analysis.md` §3/§4 and
`strata/L1/e2e-test-plan.md` batteries `ATK-E2E-02`, `03`, `04`, `05`, `07`,
`08`, `09`, `10`.
