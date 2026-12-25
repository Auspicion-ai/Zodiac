import {
  createPublicationComposition,
  type PublicationComposition,
  type PublicationCompositionOptions,
} from '../../src/publication/composition.ts';
import type {
  BackupRefusalName,
  BackupRepositoryPort,
  CatalogPort,
  CatalogStateView,
  ChangeBatchResult,
  EncryptionLevel,
  FeedCursor,
  GnosisExportPort,
  IdentityPort,
  IdentityRefusalName,
  KeyCustodyPort,
  KeyRecord,
  OperationContext,
  Outcome,
  PruneResult,
  PublicationRefusalName,
  ResolvedAuthority,
  RestoreAuthorization,
  Watermark,
  WikiAction,
} from '../../src/publication/ports/publication-port.ts';
import type { TenantRecord } from '../../src/identity-tenancy/ports/identity-port.ts';
import { InMemoryPublicationStore } from '../../src/publication/store/in-memory-publication-store.ts';
import type {
  PublicationStoreFaultContext,
  PublicationStoreFaultHook,
  PublicationStoreFaultPoint,
  PublicationStoreFaultResult,
  PublicationStoreSnapshot,
} from '../../src/publication/ports/publication-store-adapter.ts';
import { InMemorySolomonClient } from '../../src/publication/discovery/solomon-client.ts';
import type { PublicationClock, PublicationIdSource } from '../../src/publication/bounds/clock.ts';
import type { PublicationLimitOverrides } from '../../src/publication/bounds/limits-adapter.ts';
import type { PublicationFaultInjector, PublicationFaultPoint } from '../../src/publication/bounds/faults.ts';
import type { RateLimiter, RateLimitKey } from '../../src/publication/bounds/rate-limiter.ts';
import type { TimeoutSeam } from '../../src/publication/bounds/timeout.ts';
import type { PerWikiFence } from '../../src/publication/bounds/fence.ts';
import { InMemoryPerWikiFence } from '../../src/publication/bounds/fence.ts';
import type { PublicationLogSink } from '../../src/publication/logging/redacted-events.ts';

export class TestClock implements PublicationClock {
  #now: Date;

  constructor(start = '2026-06-01T00:00:00.000Z') {
    this.#now = new Date(start);
  }

  now(): string {
    return this.#now.toISOString();
  }

  set(value: string): void {
    this.#now = new Date(value);
  }

  advanceSeconds(seconds: number): void {
    this.#now = new Date(this.#now.getTime() + seconds * 1000);
  }

  advanceDays(days: number): void {
    this.#now = new Date(this.#now.getTime() + days * 24 * 60 * 60 * 1000);
  }

  advanceMs(ms: number): void {
    this.#now = new Date(this.#now.getTime() + ms);
  }
}

export class TestIds implements PublicationIdSource {
  #counts = new Map<string, number>();

  next(prefix: string): string {
    const count = (this.#counts.get(prefix) ?? 0) + 1;
    this.#counts.set(prefix, count);
    return `${prefix}-${String(count).padStart(6, '0')}`;
  }
}

export class FixtureFaults implements PublicationFaultInjector {
  readonly active = new Set<PublicationFaultPoint>();

  inject(point: PublicationFaultPoint): void {
    this.active.add(point);
  }

  clear(point?: PublicationFaultPoint): void {
    if (point === undefined) this.active.clear();
    else this.active.delete(point);
  }

  isActive(point: PublicationFaultPoint): boolean {
    return this.active.has(point);
  }
}

export class FixtureTimeout implements TimeoutSeam {
  readonly expiredOperations = new Set<string>();

  expire(operation: string): void {
    this.expiredOperations.add(operation);
  }

  clear(operation?: string): void {
    if (operation === undefined) this.expiredOperations.clear();
    else this.expiredOperations.delete(operation);
  }

  expired(operation: string): boolean {
    return this.expiredOperations.has(operation);
  }
}

export class FixtureRateLimiter implements RateLimiter {
  deny = false;
  readonly calls: RateLimitKey[] = [];

