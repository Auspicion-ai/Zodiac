# L2 — `catalog` interface contract

**Component:** `catalog` (prefix `CAT`, wave 2)
**Provides:** `CatalogPort`
**Consumes:** `IdentityPort`, `KeyCustodyPort`, `GnosisExportPort`
**Authority:** Canonical facts live in `strata/canonical/contracts.json`,
`refusals.json`, `limits.json`, `registry.json` and `decisions.json`; binding
rulings live in `strata/L1/decisions.md` (all decisions `D-01`–`D-30` accepted,
2026-12-23 rulings applied). This document defines the boundary surface within
those facts and does not restate the censuses.

## 1. Boundary and goals

`catalog` is the derived search and query store for Zodiac. It owns the
Postgres + pgvector catalog databases and the visibility tiers that make a
leak structurally unrepresentable (`D-10`):

- **Derived copy, never authority.** Catalog rows are built only from
  provenance-bearing Gnosis export material consumed through
  `GnosisExportPort` (`D-05`). Gnosis remains the single source of truth; the
  catalog can always be rebuilt from a full export and carries the export
  watermark, format version and per-item revision (`D-05`). Catalog never
  writes Gnosis state and never assumes a point-in-time read.
- **Two structural visibility tiers.** Private rows live in tenant-database
  tables under forced Postgres Row-Level Security (RLS). `public_catalog` is a
  distinct table/role boundary containing only externally indexable listable
  rows. A private row is not filtered out of public results: it is absent from
  `public_catalog`.
- **Private wikis are not externally indexed (`D-23`).** `public_catalog`
  contains only externally indexable published `public`-level rows. Private
  wikis contribute nothing to external queries or aggregates (`catalog_count_floor`
  is `not_applicable`; there is no count-floor suppression, config or
  evaluator). Tenant-private indexing/search remains inside the authorized
  tenant boundary only and never feeds external projections or counts.
- **Publication-gated public projection.** `catalog` does not own the
  publication flag and does not depend on `PublicationPort` (that would be a
  dependency cycle). Public projection is driven only by `publication` passing
  an explicit publication decision; catalog never infers listability from ACL
  or encryption level. Public projection is a snapshot of the active
  generation at projection time; later private index/rebuild/sync operations
  never auto-update `public_catalog`. Only published externally indexable
  `public`-level rows enter the public tier.
- **Authority-free public gate and tombstone (`D-26`).** Public catalog queries
  rely on the publication-owned authority-free public gates and durable
  tombstone through an injected composition seam (`PublicCatalogGateProbe`),
  plus local durable closure/tombstone checks inside the public read
  transaction. Cross-instance/cross-tenant routing and public-gate ownership
  follow accepted `D-26` (`CrossInstanceTransportPort` owned by `interlink`,
  publication owns authority-free gates/tombstone and fan-out is composed by
  `service-api`/`publication`; catalog never enumerates tenants).
- **Client-encrypted wikis are backup-only (`D-25`).** For `client_no_escrow`
  and `client_escrow_wrapped` wikis the server owns no searchable content and
  the client owns vector indexing. Catalog does not index them privately or
  externally and stores no full-text/vector content/index rows for them.
  Indexing, rebuild, change-sync, private query or public projection attempts
  on a client-encrypted wiki refuse canonical `encryption_lift_required` with
  no mutation. Publication is refused until the identity-owned
  `liftWikiEncryption` converts the wiki to `public`; after lifting to `public`
  normal public-level indexing/projection rules apply.
- **No document compilation.** Catalog never compiles documents to text and
  never calls a document-to-bytes compiler (Gnosis §14.12 refusal; non-goal in
  the L1 plan). It indexes only structured fields carried by derived export
  items; it never claims to decrypt client-encrypted content.
- **Large export payloads (`D-22`).** `gnosis_export_page_bytes_max` is
  `not_applicable`: Gnosis pagination handles arbitrarily large documents and
  there is no per-document/page byte cap on export-derived item payloads.
  Catalog separates the inbound request-envelope/query bound
  (`json_request_body_bytes_max`) from export-derived payload bytes and keeps
  the upstream staging bounds (`gnosis_export_staged_bytes_max`,
  `gnosis_export_pages_max`).
- **Restore quarantine and system/operator restore authority (`D-27`).**
  `IdentityPort.authorizeSystemRestore` issues system/operator restore
  authority (`RestoreAuthorization`) covering every affected wiki. Restore
  quarantine persists a durable directive and public closure for every
  affected wiki before restored data can become visible; quarantine enforcement
  is authority-independent until reconciliation; no cross-tenant database
  transaction atomicity is claimed. Missing ACL rows read private, never
  public (`D-08`, `AV-12`). Quarantine removes public rows and blocks private
  reads/writes with canonical `quarantined`.
- **Deletion retention (`D-17`).** Deletion requests withdraw public rows and
  close public gates immediately. Private catalog rows are retained during the
  configurable retention window (`retention_window_days`, default 30 days) and
  hard-deleted with rotation only at/after the window. Pre-window
  hard-delete/finalize refuses canonical `forbidden` with
  `subject: 'deletion.retention_window'` and no mutation.
- **Vector egress only for externally indexable listable rows (`D-06`).**
  Embedding vectors are stored derived data; catalog computes/compiles no
  embeddings or document text. Vectors for private rows never leave the
  private tier through any `CatalogPort` operation. Ordinary within-wiki
  stored-vector search remains distinct and bounded; the compacted-embedding
  comparison remains absent (`D-20`, `EX-05`; tests assert absence only).
- **No change-event feed (`D-19`).** Catalog emits no published-wiki change
  events; publication owns the real-time database outbox stream and batched
  notifications.
- **Malformed-input refusal.** Invalid input produces exactly one canonical
  refusal, one structured redacted log record, no state mutation and no
  uncaught throw.

