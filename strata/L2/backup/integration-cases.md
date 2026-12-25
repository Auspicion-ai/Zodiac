# L2 — `backup` integration cases

**Component:** `backup` (prefix `BKP`, wave 2)
IDs use the `<PREFIX>-IT-nn` form (`BKP-IT-01` through `BKP-IT-41`). Every
invalid/failure case asserts the exact canonical refusal (or additive
`deferred` outcome), a structured redacted log with canonical fields within
`log_detail_bytes_max`, no state mutation, and no uncaught throw/unhandled
rejection. Parity classes and attack batteries are from
`strata/L1/e2e-test-plan.md` and `strata/canonical/registry.json`.
`fault.*` names are canonical `contracts.json` fault points. Accepted decisions
applied: `D-17`, `D-21`, `D-22`, `D-25`, `D-27`, `D-28`, `D-29`.

## Happy paths and controls

### BKP-IT-01 — Scheduled additive backup from a Gnosis export with restic oracle
- **Steps:** Provision tenant/wiki A (default `client_escrow_wrapped`) and
  obtain `ResolvedAuthority` (owner `key.repository`). Configure an in-process
  `rustic_core` repository binding and a `KeyCustodyPort` fixture where
  `issueRepositoryKeyCapability(operation: 'repository.encrypt', secondFactor:
  ownerProof)` returns a scoped `ScopedRepositoryKeyCapability` and
  `redeemRepositoryKeyCapability` (internal ctx) returns in-process
  `RepositoryKeyMaterial`. Script `GnosisExportPort.pullExportSnapshot` to
  return a valid `ExportSnapshot` (wiki A, watermark `42`, `format:
  'provident-graph/1'`, `formatVersion: 1`, one document and one fact with
  per-item revisions, counts `documents: 1, facts: 1, ignoredUnknown: 0`). Call
  `writeSnapshot({ctx, authority, wikiId: A, posture: 'additive',
  expectedPreviousSnapshotId: null, secondFactor: ownerProof})`; caller
  carries owner `key.repository` authority plus `secondFactor` (not weaker
  `wiki.write`).
- **Expected:** `ok: true`, `status: 'written'`; `SnapshotRecord` has
  `repositoryFormat: 'restic'`, `chunking: 'content-defined'`, `encryption:
  'client-side'`; manifest carries wiki A, watermark `42`, format/version,
  per-item revisions and counts; `previousSnapshotId: null`. Stock `restic` CLI
  inspects and restores the repository using the defined key source; restored
  provenance equals export provenance. No raw key/`keyMaterial`/capability ID
  appears in metadata, outcomes or logs; no Gnosis write/`/changes` call is
  made. `D-25` backup-only/no-index behavior and `D-28` key hierarchy apply.
- **Log:** one `info` event `backup.snapshot.written`, subsystem `backup`,
  operation `writeSnapshot`, `correlationId`/`requestId` from `ctx`, opaque
  `repositoryId`/`snapshotId`; bounded redacted `detail` with no payload/key/
  capability material/raw locator.
- **Attack/parity:** `AV-11`, `AV-15`; `ATK-E2E-06`, `ATK-E2E-08`;
  `P1-PARITY`.

### BKP-IT-02 — Verify committed snapshot and expected provenance
- **Steps:** Call `verifySnapshot` for the BKP-IT-01 snapshot with
  `expectedProvenance: { wikiId: A, watermark: '42', format:
  'provident-graph/1', formatVersion: 1 }`, owner `key.repository` authority,
  `secondFactor: ownerProof`, and a valid `D-28` `repository.verify` capability
  (issue/redeem in-process; not weaker `wiki.read`).
- **Expected:** `ok: true`, `verified: true`; manifest matches; deterministic
  `checkedAt` from injected clock; repository unchanged.
- **Log:** one `info` event `backup.snapshot.verified`, subsystem `backup`,
  operation `verifySnapshot`, ctx ids, redacted detail, no item content/raw key.
- **Attack/parity:** `AV-13`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-03 — List snapshots with bounded deterministic pagination
- **Steps:** Commit three snapshots for wiki A. Call `listSnapshots` with no
  limit (expect default `api_page_size_default`), then with `limit: 2` and
  follow returned `nextCursor`; also call with `limit: api_page_size_max`.
- **Expected:** deterministic ordering; default returns up to 50; `limit: 2`
  returns two items and non-null opaque cursor, next page one item with
  `nextCursor: null`; `limit: api_page_size_max` (100) accepted. No mutation;
  no cross-wiki snapshots.
- **Log:** one `info` event `backup.snapshot.listed` per call, subsystem
  `backup`, operation `listSnapshots`, ctx ids, redacted detail.
- **Attack/parity:** `AV-02`, `AV-10`; `ATK-E2E-01`, `ATK-E2E-07`;
  `P1-PARITY`.

### BKP-IT-04 — Explicit snapshot prune with physical repack by `wiki.delete`
- **Steps:** Commit three snapshots for wiki A; configure one chunk shared with
  retained snapshot of wiki B and one unique to S1. Obtain authority with owner
  role (`key.repository` for key capability/repack and deletion authority); call
  `pruneSnapshots({ctx, authority: ownerKeyRepoAuthority, wikiId: A, mode:
  'explicit_snapshots', snapshotIds: [S1], expectedLatestSnapshotId: S3,
  secondFactor: ownerProof})`; weaker `wiki.write` is not accepted.
- **Expected:** `ok: true`; `mode: 'explicit_snapshots'`; `deletedSnapshotIds:
  [S1]`; `remainingSnapshotCount: 2`; `repacked: true`; `residueVerified:
  true`; `keyGenerationRotated: false`. Repository scan shows S1 manifest/index
  entry absent and S1-unique unreferenced chunk physically removed; shared
  chunk retained for S2/B; stock `restic` restores S2/S3.
- **Log:** one `info` event `backup.snapshot.pruned`, subsystem `backup`,
  operation `pruneSnapshots`, ctx ids, opaque S1 id, redacted detail.
- **Attack/parity:** `AV-07`, `AV-13`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-05 — System/operator whole-store restore with durable quarantine directive
- **Steps:** Commit snapshot S1 for wiki A via BKP-IT-01. Configure
  `IdentityPort.authorizeSystemRestore` fixture with an operator-kind session
  covering exact `affectedWikiIds: [A]` for `restoreId: r-1`, and D-28
  `repository.decrypt` capability fixture (owner `key.repository` authority +
  `secondFactor`). Call `restoreStore({ctx, restoreId: r-1,
  operatorSessionRef, authority: ownerKeyRepoAuthority, wikiId: A, snapshotId:
  S1, scope: 'whole_store', secondFactor: ownerProof})` with fresh target.
  Query `getRestoreStatus`. Assert the key-capability fixture records zero
  issue/redeem calls until `authorizeSystemRestore` succeeded.
