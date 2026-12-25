# L2 — `interlink` interface contract

**Component:** `interlink` (prefix `ILK`, wave 5)
**Provides:** `InterlinkPort`, `CrossInstanceTransportPort`
**Consumes:** `IdentityPort`, `PublicationPort`, `CatalogPort`
**Authority:** Canonical facts live in `strata/canonical/contracts.json`,
`refusals.json`, `limits.json`, `registry.json` and `decisions.json`; binding
rulings live in `strata/L1/decisions.md` (D-17–D-30 accepted 2026-12-23). This
document defines the boundary surface within those facts and does not restate
the censuses.

## 1. Boundary and goals

`interlink` owns cross-wiki references between published wikis, their two
reference kinds (live link and copy), pull-based update delivery, capability-link
grant bindings, publication/deletion gate and durable-tombstone revalidation,
cross-instance published-wiki transport and leak disclosure fields:

- **Published public wikis only.** A reference exists only between published
  wikis (`D-03`, `D-04`). Both ends are revalidated through `PublicationPort`
  gates and the publication-owned durable deletion tombstone
  (`PublicationPort.checkPublicAvailability`) on every resolve, list, pull and
  revalidation. Private, deleting, deleted and tombstoned wikis are never
  referenced or cited.
- **Client-encrypted wikis are backup-only (`D-25`).** For
  `client_no_escrow`/`client_escrow_wrapped`, Zodiac does not index, publish,
  discover, cite, reference or egress vectors; the client owns vector indexing.
  Any source or target interlink operation against a client-encrypted wiki
  refuses canonical `encryption_lift_required` with no record/content/vector/
  cursor mutation. Lifting encryption is an identity-owned explicit operation
  with hazard confirmation; after lifting, normal `public` rules apply.
- **Two reference kinds.**
  - **Live link** — a pull-based reference that emits change events on either
    end's update (`D-03`, `D-13`). Publication change events are a real-time
    database outbox stream (`change_event_max_delay_seconds = 0`); notifications
    are batched (`notification_batch_delay_seconds = 300` default, configurable)
    (`D-19`). Live links and observed published-wiki feeds disclose existence and
    liveness (`EX-04`).
  - **Copy** — a local-to-remote materialised snapshot of a target published
    wiki's public catalog page(s), continued only through bounded per-page
    calls using an opaque catalog cursor. A copy has no liveness channel, never
    subscribes to change events, never triggers on source updates, never reads
    or stores vectors, and does not cite `EX-04`.
- **Direction.** Local → remote is supported as either a copy or a live pull
  (`D-03`). Remote → local is unsupported and refused `validation_error` with
  `field: 'direction'`; no state is mutated.
- **Cross-instance published-wiki transport (`D-26`).** `interlink` provides
  `CrossInstanceTransportPort`, an outbound transport/authority-fetch seam for
  published-wiki catalog and change access. It is published-only, outbound
  only (never requires or provides an inbound push channel into a NAT'd local
  instance), and uses publication's authority-free public gates for
  `searchability`, `reference`, `citation` and `vector_egress`; citation is
  never a substitute for `vector_egress`.
- **Identity-owned cross-tenant capability bindings (`D-26`).** Target-end and
  cross-tenant capability grant-row bindings are owned and resolved through the
  identity-owned cross-tenant capability grant-row binding lookup operations
  declared by `IdentityPort` (imported, never redefined); interlink keeps only
  source-owned local binding projections and never stores target-owned grant
  rows. Tokens are opaque, bounded, shown once, never logged or stored; no
  stateless JWT is accepted (`D-11`).
- **Publication is the single gate; durable tombstone on every access
  (`D-29`).** Interlink owns no publication flag. On every resolve, list, pull,
  resync and revalidation it consults publication's gate and durable
  deletion tombstone; closed/tombstoned ends tombstone or drop the reference with
  no content or cursor. `revalidateReferences` exposes bounded per-tenant
  tombstone propagation; service-api composes cleanup. Publication owns
  truthful `tombstonePropagation`/`completionBlockedBy` sweep fields; interlink
  makes no cross-tenant mutation assumption and never claims global sweep
  completion.
- **Retention/purge (`D-17`).** Tombstones and references are retained for
  `retention_window_days` (default 30, configurable) after closure, then
  hard-purged; no purge before the window and audit visibility stays truthful
  while retained.
- **Event-log bounds (`D-30`).** Publication event-log rows/bytes are bounded
  by `publication_event_log_rows_max = 10000` and
  `publication_event_log_bytes_max = 67108864`. A pruned bound cursor yields
  `resync_required`; malformed/foreign/unbound cursors yield `cursor_invalid`;
  interlink propagates these unchanged, never advances a cursor, and
  `resyncLiveLink` resets baseline/cursors for rebuild.
- **No sibling internals.** Interlink consumes only the declared `IdentityPort`,
  `PublicationPort` and `CatalogPort` interfaces and never reads or mutates
  sibling internals.
- **Bounded work.** Inputs are closed-shape; pagination uses canonical limits;
  dependency/transport calls respect `request_timeout_seconds`; correlation ids,
  log detail, rate limits and delivery retries use canonical bounds; no
  unbounded queue, recursion or wildcard request exists (`AV-10`).
- **External surface (`D-24`).** External HTTP routes and non-security MCP tools
  are enumerated by `service-api` with the D4 security carve-out; `interlink`
  exposes internal ports only and defines no external route.

Out of scope: publication flag/transitions/feed/fact-sheet generation
(`publication`); catalog tiers/queries/projection (`catalog`); ACL/role matrix,
grant-row storage and encryption lifting (`identity-tenancy`); content
compilation; backup; external route envelopes (`service-api`); crawl/mine or
embedding-comparison features (`EX-05`, `EX-07`).

## 2. Use cases