Out of scope: Gnosis state and wire-client discipline (`gnosis-sync`),
publication state machine, discovery advertisement and change-event outbox
(`publication`), ACL creation/role matrix, encryption lift and key unwrapping
(`identity-tenancy`), backup repository and restore execution (`backup`), and
external HTTP/MCP route enumeration (`D-24`; security-configuration carve-out
rule is binding).

## 2. Use cases

| Use case | Flow | Boundary |
| --- | --- | --- |
| UC-1 Index derived items | `indexCatalogItems` with `mode: 'snapshot'` replaces the active private generation for a monotonically non-decreasing watermark; `mode: 'delta'` updates only at the stored watermark | Public-level wikis only; `D-05`; unknown kinds tolerated; client-encrypted refused `encryption_lift_required`; no public rows |
| UC-2 Rebuild from export | `rebuildCatalog` calls `GnosisExportPort.pullExportSnapshot` and atomically swaps a new private generation, rejecting stale/regressing watermark | `D-05`; no point-in-time read; atomic generations; client-encrypted refused `encryption_lift_required` |
| UC-3 Sync change feed | `syncCatalogChanges` calls `pullChangeBatch`; validates caller `since` against the stored feed cursor; on events re-pulls an export snapshot; below floor returns `resync_required` with no mutation | `D-13`; never append across a gap; mismatched `since` is `cursor_invalid`; client-encrypted refused `encryption_lift_required` |
| UC-4 Project public tier | `projectPublicCatalog` with publication decision `published` and ACL present copies only eligible published `public`-level rows into `public_catalog`; auto-rebuild and projection are atomic | Publication is the single gate; `D-03`, `D-10`, `D-23`, `D-25`; client-encrypted refused `encryption_lift_required` |
| UC-5 Query private tier | `queryCatalogPrivate` requires `IdentityPort.authorizeAction('wiki.read')`; missing ACL is `wiki_not_found`; RLS binds the tenant; durable quarantine/deletion directives apply; client-encrypted refused `encryption_lift_required` | `D-08`, `D-23`, `D-25`; `AV-02`, `AV-03`, `AV-04` |
| UC-6 Query public tier | `queryCatalogPublic` relies on publication authority-free gates/tombstone, local closure checks and `public_catalog` only; no private contribution; empty published zero-match result has plain `total: 0` | `D-10`, `D-23`, `D-26`; `AV-03`, `AV-04` |
| UC-7 Restore quarantine | `applyRestoreQuarantineDirective` under system/operator `RestoreAuthorization` (or per-wiki `quarantineWikiCatalog`) persists durable directives/closures and withholds every affected wiki before visibility; `reconcileWikiQuarantine` renews from export and releases only with ACL and watermark reconciliation | `D-08`, `D-27`; `AV-12`; authority-independent enforcement; no cross-tenant transaction atomicity |
| UC-8 Deletion request, sweep and retention finalize | `markWikiDeleting` records durable tombstone/closure; `deleteWikiCatalog` removes public rows immediately and retains hidden private rows; `finalizeWikiCatalogDeletion` hard-deletes private rows only at/after retention window | `D-03`, `D-17`, `D-26`; `AV-07`; pre-window finalize `forbidden` `subject:'deletion.retention_window'` |
| UC-9 Query aggregates | Query results return plain `total` over the queried tier only; public aggregates contain zero private contribution; no count floor/suppression exists | `D-23`; `AV-04` |
| UC-10 Read catalog state | `getCatalogState` returns watermark, generation, quarantine and public-projection state without row payloads or counts | Observability and reconciliation |
| UC-11 Malformed input refusal | Any invalid input returns its canonical refusal, emits a redacted structured log and mutates nothing | `AV-10`, `AV-11` |
| UC-12 Unknown item kind tolerance | A valid item with a string `kind` outside `document`/`fact` is ignored and counted; missing/non-string `kind` is malformed | `D-05`; forward-compatible stream |

## 3. Provided and consumed surfaces

**Provided port** (canonical ID from `contracts.json` `providerPorts`):

- `CatalogPort` — index/upsert derived items with watermark tracking, rebuild
  from export, sync change-feed freshness, project listable rows to the public
  tier, query private/public tiers, quarantine/directive/reconcile, deletion
  request/sweep/retention finalize, and catalog state inspection. Consumed by
  `publication`, `interlink` and `service-api` per canonical dependency edges;
  `deployment-licence` depends on the component contract for provisioning
  posture.

**Consumed ports** (only the declared dependency interfaces; types are
imported, never redefined):

- `IdentityPort` (owner `identity-tenancy`) — `OperationContext`,
  `ResolvedAuthority`, `RestoreAuthorization`, `IdentityRefusalName`,
  `WikiAction`, and operations `authorizeAction`, `getAclRow`,
  `getTenantRecord`, plus revalidation of system restore authority through the
  identity boundary. Catalog receives resolved authority/authorization only;
  never raw session refs, device tokens, capability tokens or request bodies;
  never re-implements the role matrix or encryption lift.
- `KeyCustodyPort` (owner `identity-tenancy`) — `KeyRecord` metadata via
  `getKeyRecord` only. Catalog never calls `releaseEscrowKey`, never unwraps
  key material, never sees plaintext per-wiki data keys for client-encrypted
  levels and never treats `public` as requiring a key.
- `GnosisExportPort` (owner `gnosis-sync`) — `pullExportSnapshot` for rebuild
  and snapshot refresh, and `pullChangeBatch` for the change-feed cursor and
  retention-floor refusal. Catalog consumes `ExportSnapshot`,
  `ExportProvenance`, `NormalizedExportItem`, `Watermark`, `FeedCursor` and
  `ChangeBatchResult` as declared by `gnosis-sync`; it does not re-implement
  watermark discipline, page item limits or staging bounds (`D-22`).

