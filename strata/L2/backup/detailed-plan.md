# L2 — `backup` detailed plan

**Component:** `backup` (prefix `BKP`, wave 2)
**Boundary:** `BackupRepositoryPort`; see `interface.md` for the public surface
and `strata/L2/identity-tenancy/interface.md` / `strata/L2/gnosis-sync/interface.md`
for consumed ports. Canonical facts are single-sourced in
`strata/canonical/*.json` and are referenced, not restated.
**Consumers:** `service-api` and `publication` consume `BackupRepositoryPort`
(canonical `registry.json`); `publication` calls `pruneSnapshots` with
`mode: 'deleted_wiki_generations'` for the deletion sweep. `deployment-licence`
depends on the `backup` contract for configuration/parity/observability.

## 1. State model

### 1.1 Repository binding and tenancy placement

- `repositoryId` is an opaque, deployment-configured identifier owned by
  `deployment-licence`/ops configuration; it is never a raw host path, DSN,
  object URL or credential. Logs and errors carry only the opaque ID.
- A binding records: `repositoryId`, backend kind context (reference S3:
  Garage/SeaweedFS; managed S3 optional per `D-09`), restic format
  (`repositoryFormat: 'restic'`), client-side encryption enabled by
  construction, content-defined chunking mandatory, and key-capability binding
  through the `D-28` hierarchy.
- The binding is resolved internally from `(authority.tenantId,
  authority.wikiId, repositoryId?)`, never from a caller-supplied locator.
  Under accepted `D-21`, tenancy stays one database per tenant on a shared
  cluster with optional region from the `deployment-licence` validated
  deployment profile; per-tenant instances are not provisioned unless the
  revisit trigger (own region and own blast radius) fires. No new storage
  choice is introduced.
- Repository-level write/read/restore faults are injected at canonical
  `fault.backup.repository_write`, `fault.backup.repository_read` and
  `fault.backup.restore`.

### 1.2 Repository key hierarchy and scoped capability (`D-28`)

- Under accepted `D-28`, `KeyCustodyPort` owns the per-wiki repository key
  hierarchy: deployment/repository master key plus per-wiki repository key.
  Each `KeyRecord` carries `repositoryKeyId`, `repositoryKeySource`
  (`client_owned` for `client_no_escrow`/`client_escrow_wrapped`;
  `public_managed` for `public`) and `repositoryKeyGeneration`.
- `keys/key-capability-seam.ts` calls
  `KeyCustodyPort.issueRepositoryKeyCapability({ctx, authority, operation,
  expiresAt?, secondFactor?})` with the caller's owner `key.repository`
  authority (plus `secondFactor` matching identity where required; weaker
  `wiki.write`/`wiki.read`/`wiki.delete` authority is refused) and operation
  (`repository.encrypt` for write, `repository.decrypt` for restore,
  `repository.verify` for verify/integrity and repack verification;
  `repository.encrypt` where pack rewrite needs it). For
  `client_escrow_wrapped`, owner `secondFactor` is required and a missing/
  invalid factor propagates `escrow_factor_required`.
  The returned `ScopedRepositoryKeyCapability` is redeemed in-process via
  `KeyCustodyPort.redeemRepositoryKeyCapability` with a backup-constructed
  internal-only `OperationContext` (`surface: 'internal'`, preserving
  `requestId`/`correlationId`) and exact `capabilityId`/`wikiId`/`operation`.
- The redeemed `RepositoryKeyMaterial.keyMaterial` is in-process only for the
  exact `rustic_core` repository operation, then discarded; it is never logged,
  returned in outcomes/API envelopes or persisted. `capabilityId`,
  `keyMaterial` and raw keys are never logged. `client_owned` levels remain
  client-owned; `public` uses explicit `public_managed` handling and never
  requires client escrow. Missing/expired/wrong-scope/refused capability is
  `key_unavailable`; `EX-01` applies narrowly to `client_no_escrow` key-loss
  hazard. No server-side decryption of client content is claimed beyond the
  scoped repository operation; stock `restic` oracle restore uses the defined
  key source. Rotation/loss ties to `D-17` (new repository key generation on
  post-window purge) and identity key destruction.

### 1.3 Snapshot, large documents and provenance manifest

- A **snapshot** is one committed restic snapshot written by embedded
  `rustic_core`, containing the client-side-encrypted export content and the
  provenance manifest as repository content.
- Under accepted `D-22`, Gnosis pagination handles arbitrarily large documents;
  `gnosis_export_page_bytes_max` is `not_applicable` and there is no write-side
  per-document body cap. `backup` accepts large export snapshots and makes no
  false per-page byte-bound promise; `gnosis-sync` enforces total staging
  bounds `gnosis_export_staged_bytes_max` (268435456 bytes) and
  `gnosis_export_pages_max` (10000 pages) and surfaces `payload_too_large` on
  breach. `backup` propagates upstream `payload_too_large` unchanged with
  `detail.origin: 'gnosis-sync'`; oversized local input is `payload_too_large`
  with `detail.origin: 'local'`.
- `SnapshotRecord` carries `snapshotId` (opaque), `repositoryId`, the
  `SnapshotProvenanceManifest`, `repositoryFormat: 'restic'`, `chunking:
  'content-defined'`, `encryption: 'client-side'` and an opaque
  `artifactDigest` (never plaintext content).
- `SnapshotProvenanceManifest` carries `manifestVersion: 1`, `repositoryId`,
  `wikiId`, `tenantId`, the validated `ExportProvenance` from
  `GnosisExportPort` (wiki name, `watermark`, `format: 'provident-graph/1'`,
  `formatVersion: 1`, per-item revisions, counts, captured time), optional
  `affectedWikiIds` for store-level restores, `previousSnapshotId` and
  deterministic `createdAt`.