| Use case | Flow | Boundary |
| --- | --- | --- |
| UC-1 Create a live link | `createLiveLink` with source authority, publication authority-free `reference` gate on target, local→remote direction, encryption check | `D-03`, `D-13`; `not_published`/`encryption_lift_required`; `EX-04` disclosure; `D-19` real-time outbox/batched notifications |
| UC-2 Create/continue a local→remote copy | `createCopy` fetches a bounded non-embedding public catalog page via local catalog or `CrossInstanceTransportPort`; `continueCopy` uses stored opaque catalog cursor | `D-03`; `D-04`; no `EX-04`; no embeddings; `D-26` transport |
| UC-3 Resolve a reference | `resolveReference` with source authority revalidates source gate, target public gate and durable tombstone; returns active record/copy/live metadata + disclosure | Gate/tombstone closure tombstones/drops and refuses `not_published` |
| UC-4 Resolve by capability link | `resolveCapabilityLink` verifies token through `IdentityPort`; target/cross-tenant binding resolved via identity-owned lookup; revalidates gates/tombstone | `D-11`, `D-26`; server-side row; no JWT |
| UC-5 Pull live updates | `pullLiveUpdate` pulls one end (local `PublicationPort.pullPublishedChanges` or `CrossInstanceTransportPort.fetchPublishedChanges`), delivers events idempotently, ok-partial on fault, cursor only to last acknowledged, retry bound `interlink_delivery_retry_max` | `D-13`, `D-19`, `D-30`; pull-only; refusals propagated |
| UC-6 Resync a live link | `resyncLiveLink` revalidates gates/tombstone, resets per-end cursors/delivery state, requests publication feed baseline reset where local and resets transport baseline for remote | `D-13`, `D-30`; caller rebuilds from fresh feed; no stale head |
| UC-7 Revoke a live link | `revokeLiveLink` marks reference `revoked`, clears cursors/delivery, revokes bound source-owned capability rows | Links stop resolving/pulling |
| UC-8 Revalidate/delete and propagate tombstones | `revalidateReferences` pages owned references, consumes durable tombstone/gate, tombstones closed refs, purges expired tombstones after `retention_window_days` (30 default) | `D-03`, `D-17`, `D-29`; no cross-tenant mutation; truthful fields owned by publication |
| UC-9 Issue capability link grant | `issueCapabilityLinkGrant` issues source-owned binding via `IdentityPort` or delegates target-end/cross-tenant binding row creation to identity-owned lookup/issue operations | `D-11`, `D-26`; `CapabilityGrantIssued.grant.grantId`/`.token`; no target rows in local store |
| UC-10 Revoke capability link grant | `revokeCapabilityLinkGrant` resolves binding via local store or identity-owned cross-tenant lookup and revokes server-side row | `D-11`, `D-26`; provable revocation |
| UC-11 List/audit references | `listReferences` / `listCapabilityLinkGrants` page records; references consult durable tombstone and drop/tombstone closed refs; malformed/foreign cursors `cursor_invalid` | Audit only; no tokens/totals; bounded revalidation |
| UC-12 Cross-instance access | `CrossInstanceTransportPort` fetches published catalog pages, change events, public gates and target authority outbound; published-only; no push into NAT'd local; fault `fault.interlink.transport` | `D-26`; authority-free public gates; never citation for `vector_egress` |
| UC-13 Malformed/invalid input refusal | Invalid input returns one canonical refusal, one structured redacted log, no mutation, no uncaught throw; oversize `payload_too_large`, over-rate `rate_limited`, bad cursor `cursor_invalid`, encrypted `encryption_lift_required` | Canonical refusals; `AV-10` |

## 3. Provided and consumed surfaces

**Provided ports** (canonical IDs from `contracts.json` `providerPorts`):

- `InterlinkPort` — create/resolve/revoke live links, create/continue/resolve
  copies, pull/resync updates, revalidate/tombstone propagation, issue/revoke/
  verify capability-link bindings, list/audit references, leak disclosure fields.
- `CrossInstanceTransportPort` — outbound, published-only transport and
  authority-fetch seam for cross-instance published-wiki catalog pages, change
  events, public gate checks and target authority resolution. No inbound push.

**Consumed ports** (declared dependency interfaces only; sibling types imported,
never redefined):

- `IdentityPort` (owner `identity-tenancy`) — `OperationContext`,
  `ResolvedAuthority`, `IdentityRefusalName`, `WikiAction`, `CapabilityScope`,
  `CapabilityBindingScope`, `CapabilityGrantRecord`, `CapabilityGrantIssued`,
  `CapabilityGrantResolved`, `CrossTenantCapabilityBindingRecord`,
  `CrossTenantCapabilityBindingIssued`, `CrossTenantCapabilityBindingResolved`,
  `EncryptionLevel`; operations `authorizeAction`, `issueCapabilityGrant`,
  `verifyCapabilityGrant`, `revokeCapabilityGrant` (source-owned), and
  `issueCrossTenantCapabilityBinding`,
  `verifyCrossTenantCapabilityBinding`,
  `revokeCrossTenantCapabilityBinding` (target-owned/cross-tenant, exact
  `targetTenantId`/`targetWikiId`/`targetReference`/`scope`/`bindingId`; imported,
  never redefined or shadowed by local target rows).
- `PublicationPort` (owner `publication`) — `PublicationRefusalName`,
  `PublicationGatePath`, `PublicPublicationGatePath`, `PublicationGateDecision`,
  `PublishedChangeEvent`, `PublishedChangeBatch`, `FeedBaseline`,
  `PublicAvailabilityDecision`, `PublicationTombstoneRecord`,
  `DeletionSweepStatus`, `TombstonePropagationState`; operations
  `checkPublicationGate`, `checkPublicPublicationGate` (authority-free for
  `searchability`/`reference`/`citation`/`vector_egress`, never discoverability/
  citability, citation never for `vector_egress`), `checkPublicAvailability`,
  `getPublicationTombstone`, `pullPublishedChanges`, `resyncPublishedFeed`, and
  `recordTombstonePropagation`/`getDeletionSweepStatus` where authority allows
  truthful sweep-field reads/recording. Interlink never mutates publication
  state and owns no publication flag.
- `CatalogPort` (owner `catalog`) — `CatalogRefusalName`, `CatalogQuerySpec`,
  `CatalogQueryResult`, `CatalogItemView`, `CatalogItemKind`, `CatalogCursor`;
  local `queryCatalogPublic` only with `includeVectors: false`. Interlink never
  reads private rows, never queries vectors, never projects catalog rows.

**Not consumed:** `KeyCustodyPort`, `GnosisExportPort`, `BackupRepositoryPort`,
`DiscoveryPort`, `ServiceSurfacePort`, publication-owned writes, or any sibling
internal module.

## 4. Owned paths and planned modules

Design-phase owned directory: `strata/L2/interlink/` and its `L3/`.
Planned implementation module layout (design only; no code authored here):

