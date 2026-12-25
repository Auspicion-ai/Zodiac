import type {
  AclLookup,
  AclRow,
  AuthorizationDecision,
  AuthorizeActionInput,
  GetAclRowInput,
  GetTenantRecordInput,
  IdentityPort,
  IdentityRefusalName,
  OperationContext,
  ResolvedAuthority,
  TenantRecord,
} from '../../src/identity-tenancy/ports/identity-port.ts';
import type {
  EscrowRelease,
  GetKeyRecordInput,
  KeyCustodyPort,
  KeyRecord,
} from '../../src/identity-tenancy/ports/key-custody-port.ts';
import type {
  ChangeBatchResult,
  ExportPullInput,
  ExportPullResult,
  ExportSnapshot,
  GnosisExportPort,
  PullChangeBatchInput,
} from '../../src/gnosis-sync/ports/gnosis-export-port.ts';
import type {
  CatalogConfig,
  Clock,
  FaultDirective,
  FaultInjector,
  IdGenerator,
  Outcome,
  PublicCatalogGatePath,
  PublicCatalogGateProbe,
  RateLimiterSeam,
  RestoreAuthorization,
  RestoreAuthorizationVerification,
  RestoreAuthorizationVerifier,
  RestoreQuarantineDirective,
  StructuredLogRecord,
  StructuredLogger,
  TimeoutSeam,
  Watermark,
} from '../../src/catalog/ports/catalog-port.ts';
import { CATALOG_SCHEMA_VERSION } from '../../src/catalog/schema/directory.ts';
import {
  InMemoryCatalogStorageAdapter,
  type DirectoryLookup,
  type TenantDbLocator,
  type StorageHookPoint,
  type TenantDbLocator as Locator,
} from '../../src/catalog/storage/tenant-db.ts';
import {
  InMemoryCatalogDirectory,
} from '../../src/catalog/storage/catalog-directory.ts';
import { InMemoryRestoreDirectiveStore } from '../../src/catalog/storage/in-memory-directive-store.ts';
import { CatalogService } from '../../src/catalog/service/catalog-service.ts';
import { defaultCatalogConfig } from '../../src/catalog/composition.ts';

export class TestClock implements Clock {
  #current: Date;

  constructor(start = '2026-06-01T00:00:00.000Z') {
    this.#current = new Date(start);
  }

  now(): string {
    return this.#current.toISOString();
  }

  advanceDays(days: number): void {
    this.#current = new Date(this.#current.getTime() + days * 24 * 60 * 60 * 1000);
  }

  advanceMs(ms: number): void {
    this.#current = new Date(this.#current.getTime() + ms);
  }

  set(value: string): void {
    this.#current = new Date(value);
  }
}

export class TestIds implements IdGenerator {
  #counts = new Map<string, number>();

  next(prefix: 'gen' | 'proj' | 'cursor'): string {
    const next = (this.#counts.get(prefix) ?? 0) + 1;
    this.#counts.set(prefix, next);
    return `${prefix}-${String(next).padStart(6, '0')}`;
  }
}

export class FixtureLogger implements StructuredLogger {
  readonly entries: StructuredLogRecord[] = [];
  throwOnEmit = false;

  emit(record: StructuredLogRecord): void {
    if (this.throwOnEmit) throw new Error('logger-boom');
    this.entries.push(record);
  }

  clear(): void {
    this.entries.length = 0;
  }

  refusalEntries(): StructuredLogRecord[] {
    return this.entries.filter((entry) => entry.event === 'catalog.refusal');
  }
}

export class FixtureFaults implements FaultInjector {
  readonly active = new Set<string>();

  inject(point: string): void {
    this.active.add(point);
  }

  clear(point?: string): void {
    if (point === undefined) this.active.clear();
    else this.active.delete(point);
  }

  check(faultPoint: string): FaultDirective {
    return this.active.has(faultPoint) ? { kind: 'unavailable' } : { kind: 'none' };
  }
}

export class FixtureRateLimiter implements RateLimiterSeam {
  deny = false;
  readonly calls: Array<{ key: string; nowMs: number; limit: number }> = [];

  allow(key: string, nowMs: number, limitPerMinute: number): boolean {
    this.calls.push({ key, nowMs, limit: limitPerMinute });
    return !this.deny;
  }
}

export class FixtureTimeout implements TimeoutSeam {
  readonly expiredOperations = new Set<string>();

