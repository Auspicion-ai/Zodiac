# L2 — `publication` interface contract

**Component:** `publication` (prefix `PUB`, wave 4)
**Provides:** `PublicationPort`, `DiscoveryPort`
**Consumes:** `IdentityPort`, `KeyCustodyPort`, `CatalogPort`, `GnosisExportPort`, `BackupRepositoryPort`
**Authority:** Canonical facts live in `strata/canonical/contracts.json`,
`refusals.json`, `limits.json`, `registry.json` and `decisions.json`; binding
rulings live in `strata/L1/decisions.md` (all decisions `D-01`–`D-30` accepted;
the 2026-12-23 rulings on `D-17`–`D-30` are applied here).

## 1. Boundary and goals

`publication` is the single authority for publication state, publication-gated
visibility, the per-published-wiki change-event outbox/feed, the deletion sweep
and Solomon peer-discovery advertisement:

- **One-way publication state machine with two-step brake.** Canonical states
  are `private` and `published`; the only supported transition is `private` →
  `published`. Publication requires a two-step confirmation
  (`request` then `confirm`) followed by a cancellation delay defaulting to 24
  hours (`publication_confirm_delay_seconds = 86400`, configurable/documented,
  `D-18`). During `awaiting_confirmation`/`cancellation_window` the wiki remains
  `private` and every egress gate refuses `not_published`; the owner may cancel
  within the delay; after the delay publication is irreversible and
  `published` → `private` refuses `publication_irreversible`; deletion is the
  only exit (`D-03`, `EX-03`). No sibling holds a second publication truth.
- **Encryption eligibility (D-25).** Client-encrypted wikis
  (`client_no_escrow`, `client_escrow_wrapped`) are backup-only, client-owned
  for vector indexing, and cannot be published, referenced, cited, discovered
  or vector-egressed until the encryption is lifted. Publication attempts for
  client-encrypted levels refuse canonical `encryption_lift_required` with no
  mutation; after the identity-owned lift to `public`, normal publication rules
  apply. A client-encrypted wiki has no public projection or fact sheet.
- **Single gate and durable closure/tombstone.** Searchability,
  discoverability, citability, references and vector egress consult the same
  publication flag. Publication owns durable closure/tombstone state written
  before any deletion or restore action. Public reads consult
  `checkPublicAvailability` before and after catalog access.
- **Authority-free public gate and cross-instance seam (D-26).**
  `checkPublicPublicationGate` serves `searchability`, `reference`, `citation`
  and `vector_egress` for published wikis **without target authority** and
  never substitutes citation for `vector_egress`. `getPublicationTombstone`
  exposes the durable deletion tombstone for cross-tenant revalidation by
  interlink (`CrossInstanceTransportPort` owned by interlink) and `service-api`.
  Publication does not call interlink; composition coordinates bounded
  revalidation.
- **Publication-driven public projection.** `publication` is the only caller of
  `CatalogPort.projectPublicCatalog` with `decision: 'published'` and the only
  orchestrator of `CatalogPort.deleteWikiCatalog`. A per-wiki fence serializes
  transition, projection, advertisement, withdrawal, deletion and sweep steps;
  a projection cannot reinsert rows after catalog deletion. Private wikis are
  not externally indexed and only externally indexable published `public`-level
  rows enter `public_catalog`; external aggregates contain no private
  contribution and there is no count floor (`D-23`).
- **Open fact sheets, never private citation.** A published public-level wiki
  exposes an open fact-sheet reference and citation gate with `citable` true
  only when ready. A private, deleting, deleted or client-encrypted wiki is
  never citable (`D-04`, `D-25`). Publication computes no aggregate counts.
- **Real-time outbox change events and batched notifications (D-19).** Change
  events are written to a transactional database outbox and streamed in real
  time (`change_event_max_delay_seconds = 0`); pull delivery serves the outbox
  immediately without any inbound push channel into NAT'd local instances
  (`D-13`). Notifications are batched (`notification_batch_delay_seconds = 300`
  default configurable/documented) and never delay the real-time change stream.
  Caller cursors are validated before any ingestion/commit; malformed/foreign
  cursor -> `cursor_invalid`; below retention/pruned floor -> `resync_required`.
  `resyncPublishedFeed` clears upstream `since` and atomically replaces the
  baseline only on fresh success. The event log is bounded by
  `publication_event_log_rows_max = 10000` and
  `publication_event_log_bytes_max = 67108864` (baseline, configurable, `D-30`);
  pruning/compaction evicts oldest rows and pruned cursors require explicit
  resync/rebuild (`resync_required`).
- **Deletion sweep with 30-day soft-delete window (D-17) and durable tombstone
  (D-29).** `requestWikiDeletion` immediately commits durable closure/tombstone
  and closes the gate, records `earliestFinalizeAt = requestedAt +
  retention_window_days` (default 30 days, configurable/documented), withdraws
  the published wiki from Solomon, and initialises the idempotent, fenced,
  retryable sweep. Public withdrawal is immediate; `backup_generations` purge
  and `tenant_deletion_finalize`/hard-delete/key/repository rotation occur only
  at/after `earliestFinalizeAt`. Attempting hard-delete/finalize before the
  window via `finalizeWikiDeletion` refuses canonical `forbidden`
  `subject: 'deletion.retention_window'` with no mutation. Private-never-
  published deletion makes zero Solomon calls. The durable tombstone is
  consulted by interlink accesses; sweep completion requires gate closure,
  local fence and tombstone propagation (`recordTombstonePropagation` with
  `'propagated'` or explicitly recorded lazy-audit `'recorded_lazy'`).
- **Restore public-gate closure (D-27).** `closePublicGatesForRestore` takes a
  system/operator restore authority covering every affected wiki and persists
  durable closure/directive records for all affected wikis before restored data
  becomes visible; it makes no cross-tenant transaction atomicity claim and
  reports any remaining wikis fail-closed until retried. `releaseRestorePublicGate`
  releases a wiki only after catalog quarantine reconciliation.