```text
interlink/
  ports/interlink-port.ts            public InterlinkPort contract and types
  ports/cross-instance-transport-port.ts  CrossInstanceTransportPort contract
  authority/access-gate.ts           IdentityPort authorization/binding adapter
  publication/publication-gate.ts    gate + authority-free public path gate adapter
  publication/durable-tombstone.ts   checkPublicAvailability durable tombstone adapter
  publication/sweep-status-adapter.ts truthful publication sweep field reader
  catalog/copy-snapshot.ts           local CatalogPort public query adapter; no vectors
  transport/cross-instance-transport.ts  outbound published-wiki transport adapter
  references/reference-store.ts      tenant-scoped reference/copy/tombstone store
  references/live-link-service.ts    create/resolve/revoke/resync live link
  references/copy-service.ts         create/continue/resolve copy; no liveness
  references/revalidate-service.ts   bounded revalidation + tombstone propagation/purge
  links/cursor-state.ts              per-end cursor state; monotonic, pull-only
  links/live-update-pull.ts          pull orchestration + TOCTOU guard
  links/delivery-retry.ts            idempotent partial delivery, retry bound
  links/notification-policy.ts       real-time outbox (0s) + batched notifications (300s)
  links/event-log-bounds.ts          event-log row/byte bounds and resync handling
  capabilities/binding-service.ts    source-owned grant binding issue/revoke
  capabilities/verify-service.ts     token verification via IdentityPort only
  capabilities/cross-tenant-binding-adapter.ts  identity-owned binding lookup delegate
  audit/list-service.ts              paginated audit; durable-tombstone aware
  deletion/tombstone-gate.ts          tombstone transitions and revalidation
  deletion/retention-policy.ts       retention_window_days 30 default/purge timing
  eligibility/encryption-gate.ts     D-25 encryption_lift_required enforcement
  errors/refusal-mapping.ts          canonical refusal mapping; inert refusals
  logging/redacted-events.ts         canonical log schema + never-log filter
  storage/tenant-store.ts            tenant-scoped transactional store
  bounds/limits-adapter.ts           canonical limit reads; no invented limits
```

No sibling may read these internal modules; integration crosses only
`InterlinkPort` and `CrossInstanceTransportPort`.

## 5. Public types and port operations

All operations return `Outcome<T>` (`Promise<Outcome<T>>` on port surfaces). A
refusal carries exactly one canonical refusal name. HTTP status mapping is owned
by `strata/canonical/refusals.json` and applied by `service-api`.

```ts
import type {
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  WikiAction,
  CapabilityScope,
  CapabilityBindingScope,
  CapabilityGrantRecord,
  CapabilityGrantIssued,
  CapabilityGrantResolved,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingResolved,
} from '../identity-tenancy/interface';
import type {
  PublicationPort,
  PublicationRefusalName,
  PublicationGatePath,
  PublicPublicationGatePath,
  PublicationGateDecision,
  PublishedChangeEvent,
  PublishedChangeBatch,
  FeedBaseline,
  PublicAvailabilityDecision,
  PublicationTombstoneRecord,
  DeletionSweepStatus,
} from '../publication/interface';
import type {
  CatalogPort,
  CatalogRefusalName,
  CatalogQuerySpec,
  CatalogQueryResult,
  CatalogItemView,
  CatalogItemKind,
  CatalogCursor,
} from '../catalog/interface';

// Canonical refusals owned by interlink (strata/canonical/refusals.json).
export type InterlinkOwnedRefusalName =
  | 'validation_error'
  | 'forbidden'
  | 'wiki_not_found'
  | 'not_published'
  | 'encryption_lift_required'
  | 'capability_invalid'
  | 'capability_revoked'
  | 'resync_required'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'payload_too_large'
  | 'rate_limited'
  | 'internal_error';

export type InterlinkRefusalName =
  | InterlinkOwnedRefusalName
  | IdentityRefusalName
  | PublicationRefusalName
  | CatalogRefusalName;

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: InterlinkRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };

// Cursor derived from publication's result; never redefined.
export type PublishedCursor = NonNullable<PublishedChangeBatch['nextCursor']>;
export type InterlinkCursor = string & { readonly __brand: 'InterlinkCursor' };

export type ReferenceKind = 'live_link' | 'copy';
export type ReferenceState = 'active' | 'revoked' | 'tombstoned';
export type ReferenceDirection = 'local_to_remote';
export type ReferenceDirectionInput = 'local_to_remote' | 'remote_to_local';
export type LiveLinkEnd = 'source' | 'target';
```

### 5.1 Leak disclosure and reference records

```ts
export interface LiveLinkLeakDisclosure {
  readonly kind: 'live_link';
  readonly existenceLeak: 'disclosed';
  readonly livenessLeak: 'disclosed';
  readonly eventDelivery: 'real_time_outbox';
  readonly changeEventMaxDelaySeconds: 0;
  readonly notificationDelivery: 'batched';
  readonly notificationBatchDelaySeconds: number; // default 300, configurable
  readonly exceptionRef: 'EX-04';
}

export interface CopyLeakDisclosure {
  readonly kind: 'copy';
  readonly existenceLeak: 'none_beyond_publication';
  readonly livenessLeak: 'none';
  readonly livenessChannel: 'none';
  readonly eventDelivery: 'none';
  readonly notificationDelivery: 'not_applicable';
  // Deliberately no EX-04 reference: copy surfaces have no liveness channel.
}

export type ReferenceLeakDisclosure =
  | LiveLinkLeakDisclosure
  | CopyLeakDisclosure;

export type DeliveryState = 'idle' | 'pending' | 'retrying' | 'failed';

export interface DeliveryRetryState {
  readonly state: DeliveryState;
  readonly attempts: number;
  readonly lastAttemptAt?: string;
  readonly nextAttemptAt?: string;
  readonly lastRefusal?: InterlinkRefusalName;
}

export interface LiveLinkEndState {
  readonly end: LiveLinkEnd;
  readonly cursor: PublishedCursor | null;
  readonly lastDeliveredSequence: number;
  readonly delivery: DeliveryRetryState;
}

export interface LiveLinkState {
  readonly subscriptionId: string;
  readonly changeTriggers: 'either_end';
  readonly source: LiveLinkEndState;
  readonly target: LiveLinkEndState;
}

export interface CopyQuerySpec {
  readonly text?: string;
  readonly kinds?: readonly CatalogItemKind[];
  readonly itemId?: string;
}

export interface CopySnapshot {
  readonly copiedWikiId: string;
  readonly query: CopyQuerySpec;
  readonly items: readonly CatalogItemView[]; // public only; no embeddings
  readonly capturedAt: string;
  readonly hasMore: boolean;
  readonly nextSourceCursor: CatalogCursor | null;
  readonly complete: boolean;
  readonly livenessChannel: 'none';
  readonly notificationDelivery: 'not_applicable';
}

export interface TombstoneRecord {
  readonly reason: 'publication_gate_closed';
  readonly at: string;
  readonly end?: LiveLinkEnd;
  readonly retentionWindowDays: number; // default 30 (retention_window_days)
  readonly purgeAfter: string; // at + retentionWindowDays
}

export interface ReferenceRecord {
  readonly referenceId: string;
  readonly tenantId: string;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly kind: ReferenceKind;
  readonly direction: ReferenceDirection;
  readonly state: ReferenceState;
  readonly createdByAccountId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly leakDisclosure: ReferenceLeakDisclosure;
  readonly liveLink?: LiveLinkState;
  readonly copy?: CopySnapshot;
  readonly tombstone?: TombstoneRecord;
}
```

