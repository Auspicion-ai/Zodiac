# L2 — `backup` interface contract

**Component:** `backup` (prefix `BKP`, wave 2)
**Provides:** `BackupRepositoryPort`
**Consumes:** `IdentityPort`, `KeyCustodyPort`, `GnosisExportPort`
**Authority:** Canonical facts live in `strata/canonical/contracts.json`,
`refusals.json`, `limits.json`, `registry.json` and `decisions.json`; binding
rulings live in `strata/L1/decisions.md`. This document defines the boundary
surface within those facts and does not restate the censuses.

## 1. Boundary and goals

`backup` is the durable-copy boundary for Gnosis-backed wikis:

- **Embedded `rustic_core` restic-format repositories.** Repositories are
  written with embedded `rustic_core` (`D-09`) in the restic repository format
  so a stock `restic` CLI can inspect and restore them. No custom repository
  format is introduced.
- **Client-side encryption by construction with per-wiki repository key
  hierarchy.** Repository content is encrypted client-side by construction
  (`D-09`) before it reaches storage. Under accepted `D-28`, `KeyCustodyPort`
  owns the per-wiki repository key hierarchy: a deployment/repository master
  key plus a per-wiki repository key (`client_owned` for `client_no_escrow` and
  `client_escrow_wrapped`, `public_managed` for `public`). `backup` obtains a
  scoped capability with `KeyCustodyPort.issueRepositoryKeyCapability`
  (`repository.encrypt`, `repository.decrypt` or `repository.verify`; owner
  `key.repository` authority; owner second factor for `client_escrow_wrapped`)
  and redeems it in-process with `KeyCustodyPort.redeemRepositoryKeyCapability`
  using `surface: 'internal'`. Raw `RepositoryKeyMaterial.keyMaterial` is used
  only in-process by `rustic_core` for the exact wiki/operation and is never
  logged, returned in outcomes/API envelopes or persisted. `backup` never
  claims server-side decryption of client content beyond the scoped repository
  operation; stock `restic` oracle restore works with the defined key source.
  Per-wiki encryption levels follow `D-02`; a `public` wiki uses explicit
  `public_managed` repository-key handling and never requires a client escrow
  key.
- **Content-defined chunking is mandatory.** `rustic_core` content-defined
  chunking is always enabled because Gnosis rewrites a checkpoint per commit
  (`D-09`); no fixed-chunk fallback is exposed or configured.
- **Provenance-bearing snapshots.** Every snapshot stores a manifest carrying
  the wiki, watermark/revision, format and format version, per-item revision
  and counts (`D-05`). Unknown item kinds are tolerated and ignored, never a
  refusal.
- **Large documents and pagination (`D-22`).** Gnosis pagination handles
  arbitrarily large documents; there is no write-side per-document body cap and
  `gnosis_export_page_bytes_max` is `not_applicable`. `backup` makes no false
  per-page byte-bound promise; total staging bounds
  (`gnosis_export_staged_bytes_max`, `gnosis_export_pages_max`) are enforced by
  `gnosis-sync` and surface `payload_too_large` on breach. Local oversized
  input is `payload_too_large` with `detail.origin: 'local'`; upstream
  propagation keeps `detail.origin: 'gnosis-sync'`.
- **Snapshot lifecycle with durable distributed fencing.** Write, verify, list,
  prune and restore snapshots in a repository. Snapshot writes are atomic and
  serialized by a durable/distributed repository lease with a monotonic fencing
  token shared by writes, prunes and restores across processes. Concurrent
  base/fence conflicts refuse `snapshot_conflict` with no commit.
- **Physical prune, repack and shared chunks.** Pruning removes committed
  snapshot references, physically prunes/repacks unreferenced repository chunks
  and verifies no residual snapshot content for the deleted selection. Chunks
  still referenced by any retained snapshot (including a shared chunk from
  another wiki) are preserved. Under accepted `D-21`, one database per tenant on
  a shared cluster remains the P1 shape; revisit only when own region and own
  blast radius are both required. Repository placement/shared-chunk isolation
  follows the deployment profile and `D-17` retention lifecycle.
- **Retention and deletion including backup generations (`D-17`, `D-29`).**
  The component owns deletion of its snapshots and backup generations.
  `publication` consumes `BackupRepositoryPort` for the deletion-sweep
  `deleted_wiki_generations` mode. Under accepted `D-17`,
  `retention_window_days` defaults to 30 days (configurable/documented); tenant
  deletion is a truthful soft-delete window followed by hard-delete, key
  destruction and repository rotation, and backup generation retention/purge
  timing follows the window. Before the window, hard-delete/finalize/purge
  refuses canonical `forbidden` with `subject: 'deletion.retention_window'` and
  no mutation. At/after the window, purge/repack/rotation proceeds across all
  repositories bound to the tenant/wiki; `backup` returns backup-generation
  purge/repack/rotation evidence only. Under accepted `D-29`, `publication`
  owns the durable cross-tenant deletion tombstone and global sweep-completion
  reporting (`tombstonePropagation`/`completionBlockedBy`); `backup` never
  claims tombstone propagation or global sweep completion and no cross-tenant
  transaction atomicity is assumed. Deletion-privileged generation purge is
  allowed under active restore quarantine and is not blocked by quarantine.
- **Whole-store restore only with system/operator authority and fail-closed
  quarantine (`D-27`).** Restore extracts a whole-store snapshot artifact;
  per-wiki Gnosis import is not designed and no import operation is exposed
  (`D-16`, `EX-06`); `fault.gnosis.import` is reserved and never invoked in P1.
  Under accepted `D-27`, `restoreStore` requires system/operator restore
  authority returned by `IdentityPort.authorizeSystemRestore` covering every
  affected wiki via the exact `affectedWikiIds` set (operator-kind session;
  local owner authority is unauthorized). `backup` commits the restore record
  and durable fail-closed quarantine directive atomically before restored data
  becomes visible; publication and catalog close public gates for every
  affected wiki before visibility. Quarantine enforcement is
  authority-independent until reconciliation; missing ACL reads private
  (`D-08`, `D-12`). No cross-tenant database transaction atomicity is claimed;
  coordination uses the durable directive and fail-closed gates. `backup`
  re-asserts quarantine on crash recovery and supports idempotent replay by
  restore ID.
- **Client-encrypted wikis are backup-only (`D-25`).** `client_no_escrow` and
  `client_escrow_wrapped` wikis are backup/restore-only; backup and restore work
  normally through the `D-28` repository-key capability. The client owns its
  own vector indexing; Zodiac does not index or vector-store client-encrypted
  wikis and does not create a plaintext projection. A client-encrypted wiki
  cannot be published, referenced, cited, discovered or vector-egressed until
  encryption is lifted by the identity-owned `liftWikiEncryption` operation
  (`D-25`; `encryption_lift_required` on those publish/consumer paths, owned by
  identity/catalog/publication/interlink/service-api and not emitted by
  `backup`). After lifting to `public`, normal public-level rules apply.