- **Expected:** `ok: true`; `RestoreResult` has `restoreId: r-1`, `scope:
  'whole_store'`, `state: 'quarantined'`, `affectedWikiIds: [A]`, provenance
  matching S1, deterministic `restoredAt`, and durable `quarantine` directive
  (`state: 'quarantined'`, `durable: true`, `persistedAt`).
  `authorizeSystemRestore` was validated **before any key-capability
  issuance/redemption** and returned active `authorityKind: 'system_operator'`
  covering every affected wiki; local owner authority is not accepted; zero
  capability calls occurred before authorization success. The durable
  tenant-scoped store
  commits restore record + directive atomically before restored data becomes
  visible; publication/catalog public gates closed for every affected wiki
  before visibility through composition; no cross-tenant DB transaction
  atomicity is claimed. Status lists `quarantinedWikiIds: [A]`,
  `reconciledWikiIds: []` and durable directive. Stock `restic` restore oracle
  matches S1; no Gnosis import (`fault.gnosis.import` count 0); no per-wiki
  import; `D-25` backup-only behavior.
- **Log:** one `info` event `backup.restore.completed`, subsystem `backup`,
  operation `restoreStore`, ctx ids, opaque restore/snapshot ids, redacted
  detail; no item payloads/keys/keyMaterial/capability IDs/operator session.
- **Attack/parity:** `AV-12`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-06 — Reconcile restore releases quarantine after ACL/authority check
- **Steps:** After BKP-IT-05, ensure ACL row for owner exists in `IdentityPort`
  fixture. Call `reconcileRestore({ctx, authority: restoredOwnerAuthority,
  wikiId: A, restoreId: r-1})`.
- **Expected:** `IdentityPort.authorizeAction` succeeds and `getAclRow`
  returns non-null; `ok: true`, `state: 'reconciled'`, deterministic
  `reconciledAt`; status shows `reconciledWikiIds: [A]`, empty
  `quarantinedWikiIds`; subsequent `writeSnapshot` for A allowed (no
  `quarantined` refusal). Quarantine was authority-independent until
  reconciliation; second reconcile idempotent without duplicate audit/mutation.
- **Log:** one `info` event `backup.restore.reconciled`, subsystem `backup`,
  operation `reconcileRestore`, ctx ids, redacted detail.
- **Attack/parity:** `AV-12`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-07 — Encryption-level posture with `D-28` repository key hierarchy
- **Steps:** Provision `public` wiki B (`repositoryKeySource: 'public_managed'`)
  and `client_escrow_wrapped` wiki A (`client_owned`). Configure
  `KeyCustodyPort.getKeyRecord` metadata; `issueRepositoryKeyCapability` for A
  requiring owner second factor; for B using explicit `public_managed`
  handling; `redeemRepositoryKeyCapability` (internal ctx) returns in-process
  material for exact operation. Call `writeSnapshot` for each with
  `posture: 'direct'` and valid export snapshots.
- **Expected:** both `ok: true`, `status: 'written'`; A uses `client_owned`
  scoped `repository.encrypt` capability with owner second factor and active
  key metadata; B uses `public_managed` explicit handling without client
  escrow; repository content remains client-side encrypted/CDC via the scoped
  operation; no raw key/`keyMaterial`/capability ID in logs, outcomes, API
  envelopes or metadata; stock restic oracle works with defined key source; no
  server-side decryption of client content claimed beyond scoped operation.
- **Log:** `info` `backup.snapshot.written` for both, subsystem `backup`,
  operation `writeSnapshot`, redacted detail with opaque ids only.
- **Attack/parity:** `AV-01` (cross-component redaction control), `AV-13`;
  `ATK-E2E-01`, `ATK-E2E-08`; `P1-PARITY`.

### BKP-IT-08 — Unknown item kind is ignored and counted (exact outcome)
- **Steps:** Script `GnosisExportPort.pullExportSnapshot` to return a valid
  export snapshot containing one `document`, one `fact`, and one item with
  unknown string `kind: 'ontology_instance'`. Call `writeSnapshot({ctx,
  authority, wikiId: A, posture: 'additive'})`.
- **Expected:** `ok: true`, `status: 'written'`; manifest provenance counts
  `documents: 1`, `facts: 1`, `ignoredUnknown: 1`; unknown item omitted; no
  refusal; stock `restic` restores known items and provenance equals export
  provenance (`D-05`). `D-25` client-encrypted backup-only behavior: no
  index/vector-store/publication claim.
- **Log:** one `info` event `backup.snapshot.written`, subsystem `backup`,
  operation `writeSnapshot`, ctx ids, redacted detail with counts only.
- **Attack/parity:** `AV-11`, `AV-15`; `ATK-E2E-06`; `P1-PARITY`.

## Failure, boundary, race and decision cases

### BKP-IT-09 — Additive backup defers when Gnosis export is unavailable
- **Steps:** Inject `fault.gnosis.export` through the `GnosisExportPort` fake
  so `pullExportSnapshot` returns additive `deferred` (and timeout within
  `request_timeout_seconds` on a second call). Call `writeSnapshot({ctx,
  authority, wikiId: A, posture: 'additive'})`. Then call with
  `posture: 'direct'` where port returns `upstream_unavailable`.
- **Expected:** additive calls return `ok: true`, `status: 'deferred'`,
  `refusal: 'upstream_unavailable'`, no repository mutation/new snapshot.
  Direct call returns `ok: false`, `refusal: 'upstream_unavailable'` with no
  mutation. `EX-02` narrow additive rule holds (`D-15`).
- **Log:** additive: one `warn` event `backup.snapshot.deferred`, subsystem
  `backup`, operation `writeSnapshot`, `refusal: 'upstream_unavailable'`,
  ctx ids, redacted `detail.reason`/`retryAfterMs`; direct: one `error` event
  `backup.refusal`, subsystem `backup`, operation `writeSnapshot`, `refusal:
  'upstream_unavailable'`, field/subject absent, ctx ids, redacted detail; no
  throw.
- **Attack/parity:** `AV-10`; `ATK-E2E-07`; `P1-PARITY`.

### BKP-IT-10 — Repository write fault defers additive and never silently succeeds
- **Steps:** Inject `fault.backup.repository_write` after export succeeds.
  Call `writeSnapshot` additive (call 1), then direct (call 2). List snapshots
  before/after and inspect repository index.
- **Expected:** additive call returns `ok: true`, `status: 'deferred'`,
  `refusal: 'upstream_unavailable'`; direct call returns `ok: false`,
  `refusal: 'upstream_unavailable'`; neither returns `written`; index unchanged
  and no partial snapshot listed; stock `restic` repository remains consistent.
- **Log:** additive: one `warn` event `backup.snapshot.deferred`, subsystem
  `backup`, operation `writeSnapshot`, `refusal: 'upstream_unavailable'`, ctx
  ids, redacted detail; direct: one `error` event `backup.refusal`, subsystem
  `backup`, operation `writeSnapshot`, `refusal: 'upstream_unavailable'`,
  field/subject absent, ctx ids, redacted detail; no raw path/stack trace; one
  log per call.
- **Attack/parity:** `AV-10`, `AV-13`; `ATK-E2E-07`; `P1-PARITY`.

### BKP-IT-11 — Repository read fault refuses direct reads without mutation
- **Steps:** Commit S1. Inject `fault.backup.repository_read`. Call
  `listSnapshots` (call 1), `verifySnapshot` for S1 (call 2), then additive
  `writeSnapshot` needing the committed index (call 3).
- **Expected:** `listSnapshots` returns `ok: false`, `refusal:
  'upstream_unavailable'`; `verifySnapshot` returns `ok: false`, `refusal:
  'upstream_unavailable'`; additive write returns `ok: true`,
  `status: 'deferred'`, `refusal: 'upstream_unavailable'`; no state/index
  mutation; no invented list entries.