- **Solomon discovery is discovery only.** `DiscoveryPort` advertises a
  published public-level wiki and withdraws it on deletion; it consults the
  publication flag and never advertises a private, deleting, or client-encrypted
  wiki (`D-14`). Local vector opt-out is explicit (`advertiseVectors`); vector
  advertisement consults the vector-egress gate. Advertise/withdraw/delete share
  the per-wiki fence with post-call revalidation and compensating withdrawal.
- **Refusal is inert and redacted.** Every malformed/invalid input returns one
  canonical refusal, emits one structured redacted host log and mutates no
  state; no uncaught throw or unhandled rejection reaches a caller.

Out of scope: catalog rows/RLS/external indexing (`catalog`), Gnosis wire
discipline/watermark page assembly (`gnosis-sync`), backup repository mechanics
and restore execution (`backup`), ACL/role matrix, encryption lift operation,
key custody/escrow and tenant database lifecycle (`identity-tenancy`),
reference/live-link implementation and `CrossInstanceTransportPort` (`interlink`),
and external HTTP/MCP route/tool enumeration (`service-api`, `D-24`).

## 2. Use cases

| Use case | Flow | Boundary |
| --- | --- | --- |
| UC-1 Read publication state | `getPublicationState` with `ResolvedAuthority` | canonical state, encryption level, pending-transition, closure/projection/fact-sheet/deletion state; no cross-tenant oracle |
| UC-2 Two-step publish | `transitionPublication` `step:'request'` → `step:'confirm'` (sets `publishAfter` = confirmedAt + `publication_confirm_delay_seconds`) → `step:'complete'` at/after `publishAfter`; then commit + project | `D-03`, `D-18`; `encryption_lift_required` for client-encrypted; `publication_irreversible` on reverse/too-late cancel; pending/private refuses `not_published` on gates |
| UC-3 Cancel pending publish | `transitionPublication` `step:'cancel'` before `publishAfter` | Cancels pending transition; state stays `private`; no projection/advertisement |
| UC-4 Gate an egress path | `checkPublicationGate` with `searchability`, `discoverability`, `citability`, `citation`, `vector_egress` or `reference` | Same publication flag; `not_published` private/pending/deleting/deleted; `encryption_lift_required` for authority-bearing `checkPublicationGate` on client-encrypted; authority-free public gates collapse client-encrypted/private/unknown/deleting/deleted to identical `not_published` (no oracle) |
| UC-5 Public closure/availability | `checkPublicAvailability` and `checkPublicPublicationGate` (no authority) | Durable closure/tombstone; uniform identical `not_published` for private/pending/deleting/deleted/unknown/client-encrypted; never substitutes citation for `vector_egress` |
| UC-6 Cross-tenant tombstone/revalidation | `getPublicationTombstone` (no authority) and `recordTombstonePropagation` (deletion authority) | Durable tombstone consulted by interlink/`CrossInstanceTransportPort`; propagation or recorded lazy-audit state updates truthful sweep completion |
| UC-7 Public projection coordination | `reprojectPublishedWiki` under per-wiki fence calls `CatalogPort.projectPublicCatalog(decision:'published')` with post-projection recheck/compensating delete | Published public-level only; catalog refusals propagated; cannot reinsert after catalog delete |
| UC-8 Citation/fact-sheet gate | `gateCitation` and `getPublicFactSheet` for a published public-level wiki | `citable` true only when fact sheet ready; private/unknown/deleted `not_published`; client-encrypted `encryption_lift_required` |
| UC-9 Pull real-time change events | `pullPublishedChanges` validates caller cursor before ingestion, reads the real-time transactional outbox, serves released events immediately | `D-13`, `D-19`; `cursor_invalid` malformed/foreign; `resync_required` pruned/below floor; bounded by `D-30` |
| UC-10 Reset feed baseline | `resyncPublishedFeed` clears upstream `since`, fresh upstream baseline, atomically replaces head/cursor bindings/event log only on success | Deterministic recovery from stale head/pruned log; caller resyncs public state from full export |
| UC-11 Batched notifications | `pullNotificationBatches` returns batches whose `deliverAfter` (default +`notification_batch_delay_seconds` 300s) has elapsed | Notifications never delay `pullPublishedChanges` real-time stream (`D-19`) |
| UC-12 Request deletion | `requestWikiDeletion` commits durable closure/tombstone, gate closure, `earliestFinalizeAt`, sweep steps; published -> discovery `withdraw_pending`; private-never-published -> local no-op zero Solomon calls | `D-03`, `D-17`; retention window 30 days default |
| UC-13 Run deletion sweep | `runDeletionSweep` under fence/conditional fencing runs immediate steps and window-eligible finalize steps; records truthful tombstone/retention blockers | `D-17`, `D-29`; no step marked done on no-op |
| UC-14 Finalize deletion after window | `finalizeWikiDeletion` requires fresh `wiki.delete`; before `earliestFinalizeAt` refuses `forbidden` `subject:'deletion.retention_window'`; at/after window purges backup generations and finalizes tenant deletion | `D-17`; no mutation before window |
| UC-15 Read sweep status / deletion gate | `getDeletionSweepStatus`; `derivePublicationDeletionGate` | publication-owned single-source gate projection bound to wiki/tenant |
| UC-16 Advertise/withdraw discovery | `DiscoveryPort` advertise/withdraw/read under per-wiki fence, post-call revalidation/compensation | `D-14`, `D-25`; private/deleting `not_published`; client-encrypted `encryption_lift_required` |
| UC-17 Restore public-gate closure | `closePublicGatesForRestore` for all affected wikis under system/operator restore authority; durable directive, fail-closed partial; `releaseRestorePublicGate` after quarantine reconcile | `D-27`; no cross-tenant transaction atomicity claimed |
| UC-18 Malformed/invalid input refusal | Any invalid input returns one canonical refusal, one redacted log, no mutation, no throw | Canonical refusals; `AV-10` |

