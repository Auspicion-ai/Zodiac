import type {
  AuthorizationDecision,
  CapabilityBindingScope,
  CapabilityGrantIssued,
  CapabilityGrantRecord,
  CapabilityGrantResolved,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingResolved,
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  WikiAction,
  IdentityRefusalName,
} from '../../src/identity-tenancy/ports/identity-port.ts';
import type {
  DeletionSweepStatus,
  FeedBaseline,
  PublicationGateDecision,
  PublicationGatePath,
  PublicationPort,
  PublishedChangeBatch,
  PublishedChangeEvent,
  PublicAvailabilityDecision,
  PublicationTombstoneRecord,
  PublicPublicationGatePath,
} from '../../src/publication/ports/publication-port.ts';
import type {
  CatalogCursor,
  CatalogItemView,
  CatalogPort,
  CatalogQueryResult,
} from '../../src/catalog/ports/catalog-port.ts';
import { createInterlinkComposition, type InterlinkComposition } from '../../src/interlink/composition.ts';
import {
  DeterministicInterlinkClock,
  InMemoryFaultInjector,
  InMemoryTimeoutSeam,
  type RateLimiterSeam,
} from '../../src/interlink/bounds/runtime.ts';
import { InMemoryInterlinkLogSink } from '../../src/interlink/logging/redacted-events.ts';
import { InMemoryReferenceStore } from '../../src/interlink/references/reference-store.ts';
import {
  InMemoryCrossInstanceTransportAdapter,
  type InMemoryTransportHooks,
} from '../../src/interlink/transport/in-memory-transport-adapter.ts';
import type { InterlinkStoreHooks } from '../../src/interlink/storage/tenant-store.ts';
import type {
  InterlinkRefusalName,
  Outcome,
  PublishedCursor,
} from '../../src/interlink/ports/interlink-port.ts';

export const TEST_CURSOR_KEY = '0123456789abcdef0123456789abcdef';

export class TestIds {
  #counts = new Map<string, number>();

  next(prefix: string): string {
    const count = (this.#counts.get(prefix) ?? 0) + 1;
    this.#counts.set(prefix, count);
    return `${prefix}-${String(count).padStart(4, '0')}`;
  }
}

export class FixtureRateLimiter implements RateLimiterSeam {
  deny = false;
  maxPerKey?: number;
  calls: { key: string; nowMs: number; limitPerMinute: number }[] = [];
  readonly #counts = new Map<string, number>();

  allow(key: string, nowMs: number, limitPerMinute: number): boolean {
    this.calls.push({ key, nowMs, limitPerMinute });
    if (this.deny) return false;
    if (this.maxPerKey !== undefined) {
      const count = this.#counts.get(key) ?? 0;
      if (count >= this.maxPerKey) return false;
      this.#counts.set(key, count + 1);
    }
    return true;
  }

  reset(): void {
    this.calls = [];
    this.#counts.clear();
    this.deny = false;
    this.maxPerKey = undefined;
  }
}

export function makeAuthority(overrides: Partial<ResolvedAuthority> = {}): ResolvedAuthority {
  return {
    authorityRef: 'auth-0001',
    principalId: 'account-0001',
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    role: 'owner',
    encryptionLevel: 'public',
    authMethod: 'device_token',
    issuedAt: '2026-12-01T00:00:00.000Z',
    expiresAt: '2027-12-01T00:00:00.000Z',
    ...overrides,
  };
}

export function makeContext(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    requestId: 'req-0001',
    correlationId: 'corr-0001',
    surface: 'http',
    ...overrides,
  };
}

export interface FakeGrantEntry {
  readonly grant: CapabilityGrantRecord;
  readonly resolved: CapabilityGrantResolved;
  readonly token: string;
}

export class FakeIdentity {
  readonly authorizeCalls: {
    readonly wikiId: string;
    readonly action: WikiAction;
    readonly authority: ResolvedAuthority;
  }[] = [];
  readonly issueGrantCalls: unknown[] = [];
  readonly verifyGrantCalls: { readonly wikiId: string; readonly token: string }[] = [];
  readonly revokeGrantCalls: { readonly wikiId: string; readonly grantId: string }[] = [];
  readonly issueCrossCalls: unknown[] = [];
  readonly verifyCrossCalls: unknown[] = [];
  readonly revokeCrossCalls: unknown[] = [];