  async check(key: RateLimitKey): Promise<Outcome<void>> {
    this.calls.push(key);
    if (this.deny) {
      return { ok: false, refusal: 'rate_limited', field: 'rateLimit' };
    }
    return { ok: true, value: undefined };
  }
}

export class ThrowingLogSink implements PublicationLogSink {
  emit(): void {
    throw new Error('sink-boom');
  }
}

const nowDefault = '2026-06-01T00:00:00.000Z';

export function makeContext(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    requestId: 'req-0001',
    correlationId: 'corr-0001',
    surface: 'internal',
    ...overrides,
  };
}

export function makeAuthority(input: {
  readonly wikiId: string;
  readonly tenantId?: string;
  readonly role?: 'owner' | 'editor' | 'viewer';
  readonly encryptionLevel?: EncryptionLevel;
  readonly principalId?: string;
  readonly expiresAt?: string;
  readonly authorityRef?: string;
}): ResolvedAuthority {
  return {
    authorityRef: input.authorityRef ?? `auth-${input.wikiId}`,
    principalId: input.principalId ?? `acct-${input.wikiId}`,
    tenantId: input.tenantId ?? 'tenant-1',
    wikiId: input.wikiId,
    role: input.role ?? 'owner',
    encryptionLevel: input.encryptionLevel ?? 'public',
    authMethod: 'device_token',
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: input.expiresAt ?? '2027-01-01T00:00:00.000Z',
  };
}

export function makeRestoreAuthorization(input: {
  readonly restoreId: string;
  readonly affectedWikiIds: readonly string[];
  readonly authorityKind?: string;
  readonly state?: string;
  readonly expiresAt?: string;
  readonly issuedAt?: string;
  readonly restoreAuthorityId?: string;
}): RestoreAuthorization {
  return {
    restoreAuthorityId: input.restoreAuthorityId ?? 'restore-auth-0001',
    restoreId: input.restoreId,
    affectedWikiIds: [...input.affectedWikiIds],
    authorityKind: (input.authorityKind ?? 'system_operator') as 'system_operator',
    issuedAt: input.issuedAt ?? '2026-01-01T00:00:00.000Z',
    expiresAt: input.expiresAt ?? '2027-01-01T00:00:00.000Z',
    state: (input.state ?? 'active') as 'active',
  };
}

export function makeBatch(
  wikiId: string,
  events: readonly { readonly cursor: string; readonly kind: string; readonly revision?: string }[],
  nextCursor: string,
  hasMore = false,
): ChangeBatchResult {
  return {
    wikiId,
    nextCursor: nextCursor as FeedCursor,
    events: events.map((event) => ({
      cursor: event.cursor as FeedCursor,
      kind: event.kind,
      ...(event.revision !== undefined ? { revision: event.revision } : {}),
      payload: { rawPayloadCanary: 'RAW-PAYLOAD-SECRET' },
    })),
    hasMore,
  };
}

export class FixtureIdentity {
  readonly calls: Array<{ method: string; wikiId?: string; action?: string; tenantId?: string }> = [];
  readonly missingAcl = new Set<string>();
  readonly deniedActions = new Map<string, Set<WikiAction>>();
  failMode: 'none' | 'throw' | string = 'none';

  allowAction(wikiId: string, action: WikiAction): void {
    const set = this.deniedActions.get(wikiId) ?? new Set<WikiAction>();
    set.delete(action);
    this.deniedActions.set(wikiId, set);
  }

  denyAction(wikiId: string, action: WikiAction): void {
    const set = this.deniedActions.get(wikiId) ?? new Set<WikiAction>();
    set.add(action);
    this.deniedActions.set(wikiId, set);
  }

  resetDenials(): void {
    this.deniedActions.clear();
  }