**Composition-only seam (not a canonical provider port):**
`PublicCatalogGateProbe` is injected by the composition root and implemented
from publication's authority-free `checkPublicAvailability` /
`checkPublicPublicationGate` / `getPublicationTombstone` capabilities; catalog
never imports `PublicationPort` or `PublicationPort` internals.

**Not consumed:** `BackupRepositoryPort`, `PublicationPort`, `DiscoveryPort`,
`InterlinkPort`, `ServiceSurfacePort`, `CrossInstanceTransportPort`. Catalog
owns no publication truth, no ACL authority, no key material, no backup
artifact and no external route.

## 4. Owned paths and planned modules

Design-phase owned directory: `strata/L2/catalog/` and its `L3/`.
Planned implementation module layout (design only; no code is authored here):

```text
catalog/
  ports/catalog-port.ts             public CatalogPort contract and types
  authority/authority-gate.ts       IdentityPort authorization and tenant/wiki binding
  authority/restore-authority-gate.ts system/operator RestoreAuthorization validation
  keys/key-metadata-gate.ts         KeyCustodyPort metadata check; no unwrap
  schema/private-tier.ts            private tables, forced-RLS policy definitions
  schema/public-tier.ts             public_catalog table and closure/role grants
  schema/directory.ts               derived wiki -> tenant database locator directory
  index/item-validator.ts           item/query/cursor/limit/watermark validation
  index/generation-store.ts         staging/active generations, atomic swaps
  index/upsert.ts                   indexCatalogItems and snapshot/delta rules
  index/rebuild.ts                  pullExportSnapshot rebuild pipeline
  index/change-sync.ts              pullChangeBatch freshness and resync handling
  projection/public-catalog.ts      publication-gated public_catalog projection
  query/private-query.ts            RLS-bound private-tier query
  query/public-query.ts             public_catalog-only query + public gate probe
  query/cursor.ts                   opaque CatalogCursor bind/validate
  lifecycle/quarantine.ts           quarantine and reconcile state machine
  lifecycle/quarantine-directive.ts durable authority-independent directive enforcement
  lifecycle/deletion.ts             tombstone/closure, sweep and retention finalize
  storage/tenant-db.ts              tenant database adapter with transaction-scoped RLS
  storage/catalog-directory.ts      control-plane routing directory lifecycle
  errors/refusal-mapping.ts         canonical refusal mapping and inert results
  logging/redacted-events.ts        canonical structured log emission and redaction
```

No sibling may read these internal modules; integration crosses only the port
surface below.

## 5. Public types and port operations

All operations return `Outcome<T>` (resolved promises on the port surface:
`Promise<Outcome<T>>`). A refusal carries exactly one canonical refusal name.
HTTP status mapping is owned by `strata/canonical/refusals.json` and applied by
`service-api`.

```ts
// Imported from declared dependency interfaces; NOT redefined here:
// IdentityPort, KeyCustodyPort, GnosisExportPort, OperationContext,
// ResolvedAuthority, RestoreAuthorization, IdentityRefusalName, WikiAction,
// KeyRecord, ExportSnapshot, ExportProvenance, NormalizedExportItem,
// Watermark, FeedCursor, ChangeBatchResult
import type {
  OperationContext,
  ResolvedAuthority,
  RestoreAuthorization,
  IdentityRefusalName,
  WikiAction,
} from '../identity-tenancy/interface';
import type {
  Watermark,
  FeedCursor,
} from '../gnosis-sync/interface';

// Canonical refusals owned by catalog (see strata/canonical/refusals.json).
export type CatalogOwnedRefusalName =
  | 'validation_error'
  | 'forbidden'
  | 'wiki_not_found'
  | 'not_published'
  | 'encryption_lift_required'
  | 'key_unavailable'
  | 'quarantined'
  | 'resync_required'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'payload_too_large'
  | 'rate_limited'
  | 'internal_error';

// IdentityPort refusals are propagated unchanged; never originated by catalog.
export type CatalogRefusalName =
  | CatalogOwnedRefusalName
  | IdentityRefusalName;

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: CatalogRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };

// Catalog-owned opaque cursor bound to wiki/tier/query shape.
export type CatalogCursor = string & { readonly __brand: 'CatalogCursor' };

export type CatalogItemKind = 'document' | 'fact';
export type CatalogTier = 'private' | 'public';
export type CatalogPublicationDecision = 'private' | 'published';
export type CatalogIndexMode = 'snapshot' | 'delta';

// Composition-provided authority-free publication gate/tombstone probe.
export type PublicCatalogGatePath = 'searchability' | 'vector_egress';

export interface PublicCatalogGateProbe {
  checkAvailability(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<Outcome<{ readonly publiclyAvailable: true }>>;

  checkGate(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly path: PublicCatalogGatePath;
  }): Promise<Outcome<void>>;

  getTombstone(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<Outcome<{ readonly tombstoned: boolean }>>;
}
```

### 5.1 Derived item and query types

```ts
export interface CatalogItemInput {
  readonly kind: string;      // unknown string kinds are tolerated and ignored
  readonly itemId: string;
  readonly revision: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly embedding?: readonly number[]; // supplied derived vector; never computed here
}

export interface CatalogQuerySpec {
  readonly text?: string;       // matches already-indexed structured fields only
  readonly embedding?: readonly number[]; // stored-vector similarity; never computed here
  readonly kinds?: readonly CatalogItemKind[];
  readonly itemId?: string;
}

export interface CatalogItemView {
  readonly kind: CatalogItemKind;
  readonly itemId: string;
  readonly revision: string;
  readonly watermark: Watermark;
  readonly payload: Readonly<Record<string, unknown>>; // as supplied; never compiled
  readonly embedding?: readonly number[]; // public tier + includeVectors only
}

export interface CatalogQueryResult {
  readonly wikiId: string;
  readonly tier: CatalogTier;
  // Public empty published zero-match results omit watermark/nextCursor and
  // return the deep-equal shape { wikiId, tier:'public', items:[], total:0 }.
  readonly watermark?: Watermark;
  readonly items: readonly CatalogItemView[];
  readonly total: number; // plain count for queried tier; no floor/suppression
  readonly nextCursor?: CatalogCursor;
}
```