- **Additive posture.** On the additive backup path, an unavailable Gnosis
  export source or backup repository defers the write as a recorded deferral,
  never an error (`D-15`, `EX-02`). The deferral rule is narrow to additive
  scheduling; key-unavailable/escrow posture follows `D-02`/`D-28` (`EX-01`
  hazard for `client_no_escrow`), and direct callers receive canonical refusals
  such as `upstream_unavailable`.
- **No authority over Gnosis.** Snapshots are derived copies of export
  artifacts; `backup` never edits Gnosis state, never writes Gnosis, and never
  claims authority over the engine.

Out of scope: Gnosis export/page watermark mechanics (owned by `gnosis-sync`);
catalog rows, indexing/vector storage and row-level quarantine enforcement
(owned by `catalog` through composition); publication state, tombstone and
global deletion-sweep completion (owned by `publication`); repository S3
backend selection and deployment configuration (owned by `deployment-licence`);
per-wiki Gnosis import (`D-16`); encryption lifting (owned by `identity-tenancy`).

## 2. Use cases

| Use case | Flow | Boundary |
| --- | --- | --- |
| UC-1 Scheduled backup with deferral | `writeSnapshot` with `posture: 'additive'`; pull export through `GnosisExportPort`, validate provenance, write restic snapshot | `D-05`, `D-09`, `D-15`, `EX-02`; CDC and `D-28` encrypted capability |
| UC-2 Direct snapshot write with durable fence | `writeSnapshot` with `posture: 'direct'` and `expectedPreviousSnapshotId` | Atomic commit, distributed lease/fencing token, `snapshot_conflict` on base/fence conflict |
| UC-3 Verify snapshot | `verifySnapshot` checks repository integrity and provenance/manifest expectations | Tamper and wrong-snapshot `snapshot_integrity_failed`; stock restic oracle |
| UC-4 List snapshots | `listSnapshots` with opaque cursor and bounded page size | `api_page_size_default`/`api_page_size_max`; `cursor_invalid` |
| UC-5 Prune explicit snapshots | `pruneSnapshots` with `mode: 'explicit_snapshots'` and named snapshot IDs | Authorized `wiki.delete`; allowed under quarantine; physical repack; no silent success |
| UC-6 Delete a wiki's backup generations | `pruneSnapshots` with `mode: 'deleted_wiki_generations'` via `publication` deletion sweep after the retention window | `D-17` 30-day configurable window; pre-window `forbidden` `subject: 'deletion.retention_window'`; post-window purge/repack/rotation across bound repositories; `D-29` publication owns tombstone/sweep completion |
| UC-7 Whole-store restore and durable quarantine | `restoreStore` obtains system/operator authority via `IdentityPort.authorizeSystemRestore` covering every affected wiki; commits durable quarantine directive with restore record before visibility; public gates closed via composition | `D-08`, `D-16`, `D-27`, `EX-06`; local owner unauthorized; `quarantined` |
| UC-8 Reconcile restore | `reconcileRestore` revalidates authority and releases quarantine per wiki | Missing ACL stays private and quarantined; `D-08`, `D-12`; quarantine authority-independent until reconciliation |
| UC-9 Additive deferral on upstream/repository unavailability | `writeSnapshot` additive returns `status: 'deferred'`, `refusal: 'upstream_unavailable'` | `D-15`, `EX-02` narrow additive rule; direct calls return canonical refusals |
| UC-10 Malformed/invalid input refusal | Any invalid port input returns one canonical refusal, one redacted structured log, no mutation, no throw | Canonical refusals; `AV-10`, `AV-11`, `AV-13` |
| UC-11 Unknown item kind tolerance | Export snapshot contains an unknown item kind; backup ignores and counts it | `D-05`; forward-compatible artifact |
| UC-12 Repository key capability and escrow posture | `KeyCustodyPort.issueRepositoryKeyCapability` → `redeemRepositoryKeyCapability` in-process (`surface: 'internal'`); missing/unusable capability returns `key_unavailable`; `client_escrow_wrapped` requires owner second factor | `D-02`, `D-28`; `client_owned` vs `public_managed`; no raw key logging/API envelopes; `EX-01` only for `client_no_escrow` loss hazard |
| UC-13 Restore with missing ACL | `reconcileRestore` or `IdentityPort.getAclRow` finds no ACL row | `D-08`, `D-12`: missing ACL reads private; quarantine remains authority-independent until reconciliation; stale public rows cannot become visible |
| UC-14 Client-encrypted wiki backup-only | Backup/verify/restore works normally via `D-28`; client owns vector indexing; no Zodiac index/vector store or plaintext projection; publication refused until identity lifts encryption | `D-02`, `D-25`, `D-28`; `encryption_lift_required` on publish paths (owned outside backup) |
| UC-15 Crash/restart recovery and idempotent replay | Crash between restore data staging and quarantine persistence, or after commit | Atomic durable record: either no activation/record or quarantine active; restart re-asserts quarantine; same restore replay idempotent |
| UC-16 Deletion-privileged purge under quarantine | Authorized `pruneSnapshots` while wiki is quarantined | Allowed for deletion authority; write/restore remain `quarantined` |

## 3. Provided and consumed surfaces

**Provided port** (canonical ID from `contracts.json` `providerPorts`):

- `BackupRepositoryPort` — write, verify, list, prune, restore restic-format
  snapshots with provenance, physical prune/repack, durable restore quarantine
  status and reconciliation. Consumed by `service-api` and by `publication`
  (deletion-sweep `deleted_wiki_generations` mode per canonical
  `registry.json`); `deployment-licence` depends on the `backup` contract for
  parity, deployment configuration context and observability.

**Consumed ports** (only the declared dependency interfaces, imported as types
and never redefined):

- `IdentityPort` (owner `identity-tenancy`, `strata/L2/identity-tenancy/interface.md`)
  — `OperationContext`, `ResolvedAuthority`, `RestoreAuthorization`,
  `IdentityRefusalName`, `SecondFactorProof`, `EncryptionLevel`, `KeyRecord`,
  `WikiAction`, `IdentityPort.authorizeAction`, `IdentityPort.getAclRow`,
  `IdentityPort.getTenantRecord` and `IdentityPort.authorizeSystemRestore`.
  `backup` receives resolved authority for wiki-scoped work and never accepts
  device tokens, capability tokens or request bodies; the operator session ref
  is accepted only for the explicit `authorizeSystemRestore` system-restore
  exception and is never logged or used as general authorization.
  `authorizeAction` is called per operation with `wiki.read`, `wiki.write`,
  `wiki.delete` or `key.repository` as appropriate; `authorizeSystemRestore`
  requires an operator-kind session, a `restoreId` and the exact
  `affectedWikiIds` set covering every affected wiki (`D-27`).