  #authorize(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly action: WikiAction;
  }): Outcome<{ readonly allowed: true; readonly action: WikiAction; readonly tenantId: string; readonly wikiId: string }> {
    this.calls.push({ method: 'authorizeAction', wikiId: input.authority.wikiId, action: input.action });
    if (this.failMode === 'throw') throw new Error('identity unavailable');
    if (this.failMode !== 'none') {
      return { ok: false, refusal: this.failMode as IdentityRefusalName, field: 'authority', subject: input.authority.wikiId };
    }
    if (this.missingAcl.has(input.authority.wikiId)) {
      return { ok: false, refusal: 'wiki_not_found', field: 'wikiId', subject: input.authority.wikiId };
    }
    const denied = this.deniedActions.get(input.authority.wikiId);
    if (denied?.has(input.action)) {
      return { ok: false, refusal: 'forbidden', field: 'authority', subject: input.authority.wikiId };
    }
    if (input.authority.role === 'viewer' && !['wiki.read', 'wiki.reference', 'wiki.cite'].includes(input.action)) {
      return { ok: false, refusal: 'forbidden', field: 'authority', subject: input.authority.wikiId };
    }
    if (input.authority.role === 'editor' && ['wiki.publish', 'wiki.delete', 'wiki.manage_acl'].includes(input.action)) {
      return { ok: false, refusal: 'forbidden', field: 'authority', subject: input.authority.wikiId };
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

  async authorizeAction(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly action: WikiAction;
  }): Promise<Outcome<{ readonly allowed: true; readonly action: WikiAction; readonly tenantId: string; readonly wikiId: string }>> {
    return this.#authorize(input);
  }

  async requestTenantDeletion(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly tenantId: string;
  }): Promise<Outcome<TenantRecord>> {
    this.calls.push({ method: 'requestTenantDeletion', tenantId: input.tenantId, wikiId: input.authority.wikiId });
    if (this.failMode === 'throw') throw new Error('identity unavailable');
    if (this.failMode !== 'none') {
      return { ok: false, refusal: this.failMode as IdentityRefusalName, field: 'identity', subject: input.authority.wikiId };
    }
    return {
      ok: true,
      value: {
        tenantId: input.tenantId,
        wikiId: input.authority.wikiId,
        databaseId: `db-${input.tenantId}`,
        state: 'deletion_requested',
        createdAt: nowDefault,
        deletionRequestedAt: nowDefault,
      },
    };
  }

  async finalizeTenantDeletion(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly tenantId: string;
  }): Promise<Outcome<TenantRecord>> {
    this.calls.push({ method: 'finalizeTenantDeletion', tenantId: input.tenantId, wikiId: input.authority.wikiId });
    if (this.failMode === 'throw') throw new Error('identity unavailable');
    if (this.failMode !== 'none') {
      return { ok: false, refusal: this.failMode as IdentityRefusalName, field: 'identity', subject: input.authority.wikiId };
    }
    return {
      ok: true,
      value: {
        tenantId: input.tenantId,
        wikiId: input.authority.wikiId,
        databaseId: `db-${input.tenantId}`,
        state: 'deleted',
        createdAt: nowDefault,
        deletionRequestedAt: nowDefault,
        deletedAt: nowDefault,
      },
    };
  }

  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }
}

export class FixtureKeyCustody {
  readonly calls: string[] = [];
  state: KeyRecord['state'] = 'active';
  failMode: 'none' | 'throw' | 'key_unavailable' = 'none';
  #record: KeyRecord | null = null;

  recordFor(wikiId: string, tenantId = 'tenant-1', level: EncryptionLevel = 'public'): KeyRecord {
    return {
      keyId: `key-${wikiId}`,
      wikiId,
      tenantId,
      level,
      state: this.state,
      escrowPresent: false,
      repositoryKeyId: `repo-key-${wikiId}`,
      repositoryKeySource: 'public_managed',
      repositoryKeyGeneration: 1,
      createdAt: nowDefault,
    };
  }

  async getKeyRecord(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
  }): Promise<Outcome<KeyRecord>> {
    this.calls.push('getKeyRecord');
    if (this.failMode === 'throw') throw new Error('key custody unavailable');
    if (this.failMode !== 'none') {
      return { ok: false, refusal: 'key_unavailable', field: 'key', subject: input.authority.wikiId };
    }
    this.#record = this.recordFor(input.authority.wikiId, input.authority.tenantId, input.authority.encryptionLevel);
    return { ok: true, value: this.#record };
  }

  async releaseEscrowKey(): Promise<never> {
    this.calls.push('releaseEscrowKey');
    throw new Error('releaseEscrowKey must never be called by publication');
  }
}

export type CatalogBehavior = 'ok' | 'unavailable' | 'quarantined' | 'throw' | 'hostile';