  readonly #denied = new Map<string, IdentityRefusalName>();
  readonly grantsByToken = new Map<string, FakeGrantEntry>();
  readonly grantsById = new Map<string, CapabilityGrantRecord>();
  readonly crossByToken = new Map<string, CrossTenantCapabilityBindingRecord>();
  readonly crossById = new Map<string, CrossTenantCapabilityBindingRecord>();
  readonly overrides = new Map<string, Outcome<unknown>>();

  #grantCounter = 0;
  #crossCounter = 0;
  #bindingCounter = 0;

  denyAction(wikiId: string, action: WikiAction, refusal: IdentityRefusalName = 'forbidden'): void {
    this.#denied.set(`${wikiId}:${action}`, refusal);
  }

  allowAction(wikiId: string, action: WikiAction): void {
    this.#denied.delete(`${wikiId}:${action}`);
  }

  setOverride(operation: string, outcome: Outcome<unknown>): void {
    this.overrides.set(operation, outcome);
  }

  clearOverrides(): void {
    this.overrides.clear();
  }

  exportState(): unknown {
    return {
      grants: [...this.grantsById.entries()]
        .map(([id, grant]) => ({ id, grant: structuredClone(grant) }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      tokens: [...this.grantsByToken.keys()].sort(),
      cross: [...this.crossById.entries()]
        .map(([id, binding]) => ({ id, binding: structuredClone(binding) }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      crossTokens: [...this.crossByToken.keys()].sort(),
    };
  }

  async authorizeAction(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly action: WikiAction;
    readonly resource?: string;
  }): Promise<Outcome<AuthorizationDecision>> {
    this.authorizeCalls.push({
      wikiId: input.authority.wikiId,
      action: input.action,
      authority: input.authority,
    });
    const override = this.overrides.get(`authorizeAction:${input.authority.wikiId}:${input.action}`);
    if (override) return override as Outcome<AuthorizationDecision>;
    const denied = this.#denied.get(`${input.authority.wikiId}:${input.action}`);
    if (denied) {
      return { ok: false, refusal: denied, subject: input.authority.wikiId };
    }
    return {
      ok: true,
      value: {
        allowed: true,
        action: input.action,
        tenantId: input.authority.tenantId,
        wikiId: input.authority.wikiId,
      },
    };
  }

  async issueCapabilityGrant(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly scope: 'read' | 'write';
    readonly expiresAt?: string;
  }): Promise<Outcome<CapabilityGrantIssued>> {
    this.issueGrantCalls.push(input);
    const override = this.overrides.get('issueCapabilityGrant');
    if (override) return override as Outcome<CapabilityGrantIssued>;
    this.#grantCounter += 1;
    const grantId = `grant-${String(this.#grantCounter).padStart(4, '0')}`;
    const token = `tok-valid-${String(this.#grantCounter).padStart(4, '0')}`;
    const issuedAt = '2026-12-23T00:00:00.000Z';
    const grant: CapabilityGrantRecord = {
      grantId,
      wikiId: input.wikiId,
      tenantId: input.authority.tenantId,
      scope: input.scope,
      state: 'active',
      issuedByAccountId: input.authority.principalId,
      issuedAt,
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    };
    const resolved: CapabilityGrantResolved = {
      grantId,
      wikiId: input.wikiId,
      tenantId: input.authority.tenantId,
      scope: input.scope,
      role: 'viewer',
      authority: {
        ...input.authority,
        authorityRef: `cap-${grantId}`,
        capabilityGrantId: grantId,
      },
    };
    this.grantsByToken.set(token, { grant, resolved, token });
    this.grantsById.set(grantId, grant);
    return { ok: true, value: { grant, token } };
  }

  scriptGrant(entry: FakeGrantEntry): void {
    this.grantsByToken.set(entry.token, entry);
    this.grantsById.set(entry.grant.grantId, entry.grant);
  }

  async verifyCapabilityGrant(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly token: string;
  }): Promise<Outcome<CapabilityGrantResolved>> {
    this.verifyGrantCalls.push({ wikiId: input.wikiId, token: input.token });
    const override = this.overrides.get('verifyCapabilityGrant');
    if (override) return override as Outcome<CapabilityGrantResolved>;
    const entry = this.grantsByToken.get(input.token);
    if (!entry) {
      return { ok: false, refusal: 'capability_invalid', field: 'capabilityToken' };
    }
    if (entry.grant.state === 'revoked') {
      return { ok: false, refusal: 'capability_revoked' };
    }
    if (entry.grant.expiresAt !== undefined) {
      const expires = Date.parse(entry.grant.expiresAt);
      if (Number.isFinite(expires) && expires <= Date.parse('2026-12-23T00:00:00.000Z')) {
        return { ok: false, refusal: 'capability_revoked' };
      }
    }
    if (entry.resolved.wikiId !== input.wikiId) {
      return { ok: false, refusal: 'wiki_not_found' };
    }
    return { ok: true, value: structuredClone(entry.resolved) };
  }

  async revokeCapabilityGrant(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly grantId: string;
  }): Promise<Outcome<CapabilityGrantRecord>> {
    this.revokeGrantCalls.push({ wikiId: input.wikiId, grantId: input.grantId });
    const override = this.overrides.get('revokeCapabilityGrant');
    if (override) return override as Outcome<CapabilityGrantRecord>;
    const grant = this.grantsById.get(input.grantId);
    if (!grant) return { ok: false, refusal: 'wiki_not_found' };
    const revoked: CapabilityGrantRecord = {
      ...grant,
      state: 'revoked',
      revokedAt: '2026-12-23T00:00:00.000Z',
      revokedByAccountId: input.authority.principalId,
    };
    this.grantsById.set(input.grantId, revoked);
    for (const [token, entry] of this.grantsByToken) {
      if (entry.grant.grantId === input.grantId) {
        this.grantsByToken.set(token, { ...entry, grant: revoked });
      }
    }
    return { ok: true, value: revoked };
  }

