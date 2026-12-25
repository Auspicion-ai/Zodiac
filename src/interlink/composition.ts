import type { IdentityPort } from '../identity-tenancy/ports/identity-port.ts';
import type { PublicationPort } from '../publication/ports/publication-port.ts';
import type { CatalogPort } from '../catalog/ports/catalog-port.ts';
import type { CrossInstanceTransportPort } from './ports/cross-instance-transport-port.ts';
import type { InterlinkPort } from './ports/interlink-port.ts';
import {
  CursorCodec,
  defaultInterlinkIdSource,
  DeterministicTokenSource,
  InMemoryFaultInjector,
  InMemoryRateLimiter,
  NeverExpiringTimeout,
  systemInterlinkClock,
  type InterlinkClock,
  type InterlinkFaultInjector,
  type InterlinkIdSource,
  type InterlinkTokenSource,
  type RateLimiterSeam,
  type TimeoutSeam,
} from './bounds/runtime.ts';
import {
  InterlinkLimitsAdapter,
  type InterlinkPolicyConfig,
} from './bounds/limits-adapter.ts';
import type { InterlinkRuntime } from './bounds/interlink-runtime.ts';
import {
  InMemoryInterlinkLogSink,
  InterlinkLogger,
  type InterlinkLogSink,
} from './logging/redacted-events.ts';
import { InMemoryReferenceStore } from './references/reference-store.ts';
import type { InterlinkStore } from './storage/tenant-store.ts';
import { RetentionPolicyImpl, type RetentionPolicy } from './deletion/retention-policy.ts';
import { NotificationPolicyImpl, type NotificationPolicy } from './links/notification-policy.ts';
import { EventLogBoundsImpl, type EventLogBounds } from './links/event-log-bounds.ts';
import {
  CrossInstanceTransportCore,
  CrossInstanceTransportPortImpl,
  type CrossInstanceTransportAdapter,
} from './transport/cross-instance-transport.ts';
import { InMemoryCrossInstanceTransportAdapter } from './transport/in-memory-transport-adapter.ts';
import {
  HttpCrossInstanceTransportAdapter,
  HTTP_PEER_AUTH_HEADER,
  HTTP_PEER_CONTRACT_VERSION,
  HTTP_PEER_CONTRACT_VERSION_HEADER,
  createHttpCrossInstanceTransportAdapter,
  type HttpCrossInstanceAuthConfig,
  type HttpCrossInstancePathOverrides,
  type HttpCrossInstanceTransportOptions,
} from './transport/http-transport-adapter.ts';
import { InterlinkService } from './service/interlink-service.ts';
import type { PublishedCursor, TargetEndAccess } from './ports/interlink-port.ts';
import type { OperationContext, CapabilityBindingScope } from '../identity-tenancy/ports/identity-port.ts';

export {
  HttpCrossInstanceTransportAdapter,
  createHttpCrossInstanceTransportAdapter,
  HTTP_PEER_AUTH_HEADER,
  HTTP_PEER_CONTRACT_VERSION,
  HTTP_PEER_CONTRACT_VERSION_HEADER,
};
export type {
  HttpCrossInstanceAuthConfig,
  HttpCrossInstancePathOverrides,
  HttpCrossInstanceTransportOptions,
};

export interface InterlinkCompositionOptions {
  readonly identity: IdentityPort;
  readonly publication: PublicationPort;
  readonly catalog: CatalogPort;
  readonly cursorSigningKey: string | Uint8Array;
  readonly store?: InterlinkStore;
  readonly transport?: CrossInstanceTransportPort;
  readonly transportAdapter?: CrossInstanceTransportAdapter;
  /**
   * Convenience production wiring for the outbound HTTP cross-instance
   * transport adapter. Mutually exclusive with `transport`/`transportAdapter`.
   */
  readonly httpTransport?: HttpCrossInstanceTransportOptions;
  /**
   * Deployment environment. In `production`, omitting `transport`,
   * `transportAdapter`, and `httpTransport` fails closed instead of silently
   * selecting the in-memory reference adapter.
   */
  readonly environment?: 'production' | 'development' | 'test';
  readonly clock?: InterlinkClock;
  readonly ids?: InterlinkIdSource;
  readonly tokenSource?: InterlinkTokenSource;
  readonly policy?: InterlinkPolicyConfig;
  readonly retentionWindowDays?: number;
  readonly notificationBatchDelaySeconds?: number;
  readonly logger?: InterlinkLogger | InterlinkLogSink;
  readonly faults?: InterlinkFaultInjector;
  readonly rateLimiter?: RateLimiterSeam;
  readonly timeout?: TimeoutSeam;
}

export interface InterlinkComposition {
  readonly interlink: InterlinkPort;
  readonly interlinkPort: InterlinkPort;
  readonly transport: CrossInstanceTransportPort;
  readonly transportPort: CrossInstanceTransportPort;
  readonly store: InterlinkStore;
  readonly logger: InterlinkLogger;
  readonly limits: InterlinkLimitsAdapter;
  readonly faults: InterlinkFaultInjector;
  readonly timeout: TimeoutSeam;
  readonly clock: InterlinkClock;
  readonly retention: RetentionPolicy;
  readonly notification: NotificationPolicy;
  readonly eventBounds: EventLogBounds;
  readonly runtime: InterlinkRuntime;
}

