import type { IdentityPort } from '../../identity-tenancy/ports/identity-port.ts';
import type { PublicationPort } from '../../publication/ports/publication-port.ts';
import type { CatalogPort } from '../../catalog/ports/catalog-port.ts';
import type { CrossInstanceTransportPort } from '../ports/cross-instance-transport-port.ts';
import type { InterlinkLimitsAdapter } from './limits-adapter.ts';
import type {
  CursorCodec,
  InterlinkClock,
  InterlinkFaultInjector,
  InterlinkIdSource,
  InterlinkTokenSource,
  RateLimiterSeam,
  TimeoutSeam,
} from './runtime.ts';
import type { InterlinkStore } from '../storage/tenant-store.ts';
import type { InterlinkLogger } from '../logging/redacted-events.ts';
import type { RetentionPolicy } from '../deletion/retention-policy.ts';
import type { NotificationPolicy } from '../links/notification-policy.ts';
import type { EventLogBounds } from '../links/event-log-bounds.ts';

export interface InterlinkRuntime {
  readonly identity: IdentityPort;
  readonly publication: PublicationPort;
  readonly catalog: CatalogPort;
  readonly transport: CrossInstanceTransportPort;
  readonly store: InterlinkStore;
  readonly clock: InterlinkClock;
  readonly ids: InterlinkIdSource;
  readonly tokenSource: InterlinkTokenSource;
  readonly limits: InterlinkLimitsAdapter;
  readonly logger: InterlinkLogger;
  readonly cursorCodec: CursorCodec;
  readonly retention: RetentionPolicy;
  readonly notification: NotificationPolicy;
  readonly eventBounds: EventLogBounds;
  readonly faults: InterlinkFaultInjector;
  readonly rateLimiter: RateLimiterSeam;
  readonly timeout: TimeoutSeam;
}
