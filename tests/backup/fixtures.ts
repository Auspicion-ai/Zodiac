import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import type {
  BackupClock,
  BackupIdGenerator,
  BackupLogRecord,
  BackupRefusalName,
  BackupStructuredLogger,
  CanonicalBackupFaultPoint,
  ExportProvenance,
  ExportSnapshot,
  FaultInjector,
  GnosisExportPort,
  IdentityPort,
  KeyCustodyPort,
  KeyRecord,
  OperationContext,
  Outcome,
  RepositoryId,
  RepositoryKeyMaterial,
  RepositoryKeyOperation,
  RepositoryKeySource,
  ResolvedAuthority,
  RestoreAuthorization,
  RestoreId,
  SecondFactorProof,
  SnapshotCursor,
  SnapshotId,
} from '../../src/backup/ports/backup-repository-port.ts';
import type {
  AuthorizationDecision,
  AuthorizeActionInput,
  AuthorizeSystemRestoreInput,
  AclLookup,
  GetAclRowInput,
  GetTenantRecordInput,
  IdentityRefusalName,
  Role,
  TenantRecord,
  WikiAction,
} from '../../src/identity-tenancy/ports/identity-port.ts';
import type {
  GetKeyRecordInput,
  IssueRepositoryKeyCapabilityInput,
  RedeemRepositoryKeyCapabilityInput,
  ScopedRepositoryKeyCapability,
} from '../../src/identity-tenancy/ports/key-custody-port.ts';
import type {
  ExportPullInput,
  ExportPullResult,
  SyncRefusalName,
} from '../../src/gnosis-sync/ports/gnosis-export-port.ts';
import {
  InMemoryRepositoryBackdrop,
  InMemoryResticRepositoryFactory,
} from '../../src/backup/repository/restic-repository.ts';
import {
  InMemoryLeaseBacking,
  InMemoryRepositoryLeaseStore,
} from '../../src/backup/repository/lease-store.ts';
import {
  InMemoryRepositoryBindingResolver,
  type RepositoryBindingConfig,
} from '../../src/backup/repository/repository-binding.ts';
import {
  InMemoryDurableRestoreQuarantineStore,
  InMemoryQuarantineBacking,
} from '../../src/backup/restore/quarantine-store.ts';
import { DefaultQuarantineRegistry } from '../../src/backup/restore/quarantine-registry.ts';
import { DefaultConcurrencyFence } from '../../src/backup/snapshots/concurrency-fence.ts';
import { BackupRepositoryService } from '../../src/backup/service/backup-repository-service.ts';
import type { BackupDependencies } from '../../src/backup/composition.ts';
import { safeCtxIds } from '../../src/backup/logging/redacted-events.ts';

export const BASE_TIME = '2026-12-23T00:00:00.000Z';
export const TEST_CURSOR_SIGNING_KEY =
  'zodiac-backup-test-cursor-signing-key-32bytes-v1';
export const OWNER_PROOF: SecondFactorProof = { method: 'totp', proof: 'valid-proof' };
export const OPERATOR_SESSION = 'operator-session';
export const CANARY_KEY_MATERIAL_PREFIX = 'SENTINEL_KEY_MATERIAL_';
export const CANARY_CAPABILITY_PREFIX = 'SENTINEL_CAPABILITY_';
export const CANARY_PROOF = 'SENTINEL_SECOND_FACTOR_PROOF';
export const CANARY_SESSION = 'SENTINEL_OPERATOR_SESSION';
export const CANARY_RAW_PATH = '/var/private/secret-repo-locator/backup.db';

export function asRepositoryId(s: string): RepositoryId {
  return s as RepositoryId;
}
export function asSnapshotId(s: string): SnapshotId {
  return s as SnapshotId;
}
export function asRestoreId(s: string): RestoreId {
  return s as RestoreId;
}
export function asCursor(s: string): SnapshotCursor {
  return s as SnapshotCursor;
}

export class ClockFixture implements BackupClock {
  #value: string;

  constructor(value = BASE_TIME) {
    this.#value = value;
  }

  now(): string {
    return this.#value;
  }

  set(value: string): void {
    this.#value = value;
  }

  advanceMs(ms: number): void {
    this.#value = new Date(Date.parse(this.#value) + ms).toISOString();
  }

  advanceDays(days: number): void {
    this.advanceMs(days * 24 * 60 * 60 * 1000);
  }
}

export class IdFixture implements BackupIdGenerator {
  readonly #counters = new Map<string, number>();

  #next(prefix: string): string {
    const next = (this.#counters.get(prefix) ?? 0) + 1;
    this.#counters.set(prefix, next);
    return `${prefix}-${String(next)}`;
  }

