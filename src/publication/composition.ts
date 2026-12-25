import { createIdSource } from '../shared/clock.ts';
import type {
  BackupRepositoryPort,
  CatalogPort,
  GnosisExportPort,
  IdentityPort,
  KeyCustodyPort,
} from './ports/publication-port.ts';
import type { PublicationStoreAdapter } from './ports/publication-store-adapter.ts';
import { InMemoryPublicationStore } from './store/in-memory-publication-store.ts';
import { isProductionPublicationStore } from './store/postgres-publication-store.ts';
import type { SolomonClient } from './discovery/solomon-client.ts';
import {
  InMemorySolomonClient,
  SOLOMON_HTTP_KIND,
  isProductionSolomonClient,
} from './discovery/solomon-client.ts';
import type { LimitsAdapter, PublicationLimitOverrides } from './bounds/limits-adapter.ts';
import { CanonicalLimitsAdapter } from './bounds/limits-adapter.ts';
import type { PublicationClock, PublicationIdSource } from './bounds/clock.ts';
import { systemPublicationClock } from './bounds/clock.ts';
import type { PublicationFaultInjector } from './bounds/faults.ts';
import { noPublicationFaults } from './bounds/faults.ts';
import type { RateLimiter } from './bounds/rate-limiter.ts';
import { SlidingWindowRateLimiter } from './bounds/rate-limiter.ts';
import type { TimeoutSeam } from './bounds/timeout.ts';
import { noTimeout } from './bounds/timeout.ts';
import type { PerWikiFence } from './bounds/fence.ts';
import { InMemoryPerWikiFence } from './bounds/fence.ts';
import { RedactedLogger, type PublicationLogSink } from './logging/redacted-events.ts';
import { AuthorityGate } from './authority/authority-gate.ts';
import { PublicationService } from './service/publication-service.ts';
import { DiscoveryService } from './discovery/discovery-service.ts';

export {
  derivePublicationDeletionGate,
  isPublicationDeletionGate,
  verifyPublicationDeletionGate,
} from './ports/publication-port.ts';

export class PublicationProductionCompositionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicationProductionCompositionError';
  }
}

function safeCompositionKind(value: unknown): unknown {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return undefined;
  }
  try {
    return (value as { readonly kind?: unknown }).kind;
  } catch {
    return undefined;
  }
}

function safeIsProductionStore(value: unknown): boolean {
  try {
    return isProductionPublicationStore(value);
  } catch {
    return false;
  }
}

function safeIsProductionSolomonClient(value: unknown): boolean {
  try {
    return isProductionSolomonClient(value);
  } catch {
    return false;
  }
}

export function assertProductionComposition(input: {
  readonly store: PublicationStoreAdapter;
  readonly solomonClient: SolomonClient;
}): void {
  let store: unknown;
  let solomonClient: unknown;
  try {
    if (
      input === null ||
      (typeof input !== 'object' && typeof input !== 'function')
    ) {
      throw new PublicationProductionCompositionError(
        'production publication composition requires a valid store and solomonClient',
      );
    }
    store = (input as { readonly store?: unknown }).store;
    solomonClient = (input as { readonly solomonClient?: unknown }).solomonClient;
  } catch (error) {
    if (error instanceof PublicationProductionCompositionError) throw error;
    throw new PublicationProductionCompositionError(
      'production publication composition requires a valid store and solomonClient',
    );
  }
  if (safeCompositionKind(store) === 'in_memory_reference') {
    throw new PublicationProductionCompositionError(
      'production publication composition requires a durable non-reference PublicationStoreAdapter',
    );
  }
  if (!safeIsProductionStore(store)) {
    throw new PublicationProductionCompositionError(
      'production publication composition requires a sealed PostgresPublicationStore instance (durable non-reference PublicationStoreAdapter)',
    );
  }
  if (
    !safeIsProductionSolomonClient(solomonClient) ||
    safeCompositionKind(solomonClient) !== SOLOMON_HTTP_KIND
  ) {
    throw new PublicationProductionCompositionError(
      'production publication composition requires a real SolomonClient adapter with a recognized production kind (HttpSolomonClient kind solomon_http)',
    );
  }
}

export interface PublicationCompositionOptions {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly catalog: CatalogPort;
  readonly gnosisExport: GnosisExportPort;
  readonly backup: BackupRepositoryPort;
  readonly store?: PublicationStoreAdapter;
  readonly solomonClient?: SolomonClient;
  readonly loggerSink?: PublicationLogSink;
  readonly logger?: RedactedLogger;
  readonly clock?: PublicationClock;
  readonly limits?: LimitsAdapter;
  readonly limitOverrides?: PublicationLimitOverrides;
  readonly ids?: PublicationIdSource;
  readonly rateLimiter?: RateLimiter;
  readonly fence?: PerWikiFence;
  readonly faults?: PublicationFaultInjector;
  readonly timeout?: TimeoutSeam;
  readonly environment?: 'test' | 'reference' | 'production';
}

export interface PublicationComposition {
  readonly publication: PublicationService;
  readonly discovery: DiscoveryService;
  readonly store: PublicationStoreAdapter;
  readonly solomonClient: SolomonClient;
  readonly logger: RedactedLogger;
  readonly limits: LimitsAdapter;
  readonly clock: PublicationClock;
  readonly ids: PublicationIdSource;
  readonly fence: PerWikiFence;
  readonly faults: PublicationFaultInjector;
  readonly timeout: TimeoutSeam;
  readonly rateLimiter: RateLimiter;
  readonly authorityGate: AuthorityGate;
}

export function createPublicationComposition(
  options: PublicationCompositionOptions,
): PublicationComposition {
  const environment = options.environment ?? 'reference';
  const limits =
    options.limits ??
    new CanonicalLimitsAdapter(options.limitOverrides ?? {});
  const clock = options.clock ?? systemPublicationClock;
  const ids = options.ids ?? createIdSource();
  const store = options.store ?? new InMemoryPublicationStore();
  const solomonClient = options.solomonClient ?? new InMemorySolomonClient();
  if (environment === 'production') {
    assertProductionComposition({ store, solomonClient });
  }
  const logger =
    options.logger ?? new RedactedLogger(limits, options.loggerSink);
  const faults = options.faults ?? noPublicationFaults;
  const timeout = options.timeout ?? noTimeout;
  const fence = options.fence ?? new InMemoryPerWikiFence();
  const rateLimiter =
    options.rateLimiter ??
    new SlidingWindowRateLimiter(clock, () => limits.rateLimitRequestsPerMinute());
  const authorityGate = new AuthorityGate({
    identity: options.identity,
    timeout,
  });
  const serviceDeps = {
    store,
    identity: options.identity,
    keyCustody: options.keyCustody,
    catalog: options.catalog,
    gnosisExport: options.gnosisExport,
    backup: options.backup,
    solomonClient,
    logger,
    clock,
    limits,
    ids,
    rateLimiter,
    fence,
    faults,
    timeout,
    authorityGate,
  };
  const publication = new PublicationService(serviceDeps);
  const discovery = new DiscoveryService({
    store,
    solomonClient,
    faults,
    timeout,
    limits,
    clock,
    rateLimiter,
    fence,
    logger,
    authorityGate,
  });
  return {
    publication,
    discovery,
    store,
    solomonClient,
    logger,
    limits,
    clock,
    ids,
    fence,
    faults,
    timeout,
    rateLimiter,
    authorityGate,
  };
}
