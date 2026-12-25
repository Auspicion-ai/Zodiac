import type {
  CapabilityBindingScope,
  EncryptionLevel,
  OperationContext,
  ResolvedAuthority,
} from '../../identity-tenancy/ports/identity-port.ts';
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
} from '../ports/interlink-port.ts';
import type {
  CrossInstanceCatalogPage,
  CrossInstanceChangePage,
  RemoteAvailabilityDecision,
} from '../ports/cross-instance-transport-port.ts';
import type { CrossInstanceTransportAdapter } from './cross-instance-transport.ts';
import { refuse, ok, sanitizeDependencyRefusal, type RefusalOutcome } from '../errors/refusal-mapping.ts';

export interface InMemoryTransportHooks {
  beforeCall?(operation: string, input: unknown): void;
  afterCall?(operation: string, input: unknown, outcome: unknown): void;
}

export interface InMemoryRemoteWikiConfig {
  readonly published?: boolean;
  readonly encryptionLevel?: EncryptionLevel;
  readonly publicationRevision?: number;
  readonly authority?: ResolvedAuthority;
  readonly tombstoned?: boolean;
  readonly tenantId?: string;
}

interface CatalogPageFixture {
  readonly items: readonly CatalogItemView[];
  readonly nextCursor?: CatalogCursor | null;
  readonly hasMore?: boolean;
}

interface ChangePageFixture {
  readonly events: readonly PublishedChangeEvent[];
  readonly nextCursor?: PublishedCursor | null;
  readonly hasMore?: boolean;
}

interface RemoteWikiState {
  published: boolean;
  tombstoned: boolean;
  tenantId?: string;
  encryptionLevel: EncryptionLevel;
  publicationRevision: number;
  authority?: ResolvedAuthority;
  availabilityOverride?: Outcome<RemoteAvailabilityDecision>;
  readonly gateOverrides: Map<PublicPublicationGatePath, Outcome<PublicationGateDecision>>;
  readonly catalogPages: Map<string, CatalogPageFixture>;
  readonly changePages: Map<string, ChangePageFixture>;
}

export class InMemoryCrossInstanceTransportAdapter implements CrossInstanceTransportAdapter {
  readonly calls: {
    readonly operation: string;
    readonly targetWikiId?: string;
    readonly path?: string;
    readonly targetTenantId?: string;
    readonly targetReference?: string;
    readonly bindingScope?: string;
    readonly targetAccessMode?: string;
  }[] = [];
  readonly baselineResets: { readonly targetWikiId: string }[] = [];
  readonly #wikis = new Map<string, RemoteWikiState>();
  #hooks: InMemoryTransportHooks;

  constructor(options: { readonly hooks?: InMemoryTransportHooks } = {}) {
    this.#hooks = options.hooks ?? {};
  }

  setHooks(hooks: InMemoryTransportHooks): void {
    this.#hooks = hooks;
  }

