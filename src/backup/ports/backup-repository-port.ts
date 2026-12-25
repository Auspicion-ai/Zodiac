import type { Outcome as SharedOutcome } from '../../shared/outcome.ts';
import type {
  EncryptionLevel,
  IdentityPort,
  IdentityRefusalName,
  OperationContext,
  RepositoryKeyOperation,
  ResolvedAuthority,
  RestoreAuthorization,
  SecondFactorProof,
  WikiAction,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  KeyCustodyPort,
  KeyRecord,
  RepositoryKeyMaterial,
  RepositoryKeySource,
  ScopedRepositoryKeyCapability,
} from '../../identity-tenancy/ports/key-custody-port.ts';
import type {
  ExportProvenance,
  ExportSnapshot,
  GnosisExportPort,
  ItemRevisionRef,
  SyncPosture,
  SyncRefusalName,
  Watermark,
} from '../../gnosis-sync/ports/gnosis-export-port.ts';

// Only declared dependency ports are imported. No sibling internals are read
// or redefined here.

export type {
  EncryptionLevel,
  IdentityPort,
  IdentityRefusalName,
  KeyCustodyPort,
  KeyRecord,
  OperationContext,
  RepositoryKeyMaterial,
  RepositoryKeyOperation,
  RepositoryKeySource,
  ResolvedAuthority,
  RestoreAuthorization,
  ScopedRepositoryKeyCapability,
  SecondFactorProof,
  WikiAction,
  ExportProvenance,
  ExportSnapshot,
  GnosisExportPort,
  ItemRevisionRef,
  SyncPosture,
  SyncRefusalName,
  Watermark,
};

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

export type Outcome<T> = SharedOutcome<T, BackupRefusalName>;

export type BackupPosture = 'direct' | 'additive';
export type RestoreScope = 'whole_store';
export type BackupManifestVersion = 1;
export type PruneMode = 'explicit_snapshots' | 'deleted_wiki_generations';

export type RepositoryId = string & { readonly __brand: 'RepositoryId' };
export type SnapshotId = string & { readonly __brand: 'SnapshotId' };
export type SnapshotCursor = string & { readonly __brand: 'SnapshotCursor' };
export type RestoreId = string & { readonly __brand: 'RestoreId' };

export interface SnapshotProvenanceManifest {
  readonly manifestVersion: BackupManifestVersion;
  readonly repositoryId: RepositoryId;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly provenance: ExportProvenance;
  readonly affectedWikiIds?: readonly string[];
  readonly previousSnapshotId: SnapshotId | null;
  readonly createdAt: string;
}

export interface SnapshotRecord {
  readonly snapshotId: SnapshotId;
  readonly repositoryId: RepositoryId;
  readonly manifest: SnapshotProvenanceManifest;
  readonly repositoryFormat: 'restic';
  readonly chunking: 'content-defined';
  readonly encryption: 'client-side';
  readonly artifactDigest: string;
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
  // Durable evidence atomically committed with the restore record:
  // identity-issued system_operator restore authorization and the durable
  // RestoreResult (provenance + quarantine directive). Never synthesized.
  readonly restoreAuthorization: RestoreAuthorization;
  readonly restoreResult: RestoreResult;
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

export interface WriteSnapshotInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly posture?: BackupPosture;
  readonly expectedPreviousSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof;
  // Explicit caller deadline/cancellation signal; honored before any commit or
  // staging mutation and combined with the operation deadline.
  readonly signal?: AbortSignal;
}

export interface ExpectedProvenance {
  readonly wikiId?: string;
  readonly watermark?: Watermark;
  readonly format?: 'provident-graph/1';
  readonly formatVersion?: 1;
}

export interface VerifySnapshotInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly snapshotId: SnapshotId;
  readonly repositoryId?: RepositoryId;
  readonly expectedProvenance?: ExpectedProvenance;
  readonly secondFactor?: SecondFactorProof;
  readonly signal?: AbortSignal;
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
  readonly cursor?: SnapshotCursor;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface SnapshotPage {
  readonly items: readonly SnapshotSummary[];
  readonly nextCursor: SnapshotCursor | null;
}

export interface PruneSnapshotsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly mode: PruneMode;
  readonly snapshotIds?: readonly SnapshotId[];
  readonly expectedLatestSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof;
  readonly signal?: AbortSignal;
}

export interface RestoreStoreInput {
  readonly ctx: OperationContext;
  readonly restoreId: RestoreId;
  readonly operatorSessionRef: string;
  readonly authority: ResolvedAuthority;
  readonly keyAuthorities?: readonly ResolvedAuthority[];
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly snapshotId: SnapshotId;
  readonly scope: RestoreScope;
  readonly secondFactor?: SecondFactorProof;
}

export interface GetRestoreStatusInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly restoreId: RestoreId;
  readonly signal?: AbortSignal;
}

export interface ReconcileRestoreInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly restoreId: RestoreId;
  readonly signal?: AbortSignal;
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

// ---------------------------------------------------------------------------
// Internal seams used by the backup service and tests. These types are not a
// sibling component contract; only BackupRepositoryPort is consumed externally.
// ---------------------------------------------------------------------------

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

export type CanonicalBackupFaultPoint =
  | 'fault.backup.repository_write'
  | 'fault.backup.repository_read'
  | 'fault.backup.restore'
  | 'fault.gnosis.import';

export interface BackupClock {
  now(): string; // deterministic ISO-8601 UTC timestamp
}

export interface BackupIdGenerator {
  snapshotId(): SnapshotId;
  restoreId(): RestoreId;
  cursor(scope: string, position: number): SnapshotCursor;
  fencingToken(): string;
  holderId?(): string;
  targetRef?(): string;
}

export interface FaultInjector {
  shouldFail(
    point: CanonicalBackupFaultPoint,
    context: { readonly operation: string; readonly callIndex: number },
  ): boolean;
}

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

export interface BackupStructuredLogger {
  emit(record: BackupLogRecord): void;
}