- `KeyCustodyPort` (owner `identity-tenancy`, same interface) — `KeyRecord`,
  `EscrowRelease`, `RepositoryKeyOperation`, `ScopedRepositoryKeyCapability`,
  `RepositoryKeyMaterial`, `RepositoryKeySource` and
  `KeyCustodyPort.getKeyRecord`, `KeyCustodyPort.releaseEscrowKey`,
  `KeyCustodyPort.issueRepositoryKeyCapability`,
  `KeyCustodyPort.redeemRepositoryKeyCapability` (`D-28`). `backup` obtains a
  scoped capability (owner `key.repository` authority; owner second factor for
  `client_escrow_wrapped`) and redeems it in-process with `surface: 'internal'`
  for the exact wiki/operation. `client_owned` levels remain client-owned and
  `public` uses explicit `public_managed` handling; raw
  `RepositoryKeyMaterial.keyMaterial` is used only in-process by `rustic_core`,
  never logged, returned in outcomes/API envelopes or persisted. `backup` never
  initializes or destroys keys and never treats `public` as requiring a client
  escrow key.
- `GnosisExportPort` (owner `gnosis-sync`, `strata/L2/gnosis-sync/interface.md`)
  — `ExportSnapshot`, `ExportProvenance`, `ItemRevisionRef`, `Watermark`,
  `SyncRefusalName`, `SyncPosture` and `GnosisExportPort.pullExportSnapshot`.
  `backup` uses `posture: 'additive'` for scheduled writes and preserves the
  returned provenance. It does not call `pullChangeBatch`, settings operations
  or any Gnosis write route.

**Not consumed:** `CatalogPort`, `PublicationPort`, `DiscoveryPort`,
`InterlinkPort`, `ServiceSurfacePort`. `backup` owns no catalog row,
publication flag, tombstone, discovery entry or Gnosis state. `publication`
consumes `BackupRepositoryPort`; `backup` does not import `publication`
internals.

## 4. Owned paths and planned modules

Design-phase owned directory: `strata/L2/backup/` and its `L3/`.
Planned implementation module layout (design only; no code is authored here):

```text
backup/
  ports/backup-repository-port.ts   public BackupRepositoryPort contract and types
  authority/authority-gate.ts       IdentityPort.authorizeAction / authorizeSystemRestore adapter
  authority/acl-check.ts            IdentityPort.getAclRow reconciliation check
  keys/key-capability-seam.ts       D-28 issue/redeem scoped capability seam (no raw key logging/API envelopes)
  repository/repository-binding.ts  opaque repositoryId binding resolver
  repository/restic-repository.ts   rustic_core adapter: restic, CDC, encryption, atomic commit, physical prune/repack
  repository/lease-store.ts         durable/distributed repository lease and fencing token store
  snapshots/provenance-manifest.ts  manifest shape, version and provenance validation
  snapshots/snapshot-writer.ts      export pull, manifest assembly, atomic write, deferral mapping
  snapshots/snapshot-verifier.ts    integrity + provenance verification
  snapshots/snapshot-lister.ts      deterministic listing and cursor binding
  snapshots/snapshot-pruner.ts      explicit prune, physical repack, D-17 generation sweep
  snapshots/concurrency-fence.ts    fencing token validation and base checks
  retention/generation-sweep.ts     D-17 retention-window multi-repository sweep seam
  restore/store-restore.ts          whole-store restore staging and durable commit
  restore/quarantine-store.ts       durable tenant-scoped restore/quarantine records and recovery
  restore/quarantine-registry.ts    quarantine state machine and idempotent replay
  restore/reconcile.ts              authority/ACL-gated reconciliation
  errors/refusal-mapping.ts         canonical refusal mapping and inert refusal results
  logging/redacted-events.ts        canonical structured log emission and redaction
  bounds/limits-adapter.ts          canonical limit reads (no invented limits)
```

No sibling may read these internal modules; integration crosses only the port
surface below.

## 5. Public types and port operations

All operations return `Outcome<T>` (resolved promises on the port surface:
`Promise<Outcome<T>>`). A refusal carries exactly one canonical refusal name.
HTTP status mapping is owned by `strata/canonical/refusals.json` and applied by
`service-api`.

```ts
// Imported from the declared dependency interfaces; NOT redefined here:
// identity-tenancy: IdentityPort, KeyCustodyPort, OperationContext,
//   ResolvedAuthority, RestoreAuthorization, IdentityRefusalName,
//   SecondFactorProof, EncryptionLevel, KeyRecord, WikiAction,
//   RepositoryKeyOperation, ScopedRepositoryKeyCapability,
//   RepositoryKeyMaterial, RepositoryKeySource
// gnosis-sync: GnosisExportPort, ExportSnapshot, ExportProvenance,
//   ItemRevisionRef, Watermark, SyncRefusalName, SyncPosture
import type {
  IdentityPort,
  KeyCustodyPort,
  OperationContext,
  ResolvedAuthority,
  RestoreAuthorization,
  IdentityRefusalName,
  SecondFactorProof,
  EncryptionLevel,
  KeyRecord,
  WikiAction,
  RepositoryKeyOperation,
  ScopedRepositoryKeyCapability,
  RepositoryKeyMaterial,
  RepositoryKeySource,
} from '../identity-tenancy/interface';
import type {
  GnosisExportPort,
  ExportSnapshot,
  ExportProvenance,
  ItemRevisionRef,
  Watermark,
  SyncRefusalName,
  SyncPosture,
} from '../gnosis-sync/interface';

// Canonical refusals owned by backup (see strata/canonical/refusals.json).
export type BackupOwnedRefusalName =
  | 'validation_error'
  | 'forbidden'
  | 'wiki_not_found'
  | 'snapshot_not_found'
  | 'snapshot_integrity_failed'
  | 'snapshot_conflict'
  | 'key_unavailable'
  | 'quarantined'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'payload_too_large'
  | 'rate_limited'
  | 'internal_error';

// Dependency refusals are propagated unchanged; never originated by backup.
export type BackupRefusalName =
  | BackupOwnedRefusalName
  | IdentityRefusalName
  | SyncRefusalName;

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: BackupRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };

export type BackupPosture = 'direct' | 'additive';
export type RestoreScope = 'whole_store';
export type BackupManifestVersion = 1;
export type PruneMode = 'explicit_snapshots' | 'deleted_wiki_generations';

export type RepositoryId = string & { readonly __brand: 'RepositoryId' };
export type SnapshotId = string & { readonly __brand: 'SnapshotId' };
export type SnapshotCursor = string & { readonly __brand: 'SnapshotCursor' };
export type RestoreId = string & { readonly __brand: 'RestoreId' };
```

### 5.1 Repository key hierarchy and scoped capability (`D-28`)

`KeyCustodyPort` owns the per-wiki repository key hierarchy (deployment/
repository master key plus per-wiki repository key). The relevant identity
types are imported, never redefined here: `RepositoryKeyOperation`
(`repository.encrypt`, `repository.decrypt`, `repository.verify`),
`ScopedRepositoryKeyCapability`, `RepositoryKeyMaterial`, `RepositoryKeySource`
(`client_owned` for client-encrypted levels, `public_managed` for `public`) and
`KeyRecord` metadata (`repositoryKeyId`, `repositoryKeySource`,
`repositoryKeyGeneration`).