- Under accepted `D-25`, client-encrypted wikis are backup-only. Snapshot
  contains the derived export artifact and provenance only; Zodiac does not
  index or vector-store these wikis (client owns vector indexing), no plaintext
  projection is created, and publication is unavailable until identity
  `liftWikiEncryption` converts the wiki to `public`.
- Snapshot writes are staged and committed atomically through an index entry.
  Partial/staged chunks and manifests are not visible to list/verify/restore
  until the commit marker is written. A failed commit discards or orphans
  staged data without exposing a snapshot; garbage reclamation is not a
  visibility path.

### 1.4 Durable repository lease and fencing token store

- `repository/lease-store.ts` provides a durable, distributed per-repository
  lock/lease with a monotonic fencing token shared by `writeSnapshot`,
  `pruneSnapshots` and `restoreStore` across processes. A lease records
  `{repositoryId, holderId, fencingToken, acquiredAt, expiresAt}`; every
  mutating commit validates that its fencing token is current and its base
  precondition matches the committed index.
- Lease acquisition, renewal and takeover after expiry are serialised in
  durable metadata outside ephemeral process memory. A stale/expired holder
  cannot commit; a stale-token or concurrent base/fence conflict returns
  `snapshot_conflict` (`field: 'expectedPreviousSnapshotId'` for write,
  `field: 'expectedLatestSnapshotId'` for prune, `field: 'snapshotId'` for
  restore/fence takeover) with no commit and no index mutation. Crash recovery
  leaves an expired lease that a new holder takes over with a strictly greater
  fencing token.
- `writeSnapshot` checks `expectedPreviousSnapshotId`: `null` asserts the first
  snapshot; a `SnapshotId` asserts that exact predecessor; omitted means no
  explicit base assertion but still serialized under the lease. Concurrent
  writers on one base cannot both commit and cannot overwrite each other.

### 1.5 Generation, deletion, physical prune/repack and shared chunks (`D-17`, `D-29`)

- A **backup generation** is a committed snapshot line for a wiki/repository;
  list/verify operate over committed snapshots, prune removes committed entries
  and underlying repository references.
- `pruneSnapshots` with `mode: 'explicit_snapshots'` takes an explicit,
  non-empty, unique `snapshotIds` list and optional
  `expectedLatestSnapshotId`. Only snapshots bound to the authorized wiki and
  repository are eligible; malformed IDs are `validation_error` (`field:
  'snapshotIds'`), unknown IDs are `snapshot_not_found` (`field:
  'snapshotIds'`), and foreign IDs are indistinguishable from unknown
  (`snapshot_not_found`). It is authorized by `wiki.delete`, allowed while the
  wiki is quarantined, physically prunes/repacks unreferenced chunks, preserves
  shared chunks referenced by retained snapshots, verifies residue and returns
  `repacked: true`, `residueVerified: true`, `keyGenerationRotated: false`.
