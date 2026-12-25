import type { GnosisExportPort, GnosisSyncDeps } from './ports/gnosis-export-port.ts';
import { MIN_CURSOR_SIGNING_KEY_BYTES } from './changes/feed-cursor.ts';
import { GnosisSyncService } from './service/gnosis-sync-service.ts';

export type { GnosisExportPort, GnosisSyncDeps } from './ports/gnosis-export-port.ts';

/**
 * Public production entry point for gnosis-sync.
 *
 * Sibling components may import only this factory and the type-only contracts
 * in `ports/`. Internal modules (wire, export, changes, settings, authority,
 * errors, logging, storage, service) are not a public surface.
 */
export function createGnosisSync(deps: GnosisSyncDeps): GnosisExportPort {
  if (
    deps === null ||
    typeof deps !== 'object' ||
    deps.identity === null ||
    typeof deps.identity !== 'object' ||
    typeof deps.identity.authorizeAction !== 'function' ||
    deps.wire === null ||
    typeof deps.wire !== 'object' ||
    typeof deps.clock?.nowIso !== 'function' ||
    typeof deps.ids?.nextId !== 'function' ||
    deps.logger === null ||
    typeof deps.logger !== 'object' ||
    typeof deps.logger.emit !== 'function' ||
    deps.faults === null ||
    typeof deps.faults !== 'object' ||
    typeof deps.faults.isInjected !== 'function' ||
    typeof deps.cursorSigningKey !== 'string' ||
    deps.cursorSigningKey.trim().length === 0 ||
    Buffer.byteLength(deps.cursorSigningKey, 'utf8') < MIN_CURSOR_SIGNING_KEY_BYTES
  ) {
    throw new Error('gnosis-sync configuration invalid');
  }
  return new GnosisSyncService(deps);
}