  snapshotId(): SnapshotId {
    return asSnapshotId(this.#next('s'));
  }

  restoreId(): RestoreId {
    return asRestoreId(this.#next('r'));
  }

  cursor(scope: string, position: number): SnapshotCursor {
    return asCursor(`${scope}:${String(position)}`);
  }

  fencingToken(): string {
    return this.#next('fence');
  }

  holderId(): string {
    return this.#next('holder');
  }

  targetRef(): string {
    return this.#next('target');
  }
}

export class LogSink implements BackupStructuredLogger {
  readonly entries: BackupLogRecord[] = [];
  throwNext = false;

  emit(record: BackupLogRecord): void {
    if (this.throwNext) {
      this.throwNext = false;
      throw new Error('log sink failed');
    }
    this.entries.push(record);
  }

  last(): BackupLogRecord | undefined {
    return this.entries[this.entries.length - 1];
  }
}

interface FaultRule {
  readonly point: CanonicalBackupFaultPoint;
  readonly predicate: (ctx: { readonly operation: string; readonly callIndex: number }) => boolean;
  used: boolean;
}

export class FaultFixture implements FaultInjector {
  readonly calls: {
    readonly point: CanonicalBackupFaultPoint;
    readonly operation: string;
    readonly callIndex: number;
  }[] = [];
  readonly #rules: FaultRule[] = [];

  failAlways(point: CanonicalBackupFaultPoint): void {
    this.#rules.push({ point, predicate: () => true, used: false });
  }

  failOnce(
    point: CanonicalBackupFaultPoint,
    match: (ctx: { readonly operation: string; readonly callIndex: number }) => boolean = () => true,
  ): void {
    this.#rules.push({ point, predicate: match, used: false });
  }

  failOnCall(
    point: CanonicalBackupFaultPoint,
    operation: string,
    callIndex: number,
  ): void {
    this.#rules.push({
      point,
      predicate: (ctx) => ctx.operation === operation && ctx.callIndex === callIndex,
      used: false,
    });
  }

  clear(): void {
    this.#rules.length = 0;
  }

  shouldFail(
    point: CanonicalBackupFaultPoint,
    context: { readonly operation: string; readonly callIndex: number },
  ): boolean {
    this.calls.push({ point, operation: context.operation, callIndex: context.callIndex });
    for (const rule of this.#rules) {
      if (rule.point !== point) continue;
      if (rule.predicate(context)) return true;
    }
    return false;
  }

  count(point: CanonicalBackupFaultPoint): number {
    return this.calls.filter((c) => c.point === point).length;
  }
}

export class IdentityFixture {
  readonly authorizeActionCalls: AuthorizeActionInput[] = [];
  readonly authorizeSystemRestoreCalls: AuthorizeSystemRestoreInput[] = [];
  readonly getAclRowCalls: GetAclRowInput[] = [];
  readonly getTenantRecordCalls: GetTenantRecordInput[] = [];
  readonly tenants = new Map<string, TenantRecord>();
  readonly missingAcl = new Set<string>();
  actionHandler:
    | ((input: AuthorizeActionInput) => Outcome<AuthorizationDecision> | undefined)
    | undefined;
  systemRestoreHandler:
    | ((input: AuthorizeSystemRestoreInput) => Outcome<RestoreAuthorization> | undefined)
    | undefined;
  aclHandler: ((input: GetAclRowInput) => Outcome<AclLookup> | undefined) | undefined;
  tenantHandler: ((input: GetTenantRecordInput) => Outcome<TenantRecord> | undefined) | undefined;
  #clock: BackupClock;

  constructor(clock: BackupClock) {
    this.#clock = clock;
  }

  get identityPort(): IdentityPort {
    return this as unknown as IdentityPort;
  }

  seedTenant(record: TenantRecord): void {
    this.tenants.set(`${record.tenantId}:${record.wikiId}`, record);
  }