### 5.2 Capability-link binding and cross-tenant access types

```ts
export type CapabilityLinkState = 'active' | 'revoked';

export interface CapabilityLinkBinding {
  readonly ownership: 'source_owned';
  readonly bindingId: string;
  readonly referenceId: string;
  readonly sharedWikiId: string; // source wiki
  readonly grantId: string; // CapabilityGrantIssued.grant.grantId
  readonly scope: CapabilityScope;
  readonly state: CapabilityLinkState;
  readonly issuedByAccountId: string;
  readonly issuedAt: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
  readonly revokedByAccountId?: string;
}

export interface CrossTenantCapabilityLinkProjection {
  readonly ownership: 'cross_tenant';
  readonly bindingId: string; // identity-owned bindingId
  readonly referenceId: string;
  readonly sharedWikiId: string; // target wiki
  readonly targetTenantId: string;
  readonly targetReference: string; // exact literal referenceId; no wildcard
  readonly scope: CapabilityBindingScope; // interlink.reference | interlink.live_pull
  readonly state: CapabilityLinkState;
  readonly issuedAt: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
}

export type CapabilityLinkBindingView =
  | CapabilityLinkBinding
  | CrossTenantCapabilityLinkProjection;

export type CapabilityLinkIssued =
  | {
      readonly ownership: 'source_owned';
      readonly binding: CapabilityLinkBinding;
      readonly token: string; // shown once; never logged/stored
    }
  | {
      readonly ownership: 'cross_tenant';
      readonly binding: CrossTenantCapabilityBindingRecord; // identity-owned row
      readonly projection: CrossTenantCapabilityLinkProjection;
      readonly token: string; // shown once; never logged/stored
    };

export type ResolvedCapabilityLink =
  | {
      readonly ownership: 'source_owned';
      readonly reference: ReferenceRecord;
      readonly grantId: string;
      readonly sharedWikiId: string;
      readonly scope: CapabilityScope;
      readonly role: CapabilityGrantResolved['role'];
      readonly expiresAt?: string;
      readonly leakDisclosure: ReferenceLeakDisclosure;
    }
  | {
      readonly ownership: 'cross_tenant';
      readonly reference: ReferenceRecord;
      readonly binding: CrossTenantCapabilityBindingRecord;
      readonly sharedWikiId: string;
      readonly scope: CapabilityBindingScope;
      readonly expiresAt?: string;
      readonly leakDisclosure: ReferenceLeakDisclosure;
    };

export type TargetEndAccess =
  | { readonly mode: 'authority'; readonly authority: ResolvedAuthority }
  | { readonly mode: 'capability'; readonly capabilityToken: string };
```

### 5.3 Update, revalidation, audit and cross-instance transport types

```ts
export interface LiveUpdateDelivery {
  readonly deliveryId: string;
  readonly referenceId: string;
  readonly end: LiveLinkEnd;
  readonly wikiId: string;
  readonly event: PublishedChangeEvent;
  readonly deliveredAt: string;
}

export interface PullLiveUpdateResult {
  readonly referenceId: string;
  readonly end: LiveLinkEnd;
  readonly deliveries: readonly LiveUpdateDelivery[];
  readonly nextCursor: PublishedCursor | null;
  readonly hasMore: boolean;
  readonly delivery: DeliveryRetryState;
  readonly liveLink: LiveLinkState;
}

export interface RevalidationItem {
  readonly referenceId: string;
  readonly state: ReferenceState | 'purged';
  readonly tombstone?: TombstoneRecord;
}

export interface RevalidateReferencesResult {
  readonly wikiId: string;
  readonly items: readonly RevalidationItem[];
  readonly nextCursor?: InterlinkCursor;
}

export interface ReferenceSummary {
  readonly referenceId: string;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly kind: ReferenceKind;
  readonly direction: ReferenceDirection;
  readonly state: ReferenceState;
  readonly leakDisclosure: ReferenceLeakDisclosure;
  readonly tombstone?: TombstoneRecord;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ListReferencesResult {
  readonly wikiId: string;
  readonly items: readonly ReferenceSummary[];
  readonly nextCursor?: InterlinkCursor;
}

export interface ListCapabilityLinkGrantsResult {
  readonly wikiId: string;
  readonly items: readonly CapabilityLinkBindingView[];
  readonly nextCursor?: InterlinkCursor;
}

export interface CrossInstanceCatalogPage {
  readonly targetWikiId: string;
  readonly items: readonly CatalogItemView[]; // public only; no embeddings
  readonly nextCursor: CatalogCursor | null;
  readonly hasMore: boolean;
}

export interface CrossInstanceChangePage {
  readonly targetWikiId: string;
  readonly events: readonly PublishedChangeEvent[];
  readonly nextCursor: PublishedCursor | null;
  readonly hasMore: boolean;
}

export interface RemoteAvailabilityDecision {
  readonly targetWikiId: string;
  readonly targetTenantId: string;
  readonly publiclyAvailable: boolean;
  readonly tombstoned: boolean;
  readonly publicationRevision: number;
  readonly tombstoneId?: string;
}

export interface CrossInstanceTransportPort {
  fetchPublishedCatalogPage(input: {
    ctx: OperationContext;
    targetWikiId: string; // opaque published-wiki locator; never a host path
    query: CopyQuerySpec;
    limit: number;
    cursor?: CatalogCursor;
  }): Promise<Outcome<CrossInstanceCatalogPage>>;

  fetchPublishedChanges(input: {
    ctx: OperationContext;
    targetWikiId: string;
    since?: PublishedCursor;
    limit: number;
    targetAccess?: TargetEndAccess;
    targetTenantId?: string;
    targetReference?: string; // required iff targetAccess.mode === 'capability'
    bindingScope?: CapabilityBindingScope;
  }): Promise<Outcome<CrossInstanceChangePage>>;

  checkPublicGate(input: {
    ctx: OperationContext;
    targetWikiId: string;
    // authority-free public publication gate paths only; discoverability and
    // citability are rejected by checkPublicPublicationGate and never accepted.
    path: PublicPublicationGatePath;
  }): Promise<Outcome<PublicationGateDecision>>;

  // D-29 remote-target durable availability/tombstone probe; published-only
  // and exact target tenant/wiki bound. Required by remote target access.
  getRemoteAvailability(input: {
    ctx: OperationContext;
    targetTenantId: string;
    targetWikiId: string;
  }): Promise<Outcome<RemoteAvailabilityDecision>>;

  // D-26 target authority requires exact target tenant/wiki/reference/scope
  // and an opaque identity-verified capability token; never logs the token.
  fetchTargetAuthority(input: {
    ctx: OperationContext;
    targetWikiId: string;
    targetTenantId: string;
    targetReference: string;
    capabilityToken: string; // opaque; never logged
    bindingScope: CapabilityBindingScope;
  }): Promise<Outcome<ResolvedAuthority>>;
}
```

