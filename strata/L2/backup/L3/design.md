# L3 — `backup` component design

**Component:** `backup` (prefix `BKP`, wave 2)
**Boundary:** `BackupRepositoryPort` (see `../interface.md`). This document is
the implementation-facing design within that boundary; it adds no sibling
internals, canonical names or architecture decisions. `publication` and
`service-api` consume `BackupRepositoryPort`; `deployment-licence` depends on
the `backup` contract.

## 1. Scope, responsibilities and boundaries

`backup` is responsible for:

- restic-format repository operations through embedded `rustic_core`
  (`D-09`), with content-defined chunking mandatory and client-side encryption
  by construction through the accepted `D-28` per-wiki repository key
  hierarchy (`issueRepositoryKeyCapability` → `redeemRepositoryKeyCapability`,
  in-process `surface: 'internal'`, no raw key logging/API envelopes);
- snapshot write from a validated Gnosis export snapshot with provenance
  (`D-05`); large documents accepted via Gnosis pagination (`D-22`); verify,
  bounded list, explicit prune and publication-driven deleted-wiki generation
  sweep (`D-17`, `D-29`);
- physical prune/repack of unreferenced repository chunks with shared-chunk
  preservation and residue verification; deletion retention follows
  `retention_window_days = 30` (configurable documented default), pre-window
  purge/refusal `forbidden` `subject: 'deletion.retention_window'`, post-window
  purge/repack/key-generation rotation; publication owns tombstone/global sweep
  completion;
- atomic, durably fenced snapshot commits using a distributed per-repository
  lease/fencing token shared by write/prune/restore; partial writes are never
  visible and failures never return `written`;
- additive deferral of backup writes when Gnosis export or repository is
  unavailable (`D-15`, `EX-02` narrow additive rule only);
- whole-store restore only (`D-16`, `EX-06`), requiring system/operator
  authority via `IdentityPort.authorizeSystemRestore` covering every affected
  wiki (`D-27`; local owner unauthorized), atomic durable quarantine directive
  + public-gate closure before visibility, crash recovery/idempotent replay,
  quarantine authority-independent until reconciliation, missing ACL private;
- client-encrypted wikis are backup-only (`D-25`): normal backup/restore via
  `D-28`, client owns vector indexing, no Zodiac index/vector store or
  plaintext projection, publication refused `encryption_lift_required` outside
  backup until identity lifts encryption to `public`;
- accepted `D-21` one DB per tenant on shared cluster with revisit trigger own
  region + own blast radius;
- canonical refusal results and structured redacted logs within
  `log_detail_bytes_max`, no state mutation on refusal, no uncaught throw.

Boundaries: `gnosis-sync` owns export page/watermark discipline; `catalog` owns
catalog rows/indexing/vector storage/quarantine; `identity-tenancy` owns
authority, ACLs, key custody metadata/escrow and system restore authority;
`publication` owns publication state, tombstone and global deletion-sweep
completion and calls `BackupRepositoryPort`; `service-api` owns HTTP status
mapping/log envelope; `deployment-licence` owns repository backend configuration
and `D-09` reference S3 context. `backup` never writes Gnosis, catalog rows,
publication state or discovery entries, never initializes/destroys keys, never
logs/returns raw key material, and never invokes `fault.gnosis.import`.

## 2. File/module map

```text
backup/
  ports/backup-repository-port.ts   re-export of public types + BackupRepositoryPort
  authority/authority-gate.ts       wiki binding + authorizeAction / authorizeSystemRestore adapter
  authority/acl-check.ts            IdentityPort.getAclRow reconciliation check
  keys/key-capability-seam.ts       D-28 issue/redeem scoped capability seam (no raw keys in logs/API)
  repository/repository-binding.ts  opaque repositoryId binding resolver
  repository/restic-repository.ts   rustic_core adapter (restic, CDC, encryption, atomic commit, physical prune/repack)
  repository/lease-store.ts         durable/distributed repository lease + fencing token store
  snapshots/provenance-manifest.ts  export/provenance validation + manifest build/verify
  snapshots/snapshot-writer.ts      writeSnapshot orchestration + deferral mapping
  snapshots/snapshot-verifier.ts    verifySnapshot orchestration
  snapshots/snapshot-lister.ts      listSnapshots cursor/limit binding and ordering
  snapshots/snapshot-pruner.ts      explicit prune, physical repack, D-17 generation sweep
  snapshots/concurrency-fence.ts    fencing token validation and base comparison
  retention/generation-sweep.ts     D-17 retention-window multi-repository sweep seam
  restore/store-restore.ts          whole-store restore staging/commit
  restore/quarantine-store.ts       durable tenant-scoped restore/quarantine records, recovery, idempotent replay
  restore/quarantine-registry.ts    quarantine state machine and directive
  restore/reconcile.ts              authority/ACL-gated reconciliation
  errors/refusal-mapping.ts         canonical refusal mapping, inert refusal result helper
  logging/redacted-events.ts        structured log emitter, redaction allowlist and detail bound
  bounds/limits-adapter.ts          reads canonical limits; no invented bounds
```

All modules are internal to `backup`; siblings integrate only through
`BackupRepositoryPort`.

## 3. Dependencies and consumers