- `pruneSnapshots` with `mode: 'deleted_wiki_generations'` is the publication
  deletion-sweep seam under accepted `D-17`/`D-29`:
  - It validates `wiki.delete`/deletion-sweep authority and reads local tenant
    deletion state (`TenantRecord.deletionRequestedAt`, state) through
    `IdentityPort.getTenantRecord`. Before the `retention_window_days = 30`
    (configurable documented default) soft-delete window elapses, any
    hard-delete/finalize/purge attempt refuses canonical `forbidden` with
    `subject: 'deletion.retention_window'` and no mutation (no deletion,
    repack, rotation or index change).
  - At/after the window, omission of `repositoryId` enumerates every repository
    binding for the `(tenantId, wikiId)` across all configured repositories and
    returns one `RepositoryPruneResult` per repository. For each repository it
    deletes all generations of the wiki, physically prunes/repacks unreferenced
    chunks, preserves chunks still referenced by any retained snapshot
    (including another wiki's snapshot in a shared repository), verifies no
    residual snapshot/manifest/unreferenced wiki content, rotates the
    repository key generation through the `D-28` hierarchy, and reports
    `repacked: true`, `residueVerified: true`, `keyGenerationRotated: true`.
    Any repository failure fails that repository closed without a false
    residue-free/rotated result; no cross-tenant DB transaction atomicity is
    claimed.
  - `backup` returns backup-generation purge/repack/rotation evidence only.
    Under accepted `D-29`, `publication` owns the durable cross-tenant deletion
    tombstone and sweep-completion reporting (`tombstonePropagation`/
    `completionBlockedBy`); `backup` never claims tombstone propagation or
    global sweep completion. Deletion-privileged purge is allowed under active
    restore quarantine and is not blocked by quarantine.

### 1.6 Durable restore and quarantine state (`D-27`)

- **System/operator restore authority.** Under accepted `D-27`, `restoreStore`
  resolves the snapshot's exact `affectedWikiIds` and calls
  `IdentityPort.authorizeSystemRestore({ctx, sessionRef: operatorSessionRef,
  restoreId, affectedWikiIds})`. Only an operator-kind session yields an
  active `RestoreAuthorization` (`authorityKind: 'system_operator'`,
  `restoreId`, exact `affectedWikiIds`, `state: 'active'`, `expiresAt`); local
  owner authority is unauthorized and refused. Any refusal (including
  `forbidden`) or any uncovered affected wiki returns canonical refusal before
  activation, restore record or quarantine mutation, with no cross-tenant
  writes.
- **Durable tenant-scoped store.** `restore/quarantine-store.ts` persists
  restore records and quarantine directives in durable storage keyed by
  `(tenantId, wikiId, restoreId)` (never ephemeral process memory only). For an
  authorized restore covering every affected wiki, per-wiki `D-28` repository
  capabilities are issued/redeemed from `keyAuthorities` (defaulting to
  `[authority]`; missing owner authority/capability fails closed), and one
  atomic tenant-scoped transaction commits the restore record, the
  `RestoreQuarantineDirective` naming every affected wiki and the idempotency
  key (`restoreId`/request identity) **before** restored data can become
  visible/activated. Publication/catalog close public gates for every affected
  wiki before visibility through durable directives/fail-closed gates; no
  cross-tenant database transaction atomicity is claimed.
- **Restore record and directive.** A restore record carries `restoreId`,
  `repositoryId`, `snapshotId`, `wikiId`, `affectedWikiIds`,
  `scope: 'whole_store'`, durable quarantine state (`quarantined` per wiki),
  `createdAt`, optional `reconciledAt`, and a durable fail-closed
  `RestoreQuarantineDirective` (`restoreId`, `repositoryId`, `snapshotId`,
  `wikiId`, `affectedWikiIds`, `state: 'quarantined'`, `durable: true`,
  `persistedAt`). Quarantine enforcement is authority-independent until
  reconciliation; missing ACL reads private (`D-08`, `D-12`). The directive is
  the explicit validated mapping source for `service-api` → catalog directive:
  the mapper must preserve `restoreId`, `affectedWikiIds`, `durable: true` and
  `persistedAt` exactly; any missing/mismatched field is rejected fail-closed
  and quarantine remains active until reconciliation. `backup` never writes
  catalog rows.
- **Crash/restart recovery.** Staging is invisible until activation. A crash
  before the atomic restore/quarantine commit leaves no activation, no restore
  record and no quarantine claim; staged data is discarded and never
  listed/restored as active. A crash after commit leaves durable record and
  directive; on restart/recovery `backup` re-asserts every affected wiki as
  quarantined, refuses `writeSnapshot`/`restoreStore` with `quarantined`, and
  keeps public/restored data closed until reconciliation. Commit failure
  returns `upstream_unavailable` fail-closed with no activation/partial state.
- **Idempotent replay.** Replaying the same restore operation (`restoreId` for
  the same snapshot/wiki) returns the existing committed restore result/
  directive without duplicating records or resetting reconciliation progress. A
  new restore for a quarantined wiki is refused `quarantined`; a concurrent
  restore/fence conflict is `snapshot_conflict`.
- **Quarantine gate.** On successful restore every affected wiki is
  `quarantined`. `writeSnapshot` and `restoreStore` for a quarantined wiki
  refuse `quarantined` with no mutation; read-only `listSnapshots`,
  `verifySnapshot`, `getRestoreStatus` remain allowed; deletion-privileged
  `pruneSnapshots` is allowed. Catalog row-level quarantine and publication
  public-gate closure are owned by `catalog`/`publication` via `service-api`
  composition; `backup` returns and persists the directive and never writes
  catalog/publication rows.
- **Missing ACL and stale public rows.** `reconcileRestore` requires a
  `ResolvedAuthority` for the wiki, revalidates through
  `IdentityPort.authorizeAction`, and checks ACL presence through
  `IdentityPort.getAclRow`. Missing ACL returns `wiki_not_found` and leaves the
  wiki quarantined/private (`D-08`, `D-12`); even if pre-existing public catalog
  rows exist, the durable fail-closed quarantine directive and public-gate
  closure keep restored data withheld/private and never public. Inconsistent
  identity state fails closed with `quarantined`. On valid authority + present
  ACL, the wiki moves to `reconciled`; when all authorized affected wikis are
  reconciled the restore record is reconciled. Reconciliation never makes a
  wiki public.

## 2. Operations and validation order

Common validation order for every `BackupRepositoryPort` operation:

1. **Envelope and shape.** Validate input is a plain object with required
   fields and no unknown keys (including `secondFactor` shape when present);
   wrong type/missing/extra values return `validation_error` with `field`.
   Out-of-bounds/oversized local fields return `payload_too_large` with `field`
   (`detail.origin: 'local'`). Validate `ctx` (`requestId`, `correlationId`
   bounded by `correlation_id_bytes_max`, `surface`) before any dependency
   call. Return before state read/mutation.
2. **Wiki binding.** `wikiId` must equal `authority.wikiId`; any mismatch is
   `wiki_not_found` (no cross-tenant existence oracle). Authority shape is
   checked before any dependency call.
3. **System/operator restore authority gate (`D-27`, restoreStore only, BEFORE
   any key-capability issuance/redemption).** For `restoreStore`, resolve the
   exact `affectedWikiIds` from read-only committed snapshot metadata (no key
   capability issued or redeemed), then call
   `IdentityPort.authorizeSystemRestore` with `operatorSessionRef`, `restoreId`
   and that exact set. Local owner sessions and uncovered/refused
   authorizations return canonical refusal (including `forbidden`) with **zero**
   `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability` calls, no
   restore record, activation, quarantine mutation or cross-tenant writes.
   This step is skipped for operations other than restore.
4. **Authority revalidation.** Call `IdentityPort.authorizeAction` with the
   operation's action. `writeSnapshot`, `verifySnapshot`, `pruneSnapshots` and
   key-capability paths of `restoreStore` require **owner `key.repository`
   authority** (plus `secondFactor` matching `issueRepositoryKeyCapability`
   where required); weaker `wiki.write`/`wiki.read`/`wiki.delete` authority is
   refused. `listSnapshots`/`getRestoreStatus` use `wiki.read`;
   `reconcileRestore` uses `wiki.write`. Propagate identity refusals unchanged
   (`unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, etc.).
5. **Quarantine gate.** For `writeSnapshot` and `restoreStore`, an active
   quarantine on the wiki returns `quarantined` without mutation. Read-only
   diagnostics are allowed. Deletion-privileged `pruneSnapshots` is allowed
   under active quarantine. `reconcileRestore` proceeds to reconciliation.
6. **Key-capability gate (`D-28`).** For operations needing repository key
   material (and for restore only after step 3 system authorization succeeds),
   call `KeyCustodyPort.issueRepositoryKeyCapability` with owner
   `key.repository` authority, operation (`repository.encrypt`/`decrypt`/
   `verify`) and `secondFactor` (required for `client_escrow_wrapped`), then
   `redeemRepositoryKeyCapability` with a backup-constructed internal-only ctx
   (`surface: 'internal'`). Missing/refused capability is `key_unavailable`;
   propagate `escrow_factor_required`/`forbidden`/`key_unavailable`. Never
   accept/log/return raw `keyMaterial`, capability IDs or proof material;
   `public` uses explicit `public_managed` handling and skips client escrow; no
   server-side client content decryption claim.
7. **Input bounds and references.** Validate operation-specific fields
   (repository binding, cursor/limit, scope, prune selector, expected
   provenance) before side effects. Unknown/foreign snapshot/restore IDs
   resolve to `snapshot_not_found` (indistinguishable); malformed syntax is
   `validation_error` with exact field; malformed/foreign cursor is
   `cursor_invalid`.
8. **Lease/fence and deletion-window gate.** Mutating operations acquire the
   durable distributed repository lease and fencing token; base mismatch or
   fence conflict returns `snapshot_conflict` with no commit. For
   `deleted_wiki_generations`, read local deletion state and require the
   `retention_window_days` window elapsed; pre-window purge refuses `forbidden`
   (`subject: 'deletion.retention_window'`) with no mutation. Explicit prune is
   allowed under quarantine.
9. **Operation execution.** Perform dependency reads/writes atomically; map
   faults per §3; catch unexpected failures as `internal_error` with redacted
   log, never uncaught throw/unhandled rejection.
10. **Outcome and log.** Exactly one structured log per success, deferral or
    refusal; refusal is inert (no state mutation). Log detail serialized size
    is bounded by `log_detail_bytes_max`.

### 2.1 `writeSnapshot`

- All applicable steps pass (step 3 restore gate not applicable); caller
  carries owner `key.repository` authority (plus `secondFactor` where required
  for `client_escrow_wrapped`; weaker `wiki.write` refused). Call
  `GnosisExportPort.pullExportSnapshot({ctx, authority, wikiId, posture})`.
  For `posture: 'additive'`, additive `deferred` is returned as `{status:
  'deferred', refusal: 'upstream_unavailable', retryAfterMs?}` with deferral
  log and no repository mutation. Direct posture propagates upstream refusals
  including `upstream_unavailable`; a timeout bounded by
  `request_timeout_seconds` maps to `upstream_unavailable` (additive deferral
  on additive path).
- Validate returned `ExportSnapshot`: non-empty wiki identity matching
  `wikiId`, non-empty `watermark`, `format: 'provident-graph/1'`,
  `formatVersion: 1`, valid `perItemRevisions` entries, non-negative integer
  counts, valid `capturedAt`. Any shape/provenance/format/version/item-kind
  check failure is `snapshot_integrity_failed` with exact `field`
  (`provenance`, `format`, `formatVersion`, `watermark`, `perItemRevisions`,
  `counts`, `kind`) and no repository mutation. Unknown string item kinds are
  ignored and counted in `ignoredUnknown`. Under `D-22`, large documents are
  accepted via pagination; no per-page byte bound is assumed or promised.
  Upstream `payload_too_large` from total staging/pages bound breach is
  propagated unchanged (`detail.origin: 'gnosis-sync'`), distinct from local
  `payload_too_large` (`detail.origin: 'local'`).
- Acquire `D-28` `repository.encrypt` capability (owner `key.repository`
  authority; `secondFactor` for `client_escrow_wrapped`; missing factor
  `escrow_factor_required`). Check `expectedPreviousSnapshotId`
  under the lease/fence; mismatch is `snapshot_conflict` with no mutation.
  Build manifest with deterministic `createdAt`; encrypt and write via
  `rustic_core` with CDC; commit index entry atomically.
  `fault.backup.repository_write` or commit failure returns deferral (additive)
  or `upstream_unavailable` (direct), never `written`; partial data never
  visible.
- On success return `{status: 'written', snapshot}` with redacted audit log.
  Client-encrypted wikis are backup-only (`D-25`): write succeeds normally
  through the capability; no index/vector-store or publication claim is made.
  `public` uses `public_managed` repository key handling and never requires
  client escrow.

### 2.2 `verifySnapshot`

- Validate shape/wiki/quarantine read allowed; require owner `key.repository`
  authority (plus `secondFactor` when required; weaker `wiki.read` refused);
  validate `snapshotId` syntax and optional `expectedProvenance` shape. Resolve
  snapshot: unknown or foreign snapshot ID both return `snapshot_not_found`
  (`field: 'snapshotId'`)
  — no existence oracle; malformed syntax is `validation_error` (`field:
  'snapshotId'`).
- Acquire `D-28` `repository.verify` capability; read snapshot
  index/manifest/repository content; read fault is `upstream_unavailable`.
  Verify `rustic_core` integrity and manifest integrity/version; verify
  manifest `provenance` equals stored provenance and matches supplied
  `expectedProvenance` (wiki/watermark/format/formatVersion).
- Tampered content/integrity failure, provenance/format-version mismatch or
  wrong snapshot is `snapshot_integrity_failed` with exact `field`
  (`snapshotId`, `provenance`, `format`, `formatVersion`, `watermark`,
  `expectedProvenance` as applicable); no mutation.
- On success return `SnapshotVerification` with validated manifest and
  deterministic `checkedAt`.

### 2.3 `listSnapshots`

- Validate shape, wiki binding, authorize `wiki.read`, repository binding,
  `limit` (integer in `[1, api_page_size_max]`; default `api_page_size_default`)
  and cursor shape/binding.
- Malformed, tampered or foreign cursor (different repository/wiki/filter)
  returns `cursor_invalid` (`field: 'cursor'`) — never a silent restart.
- Read committed index in deterministic order (creation order then opaque
  snapshot ID); read faults are `upstream_unavailable`. Return summaries with
  wiki/watermark/format/version/counts and either an opaque `nextCursor` or
  `null`. No mutation.

### 2.4 `pruneSnapshots`

- Validate shape/wiki/quarantine gate; require owner `key.repository` authority
  (plus `secondFactor` when required; weaker `wiki.write`/`wiki.delete` refused)
  and deletion authorization as applicable (`wiki.delete`). A mismatched
  authority is `wiki_not_found`; insufficient authority is `forbidden`. Validate
  `mode`, repository binding and selector.
- `explicit_snapshots`: require non-empty unique `snapshotIds`; malformed ID
  syntax is `validation_error` (`field: 'snapshotIds'`); unknown/foreign
  snapshot IDs are `snapshot_not_found` (`field: 'snapshotIds'`). Check
  optional `expectedLatestSnapshotId` under the durable lease/fence; mismatch
  is `snapshot_conflict` (`field: 'expectedLatestSnapshotId'`). Acquire
  capability if repack needs material (`repository.verify`/`encrypt`); remove
  named references, physically prune/repack unreferenced chunks (preserving
  shared chunks referenced by retained snapshots), verify residue, and return
  `PruneResult` `{mode: 'explicit_snapshots', repositoryId,
  deletedSnapshotIds, remainingSnapshotCount, repacked: true,
  residueVerified: true, keyGenerationRotated: false}`. Write/read fault is
  `upstream_unavailable`; no silent success/partial visibility; allowed under
  active quarantine.
- `deleted_wiki_generations`: validate shape/authority/mode and read local
  tenant deletion state through `IdentityPort.getTenantRecord`. Before
  `retention_window_days = 30` (configurable documented default) is elapsed:
  return `ok: false`, `refusal: 'forbidden'`, `subject:
  'deletion.retention_window'` with no snapshot deletion, repack, rotation or
  index mutation. At/after the window: publication deletion-sweep caller
  invokes through `BackupRepositoryPort`; omit `repositoryId` to enumerate
  every bound repository for the tenant/wiki; purge generations, physically
  prune/repack with shared-chunk preservation, verify residue, rotate
  repository key generation through `D-28`, and return one
  `RepositoryPruneResult` per repository (`repacked: true`, `residueVerified:
  true`, `keyGenerationRotated: true`). `backup` returns backup-generation
  evidence only; `publication` owns durable tombstone and global sweep
  completion under `D-29`; no cross-tenant transaction atomicity is claimed.
  Deletion-privileged purge is not blocked by active quarantine.

### 2.5 `restoreStore`

- Validate shape, wiki binding, quarantine gate, `scope === 'whole_store'`
  (any other value `validation_error`, `field: 'scope'`; per-wiki import not
  designed), `snapshotId`, `restoreId`, `operatorSessionRef` and optional
  `repositoryId`/`secondFactor` shapes.
- Resolve snapshot metadata/read-only restore plan to determine exact
  `affectedWikiIds` (unknown/foreign `snapshotId` both `snapshot_not_found`
  (`field: 'snapshotId'`); malformed syntax `validation_error`; read fault
  `upstream_unavailable`; tamper/integrity/provenance/format mismatch
  `snapshot_integrity_failed` with exact field; no key capability issued or
  redeemed). **Before any key-capability issuance/redeem**, call
  `IdentityPort.authorizeSystemRestore` with `operatorSessionRef`, `restoreId`
  and that exact set. Local owner authority and uncovered/refused
  authorizations return canonical refusal (including `forbidden`) with zero
  `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability` calls and no
  activation, restore record or quarantine mutation, with no cross-tenant
  writes. No `fault.gnosis.import` call is made (`D-16`, `EX-06`).
- After system authorization succeeds, require owner `key.repository` authority
  (plus `secondFactor` when required; `keyAuthorities` per affected wiki,
  defaulting to `[authority]`) and acquire `D-28` `repository.decrypt`
  capabilities (`issueRepositoryKeyCapability` → `redeemRepositoryKeyCapability`
  internal ctx). Missing authority/capability fails closed with no activation or
  mutation. Acquire durable repository lease/fence (`snapshot_conflict` on
  conflict), stage whole-store restore to fresh target, verify
  integrity/provenance. Commit in one atomic tenant-scoped durable transaction
  the restore record + durable fail-closed quarantine directive for every
  affected wiki + idempotency key **before** activation/visibility;
  publication/catalog close public gates for every affected wiki before
  visibility through durable directives/fail-closed gates; exact directive
  mapping preserves `restoreId`/`affectedWikiIds`/`durable`/`persistedAt` with
  mismatch rejection fail-closed; no cross-tenant DB transaction atomicity is
  claimed. Commit failure returns `upstream_unavailable` with no
  activation/partial record; `fault.backup.restore` returns
  `upstream_unavailable`, discards staging, creates no restore record/quarantine
  state. Crash before commit leaves no activation/record; crash after commit
  leaves quarantine active and recovery re-asserts it; replay of same restore
  returns existing result idempotently.
- On success return `RestoreResult` with `state: 'quarantined'`,
  `scope: 'whole_store'`, `affectedWikiIds`, durable `quarantine` directive,
  provenance and deterministic `restoredAt`. Quarantine is
  authority-independent until reconciliation; pre-existing/stale public rows
  remain closed/withheld; missing ACL reads private (`D-08`, `D-12`). Client-
  encrypted wiki restore works normally through `D-28` (`D-25`); no
  index/vector-store/publication claim is made.

### 2.6 `getRestoreStatus` and `reconcileRestore`

- `getRestoreStatus`: validate shape, wiki binding, authorize `wiki.read`;
  resolve restore record: unknown/foreign `restoreId` both `snapshot_not_found`
  (`field: 'restoreId'`); malformed syntax `validation_error` (`field:
  'restoreId'`). Return status including `affectedWikiIds`,
  `quarantinedWikiIds`, `reconciledWikiIds` and durable `quarantine` directive.
- `reconcileRestore`: validate shape, wiki binding, authorize `wiki.write`
  through `IdentityPort`; resolve restoreId (`snapshot_not_found` for
  unknown/foreign, `validation_error` for malformed); check ACL presence
  through `IdentityPort.getAclRow` for the authorized principal. Missing ACL
  keeps wiki quarantined/private and refuses `wiki_not_found`; inconsistent
  authorized+null row fails closed `quarantined`. Quarantine stays
  authority-independent until reconciliation. On success mark only that wiki
  `reconciled` with deterministic `reconciledAt`; when all authorized affected
  wikis are reconciled mark restore record reconciled. Idempotent for an
  already-reconciled wiki without extra mutation. Never changes visibility to
  public.

## 3. Failure handling

| Condition | Additive `writeSnapshot` | Direct operation | State effect | Canonical refusal / outcome |
| --- | --- | --- | --- | --- |
| Gnosis export unavailable (`fault.gnosis.export` via port) or timeout | `deferred` outcome | `upstream_unavailable` refusal | none | `upstream_unavailable` (`EX-02` narrow additive rule) |
| Repository write/commit unavailable (`fault.backup.repository_write`) | `deferred` outcome | `upstream_unavailable` refusal | none; partial invisible/cleaned | `upstream_unavailable`; never `written` |
| Repository read unavailable (`fault.backup.repository_read`) | `deferred` when on write path | `upstream_unavailable` refusal | none | `upstream_unavailable` |
| Restore fault (`fault.backup.restore`) or durable commit failure | n/a | `upstream_unavailable` refusal | staging discarded; no restore/quarantine activation | `upstream_unavailable` |
| Tampered snapshot/repository integrity or provenance/format failure | n/a | `snapshot_integrity_failed` refusal | none | `snapshot_integrity_failed` with exact `field` |
| Wrong/mismatched snapshot or expected provenance | n/a | `snapshot_integrity_failed` refusal | none | `snapshot_integrity_failed` (`field: 'expectedProvenance'`/`'snapshotId'`) |
| Unknown or foreign snapshot/restore ID | n/a | `snapshot_not_found` refusal | none | `snapshot_not_found` (`field: 'snapshotId'`/`'restoreId'`), indistinguishable |
| Concurrent write/prune/restore base or lease/fence conflict | n/a (serialized) | `snapshot_conflict` refusal | none; no commit | `snapshot_conflict` (`field` base/fence) |
| Key capability missing/unusable (`key_unavailable`) | propagate refusal (not availability deferral) | propagate refusal | none | `key_unavailable` |
| Escrow recovery factor missing/invalid | propagate identity refusal | propagate refusal | none | `escrow_factor_required` |
| Restore without system/operator authority, local owner, or uncovered affected wiki (`D-27`) | n/a | canonical refusal from identity (including `forbidden`) | zero key-capability issuance/redemption; no activation, restore record, quarantine mutation or cross-tenant writes | propagated refusal / `forbidden` |
| Weak authority (`wiki.write`/`wiki.read`/`wiki.delete` without owner `key.repository`) or missing `secondFactor` | propagate refusal/`escrow_factor_required` (not deferral) | propagate refusal | no capability issuance/redeem, no repository mutation | `forbidden` / `escrow_factor_required` |
| Missing ACL at restore/reconcile or stale public rows | n/a | `wiki_not_found` / fail-closed `quarantined` | no release; durable directive/quarantine stays; reads private; no public exposure | `wiki_not_found` / `quarantined` |
| Active quarantine on write/restore | n/a | `quarantined` refusal | none | `quarantined`; prune with `wiki.delete` allowed |
| D-17 pre-window hard-delete/finalize/purge | n/a | `forbidden` refusal | no purge/rotation/mutation | `forbidden` (`subject: 'deletion.retention_window'`) |
| D-17 post-window purge/repack/rotation | n/a | proceeds | deletes generations, repacks, verifies residue, rotates key generation | evidence `RepositoryPruneResult`; publication owns tombstone/sweep completion (`D-29`) |
| Malformed/invalid input | `validation_error` with field | same | none | `validation_error` |
| Oversized local input | `payload_too_large` (`origin: 'local'`) | same | none | `payload_too_large` |
| Upstream `payload_too_large` (total staging/pages bounds, `D-22`) | propagate unchanged (`origin: 'gnosis-sync'`) | same | none | `payload_too_large` |
| Client-encrypted wiki backup/restore (`D-25`) | normal write via `D-28` | normal verify/restore via `D-28` | no index/vector-store/plaintext projection; publication refused elsewhere | normal outcomes; publish paths return `encryption_lift_required` outside backup |
| Unexpected internal failure | refusal (or deferral only if availability path) | `internal_error` | none | `internal_error`, no throw/stack trace |
| Gnosis import fault | never invoked | never invoked | none | reserved `fault.gnosis.import` (`D-16`, `EX-06`) |

Rules:

- **Upstream unavailable defers, never errors** on the additive path
  (`D-15`, `EX-02` narrow additive rule): `ok: true`, `status: 'deferred'`,
  `refusal: 'upstream_unavailable'` (plus optional `retryAfterMs`), no
  repository mutation, structured deferral log. Non-availability refusals
  (validation, payload, forbidden, key, quarantine, integrity, conflict) are
  never masked as deferral.
- **Write failure no silent success:** the writer never returns `written` or
  alters committed index on any write/commit/read fault. Partial staged chunks
  are invisible; later list/verify never observe them.
- **Restore is fail-closed and authority-checked:** system/operator
  authorization covering every affected wiki is required before any record/
  activation/quarantine mutation; authorized restore commits durable directive
  before visibility; restart re-asserts quarantine; missing/revoked authority,
  missing ACL, stale public rows or commit failure cannot release or bypass
  quarantine/private posture.
- **Tamper/wrong snapshot and ID privacy:** integrity/provenance/format
  failure refuses `snapshot_integrity_failed`; unknown/foreign snapshot and
  restore IDs both return `snapshot_not_found`, indistinguishable.
- **Conflict:** base/fence/lease mismatch returns `snapshot_conflict` with no
  state committed.
- **No uncaught throw/unhandled rejection:** all internal exceptions caught and
  mapped to `internal_error` (or specific canonical refusal where determined)
  with redacted logs within `log_detail_bytes_max`.

## 4. Persistence and security boundaries

- **Repository format/encryption:** restic-format repository written by
  embedded `rustic_core`; client-side encryption by construction (`D-09`);
  content-defined chunking mandatory (`D-09`); stock `restic` restore is the
  compatibility oracle. Key hierarchy is accepted `D-28`: per-wiki repository
  key under deployment/repository master key; `client_owned` vs
  `public_managed`; escrow second factor; no raw key logging/API envelopes;
  no impossible client-content server decryption claim.
- **Key custody:** per-wiki key metadata and scoped capability only through
  `KeyCustodyPort` (`getKeyRecord`, `releaseEscrowKey`,
  `issueRepositoryKeyCapability`, `redeemRepositoryKeyCapability`); redemption
  uses in-process `surface: 'internal'`; `backup` never initializes/destroys
  keys, never logs/returns `keyMaterial`, never stores key material in
  repository metadata. `public` uses explicit `public_managed` handling and
  never requires client escrow (`D-02`, `D-28`).
- **Repository binding:** opaque `repositoryId`; raw bucket URL, credentials,
  host path, DSN and endpoint are deployment configuration outside the port and
  never logged. Reference S3 options and optional managed S3 are context from
  `D-09`, configured by `deployment-licence`; no storage choice is added here.
  `D-21` keeps one DB per tenant on a shared cluster with revisit trigger own
  region + own blast radius.
- **Derived-copy boundary:** snapshots are derived from Gnosis export artifacts
  and carry provenance; `backup` never mutates Gnosis or claims engine
  authority (`D-05`, `docs/gnosis-required-contract.md` §3, §5).
- **Restore boundary (`D-27`):** whole-store restore only (`D-16`, `EX-06`);
  restore output is a staged/target artifact, not a Gnosis import. No per-wiki
  import path exists; `fault.gnosis.import` never invoked in P1. Restore
  requires `IdentityPort.authorizeSystemRestore` system/operator authority
  covering every affected wiki; local owner unauthorized. `backup` commits
  restore record + durable quarantine directive before visibility;
  publication/catalog close public gates before visibility; no cross-tenant DB
  transaction atomicity claim; quarantine authority-independent until
  reconciliation; missing ACL private.
- **Restore quarantine/store:** durable tenant-scoped atomic restore record +
  quarantine directive (`restoreId`, `affectedWikiIds`, `durable`,
  `persistedAt` preserved by service-api's explicit validated mapping to catalog
  directive; mismatch rejected fail-closed with quarantine remaining active);
  crash/restart recovery re-asserts quarantine; idempotent replay;
  catalog/publication enforcement via composition; missing ACL reads private
  (`D-08`, `D-12`); no public fallback/stale public row exposure.
- **Deletion/retention boundary (`D-17`, `D-29`):** explicit snapshot pruning
  includes physical prune/repack/residue verification and is allowed under
  quarantine; deleted-wiki generation sweep follows `retention_window_days = 30`
  configurable window, refuses pre-window `forbidden` `subject:
  'deletion.retention_window'`, and post-window purges/repacks/rotates across
  bound repositories; publication owns durable cross-tenant tombstone and
  global sweep completion; backup returns generation evidence only.
- **Client-encrypted backup-only boundary (`D-25`):** backup/restore works
  normally; Zodiac does not index/vector-store client-encrypted wikis or make
  a plaintext projection; client owns vector indexing; publication refused with
  `encryption_lift_required` outside backup until identity lifts encryption to
  `public`; after lift normal public rules apply.
- **Bounds:** list page limits from `api_page_size_default`/`api_page_size_max`;
  `log_detail_bytes_max` for structured log detail; `correlation_id_bytes_max`
  for ctx IDs; `request_timeout_seconds` operation deadline;
  `rate_limit_requests_per_minute` deployment-configurable edge bound;
  `json_request_body_bytes_max` baseline HTTP request-body bound enforced by
  `service-api`. Under `D-22`, `gnosis_export_page_bytes_max` is
  `not_applicable` (pagination handles large documents; no per-page byte bound
  promise); upstream `gnosis_export_staged_bytes_max` (268435456 bytes) and
  `gnosis_export_pages_max` (10000 pages) are enforced by `gnosis-sync` and
  surface `payload_too_large` on breach.

## 5. Test seams and fixtures

- **Stock `restic` oracle:** integration harness runs stock `restic` inspect
  and restore against a repository written through `rustic_core`, asserting
  restorability and provenance fields (wiki/watermark/format version/per-item
  revision) match the exported snapshot and the defined `D-28` key source
  (`client_owned`/`public_managed` fixture key material kept out of logs/API
  envelopes).
- **Repository fixture:** in-process `rustic_core` repository plus optional
  S3-compatible fixture (Garage/SeaweedFS context, managed S3 optional) behind
  opaque `repositoryId` binding; supports physical chunk inspection/repack
  residue scans and shared-chunk fixtures across snapshots/wikis; no external
  network required.
- **Durable store/lease fixtures:** injectable durable tenant-scoped restore/
  quarantine store and durable repository lease store with crash-point
  injection (before commit, after commit before response, commit failure),
  restart recovery, idempotent replay and multi-process/fake-worker lease
  contention/expiry/takeover with monotonic fencing tokens; deletion-window
  clock fixture around the 30-day default/configurable window.
- **Dependency fakes:** `IdentityPort`, `KeyCustodyPort`, `GnosisExportPort`
  faked strictly to declared interfaces; scripted export snapshots (including
  arbitrarily large documents under `D-22` and total-staging bound
  `payload_too_large`), watermark/format failures, missing ACL rows, key states,
  escrow outcomes; operator-kind and local-owner sessions for
  `authorizeSystemRestore` (operator covering every affected wiki succeeds;
  local owner unauthorized); `issueRepositoryKeyCapability`/
  `redeemRepositoryKeyCapability` fixture issuing scoped capabilities and
  in-process material (`client_owned`/`public_managed`, escrow second factor)
  with sentinels asserting no raw key/capability/proof logging or API envelope.
- **Fault seam:** canonical fault points `fault.backup.repository_write`,
  `fault.backup.repository_read`, `fault.backup.restore`,
  `fault.gnosis.import`; plus Gnosis export fault driven through
  `GnosisExportPort` fake; deterministic by operation/call index including
  mid-write/partial-upload and mid-restore failures.
- **Deterministic clock and IDs:** injected clock fixes timestamps and the
  D-17 window boundary; deterministic opaque ID/cursor/fencing-token generation
  so ordering/log assertions are reproducible. Fixed opaque IDs: wiki
  `w-1`/`w-2`, tenant `t-1`, repositories `repo-1`/`repo-2`, snapshots `s-1`..,
  restores `r-1`.
- **Log capture:** structured log sink asserts canonical fields, severity,
  redaction, `log_detail_bytes_max` bound and exactly-one-log-per-outcome;
  asserts no throw/unhandled rejection.

## 6. Observability

Structured log schema: `level`, `subsystem` (`backup`), `event`, `operation`,
`refusal`, `correlationId`/`requestId`, `subject`/`field` and redacted `detail`
(serialized size <= `log_detail_bytes_max`). Exactly one log per outcome:
success audit events at `info`, additive deferrals at `warn` with `refusal:
'upstream_unavailable'` and redacted `detail.reason`/`retryAfterMs`, refusals
at `warn` (client/input/state/conflict/integrity/window) or `error`
(upstream/internal) with canonical refusal name, `field`/`subject` and redacted
detail. Local `payload_too_large` carries `detail.origin: 'local'`; upstream
propagation carries `detail.origin: 'gnosis-sync'` (outcome refusal identical).
Deferral is recorded, not an error outcome.

Event names (stable, subsystem `backup`): `backup.snapshot.written`,
`backup.snapshot.deferred`, `backup.snapshot.verified`,
`backup.snapshot.listed`, `backup.snapshot.pruned`,
`backup.restore.completed`, `backup.restore.reconciled`,
`backup.restore.status`, `backup.refusal`. Recovery re-emits
`backup.restore.completed` with `detail.recovered: true` and no secrets.

Never log or persist unencrypted: secrets, per-wiki keys, `keyMaterial`,
scoped capability handles/IDs, passphrases, second-factor proofs, escrow
wrapped material, capability tokens, cookies, raw host paths/DSNs/object URLs/
credentials, request bodies, snapshot item payloads, raw Gnosis pages,
ciphertext dumps or stack traces to clients. Allowed redacted detail: opaque IDs
(`wikiId`, `tenantId`, `repositoryId`, `snapshotId`, `restoreId`),
correlation/request IDs, operation/refusal fields, counts, `retryAfterMs`,
reason codes, origin marker and redacted error classes; no raw exception
message that may carry a locator or secret.

## 7. Decision application and cross-component seams

- **`D-17` (accepted):** 30-day configurable soft-delete window then
  hard-delete/key/repository rotation; pre-window purge refusal `forbidden`
  `subject: 'deletion.retention_window'` no mutation; post-window purge/repack/
  rotation across bound repositories; publication consumes
  `BackupRepositoryPort` for `deleted_wiki_generations`.
- **`D-22` (accepted):** pagination handles large documents; no per-document
  cap; `gnosis_export_page_bytes_max` `not_applicable`; total staging/pages
  bounds apply upstream; no false per-page byte-bound promise.
- **`D-25` (accepted):** client-encrypted wikis backup-only; client owns vector
  indexing; no Zodiac private/external indexing/vector storage; no publication
  until identity lifts encryption (`encryption_lift_required` on publish paths
  outside backup).
- **`D-27` (accepted):** system/operator restore authority via
  `authorizeSystemRestore` covering every affected wiki; local owner
  unauthorized; atomic durable quarantine directive + public gate closure
  before visibility; quarantine authority-independent until reconciliation;
  missing ACL private; no cross-tenant DB transaction atomicity claim.
- **`D-28` (accepted):** per-wiki repository key hierarchy; scoped
  `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability` in-process
  (`surface: 'internal'`); `client_owned` vs `public_managed`; escrow second
  factor; no raw key logging/API envelopes; stock restic oracle.
- **`D-29` (accepted):** publication owns durable cross-tenant tombstone and
  sweep-completion reporting; backup returns backup-generation purge/repack/
  rotation evidence only.
- **`D-21` (accepted):** keep one database per tenant on shared cluster;
  revisit trigger own region + own blast radius; optional region from
  deployment profile.
- **Cross-component seams:** catalog row-level quarantine/indexing/vector
  storage is owned by `catalog`; publication public-gate closure and
  tombstone/sweep completion are owned by `publication`; `service-api` composes
  coordination. `backup` persists/returns durable directives and generation
  evidence and never writes sibling rows or claims cross-tenant transaction
  atomicity.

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