### 5.4 Input types and `InterlinkPort`

```ts
export interface CreateLiveLinkInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly direction: ReferenceDirectionInput;
  readonly targetAccess?: TargetEndAccess; // optional; capability resolved via identity lookup
}

export interface CreateCopyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly direction: ReferenceDirectionInput;
  readonly query: CopyQuerySpec; // closed non-embedding public catalog query
  readonly limit?: number; // [1, api_page_size_max]; default api_page_size_default
  readonly targetAccess?: TargetEndAccess;
}

export interface ContinueCopyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly limit?: number;
  readonly targetAccess?: TargetEndAccess;
}

export interface ResolveReferenceInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly targetAccess?: TargetEndAccess;
}

export interface ResolveCapabilityLinkInput {
  readonly ctx: OperationContext;
  readonly sharedWikiId: string; // source or target; target uses identity cross-tenant verify
  readonly referenceId: string;
  readonly capabilityToken: string; // bounded by capability_token_bytes_max
  readonly targetTenantId?: string; // required for cross-tenant target binding verify
  readonly bindingScope?: CapabilityBindingScope; // interlink.reference | interlink.live_pull
}

export interface PullLiveUpdateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly end: LiveLinkEnd;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
  readonly limit?: number;
}

export interface ResyncLiveLinkInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
}

export interface RevokeLiveLinkInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
}

export interface RevalidateReferencesInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly limit?: number;
  readonly cursor?: InterlinkCursor;
}

export interface IssueCapabilityLinkGrantInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string; // source wiki; target fields identify cross-tenant target
  readonly referenceId: string;
  readonly expiresAt?: string;
  // Cross-tenant target-owned binding exact fields (D-26); required when
  // issuing a target-owned binding through IdentityPort.
  readonly targetTenantId?: string;
  readonly targetWikiId?: string;
  readonly targetReference?: string; // exact literal referenceId; no wildcard
  readonly bindingScope?: CapabilityBindingScope;
}

export interface RevokeCapabilityLinkGrantInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string; // source wiki
  readonly bindingId: string;
}

export interface ListReferencesInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly kind?: ReferenceKind;
  readonly state?: ReferenceState;
  readonly limit?: number;
  readonly cursor?: InterlinkCursor;
}

export interface ListCapabilityLinkGrantsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly referenceId?: string;
  readonly limit?: number;
  readonly cursor?: InterlinkCursor;
}

export interface InterlinkPort {
  createLiveLink(input: CreateLiveLinkInput): Promise<Outcome<ReferenceRecord>>;
  createCopy(input: CreateCopyInput): Promise<Outcome<ReferenceRecord>>;
  continueCopy(input: ContinueCopyInput): Promise<Outcome<ReferenceRecord>>;
  resolveReference(input: ResolveReferenceInput): Promise<Outcome<ReferenceRecord>>;
  resolveCapabilityLink(
    input: ResolveCapabilityLinkInput,
  ): Promise<Outcome<ResolvedCapabilityLink>>;
  pullLiveUpdate(
    input: PullLiveUpdateInput,
  ): Promise<Outcome<PullLiveUpdateResult>>;
  resyncLiveLink(input: ResyncLiveLinkInput): Promise<Outcome<ReferenceRecord>>;
  revokeLiveLink(input: RevokeLiveLinkInput): Promise<Outcome<ReferenceRecord>>;
  revalidateReferences(
    input: RevalidateReferencesInput,
  ): Promise<Outcome<RevalidateReferencesResult>>;
  issueCapabilityLinkGrant(
    input: IssueCapabilityLinkGrantInput,
  ): Promise<Outcome<CapabilityLinkIssued>>;
  revokeCapabilityLinkGrant(
    input: RevokeCapabilityLinkGrantInput,
  ): Promise<Outcome<CapabilityLinkBindingView>>;
  listReferences(input: ListReferencesInput): Promise<Outcome<ListReferencesResult>>;
  listCapabilityLinkGrants(
    input: ListCapabilityLinkGrantsInput,
  ): Promise<Outcome<ListCapabilityLinkGrantsResult>>;
}
```

### 5.5 Operation notes

- **Common validation and encryption gate.** Every operation validates closed
  shape, direction/self-reference, bounds and `correlationId` length, then binds
  tenant/wiki authority and authorizes with `IdentityPort.authorizeAction`. A
  source authority whose `encryptionLevel` is not `public` refuses
  `encryption_lift_required` with no record/content/vector/cursor mutation
  (`D-25`). A target publication gate returning `encryption_lift_required`
  propagates unchanged; client-encrypted wikis are backup-only and client-owned
  for vector indexing. Interlink never stores/computes vectors.
- **Publication gate and authority-free public gates (`D-26`).** Source/
  matching-authority gates use `PublicationPort.checkPublicationGate(path:
  'reference')`, returning `PublicationGateDecision`. Target gates use
  `PublicationPort.checkPublicPublicationGate({ctx, wikiId, path})` with
  `PublicPublicationGatePath` (`searchability`/`reference`/`citation`/
  `vector_egress`) or `CrossInstanceTransportPort.checkPublicGate` for
  cross-instance targets, returning `PublicationGateDecision`.
  `encryption_lift_required`, `not_published` and `upstream_unavailable`
  propagate unchanged. Discoverability/citability paths are never passed to the
  authority-free gate; citation is never used for `vector_egress`.