- Consumed (declared interfaces only):
  - `IdentityPort` (`../../identity-tenancy/interface.md`): `authorizeAction`,
    `authorizeSystemRestore`, `getAclRow`, `getTenantRecord`, and imported types
    `OperationContext`, `ResolvedAuthority`, `RestoreAuthorization`,
    `IdentityRefusalName`, `SecondFactorProof`, `EncryptionLevel`, `KeyRecord`,
    `WikiAction`.
  - `KeyCustodyPort` (same interface): `getKeyRecord`, `releaseEscrowKey`,
    `issueRepositoryKeyCapability`, `redeemRepositoryKeyCapability`, and
    imported types `RepositoryKeyOperation`, `ScopedRepositoryKeyCapability`,
    `RepositoryKeyMaterial`, `RepositoryKeySource`, `KeyRecord`,
    `EscrowRelease`.
  - `GnosisExportPort` (`../../gnosis-sync/interface.md`):
    `pullExportSnapshot`, and `ExportSnapshot`, `ExportProvenance`,
    `ItemRevisionRef`, `Watermark`, `SyncRefusalName`, `SyncPosture`.
- Consumers: `publication` (deletion-sweep `pruneSnapshots` with
  `mode: 'deleted_wiki_generations'`), `service-api` (all operations);
  `deployment-licence` depends on the `backup` contract for
  parity/deployment/observability.
- No dependency cycle/back-edge. `backup` does not import `publication`,
  `catalog` or `service-api`; coordination occurs through the declared port
  and durable directives/fail-closed gates owned by sibling components.

## 4. Planned signatures

Public types and operations are exactly those in `../interface.md`; this file
does not redefine them. The service implements the port:

```ts
import type {
  BackupRepositoryPort,
  BackupPosture,
  SnapshotId,
  RepositoryId,
  SnapshotCursor,
  RestoreId,
  WriteSnapshotInput,
  VerifySnapshotInput,
  ListSnapshotsInput,
  PruneSnapshotsInput,
  RestoreStoreInput,
  GetRestoreStatusInput,
  ReconcileRestoreInput,
  SnapshotWriteOutcome,
  SnapshotRecord,
  ExpectedProvenance,
  SnapshotVerification,
  SnapshotPage,
  PruneResult,
  RepositoryPruneResult,
  RestoreResult,
  RestoreStatus,
  RestoreQuarantineDirective,
  RestoreReconciliation,
  Outcome,
  BackupRefusalName,
  BackupManifestVersion,
  SnapshotProvenanceManifest,
} from '../interface';
import type {
  IdentityPort,
  KeyCustodyPort,
  OperationContext,
  ResolvedAuthority,
  RestoreAuthorization,
  SecondFactorProof,
  EncryptionLevel,
  KeyRecord,
  WikiAction,
  RepositoryKeyOperation,
  ScopedRepositoryKeyCapability,
  RepositoryKeyMaterial,
  RepositoryKeySource,
} from '../../identity-tenancy/interface';
import type {
  GnosisExportPort,
  ExportSnapshot,
  ExportProvenance,
  SyncPosture,
} from '../../gnosis-sync/interface';

export interface Clock {
  now(): string; // deterministic ISO-8601 UTC timestamp; drives D-17 window checks
}

export interface IdGenerator {
  snapshotId(): SnapshotId;
  restoreId(): RestoreId;
  cursor(scope: string, position: number): SnapshotCursor;
  fencingToken(): string; // monotonic opaque token
}

export interface FaultInjector {
  shouldFail(point:
    | 'fault.backup.repository_write'
    | 'fault.backup.repository_read'
    | 'fault.backup.restore'
    | 'fault.gnosis.import',
    context: { readonly operation: string; readonly callIndex: number },
  ): boolean;
}

export interface StructuredLogger {
  emit(record: BackupLogRecord): void;
}

export interface BackupDependencies {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly keyCapabilityGate: KeyCapabilityGate; // D-28 issue/redeem
  readonly repositoryBinding: RepositoryBindingResolver;
  readonly repositoryFactory: ResticRepositoryFactory;
  readonly leaseStore: RepositoryLeaseStore;
  readonly fence: ConcurrencyFence;
  readonly quarantineStore: DurableRestoreQuarantineStore; // D-27
  readonly quarantine: QuarantineRegistry;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly faults: FaultInjector;
  readonly logger: StructuredLogger;
}

export class BackupRepositoryService implements BackupRepositoryPort {
  constructor(deps: BackupDependencies);
  writeSnapshot(input: WriteSnapshotInput): Promise<Outcome<SnapshotWriteOutcome>>;
  verifySnapshot(input: VerifySnapshotInput): Promise<Outcome<SnapshotVerification>>;
  listSnapshots(input: ListSnapshotsInput): Promise<Outcome<SnapshotPage>>;
  pruneSnapshots(input: PruneSnapshotsInput): Promise<Outcome<PruneResult>>;
  restoreStore(input: RestoreStoreInput): Promise<Outcome<RestoreResult>>;
  getRestoreStatus(input: GetRestoreStatusInput): Promise<Outcome<RestoreStatus>>;
  reconcileRestore(input: ReconcileRestoreInput): Promise<Outcome<RestoreReconciliation>>;
}
```

Internal seams (planned TS-style signatures):