- **Log:** calls 1–2: one `error` event `backup.refusal` each with subsystem
  `backup`, operation `listSnapshots`/`verifySnapshot`, `refusal:
  'upstream_unavailable'`, field/subject absent, ctx ids, redacted detail; call
  3: one `warn` event `backup.snapshot.deferred` with `refusal:
  'upstream_unavailable'`, ctx ids, redacted detail; no throw.
- **Attack/parity:** `AV-10`; `ATK-E2E-07`; `P1-PARITY`.

### BKP-IT-12 — Restore fault leaves no restore or quarantine state
- **Steps:** Commit S1. Inject `fault.backup.restore` during `restoreStore`
  (`scope: 'whole_store'`, valid system operator authorization/restoreId r-1
  covering affected set, valid `D-28` capability fixture). Query
  `getRestoreStatus` and inspect restore staging/records.
- **Expected:** `ok: false`, `refusal: 'upstream_unavailable'`; staging
  discarded; no restore record created; no quarantine directive/state created;
  existing snapshots/index unchanged; `fault.gnosis.import` count 0.
- **Log:** one `error` event `backup.refusal`, subsystem `backup`, operation
  `restoreStore`, `refusal: 'upstream_unavailable'`, field/subject absent, ctx
  ids, redacted detail; no stack trace/host path; no throw.
- **Attack/parity:** `AV-12`, `AV-13`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-13 — Tampered snapshot or repository integrity is refused (exact)
- **Steps:** Commit S1. Mutate a repository chunk/manifest byte in the
  repository fixture. Call `verifySnapshot` (call 1) and `restoreStore` for S1
  (call 2) with valid authorities/capability/r-1 authorization.
- **Expected:** both return `ok: false`, `refusal: 'snapshot_integrity_failed'`,
  `field: 'snapshotId'`; no verification success, no restore record/quarantine
  mutation, no snapshot/index change.
- **Log:** one `warn` event `backup.refusal` per call, subsystem `backup`,
  operation `verifySnapshot`/`restoreStore`, `refusal:
  'snapshot_integrity_failed'`, `field: 'snapshotId'`, ctx ids, redacted detail
  (no ciphertext/payload dump); no throw.
- **Attack/parity:** `AV-13`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-14 — Provenance mismatch, wrong snapshot and foreign ID refusal
- **Steps:** Commit S1 for wiki A and S2 for wiki B. (a) Call `verifySnapshot`
  / `restoreStore` for S1 with `expectedProvenance.watermark` not `'42'`;
  (b) call `verifySnapshot`/`restoreStore` for S1 using authority for wiki B
  and `wikiId: B` (foreign snapshot ID); (c) call with shape-valid nonexistent
  snapshot ID; compare (b)/(c) oracle.
- **Expected:** (a) `ok: false`, `refusal: 'snapshot_integrity_failed'`,
  `field: 'expectedProvenance'`; (b)/(c) both `ok: false`, `refusal:
  'snapshot_not_found'`, `field: 'snapshotId'` — indistinguishable outcome/log
  structure (except correlation/request ids), no existence oracle; all with no
  mutation and no restore/quarantine record.
- **Log:** (a) one `warn` event `backup.refusal`, subsystem `backup`, operation
  `verifySnapshot`/`restoreStore`, `refusal: 'snapshot_integrity_failed'`,
  `field: 'expectedProvenance'`, ctx ids, redacted detail; (b)/(c) one `warn`
  event `backup.refusal` each, same operation, `refusal: 'snapshot_not_found'`,
  `field: 'snapshotId'`, ctx ids, redacted detail with identical structure; no
  throw.
- **Attack/parity:** `AV-02`, `AV-13`; `ATK-E2E-01`, `ATK-E2E-06`;
  `P1-PARITY`.

### BKP-IT-15 — Concurrent writes on one base commit at most one snapshot
- **Steps:** Commit S1. Run two concurrent `writeSnapshot` calls for wiki A
  both with `expectedPreviousSnapshotId: S1`, deterministic clock, valid
  distinct exports. Repeat with omitted base to confirm lease serialization.
- **Expected:** exactly one concurrent base-S1 call commits `written`; the
  other returns `ok: false`, `refusal: 'snapshot_conflict'`, `field:
  'expectedPreviousSnapshotId'`; no dual-writer overwrite/corruption; stock
  `restic` oracle passes and index has one new committed snapshot. Omitted-base
  writes serialize; no lost index update.
- **Log:** winner `info` event `backup.snapshot.written`; loser one `warn` event
  `backup.refusal`, subsystem `backup`, operation `writeSnapshot`, `refusal:
  'snapshot_conflict'`, `field: 'expectedPreviousSnapshotId'`, ctx ids of
  loser, redacted detail; no unhandled rejection.
- **Attack/parity:** `AV-10`, `AV-13`; `ATK-E2E-06`, `ATK-E2E-07`;
  `P1-PARITY`.

### BKP-IT-16 — Partial snapshot write failure is invisible and not success
- **Steps:** Inject `fault.backup.repository_write` after chunks are staged
  during additive `writeSnapshot` (call 1) and direct `writeSnapshot` (call
  2). Then call `listSnapshots`, `verifySnapshot` on the new ID if returned,
  and `restoreStore`; run stock `restic` check/restore on committed snapshots.
- **Expected:** additive call `ok: true`, `status: 'deferred'`, `refusal:
  'upstream_unavailable'`; direct call `ok: false`, `refusal:
  'upstream_unavailable'`; no `written`; `listSnapshots` excludes partial
  snapshot; committed snapshots verify/restore normally; no index entry or
  provenance manifest visible for partial write.
- **Log:** additive: one `warn` event `backup.snapshot.deferred`, subsystem
  `backup`, operation `writeSnapshot`, `refusal: 'upstream_unavailable'`, ctx
  ids, redacted detail; direct: one `error` event `backup.refusal`, subsystem
  `backup`, operation `writeSnapshot`, `refusal: 'upstream_unavailable'`,
  field/subject absent, ctx ids, redacted detail; no raw chunk path; no throw.
- **Attack/parity:** `AV-10`, `AV-13`; `ATK-E2E-06`, `ATK-E2E-07`;
  `P1-PARITY`.

### BKP-IT-17 — Restore quarantine blocks writes/restore; deletion-privileged prune allowed
- **Steps:** After BKP-IT-05 active quarantine for wiki A, call `writeSnapshot`
  (call 1) and a second `restoreStore` (call 2) for A; call `listSnapshots`
  and `verifySnapshot`; call `pruneSnapshots({ctx, authority: ownerKeyRepo,
  wikiId: A, mode: 'explicit_snapshots', snapshotIds: [S0],
  expectedLatestSnapshotId: S1, secondFactor: ownerProof})` with owner
  `key.repository` + `wiki.delete` authority (call 3).
- **Expected:** calls 1–2 return `ok: false`, `refusal: 'quarantined'` with no
  repository/restore/quarantine mutation; read-only calls succeed unchanged;
  call 3 is allowed under quarantine, returns `ok: true` with `repacked: true`,
  `residueVerified: true`, `keyGenerationRotated: false`, and does not release
  quarantine. Quarantine remains active for A.