### 5.2 Index, rebuild and change-sync types

```ts
export interface CatalogIndexState {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly generation: number;
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
  readonly quarantine: CatalogQuarantineState;
}

export interface IndexCatalogItemsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string; // must equal authority.wikiId
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly mode: CatalogIndexMode;
  readonly items: readonly CatalogItemInput[];
}

export interface RebuildCatalogInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface SyncCatalogChangesInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly since?: FeedCursor;
}

export interface CatalogChangeSyncResult {
  readonly wikiId: string;
  readonly feedCursor: FeedCursor;
  readonly changed: boolean;
  readonly state: CatalogIndexState;
}
```

### 5.3 Public projection and query types

```ts
export interface ProjectPublicCatalogInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly decision: CatalogPublicationDecision; // supplied by publication owner
}

export interface PublicProjectionState {
  readonly wikiId: string;
  readonly projected: boolean;
  readonly watermark: Watermark;
  readonly projectedAt: string;
}

export interface QueryCatalogPrivateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly query: CatalogQuerySpec;
  readonly limit?: number;   // defaults to api_page_size_default
  readonly cursor?: CatalogCursor;
}

export interface QueryCatalogPublicInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;   // target wiki; no private-tier access
  readonly query: CatalogQuerySpec;
  readonly limit?: number;   // defaults to api_page_size_default
  readonly cursor?: CatalogCursor;
  readonly includeVectors?: boolean; // false default; public tier only
}
```

### 5.4 Quarantine, deletion and state types

```ts
export interface CatalogQuarantineState {
  readonly wikiId: string;
  readonly state: 'active' | 'quarantined';
  readonly since?: string;
  readonly sourceWatermark?: Watermark;
}

export interface RestoreQuarantineDirective {
  readonly directiveId: string;
  readonly restoreId: string;
  readonly affectedWikiIds: readonly string[];
  readonly restoreRef?: string; // opaque restore reference; never a host path
  readonly sourceWatermark?: Watermark;
  readonly issuedBy: string;
  readonly issuedAt: string;
}

export interface QuarantineWikiCatalogInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly restoreRef?: string; // opaque restore reference; never a host path
}

export interface ApplyRestoreQuarantineDirectiveInput {
  readonly ctx: OperationContext;
  readonly authorization: RestoreAuthorization; // system_operator covering directive affectedWikiIds
  readonly directive: RestoreQuarantineDirective;
}

export interface ReconcileWikiQuarantineInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface MarkWikiDeletingInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface DeleteWikiCatalogInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface FinalizeWikiCatalogDeletionInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface CatalogDeletionState {
  readonly wikiId: string;
  readonly publicRowsWithdrawn: boolean;
  readonly privateRowsPurged: boolean;
  readonly tombstoneActive: boolean;
  readonly earliestFinalizeAt?: string;
}

export interface GetCatalogStateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface CatalogStateView {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly watermark?: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly generation: number;
  readonly quarantine: CatalogQuarantineState;
  readonly publicProjection: {
    readonly projected: boolean;
    readonly watermark?: Watermark;
  };
}
```

### 5.5 `CatalogPort` operations

```ts
export interface CatalogPort {
  indexCatalogItems(
    input: IndexCatalogItemsInput,
  ): Promise<Outcome<CatalogIndexState>>;

  rebuildCatalog(
    input: RebuildCatalogInput,
  ): Promise<Outcome<CatalogIndexState>>;

  syncCatalogChanges(
    input: SyncCatalogChangesInput,
  ): Promise<Outcome<CatalogChangeSyncResult>>;

  projectPublicCatalog(
    input: ProjectPublicCatalogInput,
  ): Promise<Outcome<PublicProjectionState>>;

  queryCatalogPrivate(
    input: QueryCatalogPrivateInput,
  ): Promise<Outcome<CatalogQueryResult>>;

  queryCatalogPublic(
    input: QueryCatalogPublicInput,
  ): Promise<Outcome<CatalogQueryResult>>;

  quarantineWikiCatalog(
    input: QuarantineWikiCatalogInput,
  ): Promise<Outcome<CatalogQuarantineState>>;

  applyRestoreQuarantineDirective(
    input: ApplyRestoreQuarantineDirectiveInput,
  ): Promise<Outcome<readonly CatalogQuarantineState[]>>;

  reconcileWikiQuarantine(
    input: ReconcileWikiQuarantineInput,
  ): Promise<Outcome<CatalogQuarantineState>>;

  markWikiDeleting(
    input: MarkWikiDeletingInput,
  ): Promise<Outcome<CatalogDeletionState>>;

  deleteWikiCatalog(
    input: DeleteWikiCatalogInput,
  ): Promise<Outcome<CatalogDeletionState>>;

  finalizeWikiCatalogDeletion(
    input: FinalizeWikiCatalogDeletionInput,
  ): Promise<Outcome<CatalogDeletionState>>;

  getCatalogState(
    input: GetCatalogStateInput,
  ): Promise<Outcome<CatalogStateView>>;
}
```

Operation notes:

- `indexCatalogItems` validates `OperationContext` (`correlation_id_bytes_max`),
  `request_timeout_seconds`, structural shape and the inbound request
  envelope/control/query fields against `json_request_body_bytes_max`
  (`payload_too_large` before mutation). The HTTP envelope bound is separate
  from export-derived item payload bytes; by accepted `D-22` there is no
  per-document/page byte cap on export-derived payloads. It binds
  `authority.wikiId === input.wikiId`, authorizes `wiki.write`, and refuses
  client-encrypted levels (`client_no_escrow`, `client_escrow_wrapped`) with
  `encryption_lift_required` (`field: 'encryptionLevel'`) before any staging;
  no rows/vectors are stored for client-encrypted wikis. For `public`-level
  wikis it checks key metadata only as metadata (never unwraps; `public` never
  requires a key), then stages a generation. `mode: 'snapshot'` replaces the
  active private generation atomically for a monotonically non-decreasing
  watermark; a lower/regressing watermark is `validation_error` (`field:
  'watermark'`) with no mutation. `mode: 'delta'` is accepted only at the
  stored active watermark; a differing watermark is `validation_error` with
  no partial append. Known kinds are `document` and `fact`; a valid string kind
  outside them is ignored and counted; missing/non-string `kind`, missing
  `itemId`/`revision`, or non-object `payload` is `validation_error`. Catalog
  never mutates `public_catalog` from this operation.
- `rebuildCatalog` calls `GnosisExportPort.pullExportSnapshot` with posture
  `direct` and the supplied authority/wiki after client-encrypted/authority/
  quarantine/closure checks; client-encrypted refuses `encryption_lift_required`
  before the upstream call. A stale/regressing snapshot watermark is
  `validation_error` (`field: 'watermark'`, no mutation). Snapshot swap is
  atomic; a successful rebuild clears the stored change-feed cursor; upstream
  unavailability maps to `upstream_unavailable` with active state unchanged.
  Rebuild never releases quarantine and never writes `public_catalog`.
- `syncCatalogChanges` refuses client-encrypted levels with
  `encryption_lift_required`; validates supplied `since` against stored
  `feed_cursor` (equal or omitted-when-none-stored; mismatch/foreign is
  `cursor_invalid` `field: 'since'` with no fetch/mutation); calls
  `pullChangeBatch`; `resync_required` returns no row/cursor mutation and
  requires `rebuildCatalog`; events trigger a full export snapshot refresh
  under the same monotonic rule; event payloads are opaque and never
  interpreted as items; next cursor is recorded only after success.
- `projectPublicCatalog` is the single public-tier write path and requires
  `IdentityPort.authorizeAction('wiki.publish')`, present ACL row, open
  quarantine/closure and absent deletion tombstone. Client-encrypted wikis
  refuse `encryption_lift_required` (`field: 'encryptionLevel'`) with no
  mutation and no public rows; publication of client-encrypted levels is
  refused until identity lifts encryption to `public`. With
  `decision: 'private'` it refuses `not_published` and mutates nothing,
  including preserving existing public rows. With `published` it copies only
  eligible published `public`-level known-kind rows into `public_catalog`;
  auto-rebuild and projection are one atomic unit (staged generation activated
  only after public rows written; fault rolls back/discards staging, leaving
  no active generation/watermark/public rows on a fresh wiki or prior state
  intact). No private-tier column is copied and no private wikis contribute.
- `queryCatalogPrivate` checks authority for `wiki.read`, missing ACL =>
  `wiki_not_found`, client-encrypted level => `encryption_lift_required` with
  no rows returned, durable quarantine/closure => `quarantined`, deletion
  tombstone/withdrawn => `wiki_not_found`, key metadata where applicable, then
  queries only forced-RLS private tables with tenant context from
  `ResolvedAuthority`. Results remain inside the authorized tenant scope and
  never feed external projections/counts. `total` is the plain authorized
  match count for that tier (no floor/suppression); returned items never carry
  `embedding` regardless of query embedding. Missing ACL never defaults
  public.
- `queryCatalogPublic` has no private authority; it relies on the injected
  authority-free `PublicCatalogGateProbe` (publication-owned gates/tombstone)
  and local durable closure/tombstone inside the public read transaction.
  Gate/tombstone refusals propagate unchanged: `not_published` is identical
  for unknown/private/awaiting-confirmation/deleting/deleted, and `encryption_lift_required`
  for client-encrypted published-record attempts. `includeVectors: true`
  additionally consults the publication `vector_egress` gate and may return
  `embedding` only from `public_catalog`; private-tier vectors are never
  reachable. A missing/drifted/stale/tombstoned/forgotten directory entry
  fails closed `not_published` (no private-table open, no locator/host
  disclosure). For a published, open, gate-allowed wiki with zero matches the
  result is the deep-equal success shape `{ wikiId, tier: 'public', items: [],
  total: 0 }` with `watermark` and `nextCursor` omitted; `total` counts only
  public rows and has no private contribution and no floor. Public results are
  verified against the gate before and after selection; a post-check refusal
  discards the page and propagates the refusal.
- `quarantineWikiCatalog` records quarantine, removes public rows and mirrors
  closure/removes public visibility in one tenant transaction; idempotent;
  requires authority for `wiki.write`; missing ACL -> `wiki_not_found`. It
  applies to client-encrypted backup-only wikis without indexing content.
- `applyRestoreQuarantineDirective` validates the `RestoreAuthorization`
  (`authorityKind: 'system_operator'`, `state: 'active'`,
  unexpired, non-empty unique `affectedWikiIds`) covers every
  `directive.affectedWikiIds` entry exactly (restoreId matches); otherwise
  refuses canonical `forbidden` (`subject: 'restore.authority'`) with no
  mutation. Authorized directives persist durable quarantine directive and
  public closure for every affected wiki before restored data becomes visible;
  enforcement is authority-independent until reconcile and no cross-tenant
  database transaction atomicity is claimed (per-wiki durable fail-closed
  closure; partial failure keeps already-closed wikis closed and refuses
  `upstream_unavailable` for retry).