export class FixtureCatalog {
  readonly calls: Array<{ method: string; wikiId: string }> = [];
  private readonly wikiStates = new Map<string, CatalogStateView>();
  getStateMode: CatalogBehavior = 'ok';
  projectMode: CatalogBehavior = 'ok';
  deleteMode: CatalogBehavior = 'ok';
  privateRowsPurgedOnDelete = true;
  projectCount = 0;
  deleteCount = 0;
  onProject: ((input: { wikiId: string }) => void | Promise<void>) | undefined;
  onDelete: ((input: { wikiId: string }) => void | Promise<void>) | undefined;

  setState(wikiId: string, state: CatalogStateView): void {
    this.wikiStates.set(wikiId, state);
  }

  private defaultState(wikiId: string, quarantined: boolean): CatalogStateView {
    return {
      wikiId,
      tenantId: 'tenant-1',
      watermark: `wm-${wikiId}` as Watermark,
      format: 'provident-graph/1',
      formatVersion: 1,
      generation: 1,
      quarantine: quarantined
        ? { wikiId, state: 'quarantined', since: nowDefault }
        : { wikiId, state: 'active' },
      publicProjection: { projected: !quarantined, watermark: `wm-${wikiId}` as Watermark },
    };
  }

  async getCatalogState(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
  }): Promise<Outcome<CatalogStateView>> {
    this.calls.push({ method: 'getCatalogState', wikiId: input.wikiId });
    if (this.getStateMode === 'throw') throw new Error('catalog unavailable');
    if (this.getStateMode === 'unavailable') {
      return { ok: false, refusal: 'upstream_unavailable', field: 'catalog', subject: input.wikiId };
    }
    if (this.getStateMode === 'quarantined') {
      return { ok: true, value: this.defaultState(input.wikiId, true) };
    }
    if (this.getStateMode === 'hostile') {
      return { ok: false, refusal: 'hostile_catalog_get_refusal_XYZ' as never, field: 'catalog', subject: input.wikiId };
    }
    const existing = this.wikiStates.get(input.wikiId);
    return { ok: true, value: existing ?? this.defaultState(input.wikiId, false) };
  }

  async projectPublicCatalog(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly decision: 'private' | 'published';
  }): Promise<Outcome<{ wikiId: string; projected: boolean; watermark: Watermark; projectedAt: string }>> {
    this.calls.push({ method: 'projectPublicCatalog', wikiId: input.wikiId });
    if (this.projectMode === 'throw') throw new Error('catalog projection failed');
    if (this.projectMode === 'unavailable') {
      return { ok: false, refusal: 'upstream_unavailable', field: 'catalog', subject: input.wikiId };
    }
    if (this.projectMode === 'quarantined') {
      return { ok: false, refusal: 'quarantined', field: 'catalog', subject: input.wikiId };
    }
    if (this.projectMode === 'hostile') {
      return { ok: false, refusal: 'hostile_catalog_project_refusal_XYZ' as never, field: 'catalog', subject: input.wikiId };
    }
    try {
      await this.onProject?.({ wikiId: input.wikiId });
    } catch {
      // Race hooks must not become unhandled rejections.
    }
    this.projectCount += 1;
    return {
      ok: true,
      value: {
        wikiId: input.wikiId,
        projected: true,
        watermark: `wm-proj-${this.projectCount}` as Watermark,
        projectedAt: nowDefault,
      },
    };
  }

  async deleteWikiCatalog(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
  }): Promise<Outcome<{ wikiId: string; publicRowsWithdrawn: boolean; privateRowsPurged: boolean; tombstoneActive: boolean }>> {
    this.calls.push({ method: 'deleteWikiCatalog', wikiId: input.wikiId });
    if (this.deleteMode === 'throw') throw new Error('catalog delete failed');
    if (this.deleteMode === 'unavailable') {
      return { ok: false, refusal: 'upstream_unavailable', field: 'catalog', subject: input.wikiId };
    }
    if (this.deleteMode === 'quarantined') {
      return { ok: false, refusal: 'quarantined', field: 'catalog', subject: input.wikiId };
    }
    if (this.deleteMode === 'hostile') {
      return { ok: false, refusal: 'hostile_catalog_delete_refusal_XYZ' as never, field: 'catalog', subject: input.wikiId };
    }
    try {
      await this.onDelete?.({ wikiId: input.wikiId });
    } catch {
      // Race hooks must not become unhandled rejections.
    }
    this.deleteCount += 1;
    return {
      ok: true,
      value: {
        wikiId: input.wikiId,
        publicRowsWithdrawn: true,
        privateRowsPurged: this.privateRowsPurgedOnDelete,
        tombstoneActive: true,
      },
    };
  }

  count(method: string, wikiId?: string): number {
    return this.calls.filter(
      (call) => call.method === method && (wikiId === undefined || call.wikiId === wikiId),
    ).length;
  }
}