- **Log:** calls 1–2: one `warn` event `backup.refusal` each, subsystem
  `backup`, operation `writeSnapshot`/`restoreStore`, `refusal: 'quarantined'`,
  `subject: 'restore.quarantine'`, ctx ids, redacted detail; call 3: one `info`
  event `backup.snapshot.pruned`, operation `pruneSnapshots`, ctx ids, redacted
  detail; no throw.
- **Attack/parity:** `AV-07`, `AV-12`; `ATK-E2E-03`, `ATK-E2E-06`;
  `P1-PARITY`.

### BKP-IT-18 — Missing ACL row keeps restore quarantined and private (exact)
- **Steps:** System/operator restore snapshot S1 for wiki A, then remove wiki A's
  ACL row in the `IdentityPort` fixture. Call `reconcileRestore` for A with the
  restored owner authority; also query `getRestoreStatus` and the fixture ACL
  lookup.
- **Expected:** `reconcileRestore` returns `ok: false`, `refusal:
  'wiki_not_found'`, `field: 'wikiId'`, quarantine remains active
  (authority-independent until reconciliation); status still lists A in
  `quarantinedWikiIds`; no ACL row created; missing ACL reads private
  (`defaultVisibility: 'private'`) and never public (`D-08`, `D-12`);
  `writeSnapshot` for A remains `quarantined`.
- **Log:** one `warn` event `backup.refusal`, subsystem `backup`, operation
  `reconcileRestore`, `refusal: 'wiki_not_found'`, `field: 'wikiId'`, ctx ids,
  redacted detail; no mutation; no throw.
- **Attack/parity:** `AV-02`, `AV-12`; `ATK-E2E-01`, `ATK-E2E-06`;
  `P1-PARITY`.

### BKP-IT-19 — Key unavailable, escrow-factor and `D-28` capability posture
- **Steps:** (a) For `client_no_escrow` wiki whose key/capability issuance
  returns unusable capability, call `writeSnapshot` with owner
  `key.repository` authority and `secondFactor`; (b) for
  `client_escrow_wrapped` restore, configure `issueRepositoryKeyCapability` to
  refuse when `secondFactor` is missing (`escrow_factor_required`), then
  succeed with owner `key.repository` authority, valid `secondFactor` and
  scoped `repository.decrypt` capability after system restore authorization;
  (c) for `public` wiki repeat write with explicit `public_managed` capability
  and no client escrow.
- **Expected:** (a) `ok: false`, `refusal: 'key_unavailable'`, no mutation;
  (b) missing proof -> `ok: false`, `refusal: 'escrow_factor_required'`, no
  mutation/quarantine release; valid owner proof + capability -> restore
  proceeds (quarantine state as BKP-IT-05); (c) `ok: true`, `status: 'written'`
  via `public_managed` capability; no server-side client-content decryption
  claim; no raw key/`keyMaterial`/capability ID/proof in logs, outcomes, API
  envelopes or storage. `EX-01` applies only to the `client_no_escrow`
  loss/hazard assertion, not `EX-02`.
- **Log:** (a)/(b missing): one `warn` event `backup.refusal`, subsystem
  `backup`, operation `writeSnapshot`/`restoreStore`, `refusal:
  'key_unavailable'`/`'escrow_factor_required'`, `field: 'key'`/`subject:
  'escrow.factor'` exact per subcase, ctx ids, redacted detail with no
  secondFactor/proof/wrapped/key material; (b valid)/(c): `info` success audit
  logs, redacted detail; no throw.
- **Attack/parity:** `AV-01` (redaction control), `AV-13`; `ATK-E2E-01`,
  `ATK-E2E-08`; `P1-PARITY`.

### BKP-IT-20 — Deleted-wiki generation purge follows the D-17 retention window
- **Steps:** Provision wiki A, commit S1/S2, call
  `IdentityPort.requestTenantDeletion` fixture at T0 (soft-delete). As
  `publication` deletion sweep, call `pruneSnapshots` through
  `BackupRepositoryPort` with `mode: 'deleted_wiki_generations'`, valid
  authority, `repositoryId` omitted, at T0 + 29 days (before window), then at
  T0 + `retention_window_days` (30 days default). Verify repository residue and
  key generation rotation; verify publication-owned tombstone evidence.
- **Expected:** pre-window: `ok: false`, `refusal: 'forbidden'`, `subject:
  'deletion.retention_window'`; no snapshot deletion/repack/rotation/index
  mutation. At/after window: `ok: true`, `repositories` enumeration includes
  bound repository; generations deleted, `repacked: true`, `residueVerified:
  true`, `keyGenerationRotated: true`; no residual wiki content; shared chunks
  only preserved if referenced by retained wiki. `backup` returns generation
  evidence only; `publication` owns durable cross-tenant tombstone and global
  sweep completion (`D-29`); no cross-tenant transaction atomicity claimed.
  Deletion-privileged purge under quarantine remains allowed.
- **Log:** pre-window: one `warn` event `backup.refusal`, subsystem `backup`,
  operation `pruneSnapshots`, `refusal: 'forbidden'`, `subject:
  'deletion.retention_window'`, ctx ids, redacted detail; post-window: one
  `info` event `backup.snapshot.pruned` with per-repository evidence counts, no
  raw key/chunk paths; no throw/mutation on refusal.
- **Attack/parity:** `AV-07`; `ATK-E2E-03`; `P1-PARITY`.

### BKP-IT-21 — Large documents accepted; total staging bounds and payload distinction
- **Steps:** Configure `GnosisExportPort` fake to return a valid export
  snapshot containing an arbitrarily large document (pagination handles it,
  `D-22`). Call `writeSnapshot`. Then configure upstream total staging/pages
  bound breach returning `ok: false`, `refusal: 'payload_too_large'`. Call
  `writeSnapshot`. (Local oversized input is BKP-IT-24.)
- **Expected:** call 1: `ok: true`, `status: 'written'`; no per-page/per-document
  byte bound assumed or promised (`gnosis_export_page_bytes_max`
  `not_applicable`). Call 2: `ok: false`, `refusal: 'payload_too_large'`
  propagated unchanged with no repository mutation, log distinguishes only by
  redacted `detail.origin: 'gnosis-sync'`; upstream total staging bounds
  `gnosis_export_staged_bytes_max`/`gnosis_export_pages_max` enforced by
  `gnosis-sync`.
- **Log:** call 1: one `info` `backup.snapshot.written`; call 2: one `warn`
  event `backup.refusal`, subsystem `backup`, operation `writeSnapshot`,
  `refusal: 'payload_too_large'`, field/subject absent, ctx ids, redacted detail
  with `origin: 'gnosis-sync'`; no throw/mutation.
- **Attack/parity:** `AV-10`; `ATK-E2E-07`; `P1-PARITY`.

### BKP-IT-22 — Bad repository binding configuration refused
- **Steps:** Call `writeSnapshot` (call 1) and `listSnapshots` (call 2) with
  malformed `repositoryId` (empty/non-string) and with shape-valid
  `repositoryId` not configured for tenant/wiki binding.
- **Expected:** both calls return `ok: false`, `refusal: 'validation_error'`,
  `field: 'repositoryId'`; no repository access, no mutation, no fallback to a
  default or caller-supplied locator.