- `reconcileWikiQuarantine` requires authority `wiki.write`; IdentityPort
  authorization refusal propagates (missing ACL -> `wiki_not_found`); if
  authorization succeeds but `getAclRow` returns `row: null`, returns
  `quarantined` with no release. For public-level wikis it pulls a fresh export
  snapshot via `GnosisExportPort` (`upstream_unavailable` leaves quarantine and
  rows unchanged), stages/atomically replaces private generation, releases
  quarantine/open closure; for client-encrypted backup-only wikis it verifies
  ACL and releases quarantine/closure without importing/indexing rows. Wrong
  state is `validation_error` (`field: 'quarantine'`, no mutation);
  reconciliation never projects public rows.
- `markWikiDeleting` records the durable deletion tombstone/closure at deletion
  request, removes all public rows and hides private rows immediately,
  tombstones the directory, records `deletionRequestedAt` and
  `earliestFinalizeAt = deletionRequestedAt + retentionWindowDays`; requires
  `wiki.delete`, idempotent, `tombstoneActive: true`, `publicRowsWithdrawn:
  true`, `privateRowsPurged: false`.
- `deleteWikiCatalog` is the catalog entry point for the publication deletion
  sweep: ensures the durable tombstone/closure, immediately removes all public
  rows and hides private rows, retains private rows hidden during the
  retention window, and returns `publicRowsWithdrawn: true`, `tombstoneActive:
  true`, `privateRowsPurged: false` (no private purge before window). Allowed
  while quarantined.
- `finalizeWikiCatalogDeletion` requires `wiki.delete` and an existing deletion
  record; before `earliestFinalizeAt` it refuses canonical `forbidden`
  (`subject: 'deletion.retention_window'`) with no mutation; at/after the
  retention window (`retention_window_days`, default 30, configurable) it
  hard-deletes private catalog rows/vectors, clears active generation state,
  preserves tombstone/closure and returns `privateRowsPurged: true`; key/
  repository rotation and tenant database drop remain identity/backup
  boundaries. No public row can return.
- `getCatalogState` requires authority `wiki.read` (missing ACL =>
  `wiki_not_found`; unauthorized -> `forbidden`) and returns
  watermark/generation/quarantine/projection state without payloads,
  embeddings or item counts; readable while quarantined; no locator/host data.

## 6. Invariants

1. **Derived only; never authority.** Every catalog row is derived from an
   export snapshot/provenance or is derived routing/quarantine/watermark state.
   Catalog never writes Gnosis state and never claims authority (`D-05`).
2. **Forced RLS on every private table.** Every private-tier table has both
   `ENABLE` and `FORCE ROW LEVEL SECURITY`; transaction-scoped tenant context is
   derived only from `ResolvedAuthority`/`IdentityPort`; no `BYPASSRLS`; no
   caller-supplied locator/DSN/tenant id accepted.
3. **`public_catalog` contains only externally indexable published
   `public`-level listable rows (`D-23`, `D-25`).** Public tier is a separate
   table/role boundary with no private columns or foreign keys; rows are
   inserted only by `projectPublicCatalog` after explicit `published` decision,
   ACL-present check, public-level eligibility and open closure/tombstone
   checks; quarantine/deletion remove them in the same transaction. Private
   wikis and client-encrypted wikis are absent from `public_catalog` and
   contribute zero external counts.
4. **Publication is not inferred.** Catalog does not decide publication and does
   not depend on `PublicationPort`. `decision: 'private'` is `not_published`;
   only publication drives public projection; catalog records supplied decision
   as projection provenance.
5. **Client-encrypted wikis are backup-only (`D-25`).** Indexing/rebuild/
   sync/private query/public projection of client-encrypted wikis refuses
   canonical `encryption_lift_required` with no mutation and stores no
   full-text/vector content/index rows; public query propagates
   `encryption_lift_required` from the authority-free gate. After identity
   `liftWikiEncryption` converts to `public`, normal public-level rules apply.
6. **Missing ACL reads private.** If `getAclRow` returns `row: null` /
   `defaultVisibility: 'private'` or `authorizeAction` refuses
   `wiki_not_found`, catalog grants no private read and never projects public
   rows (`D-08`).
7. **Watermark discipline; no point-in-time reads.** Catalog tracks one active
   watermark/generation per wiki. Snapshot/rebuild/sync enforce monotonically
   non-decreasing watermarks (`validation_error` `field:'watermark'` on stale/
   regressing, no mutation); delta requires exact stored watermark; supplied
   `since` must equal stored feed cursor or be omitted when none stored
   (`cursor_invalid` `field:'since'`, no mutation). No `asOfRevision` selector;
   `resync_required` requires full rebuild (`D-05`, `D-13`).
8. **Restore quarantine and system restore authority (`D-27`).** Quarantine
   directives/closures are durable, persisted before restored data visibility,
   and enforced authority-independently in both tiers until reconcile; missing
   ACL never releases quarantine. `authorizeSystemRestore` output must cover all
   affected wikis; unauthorized/invalid authority or missing coverage refuses
   `forbidden` `subject:'restore.authority'` with no mutation; no cross-tenant
   database transaction atomicity is claimed and reconciliation never
   auto-publishes.
9. **No count floor; plain tier-local aggregates (`D-23`).** `CatalogQueryResult.total`
   is a plain count over the queried tier only. Public queries/aggregates
   contain zero private contribution; private queries stay inside authorized
   tenant scope and never feed external projections/counts. There is no
   suppression, count-floor config/evaluator or `catalog_count_floor` behavior
   (`not_applicable`).
10. **No vector egress for non-listable rows; ordinary vector search only.**
    Private queries never return `embedding` and no operation reads private
    vectors externally. Vector egress exists only through `queryCatalogPublic`
    with `includeVectors: true`, publication `vector_egress` gate allowed and
    `public_catalog` rows only (`D-06`). Ordinary within-wiki stored-vector
    search remains distinct and bounded; compacted-embedding comparison is
    absent (`D-20`, `EX-05`) and tests assert absence only.