## 3. Provided and consumed surfaces

**Provided ports** (canonical IDs from `contracts.json` `providerPorts`):

- `PublicationPort` — publication state/transition (brake/pending/cancel),
  gates, public availability/public gate, tombstone/revalidation, projection
  coordination, fact sheet/citation, real-time outbox feed/resync/batched
  notifications, deletion request/sweep/finalize/status/deletion-gate, and
  restore public-gate closure.
- **Public feed (post-freeze additive, D-26 peer gateway):**
  `pullPublicPublishedChanges` and `getPublicPublishedFeedBaseline` are
  authority-free published-only public feed reads (same uniform `not_published`
  no-oracle collapse; malformed/foreign cursor `cursor_invalid`; pruned cursor
  `resync_required`; D-30 bounds; side-effect-free, no cursor/baseline/outbox
  mutation).
- `DiscoveryPort` — advertise/withdraw/read Solomon peer-discovery entries,
  always gated by publication and withdrawn on deletion.

**Consumed ports** (declared dependency interfaces only; types imported, never
redefined):

- `IdentityPort` (owner `identity-tenancy`) — `OperationContext`,
  `ResolvedAuthority`, `IdentityRefusalName`, `EncryptionLevel`, `WikiAction`,
  `authorizeAction`, `getAclRow` where ACL presence is verified,
  `requestTenantDeletion`, `finalizeTenantDeletion`, `getTenantRecord`, and the
  identity-owned `RestoreAuthorization` produced only by
  `authorizeSystemRestore` for system/operator restore authority (D-27).
  Publication receives resolved per-wiki authority or identity restore
  authorization, never raw sessions/tokens.
- `KeyCustodyPort` (owner `identity-tenancy`) — `KeyRecord` metadata through
  `getKeyRecord` only; never `releaseEscrowKey`, never unwrap.
- `CatalogPort` (owner `catalog`) — `projectPublicCatalog`, `deleteWikiCatalog`,
  `getCatalogState`, and imported `PublicProjectionState`,
  `CatalogDeletionState`, `CatalogStateView`, `CatalogRefusalName`. Publication
  never writes private catalog rows, never reads catalog tables, never computes
  aggregates.
- `GnosisExportPort` (owner `gnosis-sync`) — `pullChangeBatch` and imported
  `FeedCursor`, `ChangeBatchResult`, `Watermark`, `SyncRefusalName`.
- `BackupRepositoryPort` (owner `backup`) — `pruneSnapshots` with
  `mode: 'deleted_wiki_generations'` for post-window deletion finalization and
  imported `BackupRefusalName`, `PruneResult`.

**Not consumed:** `InterlinkPort`, `CrossInstanceTransportPort`,
`ServiceSurfacePort` (owned by interlink/service-api). Publication has no
callback into interlink; interlink and `CrossInstanceTransportPort` consult
`PublicationPort` public gate/tombstone operations. `service-api` owns the
external HTTP/MCP surface (`D-24`); publication exposes no route/tool.

## 4. Owned paths and planned modules

```text
publication/
  ports/publication-port.ts          PublicationPort contract and types
  ports/discovery-port.ts            DiscoveryPort contract and types
  authority/authority-gate.ts        IdentityPort.authorizeAction adapter, wiki binding, restore authority
  keys/key-metadata-gate.ts          KeyCustodyPort.getKeyRecord metadata only; no unwrap
  state/publication-record.ts        record/closure/tombstone/pending-transition/export helpers
  state/publication-store.ts         durable tenant-scoped store, per-wiki fence, revision/attempt fencing
  state/transition-engine.ts         two-step confirm/cancel/delay one-way transition
  state/public-closure.ts            durable closure/tombstone + availability/public gate
  state/publication-deletion-gate.ts derivePublicationDeletionGate single-source projection
  projection/public-projection.ts    fenced projectPublicCatalog coordination + compensation
  projection/fact-sheet.ts           open fact-sheet descriptor/citation citable flag
  feed/outbox.ts                     transactional outbox append/stream, bounded event log
  feed/change-event-feed.ts          pullPublishedChanges/resyncPublishedFeed/cursor pre-validation
  feed/cursor-bindings.ts            durable cursor binding/retention-floor validation
  feed/notification-batches.ts       batched notification path (D-19)
  deletion/sweep-orchestrator.ts     request/run/finalize/status deletion operations
  deletion/sweep-steps.ts            fenced catalog/discovery/tombstone/backup/tenant steps
  deletion/retention.ts              retention window/earliestFinalizeAt (D-17)
  deletion/tombstone-propagation.ts  durable tombstone + bounded propagation/audit state
  restore/restore-gate-closure.ts    close/release public gates for affected restore wikis (D-27)
  discovery/advertisement-registry.ts durable advertisement/withdrawal record
  discovery/solomon-client.ts        Solomon discovery adapter (fault.discovery.advertise)
  errors/refusal-mapping.ts          canonical refusal mapping and inert refusal results
  logging/redacted-events.ts         structured redacted refusal/audit logs
  bounds/limits-adapter.ts           canonical limit reads (no invented limits)
```

No sibling may read these internal modules; integration crosses only the port
surface below.

## 5. Public types and port operations

All operations return `Outcome<T>` (resolved promises: `Promise<Outcome<T>>`). A
refusal carries exactly one canonical refusal name. HTTP status mapping is owned
by `strata/canonical/refusals.json` and applied by `service-api`.

```ts
import type {
  IdentityPort, KeyCustodyPort, OperationContext, ResolvedAuthority,
  IdentityRefusalName, EncryptionLevel, KeyRecord, WikiAction,
  RestoreAuthorization,
} from '../identity-tenancy/interface';
import type {
  CatalogPort, CatalogRefusalName, PublicProjectionState,
  CatalogDeletionState, CatalogStateView,
} from '../catalog/interface';
import type {
  GnosisExportPort, SyncRefusalName, FeedCursor, ChangeBatchResult, Watermark,
} from '../gnosis-sync/interface';
import type {
  BackupRepositoryPort, BackupRefusalName, PruneResult,
} from '../backup/interface';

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
  | { readonly ok: false; readonly refusal: PublicationRefusalName;
      readonly field?: string; readonly subject?: string };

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
```