- **Log:** one `warn` event `backup.refusal` per call, subsystem `backup`,
  operation `writeSnapshot`/`listSnapshots`, `refusal: 'validation_error'`,
  `field: 'repositoryId'`, ctx ids, redacted detail (no raw locator); no throw.
- **Attack/parity:** `AV-10`; `ATK-E2E-07`; `P1-PARITY`.

### BKP-IT-23 — Malformed export provenance and wrong format version refused (exact)
- **Steps:** Script `GnosisExportPort.pullExportSnapshot` to return one per
  call: (a) missing `provenance`; (b) `format: 'other'`; (c) `formatVersion:
  2`; (d) missing/empty `watermark`; (e) malformed `perItemRevisions` entry;
  (f) negative/non-integer `counts`; (g) item missing `kind`; (h) item
  non-string `kind`. Call `writeSnapshot({posture: 'direct'})` each time.
- **Expected:** every call returns `ok: false`, `refusal:
  'snapshot_integrity_failed'` with exact offending `field`: (a) `provenance`;
  (b) `format`; (c) `formatVersion`; (d) `watermark`; (e) `perItemRevisions`;
  (f) `counts`; (g)/(h) `kind`. No repository write/snapshot/index mutation.
- **Log:** each call emits one `warn` event `backup.refusal`, subsystem
  `backup`, operation `writeSnapshot`, `refusal: 'snapshot_integrity_failed'`,
  exact offending `field` above, ctx ids, redacted detail; no throw.
- **Attack/parity:** `AV-10`, `AV-11`, `AV-13`; `ATK-E2E-06`,
  `ATK-E2E-07`; `P1-PARITY`.

### BKP-IT-24 — Missing/extra/wrong-type and oversized local input refused (exact)
- **Steps:** Submit concrete malformed envelopes: `writeSnapshot` missing
  `wikiId`; `writeSnapshot` extra key `snapshotBody`; `verifySnapshot`
  `snapshotId: 42`; `listSnapshots` `limit: 0`; `pruneSnapshots` mode
  `explicit_snapshots` with empty `snapshotIds`; `restoreStore` missing
  `scope`; `getRestoreStatus` missing `restoreId`; an oversized local field on
  `writeSnapshot`; and oversized `ctx.correlationId` beyond
  `correlation_id_bytes_max`.
- **Expected:** malformed envelope cases return `ok: false`, `refusal:
  'validation_error'` with exact `field` (`wikiId`, `snapshotBody`, `snapshotId`,
  `limit`, `snapshotIds`, `scope`, `restoreId`); oversized local field cases
  return `ok: false`, `refusal: 'payload_too_large'` with exact `field` (local
  field name or `correlationId`); no dependency call/no mutation; upstream
  `payload_too_large` is distinct in BKP-IT-21.
- **Log:** every call emits one `warn` event `backup.refusal`, subsystem
  `backup`, exact operation, `refusal: 'validation_error'` or
  `'payload_too_large'`, exact `field`, ctx ids, redacted detail with
  `origin: 'local'` for payload cases; no throw.
- **Attack/parity:** `AV-10`; `ATK-E2E-07`; `P1-PARITY`.

### BKP-IT-25 — Invalid list cursor and limit refused without silent restart
- **Steps:** Commit S1/S2/S3. Call `listSnapshots` with: (a) malformed `cursor`
  string; (b) valid cursor issued for wiki B/repository filter supplied for
  wiki A; (c) `limit: 0`; (d) `limit: 101`; (e) `limit: 1.5`.
- **Expected:** (a)/(b) `ok: false`, `refusal: 'cursor_invalid'`, `field:
  'cursor'`, no silent restart/no list mutation; (c)/(d)/(e) `ok: false`,
  `refusal: 'validation_error'`, `field: 'limit'`; no state mutation.
- **Log:** one `warn` event `backup.refusal` per call, subsystem `backup`,
  operation `listSnapshots`, `refusal: 'cursor_invalid'` for (a)/(b) or
  `'validation_error'` for (c)–(e), `field: 'cursor'`/`'limit'`, ctx ids,
  redacted detail; no throw.
- **Attack/parity:** `AV-10`; `ATK-E2E-07`; `P1-PARITY`.

### BKP-IT-26 — Malformed, nonexistent and foreign snapshot/restore IDs (indistinguishable)
- **Steps:** For `verifySnapshot`, `restoreStore`, `getRestoreStatus`,
  `reconcileRestore` and `pruneSnapshots` (`explicit_snapshots`): pass (a)
  malformed ID syntax; (b) shape-valid ID that does not exist; (c) shape-valid
  ID belonging to wiki B/repository B requested under authority for wiki A;
  compare (b)/(c).
- **Expected:** (a) `ok: false`, `refusal: 'validation_error'`, `field:
  'snapshotId'`/`'restoreId'`/`'snapshotIds'`; (b)/(c) both `ok: false`,
  `refusal: 'snapshot_not_found'`, same `field` (`snapshotId`/`restoreId`/
  `snapshotIds`) — indistinguishable outcome/log structure, no cross-tenant
  existence oracle; no mutation/no restore/prune/quarantine change. Never
  `wiki_not_found` for a foreign snapshot/restore ID.
- **Log:** one `warn` event `backup.refusal` per call, subsystem `backup`,
  exact operation, canonical refusal (`validation_error` or
  `snapshot_not_found`), exact `field`, ctx ids, redacted detail; (b)/(c) log
  structures identical except ctx ids; no throw.
- **Attack/parity:** `AV-02`, `AV-10`, `AV-13`; `ATK-E2E-01`,
  `ATK-E2E-06`, `ATK-E2E-07`; `P1-PARITY`.

### BKP-IT-27 — Authority mismatch, insufficient role and hidden wiki refused
- **Steps:** For `writeSnapshot`/`verifySnapshot`/`pruneSnapshots`/
  `restoreStore`: (a) `wikiId` differs from `authority.wikiId`; (b)
  `IdentityPort.authorizeAction` returns `forbidden` for viewer write/delete;
  (c) `authorizeAction` returns `wiki_not_found` for invisible tenant wiki;
  (d) unauthenticated/expired identity outcome propagated; (e) local owner
  session passed to `restoreStore` `operatorSessionRef`; (f) caller presents
  only weaker `wiki.write`/`wiki.read`/`wiki.delete` authority (no owner
  `key.repository`) for write/verify/prune.
- **Expected:** (a) `ok: false`, `refusal: 'wiki_not_found'`, `field:
  'wikiId'`, no existence oracle; (b) `forbidden`; (c) `wiki_not_found`; (d)
  propagated identity refusal; (e) `authorizeSystemRestore` refuses local owner
  authority with canonical `forbidden` and zero key-capability
  issuance/redemption calls, no activation/record/quarantine mutation/
  cross-tenant writes; (f) `authorizeAction` refusal propagated (canonical
  `forbidden`), zero capability issue/redeem calls, no repository mutation; all
  no dependency side effects/mutation. No raw device/capability tokens or
  request bodies accepted.
- **Log:** one `warn` event `backup.refusal` per call, subsystem `backup`,
  exact operation, canonical refusal, `field: 'wikiId'` for (a),
  `field: 'authority'` for (f), subject/field as supplied for (b)–(d),
  `subject: 'restore.authority'` or propagated field for (e), ctx ids, redacted
  detail (no operator session/secondFactor); no throw.