```ts
export interface AuthorityGate {
  authorizeWiki(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    wikiId: string,
    action: WikiAction,
  ): Promise<Outcome<true>>; // wikiId mismatch -> wiki_not_found (no oracle)

  authorizeSystemRestore(input: {
    readonly ctx: OperationContext;
    readonly operatorSessionRef: string;
    readonly restoreId: RestoreId;
    readonly affectedWikiIds: readonly string[];
  }): Promise<Outcome<RestoreAuthorization>>;
  // Delegates to IdentityPort.authorizeSystemRestore; operator-kind session
  // covering exact affectedWikiIds only. Local owner authority is unauthorized.
}

export interface AclCheck {
  hasAclForPrincipal(
    ctx: OperationContext,
    authority: ResolvedAuthority,
  ): Promise<Outcome<{ readonly present: boolean; readonly defaultVisibility: 'private' }>>;
}

// D-28 accepted: issue a scoped capability with owner key.repository authority
// (not weaker wiki.write/wiki.read/wiki.delete) plus secondFactor matching
// identity issueRepositoryKeyCapability where required (client_escrow_wrapped),
// then redeem it in-process with backup-constructed internal-only ctx
// (surface: 'internal', same requestId/correlationId). RepositoryKeyMaterial
// is used only in-process by rustic_core and never logged/returned/persisted.
// client_owned levels stay client-owned; public uses explicit public_managed
// handling. For restore, acquire() is called only AFTER authorizeSystemRestore
// succeeds; unauthorized restore performs zero issue/redeem calls.
export interface KeyCapabilityGate {
  acquire(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly operation: RepositoryKeyOperation;
    readonly secondFactor?: SecondFactorProof;
  }): Promise<Outcome<KeyCapabilityLease>>;
}

export interface KeyCapabilityLease {
  readonly capability: ScopedRepositoryKeyCapability; // opaque metadata; never logged
  readonly material: RepositoryKeyMaterial; // in-process only; never logged/returned
  readonly source: RepositoryKeySource; // client_owned vs public_managed
  readonly release: () => void; // discard material after rustic_core operation
}

export interface KeyPostureDecision {
  readonly encryptionLevel: EncryptionLevel;
  readonly requiresPerWikiKey: boolean;
  readonly keyRecord?: KeyRecord; // metadata only; never logged
  readonly capabilityLease: KeyCapabilityLease;
}

export interface RepositoryBinding {
  readonly repositoryId: RepositoryId;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly format: 'restic';
  readonly encryption: 'client-side';
  readonly chunking: 'content-defined';
}

export interface RepositoryBindingResolver {
  resolve(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    repositoryId?: RepositoryId,
  ): Promise<Outcome<RepositoryBinding>>;
  listBoundRepositories(
    ctx: OperationContext,
    authority: ResolvedAuthority,
  ): Promise<Outcome<readonly RepositoryBinding[]>>;
}

export interface RepositoryLease {
  readonly repositoryId: RepositoryId;
  readonly holderId: string;
  readonly fencingToken: string; // opaque monotonic token
  readonly acquiredAt: string;
  readonly expiresAt: string;
}

export interface RepositoryLeaseStore {
  acquire(input: {
    readonly repositoryId: RepositoryId;
    readonly operation: string;
    readonly holderId: string;
    readonly ttlSeconds: number;
    readonly now: string;
  }): Promise<Outcome<RepositoryLease>>;
  renew(lease: RepositoryLease, now: string): Promise<Outcome<RepositoryLease>>;
  release(lease: RepositoryLease): Promise<Outcome<true>>;
  isCurrent(lease: RepositoryLease): Promise<Outcome<boolean>>;
}

export interface StagedWrite {
  readonly commit: (
    lease: RepositoryLease,
  ) => Promise<Outcome<{ readonly snapshotId: SnapshotId; readonly artifactDigest: string }>>;
  readonly abort: () => Promise<void>; // discard staging; never exposes a snapshot
}

export interface ResticRepository {
  beginWrite(
    binding: RepositoryBinding,
    manifest: SnapshotProvenanceManifest,
    content: ValidatedSnapshotContent,
    keyMaterial: RepositoryKeyMaterial,
  ): Promise<Outcome<StagedWrite>>;

  commitSnapshot(
    binding: RepositoryBinding,
    staged: StagedWrite,
    lease: RepositoryLease,
    expectedPreviousSnapshotId: SnapshotId | null,
  ): Promise<Outcome<{ readonly snapshotId: SnapshotId; readonly artifactDigest: string }>>;

  findSnapshot(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    authority: ResolvedAuthority,
  ): Promise<Outcome<CommittedSnapshotSummary>>; // unknown/foreign -> snapshot_not_found

  readSnapshot(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    keyMaterial: RepositoryKeyMaterial,
  ): Promise<Outcome<{ readonly manifest: unknown; readonly content: ValidatedSnapshotContent }>>;

  listCommittedSnapshots(
    binding: RepositoryBinding,
    wikiId: string,
  ): Promise<Outcome<readonly CommittedSnapshotSummary[]>>;

  resolveRestorePlan(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    authority: ResolvedAuthority,
  ): Promise<Outcome<{ readonly affectedWikiIds: readonly string[] }>>;
  // Read-only committed snapshot metadata resolution; performs no key-
  // capability issuance/redemption and no repository mutation. Used before
  // IdentityPort.authorizeSystemRestore for exact affectedWikiIds coverage.

  verifyIntegrity(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    keyMaterial: RepositoryKeyMaterial,
  ): Promise<Outcome<{ readonly manifest: unknown; readonly artifactDigest: string }>>;

  restoreWholeStore(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    target: RestoreTarget,
    keyMaterial: RepositoryKeyMaterial,
  ): Promise<Outcome<{ readonly restoredAt: string; readonly affectedWikiIds: readonly string[] }>>;

  deleteSnapshotsAndRepack(
    binding: RepositoryBinding,
    snapshotIds: readonly SnapshotId[],
    lease: RepositoryLease,
    expectedLatestSnapshotId: SnapshotId | null,
    keyMaterial?: RepositoryKeyMaterial,
  ): Promise<Outcome<{
    readonly deletedSnapshotIds: readonly SnapshotId[];
    readonly remainingSnapshotCount: number;
    readonly repacked: true;
    readonly residueVerified: true;
  }>>;

  enumerateSnapshotsForWiki(
    binding: RepositoryBinding,
    wikiId: string,
  ): Promise<Outcome<readonly CommittedSnapshotSummary[]>>;

  rotateRepositoryKeyGeneration(
    binding: RepositoryBinding,
    lease: RepositoryLease,
    keyMaterial: RepositoryKeyMaterial,
  ): Promise<Outcome<true>>;
}

export interface ResticRepositoryFactory {
  open(binding: RepositoryBinding, clock: Clock, faults: FaultInjector): ResticRepository;
}

export interface ConcurrencyFence {
  assertBase(
    binding: RepositoryBinding,
    expectedPreviousSnapshotId: SnapshotId | null | undefined,
    committed: readonly CommittedSnapshotSummary[],
  ): Outcome<true>; // mismatch -> snapshot_conflict
}

export interface ProvenanceManifestCodec {
  validateExportSnapshot(
    snapshot: ExportSnapshot,
    expectedWikiId: string,
  ): Outcome<ValidatedSnapshotContent>; // provenance/format/version/kind failures -> snapshot_integrity_failed

  buildManifest(
    binding: RepositoryBinding,
    provenance: ExportProvenance,
    affectedWikiIds: readonly string[],
    previousSnapshotId: SnapshotId | null,
    createdAt: string,
  ): SnapshotProvenanceManifest;

  validateStoredManifest(
    raw: unknown,
    binding: RepositoryBinding,
    expectedWikiId: string,
  ): Outcome<SnapshotProvenanceManifest>;

  matchesExpected(
    manifest: SnapshotProvenanceManifest,
    expected: ExpectedProvenance | undefined,
  ): Outcome<true>;
}

export interface ValidatedSnapshotContent {
  readonly provenance: ExportProvenance;
  readonly items: ExportSnapshot['items'];
  readonly counts: {
    readonly documents: number;
    readonly facts: number;
    readonly ignoredUnknown: number;
  };
}

export interface CommittedSnapshotSummary {
  readonly snapshotId: SnapshotId;
  readonly repositoryId: RepositoryId;
  readonly wikiId: string;
  readonly affectedWikiIds: readonly string[];
  readonly createdAt: string;
  readonly manifestVersion: BackupManifestVersion;
}

export interface RestoreTarget {
  readonly targetRef: string; // opaque staging/target reference; never a raw host path
}

export interface SnapshotWriter {
  writeSnapshot(input: WriteSnapshotInput): Promise<Outcome<SnapshotWriteOutcome>>;
}

export interface SnapshotVerifier {
  verifySnapshot(input: VerifySnapshotInput): Promise<Outcome<SnapshotVerification>>;
}

export interface SnapshotLister {
  listSnapshots(input: ListSnapshotsInput): Promise<Outcome<SnapshotPage>>;
}

export interface SnapshotPruner {
  pruneSnapshots(input: PruneSnapshotsInput): Promise<Outcome<PruneResult>>;
}

export interface GenerationSweep {
  // D-17: pre-window hard-delete/finalize/purge refuses forbidden
  // (subject: 'deletion.retention_window') with no mutation; post-window
  // publication deletion-sweep enumerates all bound repositories, purges
  // generations, physically repacks, verifies residue and rotates key
  // generation. Returns backup-generation evidence only (D-29 publication owns
  // durable cross-tenant tombstone and global sweep completion).
  sweepDeletedWikiGenerations(
    input: PruneSnapshotsInput,
  ): Promise<Outcome<PruneResult>>;
}

export interface RestoreRecord {
  readonly restoreId: RestoreId;
  readonly repositoryId: RepositoryId;
  readonly snapshotId: SnapshotId;
  readonly wikiId: string;
  readonly affectedWikiIds: readonly string[];
  readonly scope: 'whole_store';
  readonly perWikiState: ReadonlyMap<string, 'quarantined' | 'reconciled'>;
  readonly quarantine: RestoreQuarantineDirective; // explicit mapping source: preserve restoreId/affectedWikiIds/durable/persistedAt for service-api -> catalog; mismatch rejects fail-closed
  readonly createdAt: string;
  readonly reconciledAt?: string;
}

// D-27 durable tenant-scoped store keyed by (tenantId, wikiId, restoreId).
// Only after IdentityPort.authorizeSystemRestore returns an active system/
// operator authorization covering exact affectedWikiIds does restoreStore
// atomically commit restore record + durable quarantine directive + idempotency
// key before restored data becomes visible. Quarantine enforcement is
// authority-independent until reconciliation; crash recovery re-asserts
// committed quarantines; uncommitted staging discarded; replay idempotent; no
// cross-tenant DB transaction atomicity is claimed.
export interface DurableRestoreQuarantineStore {
  commitRestoreAtomically(record: RestoreRecord): Promise<Outcome<RestoreRecord>>;
  get(restoreId: RestoreId, tenantId: string, wikiId: string): Promise<Outcome<RestoreRecord | null>>;
  replayCommitted(
    restoreId: RestoreId,
    snapshotId: SnapshotId,
    wikiId: string,
  ): Promise<Outcome<RestoreRecord | null>>;
  recoverOnStartup(now: string): Promise<Outcome<readonly RestoreRecord[]>>;
  markReconciled(
    restoreId: RestoreId,
    wikiId: string,
    reconciledAt: string,
  ): Promise<Outcome<RestoreRecord>>;
}

export interface QuarantineRegistry {
  isQuarantined(wikiId: string): Promise<Outcome<boolean>>;
  directiveFor(restoreId: RestoreId, wikiId: string): Promise<Outcome<RestoreQuarantineDirective | null>>;
}

export interface ReconcileService {
  reconcileRestore(input: ReconcileRestoreInput): Promise<Outcome<RestoreReconciliation>>;
}

export type BackupOperationName =
  | 'writeSnapshot'
  | 'verifySnapshot'
  | 'listSnapshots'
  | 'pruneSnapshots'
  | 'restoreStore'
  | 'getRestoreStatus'
  | 'reconcileRestore';

export type BackupLogEventName =
  | 'backup.snapshot.written'
  | 'backup.snapshot.deferred'
  | 'backup.snapshot.verified'
  | 'backup.snapshot.listed'
  | 'backup.snapshot.pruned'
  | 'backup.restore.completed'
  | 'backup.restore.reconciled'
  | 'backup.restore.status'
  | 'backup.refusal';

export interface BackupLogRecord {
  readonly level: 'info' | 'warn' | 'error';
  readonly subsystem: 'backup';
  readonly event: BackupLogEventName;
  readonly operation: BackupOperationName;
  readonly refusal?: BackupRefusalName;
  readonly correlationId: string;
  readonly requestId: string;
  readonly subject?: string;
  readonly field?: string;
  readonly detail: Readonly<Record<string, string | number | boolean>>;
}
```