interface TransportWithBaseline extends CrossInstanceTransportPort {
  resetTargetBaseline?(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly targetAccess?: TargetEndAccess;
    readonly targetTenantId?: string;
    readonly bindingScope?: CapabilityBindingScope;
  }): Promise<{ readonly ok: true; readonly value: { readonly targetWikiId: string; readonly headCursor: PublishedCursor | null; readonly sequence: number } } | { readonly ok: false; readonly refusal: any; readonly field?: string; readonly subject?: string }>;
}

function createLogger(logger: InterlinkCompositionOptions['logger']): InterlinkLogger {
  if (logger instanceof InterlinkLogger) return logger;
  if (logger && typeof (logger as InterlinkLogSink).emit === 'function') {
    return new InterlinkLogger(logger as InterlinkLogSink);
  }
  return new InterlinkLogger(new InMemoryInterlinkLogSink());
}

export function createInterlinkComposition(
  options: InterlinkCompositionOptions,
): InterlinkComposition {
  if (!options.identity || !options.publication || !options.catalog) {
    throw new Error('interlink composition requires identity, publication and catalog ports');
  }
  if (options.cursorSigningKey === undefined) {
    throw new Error('interlink composition requires an explicit cursorSigningKey (>=32 bytes)');
  }
  if (
    options.environment !== undefined &&
    options.environment !== 'production' &&
    options.environment !== 'development' &&
    options.environment !== 'test'
  ) {
    throw new Error('interlink composition environment must be production, development or test');
  }
  const limits = new InterlinkLimitsAdapter({
    ...(options.policy ?? {}),
    ...(options.retentionWindowDays !== undefined
      ? { retentionWindowDays: options.retentionWindowDays }
      : {}),
    ...(options.notificationBatchDelaySeconds !== undefined
      ? { notificationBatchDelaySeconds: options.notificationBatchDelaySeconds }
      : {}),
  });
  const clock = options.clock ?? systemInterlinkClock;
  const ids = options.ids ?? defaultInterlinkIdSource();
  const tokenSource = options.tokenSource ?? new DeterministicTokenSource();
  const logger = createLogger(options.logger);
  const cursorCodec = new CursorCodec(options.cursorSigningKey);
  const faults = options.faults ?? new InMemoryFaultInjector();
  const rateLimiter = options.rateLimiter ?? new InMemoryRateLimiter();
  const timeout = options.timeout ?? new NeverExpiringTimeout();
  const store = options.store ?? new InMemoryReferenceStore();
  const retention = new RetentionPolicyImpl(limits);
  const notification = new NotificationPolicyImpl(limits);
  const eventBounds = new EventLogBoundsImpl(limits);

  let publicTransport: CrossInstanceTransportPort;
  let serviceTransport: CrossInstanceTransportPort;
  if (options.transport) {
    if (options.httpTransport !== undefined || options.transportAdapter !== undefined) {
      throw new Error(
        'interlink composition accepts transport or an adapter/httpTransport, not both',
      );
    }
    publicTransport = options.transport;
    serviceTransport = options.transport;
  } else {
    if (options.transportAdapter !== undefined && options.httpTransport !== undefined) {
      throw new Error(
        'interlink composition accepts either transportAdapter or httpTransport, not both',
      );
    }
    // Production guard: the in-memory adapter is a deterministic reference/
    // fixture adapter only. Production composition must inject the outbound
    // HTTP adapter via `httpTransport` or `transportAdapter`; omitting all
    // transport choices in production fails closed.
    if (
      options.environment === 'production' &&
      options.transportAdapter === undefined &&
      options.httpTransport === undefined
    ) {
      throw new Error(
        'interlink composition requires explicit transport in production (httpTransport or transportAdapter)',
      );
    }
    const adapter =
      options.transportAdapter ??
      (options.httpTransport !== undefined
        ? createHttpCrossInstanceTransportAdapter(options.httpTransport)
        : new InMemoryCrossInstanceTransportAdapter());
    const core = new CrossInstanceTransportCore({
      adapter,
      identity: options.identity,
      faults,
      limits,
      clock,
      timeout,
    });
    publicTransport = new CrossInstanceTransportPortImpl({ core, logger });
    const coreTransport: TransportWithBaseline = {
      fetchPublishedCatalogPage: (input) => core.fetchPublishedCatalogPage(input),
      fetchPublishedChanges: (input) => core.fetchPublishedChanges(input),
      checkPublicGate: (input) => core.checkPublicGate(input),
      fetchTargetAuthority: (input) => core.fetchTargetAuthority(input),
      getRemoteAvailability: (input) => core.getRemoteAvailability(input),
      resetTargetBaseline: (input) => core.resetTargetBaseline(input),
    };
    serviceTransport = coreTransport;
  }

  const runtime: InterlinkRuntime = {
    identity: options.identity,
    publication: options.publication,
    catalog: options.catalog,
    transport: serviceTransport,
    store,
    clock,
    ids,
    tokenSource,
    limits,
    logger,
    cursorCodec,
    retention,
    notification,
    eventBounds,
    faults,
    rateLimiter,
    timeout,
  };
  const interlink = new InterlinkService(runtime);
  return {
    interlink,
    interlinkPort: interlink,
    transport: publicTransport,
    transportPort: publicTransport,
    store,
    logger,
    limits,
    faults,
    timeout,
    clock,
    retention,
    notification,
    eventBounds,
    runtime,
  };
}