export class FixtureGnosis {
  readonly calls: Array<{ wikiId: string; since?: string; hasSince: boolean }> = [];
  private readonly queues = new Map<string, ChangeBatchResult[]>();
  private readonly heads = new Map<string, string>();
  private readonly failureModes = new Map<string, 'upstream_unavailable' | 'throw' | 'resync_required' | 'cursor_invalid' | 'malformed_batch' | 'hostile'>();
  private readonly refuseSince = new Map<string, string>();

  scriptBatch(wikiId: string, batch: unknown): void {
    const queue = this.queues.get(wikiId) ?? [];
    queue.push(batch as ChangeBatchResult);
    this.queues.set(wikiId, queue);
  }

  setHead(wikiId: string, cursor: string): void {
    this.heads.set(wikiId, cursor);
  }

  fail(wikiId: string, mode: 'upstream_unavailable' | 'throw' | 'resync_required' | 'cursor_invalid' | 'malformed_batch' | 'hostile'): void {
    this.failureModes.set(wikiId, mode);
  }

  clearFailure(wikiId: string): void {
    this.failureModes.delete(wikiId);
  }

  refuseSinceCursor(wikiId: string, cursor: string): void {
    this.refuseSince.set(wikiId, cursor);
  }

  async pullChangeBatch(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly since?: FeedCursor;
  }): Promise<Outcome<ChangeBatchResult>> {
    this.calls.push({
      wikiId: input.wikiId,
      ...(input.since !== undefined ? { since: input.since } : {}),
      hasSince: input.since !== undefined,
    });
    const failure = this.failureModes.get(input.wikiId);
    if (failure === 'throw') throw new Error('gnosis unavailable');
    if (failure === 'upstream_unavailable') {
      return { ok: false, refusal: 'upstream_unavailable', field: 'gnosis', subject: input.wikiId };
    }
    if (failure === 'resync_required') {
      return { ok: false, refusal: 'resync_required', field: 'cursor', subject: input.wikiId };
    }
    if (failure === 'cursor_invalid') {
      return { ok: false, refusal: 'cursor_invalid', field: 'cursor', subject: input.wikiId };
    }
    if (failure === 'malformed_batch') {
      return { ok: true, value: { wikiId: input.wikiId, nextCursor: 'bad/cursor' as FeedCursor, events: [], hasMore: false } };
    }
    if (failure === 'hostile') {
      return { ok: false, refusal: 'hostile_gnosis_refusal_XYZ' as never, field: 'cursor', subject: input.wikiId };
    }
    const stale = this.refuseSince.get(input.wikiId);
    if (input.since !== undefined && stale !== undefined && input.since === stale) {
      return { ok: false, refusal: 'resync_required', field: 'cursor', subject: input.wikiId };
    }
    const queue = this.queues.get(input.wikiId) ?? [];
    if (queue.length > 0) {
      const batch = queue.shift();
      if (batch) {
        this.heads.set(input.wikiId, batch.nextCursor);
        if (failure === undefined) return { ok: true, value: batch };
        return { ok: true, value: batch };
      }
    }
    const head = this.heads.get(input.wikiId) ?? 'cur-000000';
    this.heads.set(input.wikiId, head);
    return {
      ok: true,
      value: { wikiId: input.wikiId, nextCursor: head as FeedCursor, events: [], hasMore: false },
    };
  }
}

export class FixtureBackup {
  readonly calls: Array<{ wikiId: string; mode: string }> = [];
  failMode: 'none' | 'throw' | string = 'none';
  generations = 2;