`backup` calls `issueRepositoryKeyCapability` with the caller's owner
`key.repository` authority (plus owner `secondFactor` matching identity
`issueRepositoryKeyCapability` for `client_escrow_wrapped`; missing/invalid
factor propagates
`escrow_factor_required`) and then calls `redeemRepositoryKeyCapability` with
an internal-only `OperationContext` (`surface: 'internal'`, preserving
`requestId`/`correlationId`) for the exact wiki and operation. The returned
`RepositoryKeyMaterial.keyMaterial` is in-process only for `rustic_core`; it is
never logged, returned in outcomes/API envelopes or persisted. Missing,
expired, wrong-scope or refused capability fails closed with `key_unavailable`;
`public` uses explicit `public_managed` handling and never requires a client
escrow key. No server-side decryption of client content is claimed beyond the
scoped repository operation; stock `restic` oracle restore uses the defined key
source.

### 5.2 Snapshot provenance and record types

```ts
export interface SnapshotProvenanceManifest {
  readonly manifestVersion: BackupManifestVersion;
  readonly repositoryId: RepositoryId;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly provenance: ExportProvenance; // wiki, watermark, format, formatVersion, perItemRevisions, counts, capturedAt
  // Store-level restore may report additional affected wikis. Under D-27
  // system/operator restore authority must cover this exact affected set;
  // missing coverage refuses before activation/record/quarantine mutation.
  readonly affectedWikiIds?: readonly string[];
  readonly previousSnapshotId: SnapshotId | null;
  readonly createdAt: string; // deterministic clock
}

export interface SnapshotRecord {
  readonly snapshotId: SnapshotId;
  readonly repositoryId: RepositoryId;
  readonly manifest: SnapshotProvenanceManifest;
  readonly repositoryFormat: 'restic';
  readonly chunking: 'content-defined';
  readonly encryption: 'client-side';
  readonly artifactDigest: string; // opaque digest; never plaintext content
}

export interface SnapshotSummary {
  readonly snapshotId: SnapshotId;
  readonly repositoryId: RepositoryId;
  readonly wikiId: string;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly createdAt: string;
  readonly counts: {
    readonly documents: number;
    readonly facts: number;
    readonly ignoredUnknown: number;
  };
}

export type SnapshotWriteOutcome =
  | { readonly status: 'written'; readonly snapshot: SnapshotRecord }
  | {
      readonly status: 'deferred';
      readonly refusal: 'upstream_unavailable';
      readonly retryAfterMs?: number;
    };
```

### 5.3 Restore, quarantine and prune result types

```ts
// Explicit validated mapping source for service-api -> catalog quarantine
// directive: the mapper MUST preserve restoreId, affectedWikiIds, durable
// (true) and persistedAt exactly (and state 'quarantined'); any missing or
// mismatched field is rejected fail-closed and quarantine remains active until
// reconciliation. backup never writes catalog rows.
export interface RestoreQuarantineDirective {
  readonly restoreId: RestoreId;
  readonly repositoryId: RepositoryId;
  readonly snapshotId: SnapshotId;
  readonly wikiId: string;
  readonly affectedWikiIds: readonly string[];
  readonly state: 'quarantined';
  readonly durable: true;
  readonly persistedAt: string;
}

export interface RestoreResult {
  readonly restoreId: RestoreId;
  readonly repositoryId: RepositoryId;
  readonly snapshotId: SnapshotId;
  readonly wikiId: string;
  readonly affectedWikiIds: readonly string[];
  readonly scope: 'whole_store';
  readonly state: 'quarantined';
  readonly quarantine: RestoreQuarantineDirective;
  readonly provenance: ExportProvenance;
  readonly restoredAt: string;
}

export interface RestoreStatus {
  readonly restoreId: RestoreId;
  readonly snapshotId: SnapshotId;
  readonly wikiId: string;
  readonly affectedWikiIds: readonly string[];
  readonly quarantinedWikiIds: readonly string[];
  readonly reconciledWikiIds: readonly string[];
  readonly quarantine: RestoreQuarantineDirective;
  readonly createdAt: string;
  readonly reconciledAt?: string;
}

export interface RepositoryPruneResult {
  readonly repositoryId: RepositoryId;
  readonly deletedSnapshotIds: readonly SnapshotId[];
  readonly remainingSnapshotCount: number;
  readonly repacked: boolean;
  readonly residueVerified: boolean;
  readonly keyGenerationRotated: boolean;
}

export type PruneResult =
  | {
      readonly mode: 'explicit_snapshots';
      readonly repositoryId: RepositoryId;
      readonly deletedSnapshotIds: readonly SnapshotId[];
      readonly remainingSnapshotCount: number;
      readonly repacked: true;
      readonly residueVerified: true;
      readonly keyGenerationRotated: false;
    }
  | {
      readonly mode: 'deleted_wiki_generations';
      readonly repositories: readonly RepositoryPruneResult[];
    };
```

### 5.4 `BackupRepositoryPort` operations