  async issueCrossTenantCapabilityBinding(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly sourceWikiId: string;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
    readonly expiresAt?: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingIssued>> {
    this.issueCrossCalls.push(input);
    const override = this.overrides.get('issueCrossTenantCapabilityBinding');
    if (override) return override as Outcome<CrossTenantCapabilityBindingIssued>;
    this.#crossCounter += 1;
    const bindingId = `ctb-${String(this.#crossCounter).padStart(4, '0')}`;
    const token = `tok-cross-${String(this.#crossCounter).padStart(4, '0')}`;
    const binding: CrossTenantCapabilityBindingRecord = {
      bindingId,
      sourceTenantId: input.authority.tenantId,
      sourceWikiId: input.sourceWikiId,
      targetTenantId: input.targetTenantId,
      targetWikiId: input.targetWikiId,
      targetReference: input.targetReference,
      scope: input.scope,
      state: 'active',
      issuedByAccountId: input.authority.principalId,
      issuedAt: '2026-12-23T00:00:00.000Z',
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    };
    this.crossByToken.set(token, binding);
    this.crossById.set(bindingId, binding);
    return { ok: true, value: { binding, token } };
  }

  scriptCrossBinding(binding: CrossTenantCapabilityBindingRecord, token: string): void {
    this.crossByToken.set(token, binding);
    this.crossById.set(binding.bindingId, binding);
  }

  async verifyCrossTenantCapabilityBinding(input: {
    readonly ctx: OperationContext;
    readonly token: string;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
  }): Promise<Outcome<CrossTenantCapabilityBindingResolved>> {
    this.verifyCrossCalls.push(input);
    const override = this.overrides.get('verifyCrossTenantCapabilityBinding');
    if (override) return override as Outcome<CrossTenantCapabilityBindingResolved>;
    const binding = this.crossByToken.get(input.token);
    if (!binding) {
      return { ok: false, refusal: 'capability_invalid', field: 'capabilityToken' };
    }
    if (binding.state === 'revoked') {
      return { ok: false, refusal: 'capability_revoked' };
    }
    if (
      binding.targetTenantId !== input.targetTenantId ||
      binding.targetWikiId !== input.targetWikiId ||
      binding.targetReference !== input.targetReference ||
      binding.scope !== input.scope
    ) {
      return { ok: false, refusal: 'forbidden' };
    }
    return {
      ok: true,
      value: { binding: structuredClone(binding), verifiedAt: '2026-12-23T00:00:00.000Z' },
    };
  }

  async revokeCrossTenantCapabilityBinding(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly sourceWikiId: string;
    readonly bindingId: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingRecord>> {
    this.revokeCrossCalls.push(input);
    const override = this.overrides.get('revokeCrossTenantCapabilityBinding');
    if (override) return override as Outcome<CrossTenantCapabilityBindingRecord>;
    const binding = this.crossById.get(input.bindingId);
    if (!binding) return { ok: false, refusal: 'wiki_not_found' };
    const revoked: CrossTenantCapabilityBindingRecord = {
      ...binding,
      state: 'revoked',
      revokedAt: '2026-12-23T00:00:00.000Z',
      revokedByAccountId: input.authority.principalId,
    };
    this.crossById.set(input.bindingId, revoked);
    for (const [token, entry] of this.crossByToken) {
      if (entry.bindingId === input.bindingId) this.crossByToken.set(token, revoked);
    }
    return { ok: true, value: revoked };
  }
}

interface FakeWikiPublicationState {
  published: boolean;
  available: boolean;
  tombstoned: boolean;
  encryptionLevel: 'public' | 'client_no_escrow' | 'client_escrow_wrapped';
  publicationRevision: number;
  authorityGateOverrides: Map<string, Outcome<PublicationGateDecision>>;
  publicGateOverrides: Map<string, Outcome<PublicationGateDecision>>;
  availabilityOverride?: Outcome<PublicAvailabilityDecision>;
  tombstoneOverride?: Outcome<PublicationTombstoneRecord>;
  pullPages: Map<string, Outcome<PublishedChangeBatch>>;
  resyncOverride?: Outcome<FeedBaseline>;
}

export class FakePublication {
  readonly authorityGateCalls: {
    wikiId: string;
    path: PublicationGatePath;
    authority: ResolvedAuthority;
  }[] = [];
  readonly publicGateCalls: { wikiId: string; path: PublicPublicationGatePath }[] = [];
  readonly availabilityCalls: { wikiId: string }[] = [];
  readonly tombstoneCalls: { wikiId: string }[] = [];
  readonly pullCalls: { wikiId: string; since?: string; limit?: number }[] = [];
  readonly resyncCalls: { wikiId: string }[] = [];
  readonly citationCalls: { wikiId: string }[] = [];
  readonly sweepStatusCalls: { wikiId: string }[] = [];
  readonly recordPropagationCalls: unknown[] = [];
  readonly sweepStatuses = new Map<string, Outcome<DeletionSweepStatus>>();
  recordPropagationOutcome?: Outcome<DeletionSweepStatus>;
  onPull?: (input: { wikiId: string; since?: string }) => void;
  onResync?: (input: { wikiId: string }) => void;
  beforeAvailability?: (wikiId: string) => void;

  readonly #wikis = new Map<string, FakeWikiPublicationState>();

  #state(wikiId: string): FakeWikiPublicationState {
    let state = this.#wikis.get(wikiId);
    if (!state) {
      state = {
        published: false,
        available: false,
        tombstoned: false,
        encryptionLevel: 'public',
        publicationRevision: 1,
        authorityGateOverrides: new Map(),
        publicGateOverrides: new Map(),
        pullPages: new Map(),
      };
      this.#wikis.set(wikiId, state);
    }
    return state;
  }

  configureWiki(
    wikiId: string,
    config: {
      published?: boolean;
      available?: boolean;
      tombstoned?: boolean;
      encryptionLevel?: 'public' | 'client_no_escrow' | 'client_escrow_wrapped';
      publicationRevision?: number;
    } = {},
  ): void {
    const state = this.#state(wikiId);
    state.published = config.published ?? true;
    state.available = config.available ?? state.published;
    state.tombstoned = config.tombstoned ?? false;
    state.encryptionLevel = config.encryptionLevel ?? 'public';
    state.publicationRevision = config.publicationRevision ?? 1;
  }

  publishPublicWiki(wikiId: string): void {
    this.configureWiki(wikiId, { published: true, available: true, tombstoned: false });
  }

  closeWiki(wikiId: string): void {
    const state = this.#state(wikiId);
    state.published = false;
    state.available = false;
    state.tombstoned = true;
  }

  setAuthorityGateOutcome(
    wikiId: string,
    path: PublicationGatePath,
    outcome: Outcome<PublicationGateDecision>,
  ): void {
    this.#state(wikiId).authorityGateOverrides.set(path, outcome);
  }

  setPublicGateOutcome(
    wikiId: string,
    path: PublicPublicationGatePath,
    outcome: Outcome<PublicationGateDecision>,
  ): void {
    this.#state(wikiId).publicGateOverrides.set(path, outcome);
  }

  setAvailabilityOverride(wikiId: string, outcome: Outcome<PublicAvailabilityDecision>): void {
    this.#state(wikiId).availabilityOverride = outcome;
  }

  setTombstoneOverride(wikiId: string, outcome: Outcome<PublicationTombstoneRecord>): void {
    this.#state(wikiId).tombstoneOverride = outcome;
  }

  scriptChanges(
    wikiId: string,
    since: PublishedCursor | undefined,
    outcome: Outcome<PublishedChangeBatch>,
  ): void {
    this.#state(wikiId).pullPages.set(since ?? '__start__', outcome);
  }

  scriptResync(wikiId: string, outcome: Outcome<FeedBaseline>): void {
    this.#state(wikiId).resyncOverride = outcome;
  }

  #gateDecision(
    wikiId: string,
    path: PublicationGatePath | PublicPublicationGatePath,
  ): Outcome<PublicationGateDecision> {
    const state = this.#state(wikiId);
    if (state.encryptionLevel !== 'public') {
      return { ok: false, refusal: 'encryption_lift_required', subject: wikiId };
    }
    if (!state.published || state.tombstoned || !state.available) {
      return { ok: false, refusal: 'not_published', subject: wikiId };
    }
    return {
      ok: true,
      value: {
        allowed: true,
        wikiId,
        path,
        publicationRevision: state.publicationRevision,
      },
    };
  }