`BackupLogRecord.detail` serialized JSON is bounded by `log_detail_bytes_max`;
if a detail would exceed it, logger emits only bounded opaque fields and drops
overlong extra metadata.

## 5. State transitions and invariants

### 5.1 Snapshot write lifecycle

```text
none --writeSnapshot(staged)--> staged --commit(lease token)--> committed (visible)
                                    \--abort/fault/conflict--> discarded (never visible)
```

- A snapshot becomes visible only after `commitSnapshot` succeeds under the
  durable repository lease/fence and the index entry is written atomically.
  List/verify/restore read committed snapshots only.
- `expectedPreviousSnapshotId` is checked inside the lease. Concurrent writers
  on the same base: one commits, the other returns `snapshot_conflict`
  (`field: 'expectedPreviousSnapshotId'`) with no mutation. Stale/expired lease
  fencing tokens fail `snapshot_conflict` with no commit.
- Additive availability failure (Gnosis deferred or repository read/write
  fault/timeout) yields `{status: 'deferred', refusal: 'upstream_unavailable'}`;
  no snapshot/index mutation. Direct failure yields `upstream_unavailable`
  refusal; neither yields `written`. Non-availability refusals including
  `payload_too_large` are not deferred.
- Key capability acquisition uses `D-28` `issueRepositoryKeyCapability` →
  `redeemRepositoryKeyCapability` in-process for `repository.encrypt`; missing/
  refused is `key_unavailable`; `escrow_factor_required` for missing/invalid
  owner second factor on `client_escrow_wrapped`; `public` uses
  `public_managed`; no `keyMaterial`/capability ID is logged/returned.