  async authorizeAction(input: AuthorizeActionInput): Promise<Outcome<AuthorizationDecision>> {
    this.authorizeActionCalls.push(input);
    if (this.actionHandler) {
      const handled = this.actionHandler(input);
      if (handled !== undefined) return handled;
    }
    if (input.action === 'key.repository' && input.authority.role !== 'owner') {
      return { ok: false, refusal: 'forbidden' };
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

  async authorizeSystemRestore(
    input: AuthorizeSystemRestoreInput,
  ): Promise<Outcome<RestoreAuthorization>> {
    this.authorizeSystemRestoreCalls.push(input);
    if (this.systemRestoreHandler) {
      const handled = this.systemRestoreHandler(input);
      if (handled !== undefined) return handled;
    }
    if (input.sessionRef !== OPERATOR_SESSION) {
      return { ok: false, refusal: 'forbidden', subject: 'restore.authority' };
    }
    if (!Array.isArray(input.affectedWikiIds) || input.affectedWikiIds.length === 0) {
      return { ok: false, refusal: 'validation_error', field: 'affectedWikiIds' };
    }
    const issued = this.#clock.now();
    const expires = new Date(Date.parse(issued) + 60 * 60 * 1000).toISOString();
    return {
      ok: true,
      value: {
        restoreAuthorityId: `restore-auth-${input.restoreId}`,
        restoreId: input.restoreId,
        affectedWikiIds: [...input.affectedWikiIds],
        authorityKind: 'system_operator',
        issuedAt: issued,
        expiresAt: expires,
        state: 'active',
      },
    };
  }

  async getAclRow(input: GetAclRowInput): Promise<Outcome<AclLookup>> {
    this.getAclRowCalls.push(input);
    if (this.aclHandler) {
      const handled = this.aclHandler(input);
      if (handled !== undefined) return handled;
    }
    if (this.missingAcl.has(input.wikiId)) {
      return {
        ok: true,
        value: {
          wikiId: input.wikiId,
          accountId: input.accountId,
          row: null,
          defaultVisibility: 'private',
        },
      };
    }
    return {
      ok: true,
      value: {
        wikiId: input.wikiId,
        accountId: input.accountId,
        row: {
          wikiId: input.wikiId,
          accountId: input.accountId,
          role: 'owner',
          createdAt: BASE_TIME,
          updatedAt: BASE_TIME,
          grantedBy: 'system',
        },
        defaultVisibility: 'private',
      },
    };
  }

  async getTenantRecord(input: GetTenantRecordInput): Promise<Outcome<TenantRecord>> {
    this.getTenantRecordCalls.push(input);
    if (this.tenantHandler) {
      const handled = this.tenantHandler(input);
      if (handled !== undefined) return handled;
    }
    const key = `${input.tenantId}:${input.authority.wikiId}`;
    const existing = this.tenants.get(key);
    if (existing) return { ok: true, value: existing };
    // Default active tenant record for non-deletion paths.
    return {
      ok: true,
      value: {
        tenantId: input.tenantId,
        wikiId: input.authority.wikiId,
        databaseId: `db-${input.tenantId}`,
        state: 'active',
        createdAt: BASE_TIME,
      },
    };
  }
}

export interface KeyCustodyFixtureOptions {
  readonly capabilityPrefix?: string;
  readonly materialPrefix?: string;
}

export class KeyCustodyFixture {
  readonly #records = new Map<string, KeyRecord>();
  readonly #materials = new Map<string, string>();
  readonly issueCalls: IssueRepositoryKeyCapabilityInput[] = [];
  readonly redeemCalls: RedeemRepositoryKeyCapabilityInput[] = [];
  readonly getKeyRecordCalls: GetKeyRecordInput[] = [];
  validProof = OWNER_PROOF.proof;
  issueRefusal: { refusal: IdentityRefusalName; field?: string; subject?: string } | null = null;
  redeemRefusal: { refusal: IdentityRefusalName; field?: string; subject?: string } | null = null;
  verifyProofCalls = 0;
  getKeyRecordRefusal: { refusal: IdentityRefusalName; field?: string; subject?: string } | null = null;
  readonly #capabilityPrefix: string;
  readonly #materialPrefix: string;
  readonly #capabilities = new Map<
    string,
    {
      readonly capability: ScopedRepositoryKeyCapability;
      readonly keyMaterial: string;
    }
  >();
  #capabilityCounter = 0;
  #clock: BackupClock;

  constructor(clock: BackupClock, options: KeyCustodyFixtureOptions = {}) {
    this.#clock = clock;
    this.#capabilityPrefix = options.capabilityPrefix ?? 'cap-';
    this.#materialPrefix = options.materialPrefix ?? CANARY_KEY_MATERIAL_PREFIX;
  }

  get keyPort(): KeyCustodyPort {
    return this as unknown as KeyCustodyPort;
  }

  #scopeKey(wikiId: string, tenantId: string): string {
    return `${tenantId}\u0000${wikiId}`;
  }

  hasKey(wikiId: string, tenantId = 't-1'): boolean {
    return this.#records.has(this.#scopeKey(wikiId, tenantId));
  }

  deleteKey(wikiId: string, tenantId = 't-1'): boolean {
    this.#materials.delete(this.#scopeKey(wikiId, tenantId));
    return this.#records.delete(this.#scopeKey(wikiId, tenantId));
  }

  getKey(wikiId: string, tenantId = 't-1'): KeyRecord | undefined {
    return this.#records.get(this.#scopeKey(wikiId, tenantId));
  }

  keyMaterialFor(wikiId: string, tenantId = 't-1'): string | undefined {
    return this.#materials.get(this.#scopeKey(wikiId, tenantId));
  }

  seedWikiKey(
    wikiId: string,
    tenantId: string,
    level: ResolvedAuthority['encryptionLevel'],
    options: {
      readonly state?: KeyRecord['state'];
      readonly source?: RepositoryKeySource;
      readonly generation?: number;
      readonly keyMaterial?: string;
    } = {},
  ): KeyRecord {
    const source: RepositoryKeySource =
      options.source ?? (level === 'public' ? 'public_managed' : 'client_owned');
    const record: KeyRecord = {
      keyId: `key-${wikiId}`,
      wikiId,
      tenantId,
      level,
      state: options.state ?? 'active',
      escrowPresent: level === 'client_escrow_wrapped',
      repositoryKeyId: `repo-key-${wikiId}`,
      repositoryKeySource: source,
      repositoryKeyGeneration: options.generation ?? 1,
      createdAt: BASE_TIME,
    };
    const scope = this.#scopeKey(wikiId, tenantId);
    this.#records.set(scope, record);
    this.#materials.set(
      scope,
      options.keyMaterial ?? `${this.#materialPrefix}${wikiId}`,
    );
    return record;
  }