- **Durable tombstone on every resolve/list/pull (`D-29`).** Every
  `resolveReference`, `resolveCapabilityLink`, `listReferences`,
  `pullLiveUpdate`, `resyncLiveLink`, `revalidateReferences` and copy
  continuation consults `PublicationPort.checkPublicAvailability` and
  `getPublicationTombstone` (`PublicationTombstoneRecord`) for the reference
  end(s) before and (for pull/delivery) after batch retrieval. A closed/
  tombstoned/unknown end yields `not_published`, tombstones or drops the
  reference from authoritative access, and returns no content/delivery/cursor.
  No cross-tenant record is mutated; publication owns truthful
  `tombstonePropagation`/`completionBlockedBy` (updatable via
  `recordTombstonePropagation` by the owning deletion authority); interlink's
  revalidation reports only its tenant's bounded tombstone propagation/purge
  results.
- **`createLiveLink`.** Refuses `remote_to_local` (`validation_error
  field=direction`) and self-reference (`validation_error field=targetWikiId`)
  before dependencies. Requires source `wiki.write`, source `public` level,
  source `reference` gate, target public `reference` gate via authority-free
  publication gate/transport, and target `public`/published state. Stores active
  `live_link` with null cursors and `LiveLinkLeakDisclosure`:
  real-time outbox `changeEventMaxDelaySeconds: 0`, batched notifications
  `notificationBatchDelaySeconds: 300` (default configurable), `EX-04` ref.
- **`createCopy` / `continueCopy`.** Same gates/encryption check. `query` is a
  closed `CopyQuerySpec` (`text`, `kinds`, `itemId`); `embedding` refused
  `validation_error field=query.embedding`. Fetches one bounded public catalog
  page via local `CatalogPort.queryCatalogPublic` or
  `CrossInstanceTransportPort.fetchPublishedCatalogPage` for remote targets,
  always `includeVectors: false`; stores snapshot with `nextSourceCursor`,
  `hasMore`, `complete`, `livenessChannel:'none'`, `notificationDelivery:
  'not_applicable'`, no `EX-04`. `continueCopy` requires active copy with
  `hasMore === true` and non-null `nextSourceCursor` (else `validation_error
  field=state`), appends one bounded page atomically; catalog/transport
  `cursor_invalid`/`upstream_unavailable` propagate unchanged with no mutation.
- **`resolveReference`.** Source authority `wiki.read` + source scope (else
  `wiki_not_found`); revoked → `forbidden`; tombstoned → `not_published`. Active
  revalidates source gate, target public gate, and durable tombstone. Gate/
  tombstone closure tombstones (`reason:'publication_gate_closed'`) and refuses
  `not_published`; `encryption_lift_required`/`upstream_unavailable` propagate
  with no tombstone. Copy returns snapshot; live link returns metadata +
  disclosure only.
- **`resolveCapabilityLink`.** Validates token shape/length
  (`capability_token_bytes_max` → `capability_invalid`). For source-owned
  bindings verifies through `IdentityPort.verifyCapabilityGrant`. For
  target-owned/cross-tenant bindings (`sharedWikiId === reference.targetWikiId`)
  calls `IdentityPort.verifyCrossTenantCapabilityBinding` with exact
  `targetTenantId`, `targetWikiId`, `targetReference === referenceId`, and
  `scope: bindingScope` (`interlink.reference` | `interlink.live_pull`), using
  imported `CrossTenantCapabilityBindingResolved`; never stores/resolves target
  rows locally. Identity refusals propagate; missing/foreign binding →
  `forbidden`; revoked binding/row → `capability_revoked`. Revalidates
  gates/tombstone; closure tombstones/`not_published`.
- **`pullLiveUpdate`.** Validates `end`, `limit`, optional `targetAccess` shape;
  source authority `wiki.read`; requires live_link (copy → `validation_error
  field=kind`, revoked → `forbidden`, tombstoned → `not_published`). For source
  end uses `PublicationPort.pullPublishedChanges`; for target/cross-instance end
  uses `CrossInstanceTransportPort.fetchPublishedChanges`; capability
  `TargetEndAccess.mode:'capability'` is resolved via the identity-owned
  cross-tenant binding lookup (never local target rows) and authority mode is
  revalidated pre/post. Gates and durable tombstone are checked before and after
  batch retrieval; `not_published` tombstones; `encryption_lift_required`/
  `resync_required`/`cursor_invalid`/`upstream_unavailable` propagate unchanged
  with no cursor advance; `resync_required` on a pruned bound cursor requires
  resync/rebuild, `cursor_invalid` on malformed/foreign/unbound cursor never
  restarts silently. Event delivery is real-time outbox (`0s` max delay) for
  change events; notifications are batched (`300s` default, configurable) and
  never override the real-time stream (`D-19`). Event-log bounds are
  `publication_event_log_rows_max=10000` and
  `publication_event_log_bytes_max=67108864` (`D-30`). Delivered events carry
  deterministic `deliveryId`; partial-delivery fault returns ok partial with
  only acknowledged prefix, cursor only to last acknowledged event, retry state
  bounded by `interlink_delivery_retry_max=5`; failed state further pull refuses
  `internal_error` with no cursor advance until `resyncLiveLink`.
- **`resyncLiveLink`.** Active live_link, source `wiki.write`, gates/tombstone
  and target access validated; resets source/target cursors, last sequence and
  delivery state (including failed) without fabricating events; for local end
  requests publication feed baseline reset (`resyncPublishedFeed`) and for
  remote end resets transport baseline; caller then pulls from fresh position.
  Wrong kind/state/tombstoned rules: copy `validation_error field=kind`, revoked
  `validation_error field=state`, tombstoned/closed `not_published`.
- **`revalidateReferences`.** Requires source `wiki.write` and `wikiId ===
  authority.wikiId`; pages tenant-owned references with canonical limits; for
  each active reference consults source gate, durable tombstone, and target
  public gate/transport tombstone; closed/tombstoned → tombstone with
  `retentionWindowDays` default 30 (`retention_window_days`) and `purgeAfter`;
  tombstones whose `purgeAfter <= now` are hard-purged and reported
  `state:'purged'`; `encryption_lift_required`/`upstream_unavailable` propagate
  without mutation. Bounded single page; never mutates another tenant; truthful
  sweep fields (`tombstonePropagation`, `completionBlockedBy`) are publication-
  owned and read/reported only where authorized.