```ts
export interface WriteSnapshotInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; // owner key.repository authority (not weaker wiki.write)
  readonly wikiId: string; // must equal authority.wikiId
  readonly repositoryId?: RepositoryId; // opaque configured binding; never a raw locator
  readonly posture?: BackupPosture; // default 'direct'
  readonly expectedPreviousSnapshotId?: SnapshotId | null; // null asserts first snapshot
  readonly secondFactor?: SecondFactorProof; // owner factor for client_escrow_wrapped capability; never logged
}

export interface ExpectedProvenance {
  readonly wikiId?: string;
  readonly watermark?: Watermark;
  readonly format?: 'provident-graph/1';
  readonly formatVersion?: 1;
}

export interface VerifySnapshotInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; // owner key.repository authority (not weaker wiki.read)
  readonly wikiId: string;
  readonly snapshotId: SnapshotId;
  readonly repositoryId?: RepositoryId;
  readonly expectedProvenance?: ExpectedProvenance;
  readonly secondFactor?: SecondFactorProof; // owner factor for client_escrow_wrapped capability; never logged
}

export interface SnapshotVerification {
  readonly snapshotId: SnapshotId;
  readonly verified: true;
  readonly repositoryFormat: 'restic';
  readonly manifest: SnapshotProvenanceManifest;
  readonly checkedAt: string;
}

export interface ListSnapshotsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly cursor?: SnapshotCursor; // opaque, bound to repository/wiki filter
  readonly limit?: number; // integer in [1, api_page_size_max]; default api_page_size_default
}

export interface SnapshotPage {
  readonly items: readonly SnapshotSummary[];
  readonly nextCursor: SnapshotCursor | null;
}

export interface PruneSnapshotsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; // owner key.repository authority for key capability; not weaker wiki.write
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId; // explicit mode requires one; deleted mode enumerates all bound repositories
  readonly mode: PruneMode;
  readonly snapshotIds?: readonly SnapshotId[]; // required iff mode = 'explicit_snapshots'
  readonly expectedLatestSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof; // owner factor for client_escrow_wrapped capability; never logged
}

export interface RestoreStoreInput {
  readonly ctx: OperationContext;
  readonly restoreId: RestoreId; // system-restore authorization, durable record and idempotent replay id
  readonly operatorSessionRef: string; // operator-kind session only for authorizeSystemRestore; never logged
  readonly authority: ResolvedAuthority; // owner key.repository authority for wikiId (D-28); never sufficient alone to authorize restore
  readonly keyAuthorities?: readonly ResolvedAuthority[]; // per-affected-wiki owner key.repository authorities for D-28 capabilities; defaults to [authority]
  readonly wikiId: string; // must equal authority.wikiId and be covered by RestoreAuthorization.affectedWikiIds
  readonly repositoryId?: RepositoryId;
  readonly snapshotId: SnapshotId;
  readonly scope: RestoreScope; // only 'whole_store'; per-wiki import is not designed
  readonly secondFactor?: SecondFactorProof; // owner factor for client_escrow_wrapped capability, matching identity issueRepositoryKeyCapability; never logged
}

export interface GetRestoreStatusInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly restoreId: RestoreId;
}

export interface ReconcileRestoreInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly restoreId: RestoreId;
}

export interface RestoreReconciliation {
  readonly restoreId: RestoreId;
  readonly wikiId: string;
  readonly state: 'reconciled';
  readonly reconciledAt: string;
}

export interface BackupRepositoryPort {
  writeSnapshot(input: WriteSnapshotInput): Promise<Outcome<SnapshotWriteOutcome>>;
  verifySnapshot(input: VerifySnapshotInput): Promise<Outcome<SnapshotVerification>>;
  listSnapshots(input: ListSnapshotsInput): Promise<Outcome<SnapshotPage>>;
  pruneSnapshots(input: PruneSnapshotsInput): Promise<Outcome<PruneResult>>;
  restoreStore(input: RestoreStoreInput): Promise<Outcome<RestoreResult>>;
  getRestoreStatus(input: GetRestoreStatusInput): Promise<Outcome<RestoreStatus>>;
  reconcileRestore(input: ReconcileRestoreInput): Promise<Outcome<RestoreReconciliation>>;
}
```

Operation notes:

- `writeSnapshot` requires owner `key.repository` authority (plus `secondFactor`
  when required for a `client_escrow_wrapped` capability; weaker `wiki.write`
  authority is refused) and calls `IdentityPort.authorizeAction` with
  `key.repository`. It pulls an `ExportSnapshot` through `GnosisExportPort`
  (never accepts raw export bytes or a caller-supplied snapshot body), validates
  its provenance and format version, and writes a client-side-encrypted,
  content-defined-chunked restic snapshot with the manifest using a `D-28`
  `repository.encrypt` capability (`issueRepositoryKeyCapability` →
  `redeemRepositoryKeyCapability` in-process). `posture: 'additive'` turns
  Gnosis or repository unavailability into the `deferred` outcome;
  `posture: 'direct'` returns canonical refusal (`upstream_unavailable`). A
  concurrent base or fence conflict is `snapshot_conflict`. Missing/unusable
  key capability is `key_unavailable`; no raw key is logged/returned and no
  plaintext decryption of client content is claimed. Large documents are
  accepted via Gnosis pagination (`D-22`); no per-page byte bound is promised;
  upstream `payload_too_large` from total staging/pages bounds is propagated.
- `verifySnapshot` requires owner `key.repository` authority (plus
  `secondFactor` when required; not weaker `wiki.read`) and a
  `repository.verify` capability; it verifies repository integrity and
  manifest/provenance consistency. Tamper, integrity failure, provenance/format-version mismatch
  or wrong snapshot is `snapshot_integrity_failed`. Unknown or foreign
  snapshot IDs are both `snapshot_not_found` (indistinguishable, no existence
  oracle). The stock `restic` CLI is the external compatibility oracle.
- `listSnapshots` is deterministic and paginated; a malformed or foreign
  cursor is `cursor_invalid`, never a silent restart.
- `pruneSnapshots` requires owner `key.repository` authority for key
  capability issuance/repack (plus `secondFactor` when required; not weaker
  `wiki.write`/`wiki.delete`) and proceeds as follows:
  - `explicit_snapshots` deletes explicitly named snapshots for an authorized
    wiki/repository (`wiki.delete`), allowed even while that wiki is
    quarantined, physically prunes/repacks unreferenced chunks (preserving
    shared chunks referenced by retained snapshots) and verifies residue.
    Base/fence conflict is `snapshot_conflict`; unknown/foreign IDs are
    `snapshot_not_found`.
  - `deleted_wiki_generations` is the publication deletion-sweep seam under
    accepted `D-17`/`D-29`. It reads local tenant deletion state through
    `IdentityPort` and applies `retention_window_days = 30` (configurable
    documented default): before the window, hard-delete/finalize/purge refuses
    canonical `forbidden` with `subject: 'deletion.retention_window'` and no
    mutation. At/after the window, omission of `repositoryId` enumerates every
    repository binding for the tenant/wiki, purges generations, physically
    prunes/repacks with shared-chunk preservation, verifies residue, rotates
    the repository key generation through the `D-28` hierarchy and returns one
    `RepositoryPruneResult` per repository. `backup` returns backup-generation
    purge/repack/rotation evidence only; `publication` owns the durable
    cross-tenant tombstone and global sweep-completion reporting (`D-29`). No
    cross-tenant transaction atomicity is claimed. Deletion-privileged purge is
    not blocked by active quarantine.
- `restoreStore` is whole-store restore only (`scope: 'whole_store'`; any other
  scope is `validation_error`, `field: 'scope'`; no per-wiki import exists).
  Under accepted `D-27`, it requires system/operator restore authority: after
  resolving the snapshot's exact `affectedWikiIds` from read-only committed
  snapshot metadata, backup calls `IdentityPort.authorizeSystemRestore` with
  `operatorSessionRef`, `restoreId` and that exact set **before any
  key-capability issuance or redemption**; local owner authority and any
  uncovered wiki refuse canonical refusal (including `forbidden` from identity)
  with zero `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability`
  calls and no activation, restore record or quarantine mutation, with no
  cross-tenant writes. On an active authorization covering every affected wiki,
  the caller's owner `key.repository` authority plus `secondFactor` (where
  required) issues/redeems per-wiki `D-28` capabilities, and backup atomically commits
  the restore record and durable fail-closed quarantine directive before
  restored data becomes visible; publication/catalog close public gates for
  every affected wiki before visibility; quarantine is authority-independent
  until reconciliation; no cross-tenant DB transaction atomicity is claimed.
  Missing ACL remains private (`D-08`, `D-12`). Failure/refusal/crash before
  commit leaves no activation/record, commit failure rolls back fail-closed,
  and restart/replay re-asserts quarantine and is idempotent. It never invokes
  Gnosis import (`fault.gnosis.import` reserved, not exercised in P1).