- **Attack/parity:** `AV-02`; `ATK-E2E-01`; `P1-PARITY`.

### BKP-IT-28 — Per-wiki restore/import unsupported and import fault never invoked
- **Steps:** Call `restoreStore` with runtime-invalid `scope: 'per_wiki'`.
  Instrument `fault.gnosis.import` counter. Inspect port surface for absence of
  per-wiki import operation.
- **Expected:** `ok: false`, `refusal: 'validation_error'`, `field: 'scope'`;
  no restore record/quarantine change; `fault.gnosis.import` invocation count
  0 (`D-16`, `EX-06` whole-store restore only).
- **Log:** one `warn` event `backup.refusal`, subsystem `backup`, operation
  `restoreStore`, `refusal: 'validation_error'`, `field: 'scope'`, ctx ids,
  redacted detail; no throw.
- **Attack/parity:** `AV-15`; `ATK-E2E-08`; `P1-PARITY`.

### BKP-IT-29 — No secrets in logs or repository metadata across outcomes
- **Steps:** Run write, verify, restore, deferral and refusal with sentinel
  secret values planted in `secondFactor.proof`, key/capability fixture
  material, repository configuration, request-body-like fields and a raw
  locator. Capture all structured logs and inspect repository metadata/manifest.
- **Expected:** logs contain canonical redacted fields within
  `log_detail_bytes_max` and opaque IDs only; none contain sentinel secrets,
  key/`keyMaterial`, capability IDs, proof/wrapped material, tokens, cookies,
  raw host paths/DSNs/object URLs, request bodies, item payloads or stack
  traces. Repository metadata/manifest contains no plaintext key/passphrase/
  payload (client-side encrypted content only). No throw.
- **Log:** each outcome has exactly one structured event with required fields
  (`level`, `subsystem: 'backup'`, `event`, `operation`, `refusal` where
  applicable, `correlationId`/`requestId`, `subject`/`field`, redacted
  `detail` bounded by `log_detail_bytes_max`); successes at `info`, deferral
  recorded without secrets.
- **Attack/parity:** `AV-01` (cross-component redaction control), `AV-13`;
  `ATK-E2E-08`; `P1-PARITY`.

### BKP-IT-30 — S3-compatible backend context parity
- **Steps:** Run BKP-IT-01/02/05 flow against in-process repository fixture and
  against S3-compatible fixture configured as `D-09` reference context
  (Garage/SeaweedFS; managed S3 optional). Use opaque `repositoryId` bindings
  and `D-28` issue/redeem capability seam only.
- **Expected:** identical `BackupRepositoryPort` outcomes (write/verify/
  restore/quarantine) and stock `restic` oracle success; no backend-specific
  behavior or raw locator in logs; managed and self-instantiated deployments
  expose same capability (`D-01`, `D-09`). Under accepted `D-21`, tenancy keeps
  one DB per tenant on a shared cluster with region from deployment profile and
  revisit trigger own region + own blast radius; key handling follows `D-28`.
- **Log:** canonical success/deferral/refusal logs with opaque repository ID;
  backend not logged as raw endpoint; no key material/capability IDs.
- **Attack/parity:** `AV-13`, `AV-15`; `ATK-E2E-06`, `ATK-E2E-08`;
  `P1-MANAGED-OPS` (equivalent self-instantiated reference S3 path required).

### BKP-IT-31 — Explicit prune repository-write fault leaves snapshots intact
- **Steps:** Commit S1/S2 for wiki A. Inject `fault.backup.repository_write`.
  Call `pruneSnapshots({ctx, authority: owner, wikiId: A, mode:
  'explicit_snapshots', snapshotIds: [S1], expectedLatestSnapshotId: S2})`.
  Then call `listSnapshots` and `verifySnapshot` for S1/S2.
- **Expected:** `ok: false`, `refusal: 'upstream_unavailable'`; no snapshot
  deleted, index unchanged, S1/S2 still listed/verified; stock `restic` oracle
  succeeds; no silent success.
- **Log:** one `error` event `backup.refusal`, subsystem `backup`, operation
  `pruneSnapshots`, `refusal: 'upstream_unavailable'`, field/subject absent, ctx
  ids, redacted detail (no raw path/stack); no throw.
- **Attack/parity:** `AV-13`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-32 — Shape-valid unknown and foreign restore IDs indistinguishable
- **Steps:** Call `getRestoreStatus` and `reconcileRestore` with (a) well-formed
  `restoreId` absent from registry and (b) well-formed `restoreId` belonging to
  wiki B/repository B, using valid authority for wiki A. Compare oracle.
- **Expected:** both (a)/(b) return `ok: false`, `refusal: 'snapshot_not_found'`,
  `field: 'restoreId'`; indistinguishable outcome/log structure except ctx ids;
  no restore record/quarantine/ACL mutation; no existence oracle.
- **Log:** one `warn` event `backup.refusal` per call, subsystem `backup`,
  operation `getRestoreStatus`/`reconcileRestore`, `refusal:
  'snapshot_not_found'`, `field: 'restoreId'`, ctx ids, redacted detail with
  identical structure; no throw.
- **Attack/parity:** `AV-02`, `AV-10`; `ATK-E2E-01`, `ATK-E2E-07`;
  `P1-PARITY`.

### BKP-IT-33 — Restore repository-read fault leaves no restore or quarantine state
- **Steps:** Commit S1. Inject `fault.backup.repository_read` during snapshot
  read phase of `restoreStore` (`scope: 'whole_store'`, valid system/operator
  authorization r-1, capability fixture). Query `getRestoreStatus` and inspect
  staging.
- **Expected:** `ok: false`, `refusal: 'upstream_unavailable'`; staging
  discarded; no restore record or quarantine directive/state created; existing
  snapshots/index unchanged.
- **Log:** one `error` event `backup.refusal`, subsystem `backup`, operation
  `restoreStore`, `refusal: 'upstream_unavailable'`, field/subject absent, ctx
  ids, redacted detail; no throw.
- **Attack/parity:** `AV-12`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-34 — Crash between restore and quarantine recovers fail-closed and replays idempotently
- **Steps:** Commit S1 for wiki A with active system/operator restore
  authorization r-1 covering exact affected set `[A]`. Run `restoreStore` with
  durable-store crash injection at two points: (1) after staging but before
  durable record+directive commit; (2) after commit but before response.
  Restart service/recovery. Query `getRestoreStatus`, call `writeSnapshot` for
  A, and replay the same `restoreStore` request.
- **Expected:** (1) no activation, no restore record, no quarantine
  mutation/claim; staged data discarded/invisible; no public/restored data.
  (2) durable record and quarantine directive exist; restart re-asserts A
  quarantined; `getRestoreStatus` reports `quarantinedWikiIds: [A]`;
  `writeSnapshot` refuses `quarantined`; replay returns existing committed
  result/directive idempotently without duplicate record or reset of
  reconciliation. Quarantine is authority-independent until reconciliation; no
  cross-tenant transaction atomicity claim.
