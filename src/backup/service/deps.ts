import type {
  BackupBounds,
} from '../bounds/limits-adapter.ts';
import type {
  BackupClock,
  BackupIdGenerator,
  BackupStructuredLogger,
  FaultInjector,
  GnosisExportPort,
  IdentityPort,
  KeyCustodyPort,
  ResolvedAuthority,
} from '../ports/backup-repository-port.ts';
import type { AuthorityGate } from '../authority/authority-gate.ts';
import type { AclCheck } from '../authority/acl-check.ts';
import type { KeyCapabilityGate } from '../keys/key-capability-seam.ts';
import type { RepositoryBindingResolver } from '../repository/repository-binding.ts';
import type { RepositoryLeaseStore } from '../repository/lease-store.ts';
import type { ResticRepositoryFactory } from '../repository/restic-repository.ts';
import type { ConcurrencyFence } from '../snapshots/concurrency-fence.ts';
import type { DurableRestoreQuarantineStore } from '../restore/quarantine-store.ts';
import type { QuarantineRegistry } from '../restore/quarantine-registry.ts';

export interface BackupDependencies {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly exportPort: GnosisExportPort;
  readonly keyCapabilityGate?: KeyCapabilityGate;
  readonly authorityGate?: AuthorityGate;
  readonly aclCheck?: AclCheck;
  readonly repositoryBinding: RepositoryBindingResolver;
  readonly repositoryFactory: ResticRepositoryFactory;
  readonly leaseStore: RepositoryLeaseStore;
  readonly fence: ConcurrencyFence;
  readonly quarantineStore: DurableRestoreQuarantineStore;
  readonly quarantine: QuarantineRegistry;
  readonly clock: BackupClock;
  readonly ids: BackupIdGenerator;
  readonly faults: FaultInjector;
  readonly logger: BackupStructuredLogger;
  readonly retentionWindowDays?: number;
  readonly leaseTtlSeconds?: number;
  readonly requestTimeoutMs?: number;
  readonly cursorSigningKey: string;
  readonly holderInstanceId?: string;
}

export interface ResolvedBackupDependencies {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly exportPort: GnosisExportPort;
  readonly keyCapabilityGate: KeyCapabilityGate;
  readonly authorityGate: AuthorityGate;
  readonly aclCheck: AclCheck;
  readonly repositoryBinding: RepositoryBindingResolver;
  readonly repositoryFactory: ResticRepositoryFactory;
  readonly leaseStore: RepositoryLeaseStore;
  readonly fence: ConcurrencyFence;
  readonly quarantineStore: DurableRestoreQuarantineStore;
  readonly quarantine: QuarantineRegistry;
  readonly clock: BackupClock;
  readonly ids: BackupIdGenerator;
  readonly faults: FaultInjector;
  readonly logger: BackupStructuredLogger;
  readonly bounds: BackupBounds;
  readonly leaseTtlSeconds: number;
  readonly requestTimeoutMs: number;
  readonly cursorSigningKey: string;
  readonly holderIdSource: { next(): string };
}

export interface ValidatedOperationBase {
  readonly ctx: import('../ports/backup-repository-port.ts').OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}