  configureWiki(wikiId: string, config: InMemoryRemoteWikiConfig = {}): void {
    const existing = this.#wikis.get(wikiId);
    if (existing) {
      if (config.published !== undefined) existing.published = config.published;
      if (config.encryptionLevel !== undefined) existing.encryptionLevel = config.encryptionLevel;
      if (config.publicationRevision !== undefined) {
        existing.publicationRevision = config.publicationRevision;
      }
      if (config.authority !== undefined) existing.authority = config.authority;
      if (config.tombstoned !== undefined) existing.tombstoned = config.tombstoned;
      if (config.tenantId !== undefined) existing.tenantId = config.tenantId;
      return;
    }
    this.#wikis.set(wikiId, {
      published: config.published ?? true,
      tombstoned: config.tombstoned ?? false,
      ...(config.tenantId !== undefined ? { tenantId: config.tenantId } : {}),
      encryptionLevel: config.encryptionLevel ?? 'public',
      publicationRevision: config.publicationRevision ?? 1,
      ...(config.authority !== undefined ? { authority: config.authority } : {}),
      gateOverrides: new Map(),
      catalogPages: new Map(),
      changePages: new Map(),
    });
  }

  #wiki(wikiId: string): RemoteWikiState {
    let wiki = this.#wikis.get(wikiId);
    if (!wiki) {
      wiki = {
        published: false,
        tombstoned: false,
        encryptionLevel: 'public',
        publicationRevision: 1,
        gateOverrides: new Map(),
        catalogPages: new Map(),
        changePages: new Map(),
      };
      this.#wikis.set(wikiId, wiki);
    }
    return wiki;
  }

  setGateOutcome(
    wikiId: string,
    path: PublicPublicationGatePath,
    outcome: Outcome<PublicationGateDecision>,
  ): void {
    this.#wiki(wikiId).gateOverrides.set(path, outcome);
  }

  allowGate(wikiId: string, path: PublicPublicationGatePath): void {
    const wiki = this.#wiki(wikiId);
    this.setGateOutcome(wikiId, path, ok({
      allowed: true,
      wikiId,
      path,
      publicationRevision: wiki.publicationRevision,
    }));
  }

  denyGate(
    wikiId: string,
    path: PublicPublicationGatePath,
    refusal: 'not_published' | 'encryption_lift_required' | 'upstream_unavailable',
  ): void {
    this.setGateOutcome(wikiId, path, refuse(refusal, { subject: wikiId }));
  }

  scriptCatalogPage(
    wikiId: string,
    cursorKey: string | undefined,
    page: CatalogPageFixture,
  ): void {
    this.#wiki(wikiId).catalogPages.set(cursorKey ?? '__start__', {
      items: structuredClone(page.items),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(page.hasMore !== undefined ? { hasMore: page.hasMore } : {}),
    });
  }

  scriptChangeBatch(
    wikiId: string,
    sinceKey: string | undefined,
    page: ChangePageFixture,
  ): void {
    this.#wiki(wikiId).changePages.set(sinceKey ?? '__start__', {
      events: structuredClone(page.events),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      ...(page.hasMore !== undefined ? { hasMore: page.hasMore } : {}),
    });
  }

  setAuthority(wikiId: string, authority: ResolvedAuthority | undefined): void {
    const wiki = this.#wiki(wikiId);
    if (authority === undefined) delete wiki.authority;
    else wiki.authority = structuredClone(authority);
  }

  closeWiki(wikiId: string): void {
    const wiki = this.#wiki(wikiId);
    wiki.published = false;
    wiki.tombstoned = true;
  }

  setAvailabilityOutcome(wikiId: string, outcome: Outcome<RemoteAvailabilityDecision>): void {
    this.#wiki(wikiId).availabilityOverride = structuredClone(outcome);
  }

  #before(operation: string, input: unknown): void {
    const record: {
      operation: string;
      targetWikiId?: string;
      path?: string;
      targetTenantId?: string;
      targetReference?: string;
      bindingScope?: string;
      targetAccessMode?: string;
    } = { operation };
    if (input && typeof input === 'object') {
      const obj = input as Record<string, unknown>;
      if (typeof obj.targetWikiId === 'string') record.targetWikiId = obj.targetWikiId;
      if (typeof obj.path === 'string') record.path = obj.path;
      if (typeof obj.targetTenantId === 'string') {
        record.targetTenantId = obj.targetTenantId;
      }
      if (typeof obj.targetReference === 'string') {
        record.targetReference = obj.targetReference;
      }
      if (typeof obj.bindingScope === 'string') record.bindingScope = obj.bindingScope;
      const targetAccess = obj.targetAccess;
      if (targetAccess && typeof targetAccess === 'object') {
        const mode = (targetAccess as Record<string, unknown>).mode;
        if (typeof mode === 'string') record.targetAccessMode = mode;
      }
    }
    this.calls.push(record);
    this.#hooks.beforeCall?.(operation, input);
  }

  #after(operation: string, input: unknown, outcome: unknown): void {
    this.#hooks.afterCall?.(operation, input, outcome);
  }

  #availabilityRefusal(wiki: RemoteWikiState): RefusalOutcome | undefined {
    if (wiki.encryptionLevel !== 'public') {
      return refuse('encryption_lift_required');
    }
    if (!wiki.published) return refuse('not_published');
    return undefined;
  }

  async fetchPublishedCatalogPage(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly query: CopyQuerySpec;
    readonly limit: number;
    readonly cursor?: CatalogCursor;
  }): Promise<Outcome<CrossInstanceCatalogPage>> {
    this.#before('fetchPublishedCatalogPage', input);
    const wiki = this.#wiki(input.targetWikiId);
    const unavailable = this.#availabilityRefusal(wiki);
    if (unavailable) {
      this.#after('fetchPublishedCatalogPage', input, unavailable);
      return unavailable;
    }
    const page = wiki.catalogPages.get(input.cursor ?? '__start__');
    const items = page?.items ?? [];
    const nextCursor = page?.nextCursor ?? null;
    const hasMore = page?.hasMore ?? nextCursor !== null;
    const outcome = ok({
      targetWikiId: input.targetWikiId,
      items: structuredClone(items),
      nextCursor: nextCursor ?? null,
      hasMore,
    });
    this.#after('fetchPublishedCatalogPage', input, outcome);
    return outcome;
  }

  async fetchPublishedChanges(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly since?: PublishedCursor;
    readonly limit: number;
    readonly targetAccess?: TargetEndAccess;
    readonly targetTenantId?: string;
    readonly targetReference?: string;
    readonly bindingScope?: CapabilityBindingScope;
  }): Promise<Outcome<CrossInstanceChangePage>> {
    this.#before('fetchPublishedChanges', input);
    const wiki = this.#wiki(input.targetWikiId);
    if (input.targetAccess?.mode === 'authority') {
      const authority = input.targetAccess.authority;
      if (authority.wikiId !== input.targetWikiId) {
        const outcome = refuse('forbidden', { subject: input.targetWikiId });
        this.#after('fetchPublishedChanges', input, outcome);
        return outcome;
      }
      if (input.targetTenantId !== undefined && authority.tenantId !== input.targetTenantId) {
        const outcome = refuse('forbidden', { subject: input.targetWikiId });
        this.#after('fetchPublishedChanges', input, outcome);
        return outcome;
      }
      if (authority.encryptionLevel !== 'public') {
        const outcome = refuse('encryption_lift_required', { subject: input.targetWikiId });
        this.#after('fetchPublishedChanges', input, outcome);
        return outcome;
      }
    } else if (input.targetAccess?.mode === 'capability') {
      if (input.targetTenantId === undefined) {
        const outcome = refuse('validation_error', { field: 'targetTenantId' });
        this.#after('fetchPublishedChanges', input, outcome);
        return outcome;
      }
      if (input.targetReference === undefined) {
        const outcome = refuse('validation_error', { field: 'targetReference' });
        this.#after('fetchPublishedChanges', input, outcome);
        return outcome;
      }
      if (input.bindingScope === undefined) {
        const outcome = refuse('validation_error', { field: 'bindingScope' });
        this.#after('fetchPublishedChanges', input, outcome);
        return outcome;
      }
      if (input.targetAccess.capabilityToken.trim().length === 0) {
        const outcome = refuse('capability_invalid', { field: 'capabilityToken' });
        this.#after('fetchPublishedChanges', input, outcome);
        return outcome;
      }
      if (wiki.tenantId !== undefined && wiki.tenantId !== input.targetTenantId) {
        const outcome = refuse('forbidden', { subject: input.targetWikiId });
        this.#after('fetchPublishedChanges', input, outcome);
        return outcome;
      }
    }
    const unavailable = this.#availabilityRefusal(wiki);
    if (unavailable) {
      this.#after('fetchPublishedChanges', input, unavailable);
      return unavailable;
    }
    const page = wiki.changePages.get(input.since ?? '__start__');
    const events = page?.events ?? [];
    const nextCursor = page?.nextCursor ?? null;
    const hasMore = page?.hasMore ?? false;
    const outcome = ok({
      targetWikiId: input.targetWikiId,
      events: structuredClone(events),
      nextCursor: nextCursor ?? null,
      hasMore,
    });
    this.#after('fetchPublishedChanges', input, outcome);
    return outcome;
  }

  async checkPublicGate(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly path: PublicPublicationGatePath;
  }): Promise<Outcome<PublicationGateDecision>> {
    this.#before('checkPublicGate', input);
    const wiki = this.#wiki(input.targetWikiId);
    const override = wiki.gateOverrides.get(input.path);
    if (override) {
      const outcome = structuredClone(override);
      this.#after('checkPublicGate', input, outcome);
      return outcome;
    }
    const unavailable = this.#availabilityRefusal(wiki);
    if (unavailable) {
      const outcome =
        unavailable.refusal === 'encryption_lift_required'
          ? refuse('encryption_lift_required', { subject: input.targetWikiId })
          : refuse('not_published', { subject: input.targetWikiId });
      this.#after('checkPublicGate', input, outcome);
      return outcome;
    }
    const outcome = ok({
      allowed: true as const,
      wikiId: input.targetWikiId,
      path: input.path,
      publicationRevision: wiki.publicationRevision,
    });
    this.#after('checkPublicGate', input, outcome);
    return outcome;
  }

  async fetchTargetAuthority(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly targetTenantId: string;
    readonly targetReference: string;
    readonly capabilityToken: string;
    readonly bindingScope: CapabilityBindingScope;
  }): Promise<Outcome<ResolvedAuthority>> {
    this.#before('fetchTargetAuthority', input);
    const wiki = this.#wiki(input.targetWikiId);
    if (!wiki.authority) {
      const outcome = refuse('wiki_not_found', { subject: input.targetWikiId });
      this.#after('fetchTargetAuthority', input, outcome);
      return outcome;
    }
    if (wiki.authority.tenantId !== input.targetTenantId) {
      const outcome = refuse('wiki_not_found', { subject: input.targetWikiId });
      this.#after('fetchTargetAuthority', input, outcome);
      return outcome;
    }
    const outcome = ok(structuredClone(wiki.authority));
    this.#after('fetchTargetAuthority', input, outcome);
    return outcome;
  }

  async getRemoteAvailability(input: {
    readonly ctx: OperationContext;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
  }): Promise<Outcome<RemoteAvailabilityDecision>> {
    this.#before('getRemoteAvailability', input);
    const wiki = this.#wiki(input.targetWikiId);
    if (wiki.availabilityOverride) {
      const outcome = structuredClone(wiki.availabilityOverride);
      this.#after('getRemoteAvailability', input, outcome);
      return outcome;
    }
    if (wiki.tenantId !== undefined && wiki.tenantId !== input.targetTenantId) {
      const outcome = refuse('forbidden', { subject: input.targetWikiId });
      this.#after('getRemoteAvailability', input, outcome);
      return outcome;
    }
    const unavailable = this.#availabilityRefusal(wiki);
    if (unavailable) {
      const outcome = refuse(unavailable.refusal, { subject: input.targetWikiId });
      this.#after('getRemoteAvailability', input, outcome);
      return outcome;
    }
    const outcome = ok({
      targetWikiId: input.targetWikiId,
      targetTenantId: wiki.tenantId ?? input.targetTenantId,
      publiclyAvailable: true,
      tombstoned: false,
      publicationRevision: wiki.publicationRevision,
    });
    this.#after('getRemoteAvailability', input, outcome);
    return outcome;
  }

  async resetPublishedBaseline(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly targetAccess?: TargetEndAccess;
    readonly targetTenantId?: string;
    readonly bindingScope?: CapabilityBindingScope;
  }): Promise<Outcome<{ readonly targetWikiId: string; readonly headCursor: PublishedCursor | null; readonly sequence: number }>> {
    this.#before('resetPublishedBaseline', input);
    this.baselineResets.push({ targetWikiId: input.targetWikiId });
    const wiki = this.#wiki(input.targetWikiId);
    const unavailable = this.#availabilityRefusal(wiki);
    if (unavailable) {
      const outcome = refuse(sanitizeDependencyRefusal(unavailable.refusal), {
        subject: input.targetWikiId,
      });
      this.#after('resetPublishedBaseline', input, outcome);
      return outcome;
    }
    const outcome = ok({
      targetWikiId: input.targetWikiId,
      headCursor: null,
      sequence: 0,
    });
    this.#after('resetPublishedBaseline', input, outcome);
    return outcome;
  }
}