### 5.1 Publication, closure, pending-transition, projection and fact-sheet records

```ts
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
  readonly publishAfter?: string; // confirmedAt + publication_confirm_delay_seconds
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
```

### 5.2 Deletion sweep, retention and deletion gate records

```ts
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
  readonly retentionWindowDays: number; // retention_window_days (30 default, configurable)
  readonly earliestFinalizeAt: string; // requestedAt + retentionWindowDays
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

export function derivePublicationDeletionGate(
  status: DeletionSweepStatus,
): PublicationDeletionGate; // frozen + runtime provenance-bound

export function isPublicationDeletionGate(gate: unknown): gate is PublicationDeletionGate;
export function verifyPublicationDeletionGate(gate: unknown): boolean;
```

`derivePublicationDeletionGate` freezes every derived gate and records an
immutable field snapshot in module-private provenance state. The exported
validators require both runtime provenance and exact immutable field equality;
plain forged objects, spread clones, proxied/tampered gates and mutated fields
fail validation. `deployment-licence` receives the validator through an injected
verifier seam (no runtime publication import) and validates before any identity
deletion call.

Mapping rule: `wikiId = status.wikiId`; `tenantId = status.tenantId`;
`sweepInitialized = status.sweepInitialized === true && status.steps.length > 0`;
`gateClosed = status.gateClosed === true`; `publicationState = gateClosed &&
sweepInitialized ? 'deletion_pending' : 'private'` (fail-closed malformed/partial
status); `sweepId = status.sweepId`; `source =
'publication_deletion_sweep'`. The helper is the only constructor.

### 5.3 Gates, fact sheet, tombstone and feed/outbox types

```ts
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
  readonly citable: boolean; // true only when ready
  readonly publicationRevision: number;
}

export interface PublicFactSheet {
  readonly wikiId: string;
  readonly factSheetRef: string;
  readonly state: 'pending' | 'ready';
  readonly citable: boolean; // true only when ready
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
  readonly cursor: FeedCursor; // outbox event cursor (gnosis-sync cursor idiom)
  readonly sequence: number; // monotonic per wiki
  readonly kind: string;
  readonly revision?: string;
  readonly enqueuedAt: string; // transactional outbox write time
  readonly releasedAt: string; // real-time stream time; change_event_max_delay_seconds = 0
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
  readonly deliverAfter: string; // createdAt + notification_batch_delay_seconds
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
```

### 5.4 Restore public-gate closure records

```ts
export interface RestoreGateClosureDirective {
  readonly directiveId: string;
  readonly restoreId: string;
  readonly affectedWikiIds: readonly string[];
  readonly closedWikiIds: readonly string[];
  readonly pendingWikiIds: readonly string[];
  readonly complete: boolean; // true iff closedWikiIds covers affectedWikiIds
  readonly persistedAt: string;
}

export interface ReleaseRestorePublicGateResult {
  readonly restoreId: string;
  readonly wikiId: string;
  readonly closureState: 'closed' | 'open';
  readonly released: boolean;
}
```

### 5.5 Discovery records

```ts
export type DiscoveryAdvertisementState =
  | 'not_advertised' | 'advertised' | 'withdraw_pending' | 'withdrawn';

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
```

### 5.6 `PublicationPort` operations

```ts
export interface GetPublicationStateInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
}
export type PublicationTransitionStep = 'request' | 'confirm' | 'cancel' | 'complete';
export interface TransitionPublicationInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
  readonly to: PublicationState;
  readonly step: PublicationTransitionStep;
  readonly transitionId?: string; // required for confirm/cancel/complete
}
export interface CheckPublicationGateInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority;
  readonly wikiId: string; readonly path: PublicationGatePath;
}
export interface CheckPublicPublicationGateInput {
  readonly ctx: OperationContext; readonly wikiId: string; // no target authority
  readonly path: PublicPublicationGatePath;
}
export interface CheckPublicAvailabilityInput {
  readonly ctx: OperationContext; readonly wikiId: string;
}
export interface GetPublicationTombstoneInput {
  readonly ctx: OperationContext; readonly wikiId: string;
}
export interface RecordTombstonePropagationInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
  readonly propagation: 'propagated' | 'recorded_lazy';
  readonly auditRef?: string; // required iff propagation = 'recorded_lazy'
}
export interface ReprojectPublishedWikiInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
}
export interface GateCitationInput { readonly ctx: OperationContext; readonly wikiId: string; }
export interface GetPublicFactSheetInput { readonly ctx: OperationContext; readonly wikiId: string; }
export interface PullPublishedChangesInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
  readonly since?: FeedCursor; readonly limit?: number;
}
export interface ResyncPublishedFeedInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
}
export interface PullNotificationBatchesInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
  readonly limit?: number;
}
export interface RequestWikiDeletionInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
}
export interface RunDeletionSweepInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
}
export interface FinalizeWikiDeletionInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
}
export interface GetDeletionSweepStatusInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
}
export interface ClosePublicGatesForRestoreInput {
  readonly ctx: OperationContext;
  readonly restoreAuthorization: RestoreAuthorization; // IdentityPort.authorizeSystemRestore result covering every affected wiki
  readonly restoreId: string;
  readonly affectedWikiIds: readonly string[];
}
export interface ReleaseRestorePublicGateInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority;
  readonly restoreId: string; readonly wikiId: string;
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
  // Post-freeze additive D-26 peer gateway: authority-free published-only reads
  pullPublicPublishedChanges(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly since?: FeedCursor;
    readonly limit?: number;
  }): Promise<Outcome<PublishedChangeBatch>>;
  getPublicPublishedFeedBaseline(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<Outcome<{ readonly wikiId: string; readonly headCursor: FeedCursor | null; readonly sequence: number }>>;
  resyncPublishedFeed(input: ResyncPublishedFeedInput): Promise<Outcome<FeedBaseline>>;
  pullNotificationBatches(input: PullNotificationBatchesInput): Promise<Outcome<NotificationBatchPage>>;
  requestWikiDeletion(input: RequestWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  runDeletionSweep(input: RunDeletionSweepInput): Promise<Outcome<DeletionSweepStatus>>;
  finalizeWikiDeletion(input: FinalizeWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  getDeletionSweepStatus(input: GetDeletionSweepStatusInput): Promise<Outcome<DeletionSweepStatus>>;
  closePublicGatesForRestore(input: ClosePublicGatesForRestoreInput): Promise<Outcome<RestoreGateClosureDirective>>;
  releaseRestorePublicGate(input: ReleaseRestorePublicGateInput): Promise<Outcome<ReleaseRestorePublicGateResult>>;
}
```

