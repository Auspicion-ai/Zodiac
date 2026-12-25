import type { OperationContext, ResolvedAuthority, CapabilityBindingScope } from '../../identity-tenancy/ports/identity-port.ts';
import type {
  PublicationGateDecision,
  PublicPublicationGatePath,
  PublishedChangeEvent,
} from '../../publication/ports/publication-port.ts';
import type { CatalogCursor, CatalogItemView } from '../../catalog/ports/catalog-port.ts';
import type {
  CopyQuerySpec,
  Outcome,
  PublishedCursor,
  TargetEndAccess,
} from './interlink-port.ts';

export interface CrossInstanceCatalogPage {
  readonly targetWikiId: string;
  readonly items: readonly CatalogItemView[];
  readonly nextCursor: CatalogCursor | null;
  readonly hasMore: boolean;
}

export interface CrossInstanceChangePage {
  readonly targetWikiId: string;
  readonly events: readonly PublishedChangeEvent[];
  readonly nextCursor: PublishedCursor | null;
  readonly hasMore: boolean;
}

export interface RemoteAvailabilityDecision {
  readonly targetWikiId: string;
  readonly targetTenantId: string;
  readonly publiclyAvailable: boolean;
  readonly tombstoned: boolean;
  readonly publicationRevision: number;
  readonly tombstoneId?: string;
}

export interface CrossInstanceTransportPort {
  fetchPublishedCatalogPage(input: {
    ctx: OperationContext;
    targetWikiId: string;
    query: CopyQuerySpec;
    limit: number;
    cursor?: CatalogCursor;
  }): Promise<Outcome<CrossInstanceCatalogPage>>;

  fetchPublishedChanges(input: {
    ctx: OperationContext;
    targetWikiId: string;
    since?: PublishedCursor;
    limit: number;
    targetAccess?: TargetEndAccess;
    targetTenantId?: string;
    targetReference?: string;
    bindingScope?: CapabilityBindingScope;
  }): Promise<Outcome<CrossInstanceChangePage>>;

  checkPublicGate(input: {
    ctx: OperationContext;
    targetWikiId: string;
    path: PublicPublicationGatePath;
  }): Promise<Outcome<PublicationGateDecision>>;

  fetchTargetAuthority(input: {
    ctx: OperationContext;
    targetWikiId: string;
    targetTenantId: string;
    targetReference: string;
    capabilityToken: string;
    bindingScope: CapabilityBindingScope;
  }): Promise<Outcome<ResolvedAuthority>>;

  getRemoteAvailability(input: {
    ctx: OperationContext;
    targetTenantId: string;
    targetWikiId: string;
  }): Promise<Outcome<RemoteAvailabilityDecision>>;

  // Optional public baseline-reset operation for remote live-link resync;
  // delegates to the internal transport core reset (returns current baseline
  // without fabricating events). The peer request itself is target-only.
  resetPublishedBaseline?(input: {
    ctx: OperationContext;
    targetWikiId: string;
    targetAccess?: TargetEndAccess;
    targetTenantId?: string;
    bindingScope?: CapabilityBindingScope;
  }): Promise<
    Outcome<{
      readonly targetWikiId: string;
      readonly headCursor: PublishedCursor | null;
      readonly sequence: number;
    }>
  >;
}