- `getRestoreStatus` reports durable active quarantine; `reconcileRestore`
  revalidates authority through `IdentityPort` and checks ACL presence before
  clearing quarantine for one wiki. Unknown/foreign `restoreId` is
  `snapshot_not_found` (indistinguishable). A missing ACL row stays private and
  quarantined; quarantine stays authority-independent until reconciliation;
  stale public rows cannot be exposed.

## 6. Invariants

1. **Restic compatibility is the format contract.** Repositories are written
   by embedded `rustic_core` in the restic repository format (`D-09`); stock
   `restic` can inspect and restore every committed snapshot. No alternate
   repository format or encryption envelope is introduced.
2. **Content-defined chunking is mandatory.** Every snapshot write uses
   `rustic_core` content-defined chunking (`D-09`); there is no fixed-chunk
   mode, and snapshot records declare `chunking: 'content-defined'`.
3. **Client-side encryption by construction with `D-28` per-wiki repository
   key hierarchy.** Snapshot content is encrypted before upload (`D-02`,
   `D-09`) using a scoped `ScopedRepositoryKeyCapability` issued by
   `KeyCustodyPort.issueRepositoryKeyCapability` and redeemed in-process via
   `redeemRepositoryKeyCapability` (`surface: 'internal'`) for the exact
   wiki/operation. `client_owned` levels stay client-owned;
   `client_escrow_wrapped` requires the owner's second factor
   (`escrow_factor_required` when missing/invalid); `public` uses explicit
   `public_managed` handling and never requires a client escrow key. `backup`
   never accepts, logs, returns in outcomes/API envelopes, serialises or stores
   raw `keyMaterial`, passphrases, escrow wrapped material or payloads, and
   does not claim server-side decryption of client content beyond the scoped
   repository operation. Missing/unusable capability is `key_unavailable`;
   `EX-01` applies narrowly to `client_no_escrow` key-loss hazard.
4. **Provenance is mandatory and validated.** Every snapshot manifest carries
   `wikiId`, wiki name, `watermark`, `format: 'provident-graph/1'`,
   `formatVersion: 1`, per-item revisions, counts and capture time (`D-05`).
   Any provenance, format, format-version, integrity or wrong-snapshot check
   failure is `snapshot_integrity_failed` with no mutation.
5. **Unknown item kinds are ignored, never refused.** An item with an unknown
   `kind` is ignored and counted in `ignoredUnknown` (`D-05`). A missing or
   non-string `kind` in an export snapshot is a provenance/content check
   failure (`snapshot_integrity_failed`).
6. **No authority over Gnosis.** Backup artifacts are derived copies from
   `GnosisExportPort.pullExportSnapshot`; `backup` never edits or writes Gnosis
   state, never calls an engine write route, and never invokes
   `fault.gnosis.import` (`D-16`).
7. **Whole-store restore only.** `restoreStore` accepts only `scope:
   'whole_store'`; per-wiki restore/import is not designed or exposed
   (`D-16`, `EX-06`). Any other scope is `validation_error` (`field: 'scope'`).
8. **System/operator restore authority and fail-closed quarantine (`D-27`).**
   A whole-store restore requires system/operator restore authority from
   `IdentityPort.authorizeSystemRestore` covering every affected wiki via the
   exact `affectedWikiIds` set; local owner authority is unauthorized and
   uncovered/refused authorizations return canonical refusal (including
   `forbidden`) before activation, restore record or quarantine mutation, with
   no cross-tenant writes. For an authorized restore, the restore record and
   durable tenant-scoped quarantine directive are committed atomically before
   restored data becomes visible; publication/catalog public gates are closed
   for every affected wiki before visibility through durable directives/
   fail-closed gates. Failure/refusal/crash before commit leaves no activation
   and no record; commit failure rolls back fail-closed; crash/restart after
   commit re-asserts active quarantine and refuses writes until reconciled;
   replay of the same restore is idempotent. Quarantine enforcement is
   authority-independent until reconciliation; missing ACL reads private; no
   cross-tenant DB transaction atomicity is claimed. Restored data is never
   public before reconciliation, including pre-existing/stale public rows.
9. **Quarantine gate and deletion exception.** While a wiki is quarantined,
   `writeSnapshot` and `restoreStore` refuse `quarantined` with no mutation;
   read-only diagnostics remain allowed. Deletion-privileged `pruneSnapshots`
   (`wiki.delete`, including `publication` deletion sweep) is allowed under
   active quarantine and is not blocked by it.
10. **Reconciliation requires authority and ACL.** `reconcileRestore` requires
    valid `IdentityPort` authority and an existing ACL row for the wiki; a
    missing ACL row reads private (`D-08`, `D-12`) and leaves the wiki
    quarantined. Quarantine stays authority-independent until reconciliation;
    reconciliation never changes visibility to public.
11. **Additive deferral is not an error.** On `posture: 'additive'`, an
    unavailable Gnosis export source or backup repository (including timeout
    within `request_timeout_seconds`) returns the `deferred` outcome with
    `refusal: 'upstream_unavailable'`, performs no repository mutation and
    records a redacted deferral log (`D-15`, `EX-02` narrow additive rule).
    Direct callers receive `upstream_unavailable`; non-availability refusals
    (including `payload_too_large` from total staging/pages bounds) are never
    masked as deferral.
12. **Write failure is never silent success and partial snapshots are
    invisible.** Snapshot commit is atomic under a durable/distributed
    repository lease; staged chunks/manifest become visible only after full
    write, commit and verification. A repository write/commit fault returns
    deferred (additive) or `upstream_unavailable` (direct), never `written`; no
    partial snapshot appears in list/verify/restore.
13. **Durable distributed fencing across write/prune/restore.** A durable
    repository lease with a monotonic fencing token is shared by
    `writeSnapshot`, `pruneSnapshots` and `restoreStore` across processes. Every
    mutating commit validates its fencing token and base precondition
    (`expectedPreviousSnapshotId`/`expectedLatestSnapshotId`); stale-token,
    expired-lease, concurrent base/fence conflicts refuse `snapshot_conflict`
    with no commit, preventing dual writers, lost updates or prune/restore
    interleaving. Repository key rotation after the `D-17` window uses the
    `D-28` per-wiki key generation boundary; raw key material is never logged
    or returned in API envelopes.