### 5.7 `DiscoveryPort` operations

```ts
export interface AdvertiseWikiInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority;
  readonly wikiId: string; readonly advertiseVectors: boolean;
}
export interface WithdrawWikiInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
}
export interface GetDiscoveryRecordInput {
  readonly ctx: OperationContext; readonly authority: ResolvedAuthority; readonly wikiId: string;
}
export interface DiscoveryPort {
  advertiseWiki(input: AdvertiseWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  withdrawWiki(input: WithdrawWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  getDiscoveryRecord(input: GetDiscoveryRecordInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
}
```

### 5.8 Operation notes

- **`getPublicationState`** requires `wiki.read`; returns the record
  (default `private`, closure closed, `pendingTransition:null`, encryption level
  from authority). Invisible/mismatched -> `wiki_not_found`. No payloads/counts.
- **`transitionPublication`** requires `wiki.publish`.
  - `to:'private'` on `published` -> `publication_irreversible`; on `private` ->
    `validation_error` `field:'to'`.
  - `to:'published'`, `step:'request'`: public-level only else
    `encryption_lift_required`; catalog precheck (`quarantined`/
    `upstream_unavailable` propagated); creates `pendingTransition` phase
    `awaiting_confirmation`; state remains `private`; gates refuse
    `not_published`. A second `request` while pending -> `validation_error`
    `field:'transition'`.
  - `step:'confirm'`: requires matching `transitionId` in
    `awaiting_confirmation`; sets phase `cancellation_window`, `confirmedAt`,
    `publishAfter = confirmedAt + publication_confirm_delay_seconds` (default
    86400).
  - `step:'cancel'`: cancels pending transition before `publishAfter`; state
    stays `private`, `pendingTransition:null`. At/after `publishAfter` refuse
    `publication_irreversible` `subject:'publication.confirm_delay'`.
  - `step:'complete'`: requires `cancellation_window` and `now >=
    publishAfter`; before -> `validation_error` `field:'publishAfter'`.
    Commits `state:'published'`, closure open, clears pending transition, then
    coordinates public projection (catalog failure leaves
    `publicProjection:'pending'`, returns record `ok`). `published` +
    `to:'published'` complete is idempotent. Client-encrypted -> 
    `encryption_lift_required` at request/confirm/complete. Discovery advertise
    is not auto-triggered.
- **`checkPublicationGate`** (authority) evaluates all paths from same flag:
  private/pending/deleting/deleted -> `not_published`; client-encrypted ->
  `encryption_lift_required`; for `citation` require `citable === true` else
  `not_published`; published public-level allowed otherwise.
- **`checkPublicPublicationGate`** (no target authority) supports exactly
  `searchability`, `reference`, `citation`, `vector_egress` for `CrossInstanceTransportPort`/interlink/service-api.
  Same decision rules as authority gate; never substitutes `citation` for
  `vector_egress`; `vector_egress` does not consult fact-sheet/citation state;
  authority-free public probes collapse client-encrypted, private, unknown,
  deleting and deleted identically to `not_published` (no oracle).
- **`checkPublicAvailability`** (no authority): published + open closure non-
  deleting -> ok `{publiclyAvailable:true, wikiId, publicationRevision}`;
  private/pending/deleting/deleted/unknown/client-encrypted -> identical
  `not_published` (no oracle). Service-api/catalog public read checks before and
  after catalog query. `pullPublicPublishedChanges` and
  `getPublicPublishedFeedBaseline` are authority-free published-only feed reads
  with the same no-oracle collapse, cursor/resync semantics and D-30 bounds;
  they are side-effect-free (no cursor/baseline/outbox/notification mutation).
- **`getPublicationTombstone`** (no authority): durable deletion tombstone for
  interlink/`CrossInstanceTransportPort`; published active -> ok
  `{tombstoned:false,...}`; deleted/tombstoned -> ok
  `{tombstoned:true, tombstoneId, tombstonedAt,...}`; private/unknown/client-
  encrypted -> identical `not_published` (no oracle).
- **`recordTombstonePropagation`** requires fresh `wiki.delete` authority and
  deletion record; sets `tombstonePropagation` to `'propagated'` or
  `'recorded_lazy'` (requires `auditRef` for lazy; validated safe logical ref),
  marks `interlink_resolution_fence` done, updates `completionBlockedBy`; no
  InterlinkPort call; bounded propagation/audit seam composed by service-api.
- **`reprojectPublishedWiki`** requires `wiki.publish`, per-wiki fence, published
  public-level non-deleting; calls `CatalogPort.projectPublicCatalog(decision:
  'published')`; post-call rechecks revision/deletion; deletion race compensates
  `deleteWikiCatalog` and returns `not_published`; catalog refusals propagate
  unchanged; client-encrypted -> `encryption_lift_required`.
- **`gateCitation`/`getPublicFactSheet`** public: published public-level
  non-deleting -> descriptor with `citable` true iff ready; private/unknown/
  deleting/deleted -> identical `not_published`; client-encrypted ->
  `encryption_lift_required`; no aggregate counts (external aggregates contain
  no private contribution; no count floor).