  expired(operation: string): boolean {
    return this.expiredOperations.has(operation);
  }
}

export class FixtureIdentity {
  readonly calls: Array<{ method: string; wikiId?: string; action?: string; accountId?: string }> = [];
  readonly provisioned = new Set<string>();
  #tenantRecords = new Map<string, TenantRecord>();
  #tenantRefusals = new Map<string, IdentityRefusalName>();
  #aclRows = new Map<string, AclRow | null>();
  #authorizeRefusals = new Map<string, IdentityRefusalName>();
  #aclRefusals = new Map<string, IdentityRefusalName>();

  registerWiki(input: {
    readonly wikiId: string;
    readonly tenantId: string;
    readonly databaseId: string;
  }): void {
    this.provisioned.add(input.wikiId);
    this.#tenantRecords.set(input.wikiId, {
      tenantId: input.tenantId,
      wikiId: input.wikiId,
      databaseId: input.databaseId,
      state: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const key = `${input.wikiId}:acct-owner`;
    if (!this.#aclRows.has(key)) {
      this.#aclRows.set(key, {
        wikiId: input.wikiId,
        accountId: 'acct-owner',
        role: 'owner',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        grantedBy: 'acct-owner',
      });
    }
  }

  setAuthorizeRefusal(
    wikiId: string,
    action: string | '*',
    refusal: IdentityRefusalName,
  ): void {
    this.#authorizeRefusals.set(`${wikiId}:${action}`, refusal);
  }

  clearAuthorizeRefusal(wikiId: string, action: string | '*'): void {
    this.#authorizeRefusals.delete(`${wikiId}:${action}`);
  }

  setAclRow(wikiId: string, accountId: string, row: AclRow | null): void {
    this.#aclRows.set(`${wikiId}:${accountId}`, row);
  }

  setAclRefusal(wikiId: string, accountId: string, refusal: IdentityRefusalName): void {
    this.#aclRefusals.set(`${wikiId}:${accountId}`, refusal);
  }

  setTenantRefusal(wikiId: string, refusal: IdentityRefusalName): void {
    this.#tenantRefusals.set(wikiId, refusal);
  }

  clearTenantRefusal(wikiId: string): void {
    this.#tenantRefusals.delete(wikiId);
  }

  setTenantRecord(record: TenantRecord): void {
    this.#tenantRecords.set(record.wikiId, record);
  }

  tenantRecord(wikiId: string): TenantRecord | undefined {
    return this.#tenantRecords.get(wikiId);
  }

  authorizeAction(input: AuthorizeActionInput): Promise<Outcome<AuthorizationDecision>> {
    this.calls.push({
      method: 'authorizeAction',
      wikiId: input.authority.wikiId,
      action: input.action,
    });
    const refusal =
      this.#authorizeRefusals.get(`${input.authority.wikiId}:${input.action}`) ??
      this.#authorizeRefusals.get(`${input.authority.wikiId}:*`);
    if (refusal) {
      return Promise.resolve({ ok: false, refusal });
    }
    return Promise.resolve({
      ok: true,
      value: {
        allowed: true,
        action: input.action,
        tenantId: input.authority.tenantId,
        wikiId: input.authority.wikiId,
      },
    });
  }

  getAclRow(input: GetAclRowInput): Promise<Outcome<AclLookup>> {
    this.calls.push({
      method: 'getAclRow',
      wikiId: input.wikiId,
      accountId: input.accountId,
    });
    const refusal = this.#aclRefusals.get(`${input.wikiId}:${input.accountId}`);
    if (refusal) return Promise.resolve({ ok: false, refusal });
    const key = `${input.wikiId}:${input.accountId}`;
    let row: AclRow | null = null;
    if (this.#aclRows.has(key)) {
      row = this.#aclRows.get(key) ?? null;
    } else if (this.provisioned.has(input.wikiId)) {
      row = {
        wikiId: input.wikiId,
        accountId: input.accountId,
        role: 'owner',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        grantedBy: 'acct-owner',
      };
    }
    return Promise.resolve({
      ok: true,
      value: {
        wikiId: input.wikiId,
        accountId: input.accountId,
        row,
        defaultVisibility: 'private',
      },
    });
  }

  getTenantRecord(input: GetTenantRecordInput): Promise<Outcome<TenantRecord>> {
    this.calls.push({ method: 'getTenantRecord', wikiId: input.authority.wikiId });
    const refusal = this.#tenantRefusals.get(input.authority.wikiId);
    if (refusal) return Promise.resolve({ ok: false, refusal });
    const record = this.#tenantRecords.get(input.authority.wikiId);
    if (!record) return Promise.resolve({ ok: false, refusal: 'wiki_not_found' });
    return Promise.resolve({ ok: true, value: record });
  }

  port(): IdentityPort {
    return this as unknown as IdentityPort;
  }
}