### 5.2 Restore and quarantine lifecycle (`D-27`)

```text
none --resolve/verify snapshot + affectedWikiIds--> authorizeSystemRestore
  \--local owner/uncovered/refused--> canonical refusal (incl. forbidden), no record/activation/quarantine mutation/cross-tenant writes
  \--active system/operator RestoreAuthorization covering every affected wiki--> staged
       --atomic durable commit(record + quarantine directive)--> quarantined
       --reconcileRestore(valid authority + present ACL)--> reconciled
  \--fault/tamper/conflict/commit-failure--> none (no activation/record)
```

- `restoreStore` resolves exact `affectedWikiIds` from read-only committed
  snapshot metadata (`resolveRestorePlan`, no key capability issuance/redeem),
  then calls `IdentityPort.authorizeSystemRestore` with `operatorSessionRef`,
  `restoreId` and exact `affectedWikiIds` **before any key-capability issuance
  or redemption**. Only operator-kind sessions can obtain an active
  `RestoreAuthorization` covering every affected wiki; local owner authority is
  unauthorized. Any refusal (including `forbidden`) returns canonical refusal
  with zero `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability`
  calls and no activation, restore record or quarantine mutation, with no
  cross-tenant writes.
- Only after authorization succeeds does backup require owner `key.repository`
  authority plus `secondFactor` (and per-wiki `keyAuthorities` for D-28
  capabilities), then staging completes, integrity/provenance verifies, and
  `DurableRestoreQuarantineStore` commits restore record + durable fail-closed
  `RestoreQuarantineDirective` for every affected wiki + replay identity
  atomically **before** restored data becomes visible. Publication/catalog
  close public gates for every affected wiki before visibility through durable
  directives/fail-closed gates; service-api's explicit validated mapping
  preserves `restoreId`/`affectedWikiIds`/`durable`/`persistedAt` exactly with
  mismatch rejected fail-closed; no cross-tenant DB transaction atomicity is
  claimed. Commit failure returns `upstream_unavailable` with no
  activation/partial record.
- Crash before commit: staged data discarded/invisible, no record/quarantine
  claim. Crash after commit: recovery re-asserts quarantine for every affected
  wiki and refuses writes/restore with `quarantined`; replay of same restore
  returns existing result idempotently. Commit failure rolls back fail-closed.
- While a wiki is quarantined, `writeSnapshot` and `restoreStore` refuse
  `quarantined` without mutation; read-only diagnostics are allowed;
  deletion-privileged `pruneSnapshots` is allowed and not blocked. Quarantine
  is authority-independent until reconciliation; missing ACL reads private
  (`D-08`, `D-12`); pre-existing/stale public rows never expose restored data.
- `reconcileRestore`: IdentityPort authorize + getAclRow present required;
  missing ACL returns `wiki_not_found`, inconsistent row fails closed
  `quarantined`; success marks per-wiki reconciled, restore record reconciled
  when all authorized affected wiki(s) are reconciled. Never public.
- Per-wiki import/restore is not a state transition; `scope` other than
  `whole_store` is refused `validation_error` (`field: 'scope'`), and
  `fault.gnosis.import` is never invoked (`D-16`, `EX-06`).