  async checkPublicationGate(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly path: PublicationGatePath;
  }): Promise<Outcome<PublicationGateDecision>> {
    this.authorityGateCalls.push({
      wikiId: input.wikiId,
      path: input.path,
      authority: input.authority,
    });
    const state = this.#state(input.wikiId);
    const override = state.authorityGateOverrides.get(input.path);
    if (override) return structuredClone(override);
    return this.#gateDecision(input.wikiId, input.path);
  }

  async checkPublicPublicationGate(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly path: PublicPublicationGatePath;
  }): Promise<Outcome<PublicationGateDecision>> {
    this.publicGateCalls.push({ wikiId: input.wikiId, path: input.path });
    if (
      input.path !== 'searchability' &&
      input.path !== 'reference' &&
      input.path !== 'citation' &&
      input.path !== 'vector_egress'
    ) {
      return { ok: false, refusal: 'validation_error', field: 'path' };
    }
    const state = this.#state(input.wikiId);
    const override = state.publicGateOverrides.get(input.path);
    if (override) return structuredClone(override);
    return this.#gateDecision(input.wikiId, input.path);
  }

  async checkPublicAvailability(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<Outcome<PublicAvailabilityDecision>> {
    this.availabilityCalls.push({ wikiId: input.wikiId });
    this.beforeAvailability?.(input.wikiId);
    const state = this.#state(input.wikiId);
    if (state.availabilityOverride) return structuredClone(state.availabilityOverride);
    if (state.encryptionLevel !== 'public') {
      return { ok: false, refusal: 'encryption_lift_required', subject: input.wikiId };
    }
    if (!state.available || !state.published || state.tombstoned) {
      return { ok: false, refusal: 'not_published', subject: input.wikiId };
    }
    return {
      ok: true,
      value: {
        publiclyAvailable: true,
        wikiId: input.wikiId,
        publicationRevision: state.publicationRevision,
      },
    };
  }

  async getPublicationTombstone(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<Outcome<PublicationTombstoneRecord>> {
    this.tombstoneCalls.push({ wikiId: input.wikiId });
    const state = this.#state(input.wikiId);
    if (state.tombstoneOverride) return structuredClone(state.tombstoneOverride);
    if (state.encryptionLevel !== 'public') {
      return { ok: false, refusal: 'encryption_lift_required', subject: input.wikiId };
    }
    if (!state.available || !state.published) {
      return { ok: false, refusal: 'not_published', subject: input.wikiId };
    }
    return {
      ok: true,
      value: {
        wikiId: input.wikiId,
        tenantId: 'tenant-A',
        tombstoned: state.tombstoned,
        publicationRevision: state.publicationRevision,
        ...(state.tombstoned ? { tombstonedAt: '2026-12-23T00:00:00.000Z' } : {}),
      },
    };
  }

  async pullPublishedChanges(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly since?: PublishedCursor;
    readonly limit?: number;
  }): Promise<Outcome<PublishedChangeBatch>> {
    this.pullCalls.push({
      wikiId: input.wikiId,
      ...(input.since !== undefined ? { since: input.since } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    const state = this.#state(input.wikiId);
    if (state.encryptionLevel !== 'public') {
      return { ok: false, refusal: 'encryption_lift_required', subject: input.wikiId };
    }
    if (!state.published || state.tombstoned || !state.available) {
      return { ok: false, refusal: 'not_published', subject: input.wikiId };
    }
    const outcome = state.pullPages.get(input.since ?? '__start__') ?? {
      ok: true as const,
      value: {
        wikiId: input.wikiId,
        events: [],
        nextCursor: null,
        hasMore: false,
      },
    };
    this.onPull?.({ wikiId: input.wikiId, ...(input.since !== undefined ? { since: input.since } : {}) });
    return structuredClone(outcome);
  }

  async resyncPublishedFeed(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
  }): Promise<Outcome<FeedBaseline>> {
    this.resyncCalls.push({ wikiId: input.wikiId });
    this.onResync?.({ wikiId: input.wikiId });
    const state = this.#state(input.wikiId);
    if (state.encryptionLevel !== 'public') {
      return { ok: false, refusal: 'encryption_lift_required', subject: input.wikiId };
    }
    if (!state.published || state.tombstoned || !state.available) {
      return { ok: false, refusal: 'not_published', subject: input.wikiId };
    }
    if (state.resyncOverride) return structuredClone(state.resyncOverride);
    return {
      ok: true,
      value: {
        wikiId: input.wikiId,
        headCursor: 'cur-baseline' as PublishedCursor,
        sequence: 0,
      },
    };
  }

  async gateCitation(input: { readonly ctx: OperationContext; readonly wikiId: string }) {
    this.citationCalls.push({ wikiId: input.wikiId });
    return { ok: false as const, refusal: 'not_published' as const, subject: input.wikiId };
  }

  scriptSweepStatus(wikiId: string, outcome: Outcome<DeletionSweepStatus>): void {
    this.sweepStatuses.set(wikiId, outcome);
  }

  async getDeletionSweepStatus(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
  }): Promise<Outcome<DeletionSweepStatus>> {
    this.sweepStatusCalls.push({ wikiId: input.wikiId });
    const scripted = this.sweepStatuses.get(input.wikiId);
    return scripted ? structuredClone(scripted) : { ok: false, refusal: 'wiki_not_found' };
  }

  async recordTombstonePropagation(input: unknown): Promise<Outcome<DeletionSweepStatus>> {
    this.recordPropagationCalls.push(input);
    if (this.recordPropagationOutcome) return structuredClone(this.recordPropagationOutcome);
    return { ok: false, refusal: 'wiki_not_found' };
  }

  exportState(): unknown {
    const wikis: Record<string, unknown> = {};
    for (const [wikiId, state] of [...this.#wikis.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const isDefault =
        !state.published &&
        !state.available &&
        !state.tombstoned &&
        state.encryptionLevel === 'public' &&
        state.publicationRevision === 1 &&
        state.authorityGateOverrides.size === 0 &&
        state.publicGateOverrides.size === 0 &&
        state.pullPages.size === 0 &&
        state.availabilityOverride === undefined &&
        state.tombstoneOverride === undefined &&
        state.resyncOverride === undefined;
      if (isDefault) continue;
      wikis[wikiId] = {
        published: state.published,
        available: state.available,
        tombstoned: state.tombstoned,
        encryptionLevel: state.encryptionLevel,
        publicationRevision: state.publicationRevision,
      };
    }
    return wikis;
  }

  getPublicationState(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }

  transitionPublication(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }

  reprojectPublishedWiki(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }

  getPublicFactSheet(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }

  pullNotificationBatches(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }

  requestWikiDeletion(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }

  runDeletionSweep(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }

  finalizeWikiDeletion(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }

  closePublicGatesForRestore(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }

  releaseRestorePublicGate(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }
}

export class FakeCatalog {
  readonly calls: {
    readonly wikiId: string;
    readonly query: unknown;
    readonly limit?: number;
    readonly cursor?: string;
    readonly includeVectors?: boolean;
  }[] = [];
  readonly pages = new Map<string, Outcome<CatalogQueryResult>>();
  includeVectorsViolation = false;
  embeddingViolation = false;

  scriptPage(
    wikiId: string,
    cursorKey: string | undefined,
    outcome: Outcome<CatalogQueryResult>,
  ): void {
    this.pages.set(`${wikiId}:${cursorKey ?? '__start__'}`, outcome);
  }

  async queryCatalogPublic(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly query: Record<string, unknown>;
    readonly limit?: number;
    readonly cursor?: CatalogCursor;
    readonly includeVectors?: boolean;
  }): Promise<Outcome<CatalogQueryResult>> {
    this.calls.push({
      wikiId: input.wikiId,
      query: structuredClone(input.query),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      ...(input.includeVectors !== undefined ? { includeVectors: input.includeVectors } : {}),
    });
    if (input.includeVectors !== false) this.includeVectorsViolation = true;
    if (Object.prototype.hasOwnProperty.call(input.query, 'embedding')) {
      this.embeddingViolation = true;
    }
    const outcome = this.pages.get(`${input.wikiId}:${input.cursor ?? '__start__'}`);
    if (outcome) return structuredClone(outcome);
    return {
      ok: true,
      value: {
        wikiId: input.wikiId,
        tier: 'public',
        items: [],
        total: 0,
      },
    };
  }

  exportState(): unknown {
    return {
      includeVectorsViolation: this.includeVectorsViolation,
      embeddingViolation: this.embeddingViolation,
      scriptedPages: [...this.pages.keys()].sort(),
    };
  }

  queryCatalogPrivate(): Promise<never> {
    return Promise.reject(new Error('private query must not be called'));
  }

  indexCatalogItems(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  rebuildCatalog(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  syncCatalogChanges(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  projectPublicCatalog(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  quarantineWikiCatalog(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  applyRestoreQuarantineDirective(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  reconcileWikiQuarantine(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  markWikiDeleting(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  deleteWikiCatalog(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  finalizeWikiCatalogDeletion(): Promise<never> {
    return Promise.reject(new Error('write must not be called'));
  }

  getCatalogState(): Promise<never> {
    return Promise.reject(new Error('not implemented in fixture'));
  }
}

export function makeItem(
  itemId: string,
  overrides: Partial<CatalogItemView> = {},
): CatalogItemView {
  return {
    kind: 'document',
    itemId,
    revision: 'rev-1',
    watermark: {
      wikiId: 'wiki-B',
      ordinal: 1,
      revision: 'rev-1',
      timestamp: '2026-12-23T00:00:00.000Z',
    } as unknown as CatalogItemView['watermark'],
    payload: { title: 'Public note' },
    ...overrides,
  };
}

export interface InterlinkFixture {
  readonly clock: DeterministicInterlinkClock;
  readonly ids: TestIds;
  readonly identity: FakeIdentity;
  readonly publication: FakePublication;
  readonly catalog: FakeCatalog;
  readonly store: InMemoryReferenceStore;
  readonly faults: InMemoryFaultInjector;
  readonly timeout: InMemoryTimeoutSeam;
  readonly rateLimiter: FixtureRateLimiter;
  readonly sink: InMemoryInterlinkLogSink;
  readonly transportAdapter: InMemoryCrossInstanceTransportAdapter;
  readonly composition: InterlinkComposition;
  readonly interlink: InterlinkComposition['interlink'];
  readonly transport: InterlinkComposition['transport'];
  readonly logs: InMemoryInterlinkLogSink['entries'];
}

export function makeInterlinkFixture(options: {
  readonly retentionWindowDays?: number;
  readonly notificationBatchDelaySeconds?: number;
  readonly hooks?: InMemoryTransportHooks;
  readonly storeHooks?: InterlinkStoreHooks;
} = {}): InterlinkFixture {
  const clock = new DeterministicInterlinkClock('2026-12-23T00:00:00.000Z');
  const ids = new TestIds();
  const identity = new FakeIdentity();
  const publication = new FakePublication();
  const catalog = new FakeCatalog();
  const store = new InMemoryReferenceStore(
    options.storeHooks ? { hooks: options.storeHooks } : {},
  );
  const faults = new InMemoryFaultInjector();
  const timeout = new InMemoryTimeoutSeam();
  const rateLimiter = new FixtureRateLimiter();
  const sink = new InMemoryInterlinkLogSink();
  const transportAdapter = new InMemoryCrossInstanceTransportAdapter(
    options.hooks ? { hooks: options.hooks } : {},
  );
  const composition = createInterlinkComposition({
    identity: identity as unknown as IdentityPort,
    publication: publication as unknown as PublicationPort,
    catalog: catalog as unknown as CatalogPort,
    cursorSigningKey: TEST_CURSOR_KEY,
    store,
    clock,
    ids,
    logger: sink,
    faults,
    rateLimiter,
    timeout,
    transportAdapter,
    ...(options.retentionWindowDays !== undefined
      ? { retentionWindowDays: options.retentionWindowDays }
      : {}),
    ...(options.notificationBatchDelaySeconds !== undefined
      ? { notificationBatchDelaySeconds: options.notificationBatchDelaySeconds }
      : {}),
  });
  return {
    clock,
    ids,
    identity,
    publication,
    catalog,
    store,
    faults,
    timeout,
    rateLimiter,
    sink,
    transportAdapter,
    composition,
    interlink: composition.interlink,
    transport: composition.transport,
    logs: sink.entries,
  };
}

export function publishedPair(fixture: InterlinkFixture): void {
  fixture.publication.publishPublicWiki('wiki-A');
  fixture.publication.publishPublicWiki('wiki-B');
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
}

export function authorityA(overrides: Partial<ResolvedAuthority> = {}): ResolvedAuthority {
  return makeAuthority({
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    principalId: 'account-A',
    authorityRef: 'auth-A',
    ...overrides,
  });
}

export function authorityB(overrides: Partial<ResolvedAuthority> = {}): ResolvedAuthority {
  return makeAuthority({
    tenantId: 'tenant-B',
    wikiId: 'wiki-B',
    principalId: 'account-B',
    authorityRef: 'auth-B',
    ...overrides,
  });
}

export function makeEvent(
  wikiId: string,
  sequence: number,
  cursor = `cur-${sequence}`,
): PublishedChangeEvent {
  return {
    wikiId,
    cursor: cursor as PublishedCursor,
    sequence,
    kind: 'document.updated',
    revision: `rev-${sequence}`,
    enqueuedAt: '2026-12-23T00:00:00.000Z',
    releasedAt: '2026-12-23T00:00:00.000Z',
  };
}

export function batchOf(
  wikiId: string,
  events: readonly PublishedChangeEvent[],
  nextCursor: PublishedCursor | null,
  hasMore = false,
): PublishedChangeBatch {
  return { wikiId, events, nextCursor, hasMore };
}

export type AnyOutcome = Outcome<unknown>;
export type { InterlinkRefusalName };