export class FixtureKeyCustody {
  readonly records = new Map<string, KeyRecord>();
  readonly refusals = new Map<string, IdentityRefusalName>();
  releaseEscrowKeyCalls = 0;
  getKeyRecordCalls = 0;

  setRecord(wikiId: string, patch: Partial<KeyRecord>): void {
    const existing = this.records.get(wikiId);
    if (!existing) return;
    this.records.set(wikiId, { ...existing, ...patch });
  }

  setRefusal(wikiId: string, refusal: IdentityRefusalName): void {
    this.refusals.set(wikiId, refusal);
  }

  clearRefusal(wikiId: string): void {
    this.refusals.delete(wikiId);
  }

  register(input: {
    readonly wikiId: string;
    readonly tenantId: string;
    readonly encryptionLevel: 'client_no_escrow' | 'client_escrow_wrapped' | 'public';
  }): void {
    this.records.set(input.wikiId, {
      keyId: `key-${input.wikiId}`,
      wikiId: input.wikiId,
      tenantId: input.tenantId,
      level: input.encryptionLevel,
      state: 'active',
      escrowPresent: input.encryptionLevel === 'client_escrow_wrapped',
      repositoryKeyId: `repo-key-${input.wikiId}`,
      repositoryKeySource: input.encryptionLevel === 'public' ? 'public_managed' : 'client_owned',
      repositoryKeyGeneration: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  }

  getKeyRecord(input: GetKeyRecordInput): Promise<Outcome<KeyRecord>> {
    this.getKeyRecordCalls += 1;
    const refusal = this.refusals.get(input.authority.wikiId);
    if (refusal) return Promise.resolve({ ok: false, refusal });
    const record = this.records.get(input.authority.wikiId);
    if (!record) return Promise.resolve({ ok: false, refusal: 'key_unavailable' });
    return Promise.resolve({ ok: true, value: record });
  }

  releaseEscrowKey(): Promise<Outcome<EscrowRelease>> {
    this.releaseEscrowKeyCalls += 1;
    return Promise.resolve({ ok: false, refusal: 'key_unavailable' });
  }

  port(): KeyCustodyPort {
    return this as unknown as KeyCustodyPort;
  }
}

export class FixtureGnosisExport {
  readonly calls: Array<{
    method: string;
    wikiId: string;
    posture?: string;
    since?: string;
  }> = [];
  readonly snapshotQueue = new Map<
    string,
    Array<{ ok: true; value: ExportPullResult } | { ok: false; refusal: string }>
  >();
  readonly changeQueue = new Map<
    string,
    Array<{ ok: true; value: ChangeBatchResult } | { ok: false; refusal: string }>
  >();

  enqueueSnapshot(
    wikiId: string,
    result: { ok: true; value: ExportPullResult } | { ok: false; refusal: string },
  ): void {
    const queue = this.snapshotQueue.get(wikiId) ?? [];
    queue.push(result);
    this.snapshotQueue.set(wikiId, queue);
  }

  enqueueChange(
    wikiId: string,
    result: { ok: true; value: ChangeBatchResult } | { ok: false; refusal: string },
  ): void {
    const queue = this.changeQueue.get(wikiId) ?? [];
    queue.push(result);
    this.changeQueue.set(wikiId, queue);
  }

  pullExportSnapshot(input: ExportPullInput): Promise<Outcome<ExportPullResult>> {
    this.calls.push({
      method: 'pullExportSnapshot',
      wikiId: input.wikiId,
      posture: input.posture ?? 'direct',
    });
    const queue = this.snapshotQueue.get(input.wikiId) ?? [];
    const next = queue.shift();
    if (!next) return Promise.resolve({ ok: false, refusal: 'upstream_unavailable' });
    if (!next.ok) {
      return Promise.resolve({ ok: false, refusal: next.refusal as never });
    }
    return Promise.resolve({ ok: true, value: next.value });
  }

  pullChangeBatch(input: PullChangeBatchInput): Promise<Outcome<ChangeBatchResult>> {
    this.calls.push({
      method: 'pullChangeBatch',
      wikiId: input.wikiId,
      ...(input.since !== undefined ? { since: input.since } : {}),
    });
    const queue = this.changeQueue.get(input.wikiId) ?? [];
    const next = queue.shift();
    if (!next) return Promise.resolve({ ok: false, refusal: 'upstream_unavailable' });
    if (!next.ok) {
      return Promise.resolve({ ok: false, refusal: next.refusal as never });
    }
    return Promise.resolve({ ok: true, value: next.value });
  }

  port(): GnosisExportPort {
    return this as unknown as GnosisExportPort;
  }
}

export class FixturePublicGate implements PublicCatalogGateProbe {
  readonly callLog: Array<{ method: string; wikiId: string; path?: PublicCatalogGatePath }> = [];
  readonly availability = new Map<string, Outcome<{ readonly publiclyAvailable: true }>>();
  readonly gates = new Map<string, Outcome<void>>();
  readonly tombstones = new Map<string, Outcome<{ readonly tombstoned: boolean }>>();
  readonly availabilitySequence = new Map<string, Array<Outcome<{ readonly publiclyAvailable: true }>>>();
  onCall:
    | ((entry: {
        readonly method: string;
        readonly wikiId: string;
        readonly path?: PublicCatalogGatePath;
      }) => void | Promise<void>)
    | null = null;

  setAvailability(
    wikiId: string,
    result: 'allowed' | 'not_published' | 'encryption_lift_required',
  ): void {
    if (result === 'allowed') {
      this.availability.set(wikiId, { ok: true, value: { publiclyAvailable: true } });
    } else {
      this.availability.set(wikiId, { ok: false, refusal: result });
    }
  }

  setAvailabilitySequence(
    wikiId: string,
    sequence: Array<'allowed' | 'not_published' | 'encryption_lift_required'>,
  ): void {
    this.availabilitySequence.set(
      wikiId,
      sequence.map((result) =>
        result === 'allowed'
          ? { ok: true as const, value: { publiclyAvailable: true as const } }
          : { ok: false as const, refusal: result },
      ),
    );
  }

  setGate(
    wikiId: string,
    path: PublicCatalogGatePath,
    result: 'allowed' | 'not_published' | 'encryption_lift_required',
  ): void {
    const key = `${wikiId}:${path}`;
    if (result === 'allowed') this.gates.set(key, { ok: true, value: undefined });
    else this.gates.set(key, { ok: false, refusal: result });
  }

  setTombstone(wikiId: string, result: boolean | 'not_published'): void {
    if (typeof result === 'boolean') {
      this.tombstones.set(wikiId, { ok: true, value: { tombstoned: result } });
    } else {
      this.tombstones.set(wikiId, { ok: false, refusal: result });
    }
  }

  async getTombstone(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<Outcome<{ readonly tombstoned: boolean }>> {
    const entry = { method: 'getTombstone', wikiId: input.wikiId };
    this.callLog.push(entry);
    if (this.onCall) await this.onCall(entry);
    const result = this.tombstones.get(input.wikiId) ?? {
      ok: true as const,
      value: { tombstoned: false },
    };
    return result;
  }

  async checkAvailability(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<Outcome<{ readonly publiclyAvailable: true }>> {
    const entry = { method: 'checkAvailability', wikiId: input.wikiId };
    this.callLog.push(entry);
    if (this.onCall) await this.onCall(entry);
    const sequence = this.availabilitySequence.get(input.wikiId);
    if (sequence && sequence.length > 0) {
      const next = sequence.shift();
      if (next) return next;
    }
    const result = this.availability.get(input.wikiId) ?? {
      ok: true as const,
      value: { publiclyAvailable: true as const },
    };
    return result;
  }

  async checkGate(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly path: PublicCatalogGatePath;
  }): Promise<Outcome<void>> {
    const entry = { method: 'checkGate', wikiId: input.wikiId, path: input.path };
    this.callLog.push(entry);
    if (this.onCall) await this.onCall(entry);
    const result = this.gates.get(`${input.wikiId}:${input.path}`) ?? {
      ok: true as const,
      value: undefined,
    };
    return result;
  }
}


export class FixtureRestoreVerifier implements RestoreAuthorizationVerifier {
  readonly #issued = new Map<string, RestoreAuthorization>();
  readonly #revoked = new Set<string>();
  unavailable = false;
  verifyCalls = 0;

  issue(authorization: RestoreAuthorization): RestoreAuthorization {
    this.#issued.set(authorization.restoreAuthorityId, { ...authorization });
    return authorization;
  }

  revoke(restoreAuthorityId: string): void {
    this.#revoked.add(restoreAuthorityId);
  }

  #equal(a: RestoreAuthorization, b: RestoreAuthorization): boolean {
    return (
      a.restoreAuthorityId === b.restoreAuthorityId &&
      a.restoreId === b.restoreId &&
      a.authorityKind === b.authorityKind &&
      a.state === b.state &&
      a.issuedAt === b.issuedAt &&
      a.expiresAt === b.expiresAt &&
      a.affectedWikiIds.length === b.affectedWikiIds.length &&
      a.affectedWikiIds.every((id, index) => id === b.affectedWikiIds[index])
    );
  }

  async verify(input: {
    readonly ctx: OperationContext;
    readonly authorization: RestoreAuthorization;
    readonly directive: RestoreQuarantineDirective;
  }): Promise<RestoreAuthorizationVerification> {
    this.verifyCalls += 1;
    if (this.unavailable) return { status: 'unavailable' };
    const raw = input.authorization as unknown;
    if (raw === null || typeof raw !== 'object') return { status: 'rejected' };
    const candidate = raw as RestoreAuthorization;
    if (typeof candidate.restoreAuthorityId !== 'string') return { status: 'rejected' };
    if (this.#revoked.has(candidate.restoreAuthorityId)) return { status: 'rejected' };
    const issued = this.#issued.get(candidate.restoreAuthorityId);
    if (!issued) return { status: 'rejected' };
    if (!this.#equal(issued, candidate)) return { status: 'rejected' };
    if (issued.restoreId !== input.directive.restoreId) return { status: 'rejected' };
    if (issued.affectedWikiIds.length !== input.directive.affectedWikiIds.length) {
      return { status: 'rejected' };
    }
    for (const wikiId of input.directive.affectedWikiIds) {
      if (!issued.affectedWikiIds.includes(wikiId)) return { status: 'rejected' };
    }
    return { status: 'verified' };
  }
}

export interface ProvisionWikiOptions {
  readonly wikiId: string;
  readonly tenantId?: string;
  readonly databaseId?: string;
  readonly encryptionLevel?: 'client_no_escrow' | 'client_escrow_wrapped' | 'public';
  readonly principalId?: string;
  readonly role?: 'owner' | 'editor' | 'viewer';
}

export interface CatalogFixtureOptions {
  readonly config?: CatalogConfig;
  readonly retentionWindowDays?: number;
  readonly clockStart?: string;
  readonly seedDirectoryOnProvision?: boolean;
  readonly restoreAuthorizationVerifier?:
    | RestoreAuthorizationVerifier
    | null;
}

export class CatalogFixture {
  readonly clock: TestClock;
  readonly ids: TestIds;
  readonly logger: FixtureLogger;
  readonly faults: FixtureFaults;
  readonly rateLimiter: FixtureRateLimiter;
  readonly timeout: FixtureTimeout;
  readonly identity: FixtureIdentity;
  readonly keyCustody: FixtureKeyCustody;
  readonly gnosis: FixtureGnosisExport;
  readonly gate: FixturePublicGate;
  readonly store: InMemoryCatalogStorageAdapter;
  readonly directory: InMemoryCatalogDirectory;
  readonly directiveStore: InMemoryRestoreDirectiveStore;
  readonly restoreVerifier: FixtureRestoreVerifier;
  readonly service: CatalogService;
  #ctxCounter = 0;
  readonly #wikiTenant = new Map<string, string>();
  readonly #wikiEncryption = new Map<
    string,
    'client_no_escrow' | 'client_escrow_wrapped' | 'public'
  >();
  readonly #seedDirectoryOnProvision: boolean;

  constructor(options: CatalogFixtureOptions = {}) {
    this.clock = new TestClock(options.clockStart);
    this.ids = new TestIds();
    this.logger = new FixtureLogger();
    this.faults = new FixtureFaults();
    this.rateLimiter = new FixtureRateLimiter();
    this.timeout = new FixtureTimeout();
    this.identity = new FixtureIdentity();
    this.keyCustody = new FixtureKeyCustody();
    this.gnosis = new FixtureGnosisExport();
    this.gate = new FixturePublicGate();
    this.store = new InMemoryCatalogStorageAdapter();
    this.directory = new InMemoryCatalogDirectory({ clock: () => this.clock.now() });
    this.directiveStore = new InMemoryRestoreDirectiveStore();
    this.restoreVerifier = new FixtureRestoreVerifier();
    this.#seedDirectoryOnProvision = options.seedDirectoryOnProvision ?? false;
    const config: CatalogConfig =
      options.config !== undefined
        ? options.config
        : options.retentionWindowDays !== undefined
          ? { retentionWindowDays: options.retentionWindowDays }
          : defaultCatalogConfig();
    this.service = new CatalogService({
      identity: this.identity.port(),
      keyCustody: this.keyCustody.port(),
      gnosisExport: this.gnosis.port(),
      publicGate: this.gate,
      store: this.store,
      directory: this.directory,
      directiveStore: this.directiveStore,
      restoreAuthorizationVerifier:
        options.restoreAuthorizationVerifier === undefined
          ? this.restoreVerifier
          : (options.restoreAuthorizationVerifier as RestoreAuthorizationVerifier),
      config,
      clock: this.clock,
      ids: this.ids,
      faults: this.faults,
      logger: this.logger,
      rateLimiter: this.rateLimiter,
      timeout: this.timeout,
    });
  }

  provisionWiki(options: ProvisionWikiOptions): ResolvedAuthority {
    const tenantId = options.tenantId ?? `tenant-${options.wikiId}`;
    const databaseId = options.databaseId ?? `db-${options.wikiId}`;
    const encryptionLevel = options.encryptionLevel ?? 'public';
    this.#wikiTenant.set(options.wikiId, tenantId);
    this.#wikiEncryption.set(options.wikiId, encryptionLevel);
    this.identity.registerWiki({ wikiId: options.wikiId, tenantId, databaseId });
    this.keyCustody.register({ wikiId: options.wikiId, tenantId, encryptionLevel });
    this.store.registerTenantWiki({ wikiId: options.wikiId, tenantId, databaseId });
    if (this.#seedDirectoryOnProvision) {
      this.directory.seed({
        wikiId: options.wikiId,
        tenantId,
        databaseId,
        schemaVersion: CATALOG_SCHEMA_VERSION,
        state: 'active',
        updatedAt: this.clock.now(),
      });
    }
    return this.authority(options.wikiId, {
      ...(options.principalId !== undefined ? { principalId: options.principalId } : {}),
      ...(options.role !== undefined ? { role: options.role } : {}),
      ...(options.encryptionLevel !== undefined
        ? { encryptionLevel: options.encryptionLevel }
        : {}),
    });
  }

  seedDirectory(wikiId: string): void {
    const tenantId = this.#wikiTenant.get(wikiId) ?? `tenant-${wikiId}`;
    const databaseId = this.identity.tenantRecord(wikiId)?.databaseId ?? `db-${wikiId}`;
    this.directory.seed({
      wikiId,
      tenantId,
      databaseId,
      schemaVersion: CATALOG_SCHEMA_VERSION,
      state: 'active',
      updatedAt: this.clock.now(),
    });
  }

  authority(
    wikiId: string,
    overrides: Partial<ResolvedAuthority> = {},
  ): ResolvedAuthority {
    const tenantId =
      overrides.tenantId ?? this.#wikiTenant.get(wikiId) ?? `tenant-${wikiId}`;
    return {
      authorityRef: `authority-${wikiId}`,
      principalId: 'acct-owner',
      tenantId,
      wikiId,
      role: 'owner',
      encryptionLevel: this.#wikiEncryption.get(wikiId) ?? 'public',
      authMethod: 'device_token',
      issuedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2030-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  setEncryptionLevel(
    wikiId: string,
    level: 'client_no_escrow' | 'client_escrow_wrapped' | 'public',
  ): void {
    this.#wikiEncryption.set(wikiId, level);
    const tenantId = this.#wikiTenant.get(wikiId) ?? `tenant-${wikiId}`;
    this.keyCustody.register({ wikiId, tenantId, encryptionLevel: level });
  }

  ctx(overrides: Partial<OperationContext> = {}): OperationContext {
    this.#ctxCounter += 1;
    return {
      requestId: `req-${String(this.#ctxCounter).padStart(4, '0')}`,
      correlationId: `corr-${String(this.#ctxCounter).padStart(4, '0')}`,
      surface: 'internal',
      ...overrides,
    };
  }

  item(
    kind: string,
    itemId: string,
    payload: Record<string, unknown>,
    extra: { revision?: string; embedding?: readonly number[] } = {},
  ): {
    readonly kind: string;
    readonly itemId: string;
    readonly revision: string;
    readonly payload: Record<string, unknown>;
    readonly embedding?: readonly number[];
  } {
    return {
      kind,
      itemId,
      revision: extra.revision ?? 'rev-1',
      payload,
      ...(extra.embedding !== undefined ? { embedding: extra.embedding } : {}),
    };
  }

  async index(
    wikiId: string,
    watermark: string,
    items: readonly Record<string, unknown>[],
    options: {
      readonly mode?: 'snapshot' | 'delta';
      readonly authority?: ResolvedAuthority;
      readonly ctx?: OperationContext;
      readonly format?: string;
      readonly formatVersion?: number;
    } = {},
  ) {
    return this.service.indexCatalogItems({
      ctx: options.ctx ?? this.ctx(),
      authority: options.authority ?? this.authority(wikiId),
      wikiId,
      watermark: watermark as Watermark,
      format: (options.format ?? 'provident-graph/1') as 'provident-graph/1',
      formatVersion: (options.formatVersion ?? 1) as 1,
      mode: options.mode ?? 'snapshot',
      items: items as never,
    });
  }

  async project(
    wikiId: string,
    options: {
      readonly decision?: 'private' | 'published';
      readonly authority?: ResolvedAuthority;
      readonly ctx?: OperationContext;
    } = {},
  ) {
    return this.service.projectPublicCatalog({
      ctx: options.ctx ?? this.ctx(),
      authority: options.authority ?? this.authority(wikiId),
      wikiId,
      decision: options.decision ?? 'published',
    });
  }

  setStorageHook(point: StorageHookPoint, hook: ((event: { wikiId: string }) => void) | null): void {
    this.store.setHook(point, hook ? (event) => hook(event) : null);
  }
}

export function makeSnapshot(input: {
  readonly wikiId: string;
  readonly watermark: string;
  readonly items: readonly {
    readonly kind: string;
    readonly itemId: string;
    readonly revision: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly embedding?: readonly number[];
  }[];
  readonly ignoredUnknown?: number;
  readonly capturedAt?: string;
}): ExportSnapshot {
  const documents = input.items.filter((item) => item.kind === 'document').length;
  const facts = input.items.filter((item) => item.kind === 'fact').length;
  return {
    provenance: {
      wikiId: input.wikiId,
      wikiName: `${input.wikiId}-name`,
      watermark: input.watermark as Watermark,
      format: 'provident-graph/1',
      formatVersion: 1,
      perItemRevisions: input.items.map((item) => ({
        kind: item.kind === 'fact' ? 'fact' : 'document',
        itemId: item.itemId,
        revision: item.revision,
      })),
      counts: {
        documents,
        facts,
        ignoredUnknown: input.ignoredUnknown ?? 0,
      },
      capturedAt: input.capturedAt ?? '2026-06-01T00:00:00.000Z',
    },
    items: input.items as never,
  };
}

export function okSnapshot(snapshot: ExportSnapshot): {
  ok: true;
  value: ExportPullResult;
} {
  return { ok: true, value: { status: 'ready', snapshot } };
}

export function emptyChangeBatch(
  wikiId: string,
  nextCursor: string,
): { ok: true; value: ChangeBatchResult } {
  return {
    ok: true,
    value: {
      wikiId,
      nextCursor: nextCursor as never,
      events: [],
      hasMore: false,
    },
  };
}

export function eventChangeBatch(
  wikiId: string,
  nextCursor: string,
  events: readonly Record<string, unknown>[] = [{ cursor: 'evt-1', kind: 'document', payload: { secret: 'canary' } }],
): { ok: true; value: ChangeBatchResult } {
  return {
    ok: true,
    value: {
      wikiId,
      nextCursor: nextCursor as never,
      events: events as never,
      hasMore: false,
    },
  };
}

export function unusedLocator(): Locator {
  return { tenantId: 'tenant-unused', databaseId: 'db-unused' };
}