- Client-encrypted levels are backup-only (`D-25`): backup/verify/restore work
  normally via `D-28`; no index/vector-store/plaintext projection; client owns
  vector indexing; publish paths refuse `encryption_lift_required` outside
  backup until identity lifts encryption to `public`.

### 5.3 Deletion, physical prune/repack and shared chunks (`D-17`, `D-29`)

- `pruneSnapshots` with `mode: 'explicit_snapshots'` validates authority
  `wiki.delete`, allowed under active quarantine, acquires durable lease,
  checks `expectedLatestSnapshotId` (`snapshot_conflict` on mismatch), deletes
  named committed snapshots, physically prunes/repacks unreferenced chunks,
  preserves chunks still referenced by any retained snapshot (including shared
  chunks from another wiki), scans residue, and returns `PruneResult` with
  `repacked: true`, `residueVerified: true`, `keyGenerationRotated: false`.
  Failure/conflict leaves index unchanged.
- `mode: 'deleted_wiki_generations'` is the publication deletion-sweep seam:
  - It reads local tenant deletion state through `IdentityPort.getTenantRecord`
    and applies `retention_window_days = 30` (configurable documented default).
  - Before the window, hard-delete/finalize/purge refuses canonical `forbidden`
    (`subject: 'deletion.retention_window'`) with no deletion/repack/rotation/
    index mutation.
  - At/after the window, `publication` calls via `BackupRepositoryPort`;
    omitting `repositoryId` enumerates every bound repository for the
    tenant/wiki; each repository deletes all wiki generations, physically
    prunes/repacks with shared-chunk preservation, verifies residue, rotates
    repository key generation through `D-28`, and returns
    `RepositoryPruneResult` (`repacked: true`, `residueVerified: true`,
    `keyGenerationRotated: true`). Any repository failure fails that
    repository closed.
  - `backup` returns backup-generation evidence only; `publication` owns
    durable cross-tenant tombstone and global sweep completion (`D-29`); no
    cross-tenant transaction atomicity is claimed. Deletion-privileged purge is
    allowed under active quarantine.

### 5.4 Core invariants

- Restic format/stock `restic` compatibility, CDC mandatory, client-side
  encryption through `D-28`, provenance/format checks, unknown-kind tolerance,
  authority binding, quarantine/private-ACL posture, additive deferral,
  no-Gnosis-authority and backup-only `D-25` invariants are in `../interface.md`
  §6; this design enforces them through the validation order and seams above.

## 6. Validation order

The service applies this order consistently; no side effect (repository
access, key capability acquisition, lease mutation, restore staging,
quarantine write, dependency call beyond authority) occurs before earlier
checks pass.