11. **No compilation; no plaintext claim for server-undecryptable content.**
    Catalog does not compile documents to text and never calls a compile route;
    it indexes only structured fields in derived items. Client-encrypted levels
    are refused before indexing; no ciphertext is indexed as searchable
    plaintext/full-text/vectors.
12. **Unknown item kinds tolerated; malformed kinds refused.** Valid string
    `kind` outside `document`/`fact` is ignored and counted; missing/non-string
    `kind` is `validation_error` (`D-05`, `AV-11`).
13. **Deletion closure, immediate public withdrawal and retention window
    (`D-17`, `D-26`).** `markWikiDeleting` records durable tombstone/closure and
    public withdrawal; `deleteWikiCatalog` also withdraws public rows
    immediately and retains private rows hidden during the configurable
    retention window (default `retention_window_days` 30); pre-window
    `finalizeWikiCatalogDeletion` refuses `forbidden`
    `subject:'deletion.retention_window'` with no mutation; at/after window it
    hard-deletes private rows/vectors and sets `privateRowsPurged: true`.
    Public reads consult publication authority-free gates/tombstone and local
    closure; direct public query cannot serve a deleting/deleted wiki.
14. **Refusal is inert.** Every refusal leaves persistent state unchanged
    (staged work discarded/rolled back), emits exactly one structured redacted
    refusal log, uses only a canonical refusal name, and never throws or leaks a
    stack trace to a client.
15. **Secrets and sensitive bodies never logged.** Payloads, embeddings,
    tokens, cookies, capability material, keys/escrow material, raw host paths,
    DSNs/locators, request bodies and stack traces are never logged; log detail
    is bounded by `log_detail_bytes_max` and ids by `correlation_id_bytes_max`.
16. **Key metadata only.** Catalog calls only `KeyCustodyPort.getKeyRecord`;
    propagates `key_unavailable` when required metadata is unavailable; never
    unwraps or sees plaintext per-wiki data keys; `public` never requires a
    key (`D-02`, `EX-01`).
17. **Routing directory lifecycle and public gate seam.** Directory stores only
    opaque locators and lifecycle state; internal least-privilege role only;
    remembered on authorized writes/projection, tombstoned on deletion,
    forgotten on tenant DB drop/retention purge; missing/drifted/stale/
    tombstoned/forgotten entries fail closed `not_published` without opening
    private tables. Public query relies on publication authority-free gates/
    tombstone via injected `PublicCatalogGateProbe`; cross-wiki fan-out/routing
    follows accepted `D-26`.
18. **Atomic public auto-rebuild/projection.** `projectPublicCatalog` on a wiki
    without active generation stages rebuild and writes public rows as one
    atomic unit; fault rolls back/discards staging leaving no active generation/
    watermark/public rows on a fresh wiki or prior state intact on an existing
    wiki.
19. **Large payloads (`D-22`).** `gnosis_export_page_bytes_max` is
    `not_applicable`; no per-document/page byte cap is imposed on export-derived
    payloads (pagination handles large docs); inbound envelope bound and
    upstream staging bounds remain enforced; no false byte-bound promise.
20. **No event feed (`D-19`).** Catalog emits no change-event stream/notifications;
    publication owns real-time outbox stream and batched notifications.

## 7. Integration rules

- Sibling components integrate only through `CatalogPort`; importing or
  reading `catalog` internals is a defect. Catalog consumes only
  `IdentityPort`, `KeyCustodyPort` and `GnosisExportPort` through their
  declared interfaces; the composition-only `PublicCatalogGateProbe` is
  supplied from publication's authority-free gate/tombstone without creating a
  direct dependency cycle.
- Every tenant-scoped private/query/mutation operation receives a
  `ResolvedAuthority` obtained from `IdentityPort` (never raw session/request
  data) and target `wikiId`. Catalog binds tenant/wiki from authority, verifies
  `wikiId === authority.wikiId`, and revalidates with `authorizeAction` so ACL,
  capability and device revocation take effect immediately. Mismatched/
  invisible wiki is `wiki_not_found` (no cross-tenant existence oracle).
  `queryCatalogPublic` is the sole exception: no private authority; it uses the
  authority-free publication gate probe, local closure/tombstone and public
  tier only, never opening private tables/enumerating tenants.
- `publication` is the only authority for publication decisions and the only
  intended caller of `projectPublicCatalog` with `published` and orchestrator
  of `deleteWikiCatalog`/deletion sweep. `service-api` must not expose raw
  `projectPublicCatalog`, `indexCatalogItems` or `deleteWikiCatalog` as
  tenant-editable operations.
- `backup` restore orchestration applies quarantine through the owning composed
  surface (`service-api`/`publication`): `quarantineWikiCatalog` per authorized
  wiki, and `applyRestoreQuarantineDirective` using the system/operator
  `RestoreAuthorization` from `IdentityPort.authorizeSystemRestore` covering
  every affected wiki. Durable directive and public closure are persisted
  before restored data becomes visible; authority-independent quarantine
  enforcement; no cross-tenant database transaction atomicity claim.
- `catalog` consumes `GnosisExportPort` only; never links/imports/calls Gnosis
  directly (`D-07`). `pullExportSnapshot`/`pullChangeBatch` staging/page/event
  bounds (`D-22`, `gnosis_export_staged_bytes_max`, `gnosis_export_pages_max`,
  `gnosis_change_batch_events_max`, `gnosis_change_batch_bytes_max`) remain
  upstream-enforced. `resync_required` means discard incremental state and
  rebuild from full export, never append across a gap.