14. **Physical prune/repack and shared-chunk discipline.** Pruning removes
    committed snapshot references and physically repacks/deletes unreferenced
    repository chunks, then verifies no residual snapshot/manifest/unreferenced
    content for the deleted selection. A chunk still referenced by any retained
    snapshot (including another wiki's retained snapshot in a shared
    repository) is preserved; under accepted `D-21` (one database per tenant on
    a shared cluster; revisit trigger own region and own blast radius) and
    `D-17`, repository placement/shared-chunk isolation and rotation follow the
    deployment profile and retention lifecycle.
15. **Authority comes only from `IdentityPort`.** Every wiki-scoped operation
    receives a `ResolvedAuthority` and revalidates with `authorizeAction`;
    `wikiId` equals the authority's wiki. `writeSnapshot`, `verifySnapshot`,
    `pruneSnapshots` and `restoreStore` key-capability operations require owner
    `key.repository` authority (plus `secondFactor` matching identity
    `issueRepositoryKeyCapability` where required), not weaker
    `wiki.write`/`wiki.read`/`wiki.delete`; `listSnapshots`/`getRestoreStatus`
    use `wiki.read` and `reconcileRestore` uses `wiki.write`. A mismatched or
    invisible wiki is `wiki_not_found` (no cross-tenant existence oracle). The
    explicit `D-27` exception is `authorizeSystemRestore` with an operator-kind
    session, `restoreId` and exact `affectedWikiIds`, validated before any
    key-capability issuance/redemption for restore; local owner authority never
    grants restore over another tenant. Raw session refs beyond that explicit
    operator call, device/capability tokens and request bodies are never
    accepted. Unknown or foreign snapshot/restore IDs are both
    `snapshot_not_found` (indistinguishable).
16. **Refusal is inert.** Every refusal leaves repository, snapshot, restore
    and quarantine state unchanged, returns exactly one canonical refusal
    name, emits exactly one structured redacted log within
    `log_detail_bytes_max`, and never throws or leaks a stack trace to a
    client. Oversized local input is `payload_too_large`; upstream
    `payload_too_large` is propagated unchanged and distinguished only by
    redacted log detail origin.
17. **Cursor and pagination are bounded.** `listSnapshots` cursors are opaque
    and bound to repository/wiki filter; malformed/foreign cursors are
    `cursor_invalid`, never a silent restart. Limits use canonical
    `api_page_size_default`/`api_page_size_max`; operation ctx correlation/
    request IDs respect `correlation_id_bytes_max`; operation work respects
    `request_timeout_seconds`.
18. **Deletion sweep follows the `D-17` retention window.** Under accepted
    `D-17` (`retention_window_days = 30`, configurable documented default),
    backup generation retention/purge timing follows the soft-delete window.
    Before the window, hard-delete/finalize/purge refuses canonical `forbidden`
    (`subject: 'deletion.retention_window'`) with no mutation. At/after the
    window, `deleted_wiki_generations` (publication deletion sweep via
    `BackupRepositoryPort`) enumerates all bound repositories, purges
    generations, physically prunes/repacks with shared-chunk preservation,
    verifies residue and rotates repository key generation per `D-28`;
    `backup` returns evidence only and `publication` owns the durable
    cross-tenant tombstone and global sweep-completion reporting (`D-29`). No
    cross-tenant transaction atomicity is claimed.
19. **No per-page byte bound; pagination handles large documents (`D-22`).**
    `gnosis_export_page_bytes_max` is `not_applicable`; Gnosis pagination
    handles arbitrarily large documents and there is no write-side
    per-document body cap. `backup` makes no per-page byte-bound promise,
    accepts large export snapshots, and propagates upstream `payload_too_large`
    on total staging/pages bound breach (`gnosis_export_staged_bytes_max`,
    `gnosis_export_pages_max`, enforced by `gnosis-sync`) unchanged with
    `detail.origin: 'gnosis-sync'`. Out-of-bounds backup-local input is
    `payload_too_large` with exact `field` and `detail.origin: 'local'` (not
    `validation_error`).
20. **Client-encrypted wikis are backup-only (`D-25`).** For
    `client_no_escrow` and `client_escrow_wrapped`, backup/verify/restore work
    normally through the `D-28` repository-key capability. The client owns
    vector indexing; Zodiac does not index or vector-store these wikis privately
    or externally and `backup` creates no plaintext projection. Publication,
    reference, citation, discovery and vector egress for client-encrypted
    wikis are refused with canonical `encryption_lift_required` by the owning
    identity/catalog/publication/interlink/service-api paths until the
    identity-owned `liftWikiEncryption` converts the wiki to `public` and
    invalidates old client-level capabilities; after lifting, normal public
    rules apply.
21. **No secret in logs or repository metadata.** Secrets, keys, key material,
    scoped capability handles/IDs, passphrases, second-factor proofs, escrow
    wrapped material, capability tokens, cookies, raw host paths/DSNs/object
    URLs and request/snapshot bodies are never logged, returned in API
    envelopes or written unencrypted. Log detail is bounded by
    `log_detail_bytes_max`; correlation/request IDs by `correlation_id_bytes_max`;
    rate limiting follows `rate_limit_requests_per_minute` at the edge and
    `rate_limited` is propagated.

## 7. Integration rules

- Sibling components integrate only through `BackupRepositoryPort`; importing
  or reading `backup` internals is a defect.
- Callers pass a `ResolvedAuthority` obtained from `IdentityPort` for
  wiki-scoped work; `backup` revalidates with `IdentityPort.authorizeAction`,
  so revocation/expiry takes effect immediately. `identity-tenancy` and
  `gnosis-sync` are the only dependencies; no back-edge or cycle exists.
- `publication` consumes `BackupRepositoryPort` through the declared interface
  for deletion-sweep `pruneSnapshots({mode: 'deleted_wiki_generations'})`
  (canonical dependency edge `publication`→`backup`). Under accepted `D-17`,
  backup generation retention/purge follows `retention_window_days = 30`
  (configurable documented default): pre-window purge refuses `forbidden`
  (`subject: 'deletion.retention_window'`) with no mutation; at/after the
  window purge/repack/rotation proceeds across bound repositories. `backup`
  returns backup-generation evidence only; `publication` owns the durable
  cross-tenant tombstone and global sweep completion (`D-29`); `backup` never
  imports `publication` internals.
- For key posture, `backup` requires owner `key.repository` authority plus
  `secondFactor` matching `KeyCustodyPort.issueRepositoryKeyCapability` where
  required (not weaker `wiki.write`) and uses `issueRepositoryKeyCapability` /
  `redeemRepositoryKeyCapability` under accepted `D-28` (`client_owned` for
  client levels, `public_managed` for public; owner second factor for
  `client_escrow_wrapped`); it never initializes/destroys keys, never logs/
  returns raw `keyMaterial`, and never treats `public` as requiring client
  escrow.
- Scheduled backup calls `GnosisExportPort.pullExportSnapshot` with
  `posture: 'additive'`; a `deferred` result is recorded and returned as a
  deferral, never an error. `backup` stores the returned provenance with the
  snapshot and performs client-side encryption via the `D-28` capability.