- **Log:** crash before commit: no success log, no state; recovery after commit:
  one `info` event `backup.restore.completed`, subsystem `backup`, operation
  `restoreStore`, ctx ids, redacted detail with `detail.recovered: true`;
  blocked write: one `warn` event `backup.refusal`, operation `writeSnapshot`,
  `refusal: 'quarantined'`, `subject: 'restore.quarantine'`, ctx ids, redacted
  detail; no throw/unhandled rejection.
- **Attack/parity:** `AV-12`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-35 — Missing-ACL restore with pre-existing public rows stays fail-closed
- **Steps:** Configure wiki A with pre-existing stale `public_catalog` rows
  and then remove A's ACL row. Obtain system/operator restore authorization
  r-1 covering exact affected set `[A]`. Restore snapshot S1 for A. Verify
  durable quarantine directive committed before visibility and public-gate
  closure via composition; query public-facing/catalog path; call
  `reconcileRestore` for A; call `writeSnapshot` for A.
- **Expected:** authorized system/operator restore commits record + durable
  fail-closed quarantine directive for A before restored data becomes visible;
  publication/catalog public gates close for every affected wiki before
  visibility (durable directives/fail-closed gates; no cross-tenant DB
  transaction atomicity claim); pre-existing public rows are withheld/closed;
  missing ACL reads private (`defaultVisibility: 'private'`) and
  `reconcileRestore` returns `wiki_not_found`, does not release quarantine;
  `writeSnapshot` returns `quarantined`; quarantine is authority-independent
  until reconciliation.
- **Log:** restore `info` `backup.restore.completed` with durable directive;
  reconcile refusal one `warn` event `backup.refusal`, operation
  `reconcileRestore`, `refusal: 'wiki_not_found'`, `field: 'wikiId'`, ctx ids,
  redacted detail; write refusal one `warn` event `backup.refusal`, operation
  `writeSnapshot`, `refusal: 'quarantined'`, `subject: 'restore.quarantine'`,
  ctx ids, redacted detail; no throw/no mutation on refusals.
- **Attack/parity:** `AV-12`, `AV-02`; `ATK-E2E-06`, `ATK-E2E-01`;
  `P1-PARITY`.

### BKP-IT-36 — Multi-wiki `affectedWikiIds` restore requires full system/operator coverage
- **Steps:** Use store-level snapshot fixture whose manifest reports
  `affectedWikiIds: [A, B]`. Subcase (a): caller presents a local-owner
  session/insufficient authorization to `authorizeSystemRestore` for `[A, B]`.
  Subcase (b): operator-kind session obtains active `RestoreAuthorization`
  covering exact `[A, B]`; call `restoreStore` with valid per-wiki D-28
  capability fixtures. Inspect durable directive, public gates and logs.
- **Expected:** (a) canonical `forbidden` (propagated from identity) before
  activation AND before any key-capability issuance/redemption (zero
  issue/redeem calls): no restore record, no activation, no quarantine
  mutation, no cross-tenant writes, no disclosure of unauthorized wiki in
  response/log detail. (b) authorized restore proceeds: per-wiki `keyAuthorities`
  + `secondFactor` issue/redeem D-28 capabilities only after authorization;
  durable quarantine directive names every affected wiki `[A, B]` and is
  committed with restore record before visibility; publication/catalog public
  gates closed for every affected wiki before visibility via durable
  directives/fail-closed gates; directive mapping preserves `restoreId`/
  `affectedWikiIds`/`durable`/`persistedAt`; quarantine authority-independent
  until reconciliation; no cross-tenant DB transaction atomicity claimed.
  `backup` never writes sibling rows.
- **Log:** (a) one `warn` event `backup.refusal`, subsystem `backup`, operation
  `restoreStore`, `refusal: 'forbidden'`, `subject: 'restore.authority'`, ctx
  ids, redacted detail containing no unauthorized wiki ID; (b) `info`
  `backup.restore.completed` with opaque ids/affected count only, redacted; no
  throw/mutation on refusal.
- **Attack/parity:** `AV-02`, `AV-12`; `ATK-E2E-01`, `ATK-E2E-06`;
  `P1-PARITY`.

### BKP-IT-37 — Client-encrypted wikis are backup-only (`D-25`)
- **Steps:** Provision `client_escrow_wrapped` wiki A with active key metadata
  (`client_owned`) and valid `D-28` `issueRepositoryKeyCapability`/
  `redeemRepositoryKeyCapability` fixtures (owner + second factor). Write a
  snapshot, verify it, restore it with system/operator authorization r-1;
  inspect provenance/result/logs for any private-indexing/vector-store/public
  projection claim. Exercise a publish-path fixture through identity to confirm
  `encryption_lift_required`; then lift encryption via identity fixture to
  `public` and confirm normal public rules apply outside backup.
- **Expected:** backup/verify/restore work normally for client-encrypted levels
  through `D-28` capability; snapshot stores derived export/provenance only and
  restore returns `state: 'quarantined'` durable directive; Zodiac does not
  index/vector-store client-encrypted wikis privately or externally; client
  owns vector indexing; no plaintext projection; publish/reference/citation/
  discovery/vector-egress paths return `encryption_lift_required` (owned outside
  backup) until identity `liftWikiEncryption` converts to `public`; after lift
  normal public rules apply; no server-side client-content decryption claim and
  no raw key/`keyMaterial`/capability ID logs or API envelopes.
- **Log:** `info` `backup.snapshot.written` / `backup.snapshot.verified` /
  `backup.restore.completed`, subsystem `backup`, ctx ids, redacted detail with
  opaque ids/counts only; no plaintext/payload/key material.
- **Attack/parity:** `AV-12`, `AV-13`; `ATK-E2E-06`;
  `P1-PARITY`.

### BKP-IT-38 — Cross-process lease/fencing across write, prune and restore
- **Steps:** Use durable lease store with two independent worker processes/
  fixture holders. Worker 1 acquires lease for `repo-1` and stages write;
  worker 2 attempts write/prune/restore concurrently. Then let worker 1 lease
  expire; worker 2 takes over with strictly greater fencing token; worker 1
  attempts stale commit; also test write vs prune base conflict and restore vs
  prune lease conflict.
- **Expected:** concurrent operations with conflicting base/fence return `ok:
  false`, `refusal: 'snapshot_conflict'` with exact field
  (`expectedPreviousSnapshotId` for write, `expectedLatestSnapshotId` for
  prune, `snapshotId` for restore/fence takeover); stale worker commit rejected
  `snapshot_conflict` no commit; takeover holder commits only its own serialized
  change; no lost update/corruption; stock `restic` oracle passes.
- **Log:** each conflict one `warn` event `backup.refusal`, subsystem `backup`,
  exact operation, `refusal: 'snapshot_conflict'`, exact `field` above, ctx
  ids, redacted detail with no raw fencing token; no unhandled rejection; winner
  logs normal audit event.
- **Attack/parity:** `AV-10`, `AV-13`; `ATK-E2E-06`, `ATK-E2E-07`;
  `P1-PARITY`.

### BKP-IT-39 — Physical prune/repack and shared-chunk repository residue
- **Steps:** Build repository with S1 (wiki A) and S2 (wiki B) sharing chunk C,
  S1-unique chunk A1, S2-unique chunk B1. Prune S1 explicitly via
  `pruneSnapshots({mode: 'explicit_snapshots', snapshotIds: [S1],
  expectedLatestSnapshotId: S2})` with `wiki.delete` authority for A. Scan
  repository objects/manifests and run stock `restic` restore on S2.