- **`issueCapabilityLinkGrant` / `revokeCapabilityLinkGrant`.** Source-wiki
  issuance (no target fields) uses `IdentityPort.issueCapabilityGrant` with
  scope `read`, stores source-owned `CapabilityLinkBinding` projection with
  `CapabilityGrantIssued.grant.grantId`, returns `ownership:'source_owned'` +
  `CapabilityGrantIssued.token` once. Target-wiki/cross-tenant issuance requires
  exact `targetTenantId`, `targetWikiId`, `targetReference` (literal
  referenceId), `bindingScope` (`interlink.reference` | `interlink.live_pull`)
  and source authority, calls `IdentityPort.issueCrossTenantCapabilityBinding`,
  and returns `ownership:'cross_tenant'` with imported
  `CrossTenantCapabilityBindingRecord` + local projection index (bindingId/
  referenceId/target fields/scope) + token once; identity owns grant row, no
  token/authority stored. Revoke looks up bindingId (source-owned projection or
  cross-tenant projection) and calls `IdentityPort.revokeCapabilityGrant`
  (source, grantId) or `IdentityPort.revokeCrossTenantCapabilityBinding`
  (cross-tenant, sourceWikiId/bindingId); unknown/foreign binding →
  `wiki_not_found`; already revoked idempotent; token never stored/logged.
- **`listReferences` / `listCapabilityLinkGrants`.** Require source `wiki.read`,
  bind `wikiId === authority.wikiId`, validate closed filters/canonical page
  limits; malformed/foreign local cursor → `cursor_invalid field=cursor`.
  `listReferences` consults the publication durable tombstone for active
  references, tombstones/drops closed ones, excludes purged records, and returns
  stored audit summaries with no tokens/totals/payloads. Listing is bounded and
  never mutates another tenant.

## 6. Invariants

1. **Published public wikis only.** No reference is created/resolved/pulled
   unless both ends are published, non-deleting, non-tombstoned, encryption
   lifted (`public`). Private/deleting/deleted/tombstoned/unknown ends never
   referenced or cited; uniform `not_published` for closed public gate;
   client-encrypted ends refuse `encryption_lift_required` (`D-25`).
2. **No remote → local.** Only `local_to_remote`; `remote_to_local` →
   `validation_error field=direction` with no mutation; no inbound push.
3. **Live link vs copy separation.** Live link has per-end pull cursors and
   real-time outbox event triggers (`change_event_max_delay_seconds=0`), batched
   notifications (`notification_batch_delay_seconds=300` default), `EX-04`
   disclosure. Copy is a public snapshot with `livenessChannel:'none'`, no
   subscription/change cursor/event trigger, no `EX-04`, closed non-embedding
   query (no `embedding`, no vectors). Pull on copy → `validation_error
   field=kind`.
4. **Pull only, monotonic cursors, D-30 bounds.** Updates served only by
   `pullLiveUpdate` (local publication feed or outbound
   `CrossInstanceTransportPort`); no inbound push/callback/queue. Cursors
   monotonic; advance only to acknowledged events. `resync_required`/`cursor_invalid`
   propagate unchanged with no cursor advance and never append across a gap;
   pruned bound cursor → `resync_required`, malformed/foreign/unbound →
   `cursor_invalid`; event log bounded by rows 10000/bytes 67108864.
5. **Durable tombstone on every access; invalid refusals inert.** Resolve, list,
   pull, resync and revalidation consult the publication durable tombstone and
   tombstone/drop closed references; gate/tombstone closure returns
   `not_published` with no content/cursor. Partial delivery returns ok partial
   with only acknowledged prefix, cursor only to last acknowledged, retry bound
   `interlink_delivery_retry_max=5`; failed state further pull refuses
   `internal_error` until resync. All invalid/malformed/oversized/over-rate/
   wrong-tenant/unauthorized/capability refusals are inert with one canonical
   refusal, one structured redacted log, no throw.
6. **Stateful capability links; identity-owned cross-tenant bindings.**
   Capability links bind server-side `IdentityPort` grant rows; tokens opaque,
   bounded by `capability_token_bytes_max`, shown once, never logged/stored;
   revocation provable on next verification; no stateless JWT. Source-owned
   bindings use `CapabilityLinkBinding` projections (`grantId`); target-owned/
   cross-tenant bindings use imported `CrossTenantCapabilityBinding*` types and
   exact `issueCrossTenantCapabilityBinding`/`verifyCrossTenantCapabilityBinding`/
   `revokeCrossTenantCapabilityBinding` operations with exact `targetTenantId`/
   `targetWikiId`/`targetReference`/`scope`/`bindingId`; interlink stores only a
   local projection index, never target grant rows/tokens; no cross-tenant
   lookup/mutation outside declared identity operations.
7. **Leak disclosure explicit.** Every live-link record/resolve/pull/list item
   carries `existenceLeak:'disclosed'`, `livenessLeak:'disclosed'`,
   `eventDelivery:'real_time_outbox'`, `changeEventMaxDelaySeconds:0`,
   `notificationDelivery:'batched'`, `notificationBatchDelaySeconds` default 300,
   `exceptionRef:'EX-04'`. Copies carry `livenessLeak:'none'`,
   `livenessChannel:'none'`, no `EX-04`. `EX-04` covers live-link consumption and
   published-wiki feed observation between published peers only; no aggregate
   totals.
8. **Tenant isolation and authority revalidation.** Records/queries scoped to
   tenant/wiki from `ResolvedAuthority` or verified capability; no caller
   locator/DSN; every authority-scoped operation revalidates via
   `IdentityPort.authorizeAction`; missing/invisible/mismatched is
   `wiki_not_found`.
9. **No sibling internals; no back-edge; no cross-tenant mutation.** Interlink
   calls only declared ports; never mutates publication/catalog state; no
   publication→interlink callback; `revalidateReferences` and service-api
   composition handle tenant-owned tombstones; publication owns truthful
   `tombstonePropagation`/`completionBlockedBy`; no cross-tenant transaction or
   mutation assumed.
10. **Copy public-only derived snapshots.** Reads only public catalog pages
    (`includeVectors:false`) locally or via outbound transport; never private
    rows/embeddings/vector egress; copy payloads public content only.
11. **Retention/purge D-17.** Tombstones carry `retentionWindowDays` default 30
    (configurable) and `purgeAfter`; retained and auditable for the window, then
    hard-purged; no earlier purge or false deletion claim.
12. **Cross-instance transport D-26.** `CrossInstanceTransportPort` is outbound,
    published-only, bounded by `request_timeout_seconds` and canonical page
    limits; no inbound push into NAT'd local; uses publication authority-free
    public gates for `searchability`/`reference`/`citation`/`vector_egress`;
    citation never substitutes for `vector_egress`; fault point
    `fault.interlink.transport` maps to `upstream_unavailable`.