- `gnosis-sync` owns export watermark/page discipline and `catalog` owns
  catalog rows/indexing/vector storage/quarantine enforcement. Under accepted
  `D-27`, `restoreStore` requires system/operator authority from
  `IdentityPort.authorizeSystemRestore` covering every affected wiki via the
  exact `affectedWikiIds`; local owner authority is unauthorized. On success,
  `backup` commits the restore record + durable fail-closed quarantine
  directive atomically before visibility; `service-api`/`catalog`/`publication`
  close public gates for every affected wiki before visibility and enforce row
  quarantine until reconciliation. Quarantine is authority-independent until
  reconciliation; no cross-tenant DB transaction atomicity is claimed;
  missing ACL reads private. `service-api`'s explicit validated mapping from
  `RestoreQuarantineDirective` to the catalog directive must preserve
  `restoreId`, `affectedWikiIds`, `durable` and `persistedAt` exactly; any
  missing/mismatched field is rejected fail-closed with quarantine remaining
  active. `backup` never writes catalog rows or publication state and never
  treats missing ACL as public.
- Under accepted `D-25`, client-encrypted wikis are backup/restore-only;
  `backup` performs normal backup/restore through `D-28` capability and makes
  no indexing/vector-store/publication claim. Client owns vector indexing;
  publish/reference/citation/discovery/vector-egress paths refuse
  `encryption_lift_required` (owned outside `backup`) until identity
  `liftWikiEncryption` converts the wiki to `public`.
- `service-api` owns the HTTP refusal status mapping and external log
  envelope; `backup` returns canonical refusal names only. `deployment-licence`
  owns repository backend configuration/posture and the reference S3 context
  (`Garage`/`SeaweedFS`; managed S3 optional per `D-09`); `backup` consumes an
  opaque `repositoryId` binding and never chooses or logs a raw locator.
- Under accepted `D-21`, tenancy stays one database per tenant on a shared
  cluster with optional region from the deployment-licence profile; revisit
  only if a tenant needs its own region and its own blast radius. No
  per-tenant instance or new storage choice is introduced here.

## 8. Canonical refusal, limit, fault and vector references

- **Refusal names:** only `BackupRefusalName` above. `BackupOwnedRefusalName`
  is exactly the `backup`-owned subset of `strata/canonical/refusals.json`
  (`validation_error`, `forbidden`, `wiki_not_found`, `snapshot_not_found`,
  `snapshot_integrity_failed`, `snapshot_conflict`, `key_unavailable`,
  `quarantined`, `cursor_invalid`, `upstream_unavailable`,
  `payload_too_large`, `rate_limited`, `internal_error`); `IdentityRefusalName`
  and `SyncRefusalName` values are propagated unchanged. No other refusal name
  is emitted. HTTP status mapping remains canonical and is applied by
  `service-api`. Unknown and foreign snapshot/restore IDs both use
  `snapshot_not_found`; tamper/provenance/format failures use
  `snapshot_integrity_failed`; concurrent base/fence conflicts use
  `snapshot_conflict`; pre-window deletion purge uses `forbidden` with
  `subject: 'deletion.retention_window'`. `encryption_lift_required` is a
  canonical refusal owned by identity/catalog/publication/interlink/service-api
  for client-encrypted publish/consumer paths; `backup` does not emit it.
- **Limits used:** `api_page_size_default` (50) and `api_page_size_max` (100)
  for `listSnapshots`; `log_detail_bytes_max` (4096) for serialized redacted
  log detail; `correlation_id_bytes_max` (128) for operation correlation/
  request IDs; `request_timeout_seconds` (30) as baseline operation deadline;
  `rate_limit_requests_per_minute` (600) as deployment-configurable edge bound;
  `json_request_body_bytes_max` (65536) baseline HTTP request-body bound;
  `retention_window_days` (30 days fixed/configurable documented default) for
  `D-17` deletion/purge timing. `gnosis_export_page_bytes_max` is
  `not_applicable` (`D-22`): pagination handles arbitrarily large documents,
  no per-page/per-document byte bound is assumed, promised or refused; upstream
  total staging bounds `gnosis_export_staged_bytes_max` (268435456 bytes) and
  `gnosis_export_pages_max` (10000 pages) are enforced by `gnosis-sync` and
  surface `payload_too_large` on breach.
- **Fault points:** `fault.backup.repository_write` (write/commit/prune/repack
  boundary), `fault.backup.repository_read` (list/verify/read boundary),
  `fault.backup.restore` (restore staging/materialization boundary) and
  `fault.gnosis.import` (reserved future import path, never invoked in P1).
  Failure modes are defined in `detailed-plan.md`.
- **Vectors:** `backup` owns or co-owns `AV-02`, `AV-07`, `AV-10`, `AV-11`,
  `AV-12`, `AV-13`, `AV-15` per `strata/canonical/registry.json`; log/error
  redaction participates as a cross-component control for `AV-01`
  (`ATK-E2E-08`) and export consumption participates in `AV-11`/`AV-15`. Full
  mapping is in `L3/attack-surface.md`.

## 9. Dependencies, consumers and decision references

- **Dependencies:** `identity-tenancy` (`IdentityPort`, `KeyCustodyPort`) and
  `gnosis-sync` (`GnosisExportPort`). No other dependency and no cycle.
- **Consumers:** `publication` consumes `BackupRepositoryPort` for deletion
  sweep (`deleted_wiki_generations`); `service-api` consumes
  `BackupRepositoryPort`; `deployment-licence` depends on the `backup`
  contract for parity, deployment configuration and observability per the
  module map.
- **Accepted decisions applied:** `D-02` (encryption levels), `D-05` (export
  seam and provenance), `D-08` (restore quarantine and missing ACL private),
  `D-09` (rustic_core restic substrate, CDC, client-side encryption, reference
  S3 context), `D-12` (missing ACL reads private), `D-15`/`EX-02` (additive
  deferral), `D-16`/`EX-06` (whole-store restore only until import), `D-17`
  (30-day configurable retention window, soft-delete then hard-delete/key/
  repository rotation, pre-window `forbidden` `subject:
  'deletion.retention_window'`), `D-21` (keep one DB per tenant on shared
  cluster; revisit trigger own region + own blast radius), `D-22` (pagination
  handles large documents; `gnosis_export_page_bytes_max` `not_applicable`; no
  per-doc cap; total staging bounds apply), `D-25` (client-encrypted wikis
  backup-only; client owns vector indexing; identity-owned lift then public),
  `D-27` (system/operator restore authority via `authorizeSystemRestore`
  covering every affected wiki; atomic durable quarantine directive + public
  gate closure before visibility; no cross-tenant transaction atomicity claim;
  missing ACL private), `D-28` (per-wiki repository key hierarchy; scoped
  `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability`; client-owned
  vs public-managed; escrow second factor; no raw key logging/API envelopes),
  `D-29` (publication-owned durable tombstone and global sweep-completion
  reporting; backup returns generation purge evidence only).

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