- **`pullPublishedChanges`** requires `wiki.read`; client-encrypted ->
  `encryption_lift_required`; private/pending/deleting/deleted ->
  `not_published`. Validates caller `since` against bindings/floor **before**
  ingestion: malformed/foreign/unbound -> `cursor_invalid`; bound cursor pruned
  below event-log retention floor -> `resync_required`; no mutation. Reads the
  transactional outbox immediately (`change_event_max_delay_seconds = 0`,
  `releasedAt` present on every event) and ingests any new upstream events from
  `headCursor`; upstream `cursor_invalid`/`resync_required` propagated; atomic
  append with dedupe and pruning/compaction to
  `publication_event_log_rows_max`/`publication_event_log_bytes_max` (exceed ->
  prune oldest rows/bindings; evicted cursor -> `resync_required`).
  `fault.publication.event_emit` -> `internal_error` rollback/no mutation.
  Page limit `api_page_size_default`/`api_page_size_max`; no caller cadence
  override accepted.
- **`resyncPublishedFeed`** requires `wiki.read`, published public-level
  non-deleting; clears upstream `since` (`pullChangeBatch` without `since`),
  atomically replaces `headCursor`, cursor bindings and bounded event log only
  on fresh baseline success; refusal leaves stale state untouched.
- **`pullNotificationBatches`** requires `wiki.read`, published public-level
  non-deleting; returns notification batches whose `deliverAfter` (createdAt +
  `notification_batch_delay_seconds`, default 300) has elapsed, bounded by page
  limit; real-time `pullPublishedChanges` is never delayed by notification
  batching.
- **`requestWikiDeletion`** requires `wiki.delete`; per-wiki fence; commits
  closure (`state:'closed'`, `tombstoned:true`, `reason:'deletion'`, tombstone
  id), allocates `sweepId`, computes `retentionWindowDays =
  retention_window_days` (30 default) and `earliestFinalizeAt = requestedAt +
  retentionWindowDays`, sets `gateClosed/sweepInitialized:true`, initialises
  steps. Published/advertised -> discovery `withdraw_pending`; private-never-
  published -> `discovery_withdrawal` done local no-op zero Solomon calls.
  `interlink_resolution_fence` pending `blockedBy:'tombstone_propagation'`;
  `backup_generations`/`tenant_deletion_finalize` pending
  `blockedBy:'retention_window'`. Idempotent.
- **`runDeletionSweep`** requires fresh `wiki.delete`; per-wiki fence/conditional
  attempt fencing; retries pending/failed steps; skips done; immediate steps
  (`discovery_withdrawal`, `catalog_delete` public withdrawal,
  `tenant_deletion_request`) execute; `interlink_resolution_fence` completes
  only via `recordTombstonePropagation`/tombstone seam; `backup_generations` and
  `tenant_deletion_finalize` wait for `now >= earliestFinalizeAt`. Per-step
  canonical refusals recorded in status, operation returns ok status; concurrent
  sweeps serialize and issue no duplicate downstream calls.
- **`finalizeWikiDeletion`** requires fresh `wiki.delete`; before
  `earliestFinalizeAt` refuses `forbidden` `subject:'deletion.retention_window'`
  with no mutation; at/after window executes `backup_generations`
  (`pruneSnapshots(mode:'deleted_wiki_generations')`) and
  `tenant_deletion_finalize` (`IdentityPort.finalizeTenantDeletion`, key
  metadata read only), marks steps done and state complete when all steps done.
- **`getDeletionSweepStatus`** requires `wiki.read`; no deletion record ->
  `validation_error` `field:'state'`; returns status including `sweepId`,
  `retentionWindowDays`, `earliestFinalizeAt`, `gateClosed`,
  `sweepInitialized`, `privateRowsPurged`, `tombstonePropagation`,
  `completionBlockedBy`, key metadata. `derivePublicationDeletionGate` is the
  single-source gate projection.
- **`closePublicGatesForRestore`** accepts identity's `RestoreAuthorization`
  (produced only by `IdentityPort.authorizeSystemRestore`, imported from the
  identity interface). Validation before any closure: shape/required keys;
  `authorityKind === 'system_operator'`; `state === 'active'`; `restoreId`
  matches `input.restoreId`; `clock.now() <= expiresAt`;
  `affectedWikiIds` non-empty, unique and exactly equal to
  `restoreAuthorization.affectedWikiIds` (all affected wikis covered); no
  per-wiki `ResolvedAuthority` or caller booleans are accepted. Malformed shape
  -> `validation_error` `field:'restoreAuthorization'`; valid shape but
  wrong kind/state/expired/restoreId mismatch/incomplete or non-exact coverage
  -> `forbidden` `subject:'restore.authority'`, no mutation. On valid
  authorization, persists durable per-wiki closure directives
  (`reason:'restore_quarantine'`) and one `RestoreGateClosureDirective` before
  restored data becomes visible; idempotent per restore/wiki; no cross-tenant
  transaction atomicity claimed; partial persistence failure returns `ok`
  directive with `complete:false` and `pendingWikiIds` (already-closed remain
  fail-closed) and logs a redacted error; retry completes.
- **`releaseRestorePublicGate`** requires authority `wiki.write`; checks
  `CatalogPort.getCatalogState`; active quarantine -> `quarantined` propagated;
  reconciled -> reopens closure only if `state === 'published'` and no deletion,
  otherwise remains closed; returns result.
- **`advertiseWiki`** requires `wiki.publish` and explicit `advertiseVectors`;
  per-wiki fence; client-encrypted -> `encryption_lift_required`; private/
  pending/deleting/deleted -> `not_published`; published public-level consults
  discoverability gate, and for vectors the `vector_egress` gate; Solomon
  bounded by `request_timeout_seconds`; post-call revalidation and conditional
  save with expected revision; conflict compensates Solomon withdraw and saves
  no advertisement; adapter failure `upstream_unavailable` no mutation;
  idempotent same flags/revision.