- **Expected:** `ok: true`; `deletedSnapshotIds: [S1]`; `repacked: true`;
  `residueVerified: true`; `keyGenerationRotated: false`; S1 manifest/index
  entry absent; A1 physically removed; shared C retained because referenced by
  S2; B1 retained; stock `restic` restores S2; no residual S1 content in
  repository metadata/chunks. `D-21` tenancy/revisit trigger and `D-17`
  retention/shared-chunk lifecycle apply.
- **Log:** one `info` event `backup.snapshot.pruned`, subsystem `backup`,
  operation `pruneSnapshots`, ctx ids, opaque S1 id, redacted detail with
  repack/residue counters; no raw chunk paths.
- **Attack/parity:** `AV-07`, `AV-13`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-40 — Deleted-wiki multi-repository sweep via publication after D-17 window
- **Steps:** Bind wiki A to two repositories `repo-1`/`repo-2`, each with
  generations S1/S2; soft-delete at T0. As `publication` deletion-sweep caller,
  call `pruneSnapshots` through `BackupRepositoryPort` with `mode:
  'deleted_wiki_generations'`, valid authority, `repositoryId` omitted at
  T0 + 10 days (before window), then at T0 + 30 days (after window).
- **Expected:** pre-window: `ok: false`, `refusal: 'forbidden'`, `subject:
  'deletion.retention_window'`; repo-1/repo-2 unchanged, no
  deletion/repack/rotation/mutation. At/after window: `ok: true`,
  `repositories` contains one `RepositoryPruneResult` per bound repository
  (`repo-1` and `repo-2`) with `deletedSnapshotIds`, `remainingSnapshotCount:
  0`, `repacked: true`, `residueVerified: true`, `keyGenerationRotated: true`;
  no residual wiki content; shared chunks retained only if referenced by a
  retained wiki; `backup` returns generation evidence only; `publication` owns
  durable cross-tenant tombstone and global sweep completion (`D-29`); no
  cross-tenant transaction atomicity claimed. Deletion-privileged purge allowed
  under quarantine.
- **Log:** pre-window: one `warn` event `backup.refusal`, subsystem `backup`,
  operation `pruneSnapshots`, `refusal: 'forbidden'`, `subject:
  'deletion.retention_window'`, ctx ids, redacted detail; post-window: one
  `info` `backup.snapshot.pruned` with per-repository evidence counts; no
  throw/mutation on refusal.
- **Attack/parity:** `AV-07`; `ATK-E2E-03`; `P1-PARITY`.

### BKP-IT-41 — Unknown vs foreign snapshot/restore ID indistinguishability oracle
- **Steps:** For each of `verifySnapshot`, `restoreStore`, `getRestoreStatus` and
  `reconcileRestore`, issue (a) shape-valid unknown `snapshotId`/`restoreId`
  and (b) shape-valid foreign ID owned by wiki B under authority for wiki A.
  Run an independent oracle comparing response body (canonical refusal, field)
  and structured log record shape/content (excluding ctx ids).
- **Expected:** oracle reports identical outcome `ok: false`, `refusal:
  'snapshot_not_found'`, identical `field` (`snapshotId`/`restoreId`), identical
  redacted log structure/event/level; no existence oracle; no mutation/quarantine
  change. Malformed syntax remains `validation_error` distinct by shape check.
- **Log:** one `warn` event `backup.refusal` per call, subsystem `backup`, exact
  operation, `refusal: 'snapshot_not_found'`, exact `field`, ctx ids, redacted
  detail; oracle confirms equality excluding ctx ids; no throw.
- **Attack/parity:** `AV-02`, `AV-13`; `ATK-E2E-01`, `ATK-E2E-06`;
  `P1-PARITY`.

### BKP-IT-42 — RestoreQuarantineDirective explicit validated mapping and mismatch rejection
- **Steps:** Produce a committed restore `r-1` affecting `[A, B]` (authorized
  system/operator restore per BKP-IT-36). Pass `RestoreResult.quarantine` and
  `getRestoreStatus.quarantine` to service-api's explicit validated mapping
  fixture for the catalog quarantine directive. Assert `restoreId`,
  `affectedWikiIds`, `durable: true` and `persistedAt` are preserved exactly
  (along with `repositoryId`, `snapshotId`, `wikiId`, `state: 'quarantined'`).
  Then inject mismatches: differing `restoreId`, omitted/extra
  `affectedWikiIds`, `durable: false`, altered `persistedAt`.
- **Expected:** matching directive round-trips with exact field preservation
  and quarantine active; every mismatch is rejected fail-closed — quarantine
  remains active for every affected wiki, `reconcileRestore`/mapping release is
  refused `quarantined` (`subject: 'restore.quarantine'`), no catalog row or
  quarantine release occurs, and backup never writes catalog rows.
- **Log:** matching: existing `info` `backup.restore.completed`/status events;
  mismatch path: one `warn` event `backup.refusal`, subsystem `backup`,
  operation `reconcileRestore`/`getRestoreStatus`, `refusal: 'quarantined'`,
  `subject: 'restore.quarantine'`, ctx ids, redacted detail (no raw key/
  operator session); no throw/no mutation on refusal.
- **Attack/parity:** `AV-12`; `ATK-E2E-06`; `P1-PARITY`.

### BKP-IT-43 — Restore authorization precedes key-capability issue/redeem; weak authority refused
- **Steps:** Subcase (a): call `restoreStore` with local-owner session or an
  uncovered `affectedWikiIds` set; assert capability fixture call counters
  for `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability` are zero
  and no restore record/activation/quarantine mutation exists. Subcase (b):
  call `writeSnapshot`/`verifySnapshot`/`pruneSnapshots` with a `ResolvedAuthority`
  carrying `wiki.write` or `wiki.read` role/action but NOT owner
  `key.repository`; call `writeSnapshot`/`verifySnapshot` with owner
  `key.repository` authority and omitted `secondFactor` on a
  `client_escrow_wrapped` wiki.
- **Expected:** (a) canonical refusal from `authorizeSystemRestore` (including
  `forbidden` for local owner/uncovered) BEFORE any key-capability issuance/
  redemption — zero issue/redeem calls, no restore record, activation,
  quarantine mutation or cross-tenant writes. (b) weaker authority returns
  canonical `forbidden` from `authorizeAction('key.repository')` with zero
  capability calls and no repository mutation; missing owner `secondFactor`
  returns `escrow_factor_required` with no capability redemption/mutation.
- **Log:** (a) one `warn` event `backup.refusal`, subsystem `backup`, operation
  `restoreStore`, canonical refusal (`forbidden` for local owner/uncovered),
  `subject: 'restore.authority'` where applicable, ctx ids, redacted detail
  (no operator session/unauthorized wiki); (b) one `warn` event
  `backup.refusal`, exact operation, `refusal: 'forbidden'` with `field:
  'authority'` or `refusal: 'escrow_factor_required'` with `subject:
  'escrow.factor'`, ctx ids, redacted detail (no secondFactor/proof); no throw/
  mutation.
- **Attack/parity:** `AV-02`, `AV-12`; `ATK-E2E-01`, `ATK-E2E-06`;
  `P1-PARITY`.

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