- `deployment-licence` owns deployment parity and log-redaction baseline;
  catalog's one-DB-per-tenant provisioning/RLS roles follow that contract
  without hosted-only behavior (`D-01`, `D-12`, `D-21`).
- Cross-wiki public search fan-out/routing and authority-free public gates are
  owned per accepted `D-26` (`service-api`/`publication`/`interlink` with
  `CrossInstanceTransportPort` owned by `interlink`); catalog does not
  enumerate tenants and `public_catalog` stays inside each tenant database.
- `catalog` does not emit published-wiki change events and owns no cadence
  policy; publication owns real-time outbox stream and batched notifications
  (`D-19`, `D-30`).

## 8. Canonical refusal, limit, fault and vector references

- **Refusal names:** `CatalogOwnedRefusalName` is exactly the `catalog`-owned
  subset of `strata/canonical/refusals.json`; `IdentityRefusalName` values are
  propagated unchanged from `IdentityPort`/`KeyCustodyPort`/`RestoreAuthorization`
  checks. No other name emitted; HTTP status mapping is canonical and applied
  by `service-api`. Non-catalog refusals (`snapshot_not_found`,
  `snapshot_integrity_failed`, `snapshot_conflict`,
  `licence_boundary_violation`, `route_not_found`, `method_not_allowed`) are
  not originated here.
- **Limits used:** `api_page_size_default` and `api_page_size_max` (query
  pagination), `json_request_body_bytes_max` (inbound request-envelope/query
  shape, not export-derived payloads), `correlation_id_bytes_max`,
  `log_detail_bytes_max`, `request_timeout_seconds`,
  `rate_limit_requests_per_minute` (shared envelope for `rate_limited`),
  `retention_window_days` (accepted `D-17`, default 30 configurable),
  `gnosis_export_staged_bytes_max`, `gnosis_export_pages_max`,
  `gnosis_change_batch_events_max`, `gnosis_change_batch_bytes_max`
  (upstream bounds enforced by `GnosisExportPort`). `gnosis_export_page_bytes_max`
  and `catalog_count_floor` are `not_applicable` by accepted `D-22`/`D-23`.
  `change_event_max_delay_seconds`, `notification_batch_delay_seconds`,
  `publication_event_log_rows_max`, `publication_event_log_bytes_max` are
  publication-owned (`D-19`, `D-30`); `interlink_delivery_retry_max` belongs to
  interlink. All values are single-sourced in `strata/canonical/limits.json`.
- **Fault points:** `fault.catalog.write` (private-tier write/staging/swap,
  auto-rebuild/projection write, quarantine/closure/delete write),
  `fault.catalog.query` (query execution) and `fault.catalog.rebuild` (rebuild
  staging/swap). Upstream `fault.gnosis.export`/`fault.gnosis.changes` and
  IdentityPort faults propagate as canonical refusals. Failure modes are in
  `detailed-plan.md`.
- **Vectors owned or co-owned:** `AV-02`, `AV-03`, `AV-04`, `AV-07`, `AV-10`,
  `AV-11`, `AV-12` per `strata/canonical/registry.json`; log redaction
  participates in `AV-01`; `AV-18` is publication-owned (catalog emits no
  change-event feed). Full mapping is in `L3/attack-surface.md`.
- **Accepted exceptions referenced narrowly:** `EX-01` (no-escrow key loss ->
  `key_unavailable`; only tests asserting that refusal/warning state for
  `client_no_escrow` cite it), `EX-04` (live-link existence/liveness leak is
  interlink's surface, not catalog's; catalog must not widen it), `EX-05`
  (compacted-embedding comparison absent; tests assert absence only).
- **Accepted rulings applied:** `D-17` (30-day configurable retention window,
  pre-window `forbidden` `subject:'deletion.retention_window'`, public
  withdrawal immediate), `D-19` (real-time outbox/batched notifications
  publication-owned; catalog emits none), `D-20` (embedding comparison absent,
  `EX-05`), `D-22` (`gnosis_export_page_bytes_max` `not_applicable`; no per-page
  byte cap; inbound envelope and staging bounds remain), `D-23` (private wikis
  not externally indexed; no count floor; plain tier-local totals), `D-25`
  (client-encrypted backup-only; `encryption_lift_required`; lift then normal
  public rules), `D-26` (accepted authority-free public gates/tombstone and
  cross-instance/cross-tenant routing), `D-27` (system/operator restore
  authority covering all affected wikis; durable directive/closure before
  visibility; authority-independent quarantine; no cross-tenant transaction
  atomicity).

## 9. Dependencies, consumers and accepted rulings

- **Dependencies:** `identity-tenancy` (`IdentityPort`, `KeyCustodyPort`) and
  `gnosis-sync` (`GnosisExportPort`). No other dependency and no cycle; the
  composition-only public gate probe is not a canonical provider port.
- **Consumers:** `publication` (`CatalogPort`), `interlink` (`CatalogPort`),
  `service-api` (`CatalogPort`); `deployment-licence` depends on the catalog
  contract for deployment/observability posture.
- **Accepted rulings:** `D-02` (encryption levels/key metadata boundary),
  `D-03`/`D-04` (publication/citation gate), `D-05` (export provenance/unknown
  kinds), `D-06` (vector egress gate), `D-08` (quarantine/missing ACL), `D-10`
  (Postgres + pgvector two tiers), `D-12`/`D-21` (one DB per tenant, P1 shape),
  `D-13` (change-feed resync), `D-17` (retention), `D-19` (outbox/batched
  notifications), `D-20` (embedding comparison absent), `D-22` (pagination/no
  per-page byte cap), `D-23` (no external private indexing/no count floor),
  `D-25` (backup-only client-encrypted), `D-26` (authority-free public
  gate/tombstone/routing), `D-27` (system restore authority/atomic fail-closed
  quarantine), `D-30` (publication event-log bounds, publication-owned).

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