- **`withdrawWiki`** requires `wiki.delete`; valid only under deletion record;
  live published non-deleting -> `validation_error` `field:'state'`; private-
  never-published deletion local no-op zero Solomon calls; failure returns
  `upstream_unavailable` keeping `withdraw_pending`.
- **`getDiscoveryRecord`** requires `wiki.read`; absent -> `not_advertised`.

## 6. Invariants

1. **Single publication truth and durable closure.** Publication owns the only
   flag, closure/tombstone and record; gates and public reads consult it.
2. **One-way transition after two-step brake.** `private` → `published` only via
   request → confirm → cancellation delay (`publication_confirm_delay_seconds`
   default 86400); pending transition is not published; cancel within delay;
   `published` → `private` refuses `publication_irreversible`; deletion is the
   only exit.
3. **Client-encrypted back up only.** Client-encrypted wikis cannot be
   published/referenced/cited/discovered/vector-egressed; attempts refuse
   `encryption_lift_required`; after identity lifts to `public`, normal rules
   apply; no public projection/fact sheet for client-encrypted.
4. **References/citations only between published public-level wikis.** Pending,
   private, deleting, deleted or client-encrypted wikis are never cited,
   referenced, listed, discovered or vector-egressed; fact sheet `citable` true
   only when ready.
5. **Per-wiki fence and fail-closed projection.** Fence serializes transition,
   projection, reprojection, advertise, withdraw, deletion, restore closure and
   sweep steps; conditional revision/attempt fencing backs it up. Projection
   commits after publication and post-call revalidates; compensating delete
   prevents reinsert after catalog deletion.
6. **Deletion commits closure/tombstone locally before remote steps; retention
   window is truthful.** Durable closure/tombstone and gate closure first;
   public withdrawal immediate; soft-delete lasts `retention_window_days`
   (default 30); `backup_generations`/`tenant_deletion_finalize` only at/after
   `earliestFinalizeAt`; early `finalizeWikiDeletion` refuses `forbidden`
   `subject:'deletion.retention_window'` with no mutation; concurrent sweeps
   idempotent.
7. **Durable tombstone consulted by interlink; truthful completion.** Interlink
   accesses consult publication tombstone/public gate; cross-tenant propagation
   is bounded and recorded via `recordTombstonePropagation` (`propagated` or
   explicit `recorded_lazy` audit); `completionBlockedBy` truthfully lists
   `retention_window`/`tombstone_propagation`/`step_pending`/`step_failed`.
8. **Discovery is gated, fenced and withdrawn.** Published public-level only;
   private/pending/deleting `not_published`; client-encrypted
   `encryption_lift_required`; explicit `advertiseVectors`; advertise/withdraw/
   delete fenced with compensation; private-never-published deletion zero
   Solomon calls; no false `withdrawn`.
9. **Real-time outbox stream; batched notifications.** Every change event is in
   the transactional outbox and delivered immediately
   (`change_event_max_delay_seconds = 0`); notifications are batched
   (`notification_batch_delay_seconds` default 300) and never delay the stream;
   event log bounded by rows/bytes caps (`10000`/`67108864`), pruned/compacted,
   pruned cursors `resync_required`; `resyncPublishedFeed` explicit baseline
   reset; no push channel into NAT'd instances.
10. **External indexing has no private contribution; no count floor.** Private
    wikis are not externally indexed; `public_catalog` holds only externally
    indexable published `public`-level rows; external aggregates contain no
    private contribution; no count-floor suppression exists (`D-23`).
11. **Authority-free public gate/tombstone seam.** `checkPublicPublicationGate`
    serves `searchability`/`reference`/`citation`/`vector_egress` without target
    authority; never substitutes citation for `vector_egress`;
    `getPublicationTombstone` serves cross-tenant tombstone consultation; no
    private/unknown oracle.
12. **Restore public gates close fail-closed for all affected wikis.** A
    validated identity `RestoreAuthorization` (`authorityKind:'system_operator'`,
    active, unexpired, matching `restoreId` and exact `affectedWikiIds` coverage)
    is required; no per-wiki `ResolvedAuthority` or caller boolean is trusted.
    Durable closure directives are persisted for all affected wikis before
    restored data visibility; partial closure reports `complete:false` and
    retains closed gates; no cross-tenant transaction atomicity claimed; release
    only after catalog quarantine reconciliation.
13. **Deletion gate single-source.** `derivePublicationDeletionGate` is the only
    constructor; carries `wikiId`/`tenantId` binding; fail-closed malformed
    mapping; deployment-licence/service-api consume it.
14. **Authority/key boundary and no sibling internals.** Revalidate
    `ResolvedAuthority`; metadata-only key access; no interlink callback; public
    gate/tombstone consumed by interlink/`CrossInstanceTransportPort`.
15. **Refusal inert and redacted; bounded input.** Canonical refusals only;
    closed-shape, body/limit/timeout/correlation/log-detail bounds; no uncaught
    throw; never log secrets/tokens/keys/paths/bodies/raw payloads/stack traces.

## 7. Integration rules

- Integration only through declared ports; no sibling internals. `service-api`
  owns external HTTP/MCP routes/tools (`D-24`); publication exposes no route.
- **Public read protocol:** `service-api` calls
  `PublicationPort.checkPublicAvailability({ ctx, wikiId })` before and after
  `CatalogPort.queryCatalogPublic`, compares `publicationRevision`, discards on
  refusal/mismatch. Authority-free cross-instance gate uses
  `checkPublicPublicationGate({ ctx, wikiId, path })` for `searchability`,
  `reference`, `citation`, `vector_egress`; interlink/`CrossInstanceTransportPort`
  consumes it without target authority; citation is never substituted for
  vector egress. Catalog public read transaction also enforces its durable
  tombstone/closure seam.
- **Catalog:** only publication calls `projectPublicCatalog(decision:
  'published')` and orchestrates `deleteWikiCatalog`; only published public-level
  rows are projected; catalog refusals propagate unchanged; no count floor.