13. **No secrets in logs/storage; bounded logging.** Never log/store tokens,
    cookies, capability material, keys/escrow, request bodies, raw catalog
    payloads, raw host paths/DSNs, upstream payloads or stack traces. Logs use
    canonical schema, redacted detail bounded by `log_detail_bytes_max=4096`,
    correlation ids `correlation_id_bytes_max=128`, deadlines
    `request_timeout_seconds=30`, rate limit
    `rate_limit_requests_per_minute=600`. Every refusal carries one canonical
    name, structured redacted log, no uncaught throw/stack trace.

## 7. Integration rules

- Siblings integrate only through `InterlinkPort` and
  `CrossInstanceTransportPort`; importing/reading interlink internals is a
  defect. `service-api` owns external HTTP/MCP route enumeration (D-24) and
  composes deletion cleanup/revalidation; security configuration has no MCP
  form (`mcp_not_available`).
- **`publication`** is single authority. Interlink consults
  `checkPublicationGate` for authority-bound ends and publication's
  authority-free public gates for target/cross-instance paths plus
  `checkPublicAvailability` durable tombstone on every resolve/list/pull.
  Citation gate is never a substitute for `reference`/`vector_egress`. Publication
  owns `tombstonePropagation`/`completionBlockedBy` and never calls interlink.
- **`identity-tenancy`** owns ACL/roles, capability grant rows/cross-tenant
  binding lookup, tokens and encryption lift (`D-25`). Interlink delegates all
  issuance/verification/revocation and target-owned binding lookup to declared
  `IdentityPort` operations; never stores tokens or target-owned binding rows.
- **`catalog`** remains independent of publication/interlink. Interlink reads
  only public catalog pages locally or through outbound transport, with closed
  non-embedding query and no private/vector access; catalog refusals propagate
  unchanged (`cursor_invalid` included).
- **`gnosis-sync` / `backup` / `deployment-licence`** are not consumed by
  interlink. No Gnosis wire call, export/import or backup interaction.
- **D-26 cross-instance**: outbound transport only; no push into NAT'd local;
  published-only; authority-free public gates; identity-owned cross-tenant
  binding lookup; target-end capability bindings owned by identity.
- **D-29**: durable deletion tombstone consulted every access; bounded
  revalidation/tombstone propagation; no cross-tenant mutation assumption;
  sweep completion truthful with publication fields.
- **D-17/D-19/D-30/D-25/D-24** applied as accepted; caller overrides of
  canonical limits/policy are refused.

## 8. Canonical refusal, limit, fault and vector references

- **Refusal names:** `InterlinkOwnedRefusalName` is exactly the interlink-owned
  subset of `strata/canonical/refusals.json`, including
  `encryption_lift_required`, `cursor_invalid`, `payload_too_large`,
  `rate_limited`. Dependency refusal names propagate unchanged. HTTP status
  mapping remains canonical and is applied by `service-api`.
- **Limits used:** `api_page_size_default`, `api_page_size_max`,
  `json_request_body_bytes_max` (inbound request envelope only; never a per-item
  export-derived payload cap, D-22),
  `capability_token_bytes_max` (`capability_invalid`),
  `interlink_delivery_retry_max` (5),
  `interlink_copy_max_pages` (1000 baseline), `interlink_copy_max_bytes`
  (67108864 baseline), `log_detail_bytes_max` (4096),
  `request_timeout_seconds` (30), `correlation_id_bytes_max` (128),
  `rate_limit_requests_per_minute` (600),
  `retention_window_days` (30 default configurable),
  `change_event_max_delay_seconds` (0 real-time outbox),
  `notification_batch_delay_seconds` (300 default configurable),
  `publication_event_log_rows_max` (10000),
  `publication_event_log_bytes_max` (67108864). All values single-sourced in
  `strata/canonical/limits.json`.
- **Fault points:** `fault.interlink.delivery` (delivery boundary) and
  `fault.interlink.transport` (cross-instance transport boundary); upstream
  faults propagate canonical refusals. Failure modes in `detailed-plan.md`.
- **Vectors owned/co-owned:** `AV-03`, `AV-05`, `AV-09`, `AV-18`; controls for
  `AV-01`, `AV-02`, `AV-07`, `AV-10`, `AV-17`. Full mapping in
  `L3/attack-surface.md`.
- **Accepted exception:** `EX-04` (live links and published-wiki change feeds
  leak existence/liveness; real-time outbox event stream with disclosed timing;
  batched notifications separate; copies have no liveness channel and never cite
  `EX-04`). `EX-05` absence (no embedding comparison/vector egress; embedding
  queries refused). `EX-03` publication-owned; interlink refuses gate closure
  with `not_published`, encryption with `encryption_lift_required`.

## 9. Dependencies, consumers and implementation notes

- **Dependencies:** `identity-tenancy` (`IdentityPort`), `publication`
  (`PublicationPort`) and `catalog` (`CatalogPort`); no other dependency/cycle.
- **Provides:** `InterlinkPort` and `CrossInstanceTransportPort` (canonical
  owner interlink per `contracts.json`/`registry.json`).
- **Consumers:** `service-api` consumes `InterlinkPort`; cross-instance transport
  is consumed through `CrossInstanceTransportPort` by the composition/transport
  boundary and interlink's own transport adapter.
- **Accepted implementation notes:**
  - D-25: client-encrypted wikis backup-only; `encryption_lift_required` on
    interlink source/target operations; identity owns explicit encryption lift;
    client owns vector indexing.
  - D-26: `CrossInstanceTransportPort` outbound published-only transport/
    authority-fetch; identity-owned cross-tenant capability binding lookup;
    publication authority-free public gates for searchability/reference/
    citation/vector_egress (never citation for vector_egress).
  - D-29: publication-owned durable deletion tombstone on every access; bounded
    revalidation/propagation; truthful publication sweep fields; no cross-tenant
    mutation assumption.
  - D-19: real-time database outbox events (`0s`) and batched notifications
    (`300s` default); copy no liveness; `EX-04` disclosure.
  - D-30: event-log bounds 10000 rows/67108864 bytes; pruned cursor →
    resync/rebuild; `cursor_invalid` malformed/foreign/unbound.
  - D-17: retention 30 days default configurable; tombstones/references purged
    after window with truthful audit.
  - D-24: external HTTP/MCP surface enumerated by `service-api`; interlink
    exposes internal ports only, security configuration has no MCP form.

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