  async pruneSnapshots(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly mode: string;
  }): Promise<Outcome<PruneResult>> {
    this.calls.push({ wikiId: input.wikiId, mode: input.mode });
    if (this.failMode === 'throw') throw new Error('backup unavailable');
    if (this.failMode !== 'none') {
      return { ok: false, refusal: this.failMode as BackupRefusalName, field: 'backup', subject: input.wikiId };
    }
    this.generations = 0;
    return {
      ok: true,
      value: {
        mode: 'deleted_wiki_generations',
        repositories: [
          {
            repositoryId: `repo-${input.wikiId}` as never,
            deletedSnapshotIds: [],
            remainingSnapshotCount: 0,
            repacked: true,
            residueVerified: true,
            keyGenerationRotated: true,
          },
        ],
      },
    };
  }

  count(): number {
    return this.calls.length;
  }
}

export interface PublicationFixture {
  readonly composition: PublicationComposition;
  readonly publication: PublicationComposition['publication'];
  readonly discovery: PublicationComposition['discovery'];
  readonly store: InMemoryPublicationStore;
  readonly logger: PublicationComposition['logger'];
  readonly clock: TestClock;
  readonly ids: TestIds;
  readonly faults: FixtureFaults;
  readonly timeout: FixtureTimeout;
  readonly rateLimiter: FixtureRateLimiter;
  readonly identity: FixtureIdentity;
  readonly keyCustody: FixtureKeyCustody;
  readonly catalog: FixtureCatalog;
  readonly gnosis: FixtureGnosis;
  readonly backup: FixtureBackup;
  readonly solomon: InMemorySolomonClient;
  readonly fence: PerWikiFence;
  setStoreFaultHook(point: PublicationStoreFaultPoint, hook: PublicationStoreFaultHook): void;
  clearStoreFaultHooks(point?: PublicationStoreFaultPoint): void;
  exportStoreSnapshot(): PublicationStoreSnapshot;
  replaceStore(snapshot: PublicationStoreSnapshot): void;
}

export function createPublicationFixture(options: {
  readonly limitOverrides?: PublicationLimitOverrides;
  readonly start?: string;
  readonly environment?: 'test' | 'reference' | 'production';
  readonly store?: InMemoryPublicationStore;
  readonly solomon?: InMemorySolomonClient;
  readonly loggerSink?: PublicationLogSink;
  readonly rateLimiter?: FixtureRateLimiter;
  readonly fence?: PerWikiFence;
} = {}): PublicationFixture {
  const clock = new TestClock(options.start ?? '2026-06-01T00:00:00.000Z');
  const ids = new TestIds();
  const faults = new FixtureFaults();
  const timeout = new FixtureTimeout();
  const rateLimiter = options.rateLimiter ?? new FixtureRateLimiter();
  const identity = new FixtureIdentity();
  const keyCustody = new FixtureKeyCustody();
  const catalog = new FixtureCatalog();
  const gnosis = new FixtureGnosis();
  const backup = new FixtureBackup();
  const solomon = options.solomon ?? new InMemorySolomonClient();
  const store = options.store ?? new InMemoryPublicationStore();
  const fence = options.fence ?? new InMemoryPerWikiFence();
  const baseOptions: PublicationCompositionOptions = {
    identity: identity as unknown as IdentityPort,
    keyCustody: keyCustody as unknown as KeyCustodyPort,
    catalog: catalog as unknown as CatalogPort,
    gnosisExport: gnosis as unknown as GnosisExportPort,
    backup: backup as unknown as BackupRepositoryPort,
    store,
    solomonClient: solomon,
    ...(options.loggerSink !== undefined ? { loggerSink: options.loggerSink } : {}),
    ...(options.limitOverrides !== undefined ? { limitOverrides: options.limitOverrides } : {}),
    clock,
    ids,
    rateLimiter,
    fence,
    faults,
    timeout,
    ...(options.environment !== undefined ? { environment: options.environment } : {}),
  };
  const composition = createPublicationComposition(baseOptions);
  return {
    composition,
    publication: composition.publication,
    discovery: composition.discovery,
    store,
    logger: composition.logger,
    clock,
    ids,
    faults,
    timeout,
    rateLimiter,
    identity,
    keyCustody,
    catalog,
    gnosis,
    backup,
    solomon,
    fence,
    setStoreFaultHook: (point, hook) => store.setFaultHook(point, hook),
    clearStoreFaultHooks: (point) => store.clearFaultHooks(point),
    exportStoreSnapshot: () => store.exportSnapshot(),
    replaceStore: (snapshot) => store.importSnapshot(snapshot),
  };
}