- **Gnosis-sync:** publication reuses `FeedCursor`, validates local
  bindings/floor before ingestion, propagates `cursor_invalid`/`resync_required`;
  outbox stream real-time; resync baseline reset explicit.
- **Identity/key custody:** authority and encryption level from
  `ResolvedAuthority`/`KeyCustodyPort` metadata; lift to `public` is
  identity-owned; publication never lifts encryption or destroys keys; deletion
  finalize calls `finalizeTenantDeletion` only after retention window.
- **Backup:** `pruneSnapshots(mode:'deleted_wiki_generations')` only at/after
  retention window via finalize/sweep; backup generation purge completion follows
  window; quarantine directive coordination with catalog via service-api;
  publication persists its own restore public-gate closures.
- **Interlink:** references only between published public-level wikis; interlink
  revalidates `checkPublicationGate(path:'reference')` or public
  `checkPublicPublicationGate` and consults durable tombstone
  (`getPublicationTombstone`); publication never calls interlink;
  `recordTombstonePropagation` records propagated or lazy-audit state after
  bounded revalidation composed by service-api.
- **Deployment-licence:** consumes `PublicationDeletionGate` and
  `derivePublicationDeletionGate` from publication (single source).
- **Restore:** backup commits restore record + durable quarantine directive
  before activation; service-api obtains `RestoreAuthorization` via
  `IdentityPort.authorizeSystemRestore` and calls
  `closePublicGatesForRestore({ctx, restoreAuthorization, restoreId,
  affectedWikiIds})` before restored data becomes visible, then applies catalog
  quarantine; release only after reconcile. Publication validates the
  identity-owned restore authorization fields/scope/expiry and exact affected
  wiki coverage; no local per-wiki authority is trusted.
- **Discovery:** `DiscoveryPort` is sole Solomon path; advertise published
  public-level only; withdrawal on deletion; private-never-published zero calls.

## 8. Canonical refusal, limit, fault and vector references

- **Refusal names:** `PublicationOwnedRefusalName` is exactly the
  publication-owned subset of `strata/canonical/refusals.json` including
  `encryption_lift_required`, `resync_required`, `cursor_invalid`; dependency
  refusals propagated unchanged. HTTP mapping owned by `service-api`.
- **Limits used (canonical):** `api_page_size_default`/`api_page_size_max`,
  `json_request_body_bytes_max`, `log_detail_bytes_max`,
  `request_timeout_seconds`, `correlation_id_bytes_max`,
  `rate_limit_requests_per_minute`, `retention_window_days` (30),
  `publication_confirm_delay_seconds` (86400), `change_event_max_delay_seconds`
  (0), `notification_batch_delay_seconds` (300),
  `publication_event_log_rows_max` (10000),
  `publication_event_log_bytes_max` (67108864). All single-sourced in
  `strata/canonical/limits.json`; deployment may configure documented values.
  `catalog_count_floor` is `not_applicable` (no count floor, `D-23`).
- **Fault points:** `fault.publication.event_emit`,
  `fault.publication.delete_sweep`, `fault.discovery.advertise`; upstream faults
  propagated (`fault.gnosis.changes`, `fault.catalog.*`,
  `fault.backup.repository_write`, identity faults).
- **Vectors owned/co-owned:** `AV-03`, `AV-04`, `AV-06`, `AV-07`, `AV-08`,
  `AV-09`, `AV-18`; cross-controls `AV-01`, `AV-10`, `AV-17`.
- **Accepted exceptions narrow:** `EX-03` (`publication_irreversible` and
  deletion sweep), `EX-04` (live-link and published-feed observation; real-time
  event timing accepted/disclosed, D-19), `EX-05` (embedding comparison absent),
  `EX-06` only if restore/import boundary referenced (quarantine uses D-08/D-27).

## 9. Dependencies, consumers and rulings applied

- **Dependencies:** `identity-tenancy`, `catalog`, `gnosis-sync`, `backup`.
- **Consumers:** `interlink` (`PublicationPort`, public gate/tombstone),
  `service-api` (`PublicationPort`, `DiscoveryPort`, deletion gate helper).
- **Rulings applied:** D-17 (30-day retention/hard-delete/rotation), D-18
  (two-step confirm + 24h cancel delay), D-19 (real-time outbox + batched
  notifications), D-23 (no external private indexing/count floor), D-24
  (service-api-owned external surface), D-25 (client-encrypted backup-only,
  `encryption_lift_required`), D-26 (authority-free public gate +
  `CrossInstanceTransportPort`/tombstone seam), D-27 (restore gate closure for
  all affected wikis under system/operator authority), D-29 (durable tombstone +
  bounded propagation/completion), D-30 (bounded event log + resync/rebuild).
  D-20 embedding comparison remains absent (`EX-05`).

<!-- BEGIN GENERATED canonical-reference -->
_Generated by `strata/tools/docs-generate.mjs` from `strata/canonical/*.json`. Do not hand-edit._

- **Product:** Zodiac — AGPL-3.0-only; managed service with self-instantiated parity.
- **Phases:** P1 (in-design) — Backup + remote search + cross-wiki interlinking for Gnosis-backed wikis; P3 (deferred).
- **Phases / components (8):** `identity-tenancy` (IDT, wave 0); `gnosis-sync` (SYN, wave 1); `backup` (BKP, wave 2); `catalog` (CAT, wave 2); `publication` (PUB, wave 4); `interlink` (ILK, wave 5); `deployment-licence` (DEP, wave 5); `service-api` (API, wave 6).
- **Pending decisions:** none.
- **Canonical censuses:** 30 refusals; 28 limits (pending keys: none).
- **Global attack vectors:** AV-01–AV-18 (18); **batteries:** ATK-E2E-01–ATK-E2E-10 (10).
- **Retired tokens:** 2 (names are not reproduced here; enforced by `docs-lint.mjs`).
<!-- END GENERATED canonical-reference -->