| # | Check | Failure result | Mutation / call discipline |
| --- | --- | --- | --- |
| 1 | `ctx` (`correlation_id_bytes_max`, `requestId`/`correlationId`/surface) and input object shape; required keys; no extra keys; field types; oversized local fields | `validation_error` with exact `field`; oversized local field -> `payload_too_large` with exact `field` (`detail.origin: 'local'`) | No dependency/repository call; no mutation |
| 2 | `wikiId === authority.wikiId`; authority shape | `wiki_not_found` (mismatch); `validation_error` for malformed authority shape | No dependency/repository call; no mutation; no cross-tenant oracle |
| 3 | System/operator restore authority gate (`D-27`, `restoreStore` only, BEFORE any key-capability issuance/redemption): resolve exact `affectedWikiIds` from read-only committed snapshot metadata; call `IdentityPort.authorizeSystemRestore` with `operatorSessionRef`, `restoreId`, exact `affectedWikiIds` | Canonical refusal from identity (including `forbidden`) for local owner/uncovered/expired/refused authorization | Zero `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability` calls; no activation, restore record, quarantine mutation or cross-tenant writes |
| 4 | `IdentityPort.authorizeAction(ctx, authority, action)` revalidation: owner `key.repository` for `writeSnapshot`/`verifySnapshot`/`pruneSnapshots`/key paths of `restoreStore`; `wiki.read` for `listSnapshots`/`getRestoreStatus`; `wiki.write` for `reconcileRestore` | Propagate identity refusal unchanged (`unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, etc.); weaker `wiki.write`/`wiki.read`/`wiki.delete` refused for key-capability operations | No repository mutation |
| 5 | Active restore quarantine gate for `writeSnapshot` and `restoreStore` (prune allowed with deletion authority; read-only allowed) | `quarantined` | No mutation; read-only diagnostics and deletion-privileged prune allowed |
| 6 | Key-capability gate (`D-28`, restore only after step 3 succeeds): `issueRepositoryKeyCapability` with owner `key.repository` authority + `secondFactor` (required for `client_escrow_wrapped`), then `redeemRepositoryKeyCapability` with internal `surface: 'internal'` ctx; per-wiki `keyAuthorities` for multi-wiki restore; `getKeyRecord` metadata; `public` explicit `public_managed` | `key_unavailable`; `escrow_factor_required` for missing/invalid `secondFactor`; propagate `forbidden`/`key_unavailable` | No repository mutation; never log/return `keyMaterial`/capability IDs/operator session/secondFactor |
| 7 | Operation-specific input/reference/binding validation (repository binding, snapshot/restore IDs, cursor/limit, scope, prune selector, expected provenance) | `validation_error` (malformed syntax/wrong type/selector shape/scope), `cursor_invalid` (malformed/foreign cursor), `snapshot_not_found` (unknown or foreign snapshot/restore ID, indistinguishable), `snapshot_integrity_failed` (export provenance/format/version checks), `payload_too_large` (local oversize) | No repository mutation |
| 8 | Durable repository lease/fence acquisition and base precondition check; D-17 deletion-window gate | `snapshot_conflict` (base/fence/lease conflict); `forbidden` (`subject: 'deletion.retention_window'`) for pre-window purge | No commit; no purge/rotation pre-window |
| 9 | Operation execution (pull export/validate/read/write/verify/restore/prune/repack) with faults mapped and timeout bounded by `request_timeout_seconds` | `upstream_unavailable`/`snapshot_integrity_failed`/`snapshot_not_found`/etc.; additive write returns `deferred` on availability failure; upstream `payload_too_large` propagated | Atomic commit; refusal/cleanup/commit failure leaves no partial state/activation |
| 10 | Outcome logging and result construction | `internal_error` only for unexpected caught failure; never throw | Exactly one structured log within `log_detail_bytes_max`; no uncaught throw/unhandled rejection |

Deterministic field-validation order within steps 1/7: required keys, unknown
keys, each field in interface declaration order, then cross-field constraints
(`scope` literal, `mode`/`snapshotIds` pairing, limit range, ID/cursor syntax,
exact affected-wiki authorization coverage, `secondFactor` shape).

## 7. Happy-path and malformed behavior

- **Happy path `writeSnapshot`:** shape/owner `key.repository` authority/
  quarantine/key capability with `secondFactor` where required/lease/binding
  pass; `pullExportSnapshot` returns ready snapshot (large docs
  accepted via pagination `D-22`); provenance/format validated; manifest built
  with deterministic `createdAt`; CDC + client-side encryption write commits
  atomically; returns `status: 'written'` with `SnapshotRecord`. Unknown item
  kinds ignored/counted; client-encrypted levels backup-only (`D-25`).
- **Happy path `verifySnapshot`/`listSnapshots`:** shape/authority/key
  capability/binding pass; integrity + provenance match; deterministic list
  page with opaque cursor. Read-only, no mutation.
- **Happy path `pruneSnapshots` (`explicit_snapshots`):** owner
  `key.repository` authority (plus `secondFactor` where required) and deletion
  authority/quarantine exception/lease/selector checks pass; named snapshots
  removed; unreferenced chunks physically pruned/repacked; shared chunks
  retained; residue verified; `keyGenerationRotated: false`; stock restic
  remains valid.
- **Happy path `restoreStore`:** snapshot metadata resolved read-only; exact
  `affectedWikiIds` authorized via system/operator `authorizeSystemRestore`
  covering every affected wiki BEFORE any key-capability issuance/redemption;
  owner `key.repository` authority + `secondFactor` (where required) then
  issues/redeems D-28 capabilities; staging/verification complete; atomic
  durable record + quarantine directive committed before visibility; public
  gates closed for every affected wiki via composition; service-api explicit
  validated mapping preserves `restoreId`/`affectedWikiIds`/`durable`/
  `persistedAt` (mismatch rejects fail-closed); restart recovers to active
  quarantine; replay idempotent; missing ACL private; no cross-tenant
  transaction atomicity claim.
- **Happy path deleted-wiki sweep:** after `retention_window_days` (30 default
  configurable), publication deletion-sweep caller enumerates bound repositories
  via `BackupRepositoryPort`, purges eligible generations with physical repack/
  residue/rotation, allowed under quarantine; returns generation evidence only
  (publication owns tombstone/global sweep completion `D-29`). Pre-window
  returns `forbidden` `subject: 'deletion.retention_window'` no mutation.
- **Malformed/invalid behavior:** every invalid shape/type/missing/extra key,
  bad repository config, bad provenance/format/version, oversized local input,
  invalid cursor/snapshot/restore ID, invalid scope/mode/selector, wrong
  authority/wrong wiki/local owner restore/weak `wiki.write` authority, missing
  `secondFactor`, tampered/wrong snapshot, active quarantine, concurrent
  base/fence conflict, unavailable upstream and injected fault maps to its canonical refusal or
  additive deferral per `../detailed-plan.md` §3 and this file §6, emits exactly
  one redacted structured log, performs no state mutation, and returns a
  resolved `Outcome` with no throw. Unknown item kinds are never a refusal:
  ignored and counted. Pre-window deletion purge refuses `forbidden` `subject:
  'deletion.retention_window'`; client-encrypted publish paths outside backup
  return `encryption_lift_required`.

## 8. Refusal and logging contract

- Refusal names are exclusively `BackupRefusalName` from `../interface.md`:
  backup-owned canonical names (`validation_error`, `forbidden`,
  `wiki_not_found`, `snapshot_not_found`, `snapshot_integrity_failed`,
  `snapshot_conflict`, `key_unavailable`, `quarantined`, `cursor_invalid`,
  `upstream_unavailable`, `payload_too_large`, `rate_limited`, `internal_error`)
  plus propagated `IdentityRefusalName`/`SyncRefusalName` values. No other name
  is emitted. `encryption_lift_required` is owned by other components on
  publish/consumer paths and is not emitted by `backup`. HTTP status mapping
  stays canonical in `service-api`.
- Refusal results are inert (`{ok: false, refusal, field?, subject?}`); no
  partial state kept on failure. Every refusal emits exactly one
  `backup.refusal` structured log (or `backup.snapshot.deferred` for additive
  deferral with `refusal: 'upstream_unavailable'`).
- Structured log fields (always present as applicable): `level`, `subsystem`
  (`backup`), `event`, `operation`, `refusal`, `correlationId`/`requestId`,
  `subject`/`field`, redacted `detail` bounded by `log_detail_bytes_max`.
  Severity: `info` for success audit events; `warn` for additive deferral and
  client/input/state/integrity/conflict/window refusals; `error` for upstream/
  internal failures — never a stack trace to a client.
- **Never log/stores unencrypted:** secrets, per-wiki keys, `keyMaterial`,
  `ScopedRepositoryKeyCapability` IDs/handles, passphrases,
  `SecondFactorProof.proof`/`secondFactor`, escrow wrapped material/
  `EscrowRelease.wrappedKey`, operator session refs, capability tokens, cookies,
  raw host paths/DSNs/object URLs/credentials, request bodies, snapshot item
  payloads, raw Gnosis pages, ciphertext dumps or stack traces to clients. `detail` allowlist: opaque IDs
  (`wikiId`, `tenantId`, `repositoryId`, `snapshotId`, `restoreId`),
  correlation/request IDs, operation/refusal fields, counts, `retryAfterMs`,
  reason codes, origin marker (`local`/`gnosis-sync`) and redacted error
  classes.

## 9. Attack-vector mappings (design controls)

| Local control | Global vector | Design enforcement |
| --- | --- | --- |
| Cross-tenant wiki binding, authority revalidation, snapshot/restore ID indistinguishability, no existence oracle | `AV-02` | Validation order steps 2–4/7; unknown/foreign IDs both `snapshot_not_found`; mismatched wiki `wiki_not_found`; owner `key.repository` authority for key paths; `D-27` system/operator authority before any key-capability issue/redeem |
| Deleted-wiki backup generation purge, physical repack, shared chunk isolation, publication sweep seam | `AV-07` | `pruneSnapshots` + `GenerationSweep`; `D-17` 30-day window (pre-window `forbidden` `deletion.retention_window`); post-window repack/residue/rotation; `D-29` publication tombstone/completion |
| Input shape/bounds, payload/ctx limits, cursor/limit/selector validation, bounded work, no throw | `AV-10` | Validation order steps 1/7/9; `validation_error`, `payload_too_large`, `cursor_invalid`; `request_timeout_seconds`; `D-22` large docs/total staging bounds; redacted logs |
| Export provenance validation, unknown-kind tolerance, format/version checks, no page splice | `AV-11` | `ProvenanceManifestCodec`; `snapshot_integrity_failed`; manifest equals validated export provenance; stock restic oracle |
| Durable restore quarantine, system/operator authority and missing-ACL privacy | `AV-12` | `D-27` `authorizeSystemRestore` covering exact affectedWikiIds before any key-capability issuance/redeem (local owner unauthorized; zero capability calls on refusal); `DurableRestoreQuarantineStore` atomic record+directive before visibility; public gates closed via composition; explicit validated directive mapping preserves restoreId/affectedWikiIds/durable/persistedAt with mismatch rejection fail-closed; restart recovery/idempotent replay; reconcile authority+ACL; missing ACL private/quarantined; stale public rows withheld; quarantine authority-independent until reconciliation; no cross-tenant DB transaction atomicity claim |
| Tamper/wrong-snapshot refusal, client-side encryption via `D-28` capability, stock restic format, conflict fencing | `AV-13` | `verifyIntegrity` + manifest/provenance match -> `snapshot_integrity_failed`; durable lease/fencing -> `snapshot_conflict`; restic oracle; no raw key claims/logs/API envelopes |
| Process/wire boundary: no Gnosis import call, read-only export dependency, no linked engine | `AV-15` | `pullExportSnapshot` only; `fault.gnosis.import` never invoked; `D-16`/`EX-06`; whole-store restore only |
| Redaction of secrets/keys/keyMaterial/capability IDs/proofs/raw locators/request bodies; log bound | `AV-01` (cross-component control; backup not canonical owner) | `RedactedLogger` allowlist; `log_detail_bytes_max`; never-log list; repository metadata contains no plaintext secrets |

Full local vector table, batteries and integration anchors are in
`attack-surface.md`.

## 10. Decision references and seams

- **`D-17`:** 30-day configurable retention window; pre-window
  hard-delete/finalize/purge `forbidden` `subject: 'deletion.retention_window'`
  no mutation; post-window purge/repack/key-generation rotation across bound
  repositories; publication deletion-sweep caller via `BackupRepositoryPort`.
- **`D-22`:** pagination handles large documents; no per-document cap;
  `gnosis_export_page_bytes_max` `not_applicable`; total staging/pages bounds
  upstream; no false per-page byte-bound promise.
- **`D-25`:** client-encrypted wikis backup-only; client owns vector indexing;
  no Zodiac index/vector store/plaintext projection; identity-owned lift then
  normal public rules; `encryption_lift_required` on publish paths outside
  backup.
- **`D-27`:** system/operator restore authority via `authorizeSystemRestore`
  covering every affected wiki; local owner unauthorized; atomic durable
  quarantine directive + public gate closure before visibility; quarantine
  authority-independent until reconciliation; missing ACL private; no
  cross-tenant DB transaction atomicity claim.
- **`D-28`:** per-wiki repository key hierarchy; owner `key.repository`
  authority plus `secondFactor` matching `issueRepositoryKeyCapability`
  (weaker `wiki.write` refused for write/verify/prune/key paths); scoped
  `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability` in-process
  (`surface: 'internal'`); `client_owned` vs `public_managed`; escrow second
  factor; no raw key logging/API envelopes; stock restic oracle. Restore
  validates system/operator authority before any capability issuance/redemption.
- **`D-29`:** publication owns durable cross-tenant tombstone and global
  sweep-completion reporting; backup returns backup-generation evidence only.
- **`D-21`:** keep one database per tenant on shared cluster; revisit trigger
  own region + own blast radius; optional region from deployment profile.
- Cross-component seams: catalog row-level quarantine/indexing/vector storage
  owned by `catalog`; publication public-gate closure and tombstone/sweep
  completion owned by `publication`; `service-api` composes coordination;
  `backup` persists/returns durable directives and generation evidence and
  never writes sibling rows or claims cross-tenant transaction atomicity.