  seedKeyMaterial(wikiId: string, material: string, tenantId = 't-1'): void {
    this.#materials.set(this.#scopeKey(wikiId, tenantId), material);
  }

  async getKeyRecord(input: GetKeyRecordInput): Promise<Outcome<KeyRecord>> {
    this.getKeyRecordCalls.push(input);
    if (this.getKeyRecordRefusal) {
      return {
        ok: false,
        refusal: this.getKeyRecordRefusal.refusal,
        ...(this.getKeyRecordRefusal.field !== undefined
          ? { field: this.getKeyRecordRefusal.field }
          : {}),
        ...(this.getKeyRecordRefusal.subject !== undefined
          ? { subject: this.getKeyRecordRefusal.subject }
          : {}),
      };
    }
    const record = this.getKey(input.authority.wikiId, input.authority.tenantId);
    if (!record) return { ok: false, refusal: 'key_unavailable' };
    return { ok: true, value: record };
  }

  // Optional non-mutating metadata second-factor proof verification seam used
  // by backup key posture precheck when available (no capability issuance).
  async verifySecondFactorProof(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly secondFactor: SecondFactorProof;
  }): Promise<Outcome<true>> {
    this.verifyProofCalls += 1;
    const record = this.getKey(input.authority.wikiId, input.authority.tenantId);
    if (!record) return { ok: false, refusal: 'key_unavailable' };
    if (
      record.level === 'client_escrow_wrapped' &&
      input.secondFactor.proof !== this.validProof
    ) {
      return { ok: false, refusal: 'escrow_factor_required' };
    }
    return { ok: true, value: true };
  }

  async issueRepositoryKeyCapability(
    input: IssueRepositoryKeyCapabilityInput,
  ): Promise<Outcome<ScopedRepositoryKeyCapability>> {
    this.issueCalls.push(input);
    if (this.issueRefusal) {
      return {
        ok: false,
        refusal: this.issueRefusal.refusal,
        ...(this.issueRefusal.field !== undefined
          ? { field: this.issueRefusal.field }
          : {}),
        ...(this.issueRefusal.subject !== undefined
          ? { subject: this.issueRefusal.subject }
          : {}),
      };
    }
    if (input.authority.role !== 'owner') {
      return { ok: false, refusal: 'forbidden' };
    }
    const record = this.getKey(input.authority.wikiId, input.authority.tenantId);
    if (!record || record.state === 'destroyed') {
      return { ok: false, refusal: 'key_unavailable' };
    }
    if (record.level === 'client_escrow_wrapped') {
      if (
        input.secondFactor === undefined ||
        input.secondFactor.proof !== this.validProof
      ) {
        return { ok: false, refusal: 'escrow_factor_required' };
      }
    }
    this.#capabilityCounter += 1;
    const issuedAt = this.#clock.now();
    const expiresAt = new Date(Date.parse(issuedAt) + 60 * 60 * 1000).toISOString();
    const capability: ScopedRepositoryKeyCapability = {
      capabilityId: `${this.#capabilityPrefix}${String(this.#capabilityCounter)}`,
      wikiId: input.authority.wikiId,
      tenantId: input.authority.tenantId,
      level: record.level,
      operation: input.operation,
      keyId: record.keyId,
      repositoryKeyId: record.repositoryKeyId,
      repositoryKeySource: record.repositoryKeySource,
      issuedAt,
      expiresAt,
    };
    const material =
      this.keyMaterialFor(input.authority.wikiId, input.authority.tenantId) ?? '';
    this.#capabilities.set(capability.capabilityId, {
      capability,
      keyMaterial: material,
    });
    return { ok: true, value: capability };
  }

  async redeemRepositoryKeyCapability(
    input: RedeemRepositoryKeyCapabilityInput,
  ): Promise<Outcome<RepositoryKeyMaterial>> {
    this.redeemCalls.push(input);
    if (this.redeemRefusal) {
      return {
        ok: false,
        refusal: this.redeemRefusal.refusal,
        ...(this.redeemRefusal.field !== undefined
          ? { field: this.redeemRefusal.field }
          : {}),
        ...(this.redeemRefusal.subject !== undefined
          ? { subject: this.redeemRefusal.subject }
          : {}),
      };
    }
    if (input.ctx.surface !== 'internal') {
      return { ok: false, refusal: 'mcp_not_available' };
    }
    const stored = this.#capabilities.get(input.capabilityId);
    if (!stored) return { ok: false, refusal: 'key_unavailable' };
    const cap = stored.capability;
    if (
      cap.wikiId !== input.wikiId ||
      cap.operation !== input.operation ||
      Date.parse(cap.expiresAt) <= Date.parse(this.#clock.now())
    ) {
      return { ok: false, refusal: 'key_unavailable' };
    }
    return {
      ok: true,
      value: {
        capabilityId: cap.capabilityId,
        wikiId: cap.wikiId,
        tenantId: cap.tenantId,
        level: cap.level,
        operation: cap.operation,
        keyId: cap.keyId,
        repositoryKeyId: cap.repositoryKeyId,
        keyMaterial: stored.keyMaterial,
      },
    };
  }

  async releaseEscrowKey(): Promise<Outcome<never>> {
    return { ok: false, refusal: 'key_unavailable' };
  }

  get capabilityIds(): readonly string[] {
    return [...this.#capabilities.keys()];
  }
}

export class ExportFixture {
  readonly pullCalls: ExportPullInput[] = [];
  readonly otherCalls: string[] = [];
  handler: ((input: ExportPullInput) => Outcome<ExportPullResult> | Promise<Outcome<ExportPullResult>>) | undefined;
  #currentInput: ExportPullInput | undefined;

  get exportPort(): GnosisExportPort {
    return this as unknown as GnosisExportPort;
  }

  setSnapshot(snapshot: ExportSnapshot): void {
    this.handler = () => ({ ok: true, value: { status: 'ready', snapshot } });
  }

  setDeferred(retryAfterMs?: number): void {
    this.handler = () => ({
      ok: true,
      value: {
        status: 'deferred',
        refusal: 'upstream_unavailable',
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      },
    });
  }

  setRefusal(
    refusal: SyncRefusalName,
    options: { readonly field?: string; readonly subject?: string } = {},
  ): void {
    this.handler = () => ({
      ok: false,
      refusal,
      ...(options.field !== undefined ? { field: options.field } : {}),
      ...(options.subject !== undefined ? { subject: options.subject } : {}),
    });
  }

  setHandler(
    handler: (input: ExportPullInput) => Outcome<ExportPullResult> | Promise<Outcome<ExportPullResult>>,
  ): void {
    this.handler = handler;
  }

  async pullExportSnapshot(input: ExportPullInput): Promise<Outcome<ExportPullResult>> {
    this.pullCalls.push(input);
    this.#currentInput = input;
    if (this.handler) return this.handler(input);
    return {
      ok: true,
      value: { status: 'ready', snapshot: makeExportSnapshot({ wikiId: input.wikiId }) },
    };
  }

  lastInput(): ExportPullInput | undefined {
    return this.#currentInput;
  }

  async pullChangeBatch(): Promise<Outcome<never>> {
    this.otherCalls.push('pullChangeBatch');
    return { ok: false, refusal: 'internal_error' };
  }
  async readWikiSettings(): Promise<Outcome<never>> {
    this.otherCalls.push('readWikiSettings');
    return { ok: false, refusal: 'internal_error' };
  }
  async replaceSettingRecord(): Promise<Outcome<never>> {
    this.otherCalls.push('replaceSettingRecord');
    return { ok: false, refusal: 'internal_error' };
  }
  async retireSettingKey(): Promise<Outcome<never>> {
    this.otherCalls.push('retireSettingKey');
    return { ok: false, refusal: 'internal_error' };
  }
}

let ctxCounter = 0;
export function makeCtx(overrides: Partial<OperationContext> = {}): OperationContext {
  ctxCounter += 1;
  return {
    requestId: `req-${ctxCounter}`,
    correlationId: `corr-${ctxCounter}`,
    surface: 'http',
    ...overrides,
  };
}

export function makeAuthority(overrides: Partial<ResolvedAuthority> = {}): ResolvedAuthority {
  return {
    authorityRef: 'auth-w-1',
    principalId: 'acct-owner',
    tenantId: 't-1',
    wikiId: 'w-1',
    role: 'owner',
    encryptionLevel: 'client_escrow_wrapped',
    authMethod: 'local_password',
    issuedAt: '2026-12-23T00:00:00.000Z',
    expiresAt: '2026-12-23T01:00:00.000Z',
    ...overrides,
  };
}

export function makeKeyRecord(
  overrides: Partial<KeyRecord> & Pick<KeyRecord, 'wikiId' | 'tenantId'>,
): KeyRecord {
  const { wikiId, tenantId, ...rest } = overrides;
  const level = rest.level ?? 'client_escrow_wrapped';
  return {
    keyId: rest.keyId ?? `key-${wikiId}`,
    wikiId,
    tenantId,
    level,
    state: rest.state ?? 'active',
    escrowPresent: rest.escrowPresent ?? level === 'client_escrow_wrapped',
    repositoryKeyId: rest.repositoryKeyId ?? `repo-key-${wikiId}`,
    repositoryKeySource:
      rest.repositoryKeySource ?? (level === 'public' ? 'public_managed' : 'client_owned'),
    repositoryKeyGeneration: rest.repositoryKeyGeneration ?? 1,
    createdAt: rest.createdAt ?? BASE_TIME,
    ...(rest.destroyRequestedAt !== undefined
      ? { destroyRequestedAt: rest.destroyRequestedAt }
      : {}),
    ...(rest.destroyedAt !== undefined ? { destroyedAt: rest.destroyedAt } : {}),
  };
}

export interface SnapshotItemSpec {
  readonly kind: string;
  readonly itemId: string;
  readonly revision?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface ExportSnapshotOptions {
  readonly wikiId?: string;
  readonly wikiName?: string;
  readonly watermark?: string;
  readonly items?: readonly SnapshotItemSpec[];
  readonly provenanceOverrides?: Record<string, unknown>;
  readonly snapshotOverrides?: Record<string, unknown>;
  readonly capturedAt?: string;
  readonly counts?: { readonly documents?: number; readonly facts?: number; readonly ignoredUnknown?: number };
}

export function makeExportSnapshot(options: ExportSnapshotOptions = {}): ExportSnapshot {
  const wikiId = options.wikiId ?? 'w-1';
  const specs: readonly SnapshotItemSpec[] =
    options.items ??
    [
      { kind: 'document', itemId: 'doc-1', revision: 'rev-1', payload: { title: 'Doc 1' } },
      { kind: 'fact', itemId: 'fact-1', revision: 'rev-1', payload: { statement: 'Fact 1' } },
    ];
  const items: unknown[] = [];
  const revisions: unknown[] = [];
  let documents = 0;
  let facts = 0;
  let ignoredUnknown = 0;
  for (const spec of specs) {
    const item = {
      kind: spec.kind,
      itemId: spec.itemId,
      revision: spec.revision ?? 'rev-1',
      payload: spec.payload ?? { text: spec.itemId },
    };
    items.push(item);
    if (spec.kind === 'document') {
      documents += 1;
      revisions.push({ kind: spec.kind, itemId: spec.itemId, revision: item.revision ?? 'rev-1' });
    } else if (spec.kind === 'fact') {
      facts += 1;
      revisions.push({ kind: spec.kind, itemId: spec.itemId, revision: item.revision ?? 'rev-1' });
    } else {
      ignoredUnknown += 1;
    }
  }
  const provenance: Record<string, unknown> = {
    wikiId,
    wikiName: options.wikiName ?? `Wiki ${wikiId}`,
    watermark: options.watermark ?? '42',
    format: 'provident-graph/1',
    formatVersion: 1,
    perItemRevisions: revisions,
    counts: {
      documents: options.counts?.documents ?? documents,
      facts: options.counts?.facts ?? facts,
      ignoredUnknown: options.counts?.ignoredUnknown ?? ignoredUnknown,
    },
    capturedAt: options.capturedAt ?? BASE_TIME,
    ...(options.provenanceOverrides ?? {}),
  };
  return {
    provenance: provenance as unknown as ExportProvenance,
    items: items as unknown as ExportSnapshot['items'],
    ...(options.snapshotOverrides ?? {}),
  } as ExportSnapshot;
}

export interface HarnessOptions {
  readonly bindings?: readonly RepositoryBindingConfig[] | InMemoryRepositoryBindingResolver;
  readonly clock?: ClockFixture;
  readonly ids?: IdFixture;
  readonly logs?: LogSink;
  readonly faults?: FaultFixture;
  readonly identity?: IdentityFixture;
  readonly keyCustody?: KeyCustodyFixture;
  readonly exportPort?: ExportFixture;
  readonly factory?: InMemoryResticRepositoryFactory;
  readonly backdrop?: InMemoryRepositoryBackdrop;
  readonly leaseStore?: InMemoryRepositoryLeaseStore;
  readonly leaseBacking?: InMemoryLeaseBacking;
  readonly quarantineStore?: InMemoryDurableRestoreQuarantineStore;
  readonly quarantineBacking?: InMemoryQuarantineBacking;
  readonly retentionWindowDays?: number;
  readonly leaseTtlSeconds?: number;
  readonly requestTimeoutMs?: number;
  readonly cursorSigningKey?: string;
  readonly holderInstanceId?: string;
  readonly seedDefaultKey?: boolean;
}

export interface Harness {
  readonly service: BackupRepositoryService;
  readonly deps: BackupDependencies;
  readonly clock: ClockFixture;
  readonly ids: IdFixture;
  readonly logs: LogSink;
  readonly faults: FaultFixture;
  readonly identity: IdentityFixture;
  readonly keyCustody: KeyCustodyFixture;
  readonly exportPort: ExportFixture;
  readonly bindings: InMemoryRepositoryBindingResolver;
  readonly factory: InMemoryResticRepositoryFactory;
  readonly backdrop: InMemoryRepositoryBackdrop;
  readonly leaseStore: InMemoryRepositoryLeaseStore;
  readonly leaseBacking: InMemoryLeaseBacking;
  readonly quarantineStore: InMemoryDurableRestoreQuarantineStore;
  readonly quarantineBacking: InMemoryQuarantineBacking;
  readonly quarantine: DefaultQuarantineRegistry;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const clock = options.clock ?? new ClockFixture();
  const ids = options.ids ?? new IdFixture();
  const logs = options.logs ?? new LogSink();
  const faults = options.faults ?? new FaultFixture();
  const identity = options.identity ?? new IdentityFixture(clock);
  const keyCustody = options.keyCustody ?? new KeyCustodyFixture(clock);
  if (options.seedDefaultKey !== false) {
    if (!keyCustody.hasKey('w-1', 't-1')) {
      keyCustody.seedWikiKey('w-1', 't-1', 'client_escrow_wrapped');
    }
  }
  const exportPort = options.exportPort ?? new ExportFixture();
  const bindings =
    options.bindings instanceof InMemoryRepositoryBindingResolver
      ? options.bindings
      : new InMemoryRepositoryBindingResolver(
          options.bindings ?? [
            { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
          ],
        );
  const backdrop = options.backdrop ?? new InMemoryRepositoryBackdrop();
  const factory =
    options.factory ?? new InMemoryResticRepositoryFactory(backdrop);
  const leaseStore =
    options.leaseStore ??
    new InMemoryRepositoryLeaseStore(options.leaseBacking ?? new InMemoryLeaseBacking());
  const quarantineStore =
    options.quarantineStore ??
    new InMemoryDurableRestoreQuarantineStore(
      options.quarantineBacking ?? new InMemoryQuarantineBacking(),
    );
  const quarantine = new DefaultQuarantineRegistry(quarantineStore);
  const deps: BackupDependencies = {
    identity: identity.identityPort,
    keyCustody: keyCustody.keyPort,
    exportPort: exportPort.exportPort,
    repositoryBinding: bindings,
    repositoryFactory: factory,
    leaseStore,
    fence: new DefaultConcurrencyFence(),
    quarantineStore,
    quarantine,
    clock,
    ids,
    faults,
    logger: logs,
    ...(options.retentionWindowDays !== undefined
      ? { retentionWindowDays: options.retentionWindowDays }
      : {}),
    ...(options.leaseTtlSeconds !== undefined
      ? { leaseTtlSeconds: options.leaseTtlSeconds }
      : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    cursorSigningKey: options.cursorSigningKey ?? TEST_CURSOR_SIGNING_KEY,
    ...(options.holderInstanceId !== undefined
      ? { holderInstanceId: options.holderInstanceId }
      : {}),
  };
  const service = new BackupRepositoryService(deps);
  return {
    service,
    deps,
    clock,
    ids,
    logs,
    faults,
    identity,
    keyCustody,
    exportPort,
    bindings,
    factory,
    backdrop,
    leaseStore,
    leaseBacking: leaseStore.backing,
    quarantineStore,
    quarantineBacking: quarantineStore.backing,
    quarantine,
  };
}

export interface WriteSnapshotOptions {
  readonly ctx?: OperationContext;
  readonly authority?: ResolvedAuthority;
  readonly wikiId?: string;
  readonly repositoryId?: RepositoryId;
  readonly posture?: 'direct' | 'additive';
  readonly expectedPreviousSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof | null;
  readonly signal?: AbortSignal;
  readonly extra?: Record<string, unknown>;
  readonly omit?: readonly string[];
}

export function writeInput(options: WriteSnapshotOptions = {}): Record<string, unknown> {
  const input: Record<string, unknown> = {
    ctx: options.ctx ?? makeCtx(),
    authority: options.authority ?? makeAuthority(),
    wikiId: options.wikiId ?? 'w-1',
    posture: options.posture ?? 'direct',
    secondFactor: options.secondFactor === null ? undefined : options.secondFactor ?? OWNER_PROOF,
    ...(options.repositoryId !== undefined ? { repositoryId: options.repositoryId } : {}),
    ...(options.expectedPreviousSnapshotId !== undefined
      ? { expectedPreviousSnapshotId: options.expectedPreviousSnapshotId }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.extra ?? {}),
  };
  if (options.secondFactor === null) delete input['secondFactor'];
  if (input['secondFactor'] === undefined) delete input['secondFactor'];
  for (const key of options.omit ?? []) delete input[key];
  return input;
}

export function assertOutcomeRefusal(
  outcome: Outcome<unknown>,
  expected: { refusal: BackupRefusalName; field?: string; subject?: string },
): void {
  assert.equal(outcome.ok, false, `expected refusal ${expected.refusal}`);
  if (outcome.ok) return;
  assert.equal(outcome.refusal, expected.refusal);
  if (expected.field !== undefined) {
    assert.equal(outcome.field, expected.field);
  } else {
    assert.equal(outcome.field, undefined);
  }
  if (expected.subject !== undefined) {
    assert.equal(outcome.subject, expected.subject);
  } else {
    assert.equal(outcome.subject, undefined);
  }
}

export function assertLog(
  logs: LogSink,
  index: number,
  expected: {
    readonly level: 'info' | 'warn' | 'error';
    readonly event: BackupLogRecord['event'];
    readonly operation: BackupLogRecord['operation'];
    readonly refusal?: BackupRefusalName;
    readonly field?: string;
    readonly subject?: string;
    readonly ctx?: OperationContext;
    readonly detailSubset?: Readonly<Record<string, unknown>>;
  },
): BackupLogRecord {
  const record = logs.entries[index];
  assert.ok(record, `expected log at index ${index}`);
  assert.equal(record.level, expected.level);
  assert.equal(record.subsystem, 'backup');
  assert.equal(record.event, expected.event);
  assert.equal(record.operation, expected.operation);
  if (expected.refusal !== undefined) {
    assert.equal(record.refusal, expected.refusal);
  } else {
    assert.equal(record.refusal, undefined);
  }
  if (expected.field !== undefined) assert.equal(record.field, expected.field);
  if (expected.subject !== undefined) assert.equal(record.subject, expected.subject);
  if (expected.ctx !== undefined) {
    assert.equal(record.requestId, expected.ctx.requestId);
    assert.equal(record.correlationId, expected.ctx.correlationId);
  } else {
    assert.equal(typeof record.requestId, 'string');
    assert.equal(typeof record.correlationId, 'string');
  }
  const bytes = Buffer.byteLength(JSON.stringify(record.detail), 'utf8');
  assert.ok(
    bytes <= getLimitNumber('log_detail_bytes_max'),
    `detail ${bytes} exceeds log_detail_bytes_max`,
  );
  if (expected.detailSubset) {
    for (const [key, value] of Object.entries(expected.detailSubset)) {
      assert.equal(record.detail[key], value, `detail.${key}`);
    }
  }
  return record;
}

export function assertNoCanaries(value: unknown, canaries: readonly string[]): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const canary of canaries) {
    assert.ok(!text.includes(canary), `unexpected canary leak: ${canary}`);
  }
}

export function allCanaries(): readonly string[] {
  return [
    CANARY_KEY_MATERIAL_PREFIX,
    CANARY_CAPABILITY_PREFIX,
    CANARY_PROOF,
    CANARY_SESSION,
    CANARY_RAW_PATH,
    'valid-proof',
    'cap-1',
  ];
}

export function makeRole(role: Role): ResolvedAuthority {
  return makeAuthority({ role });
}

export function authorityFor(
  wikiId: string,
  tenantId: string,
  overrides: Partial<ResolvedAuthority> = {},
): ResolvedAuthority {
  return makeAuthority({
    wikiId,
    tenantId,
    authorityRef: `auth-${wikiId}`,
    principalId: `acct-owner-${wikiId}`,
    ...overrides,
  });
}

export function logIdsFor(raw: unknown): { readonly requestId: string; readonly correlationId: string } {
  return safeCtxIds(
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)['ctx']
      : undefined,
  );
}

export function wrapWithOverrides<T extends object>(
  target: T,
  overrides: Readonly<Record<string, unknown>>,
): T {
  return new Proxy(target, {
    get(t, prop) {
      if (typeof prop === 'string' && Object.hasOwn(overrides, prop)) {
        return overrides[prop];
      }
      const value = Reflect.get(t, prop, t);
      return typeof value === 'function' ? value.bind(t) : value;
    },
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function seedRestored(
  h: Harness,
  restoreId = 'r-1',
): Promise<{ readonly snapshotId: SnapshotId; readonly targetRef: string }> {
  const write = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(write.ok, true);
  if (!write.ok || write.value.status !== 'written') {
    throw new Error('seed write failed');
  }
  const snapshotId = write.value.snapshot.snapshotId;
  const restored = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId(restoreId),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restored.ok, true);
  return { snapshotId, targetRef: `restore-target:t-1:w-1:${restoreId}` };
}
