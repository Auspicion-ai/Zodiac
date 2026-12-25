import type { BackupDependencies } from './service/deps.ts';
import { BackupRepositoryService } from './service/backup-repository-service.ts';
import type { BackupRepositoryPort } from './ports/backup-repository-port.ts';
import type { ResticRepositoryFactory } from './repository/restic-repository.ts';
import { BACKUP_ADAPTER_RELEASE_GATES } from './repository/restic-repository.ts';

export type { BackupDependencies } from './service/deps.ts';
export { BACKUP_ADAPTER_RELEASE_GATES };

export function assertProductionRepositoryFactory(
  factory: ResticRepositoryFactory,
): void {
  const caps = factory.capabilities;
  if (
    caps === undefined ||
    caps.productionReady !== true ||
    caps.engine !== 'rustic-core' ||
    caps.embeddedRusticCore !== true ||
    caps.stockResticOracleVerified !== true ||
    caps.s3BackendFixtureVerified !== true
  ) {
    throw new Error(
      `backup production composition requires gate ${BACKUP_ADAPTER_RELEASE_GATES.join(', ')}; ` +
        'the in-memory reference adapter is reference-only and must not be used in production',
    );
  }
}

// The only exported service composition entry point. It fails closed unless a
// production rustic_core adapter reports every release-gate capability. There
// is intentionally no production-bypass constructor or reference-adapter
// option exported from this composition module; unit harnesses construct the
// internal service class directly under tests/backup.
export function createBackupRepositoryService(
  deps: BackupDependencies,
): BackupRepositoryPort {
  assertProductionRepositoryFactory(deps.repositoryFactory);
  return new BackupRepositoryService(deps);
}
