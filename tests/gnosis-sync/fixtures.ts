import assert from 'node:assert/strict';
import { getLimitNumber, getRefusal } from '../../src/shared/canonical.ts';
import type {
  ChangeStreamWireBody,
  ExportCursor,
  GnosisSyncDeps,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  SyncClock,
  SyncIdSource,
  SyncLogEntry,
  SyncLogger,
  SyncRefusalName,
  SyncWireClient,
  WireResult,
  FaultMode,
  CanonicalFaultPoint,
} from '../../src/gnosis-sync/ports/gnosis-export-port.ts';
import type {
  AuthorizationDecision,
  IdentityPort,
  IdentityRefusalName,
  WikiAction,
} from '../../src/identity-tenancy/ports/identity-port.ts';
import type { GnosisExportPort } from '../../src/gnosis-sync/composition.ts';
import { GnosisSyncService } from '../../src/gnosis-sync/service/gnosis-sync-service.ts';

export const BASE_TIME = '2026-12-22T00:00:00.000Z';
export const TEST_CURSOR_SIGNING_KEY = 'test-feed-cursor-signing-key-v1-strong';

export class ClockFixture implements SyncClock {
  #value: string;

  constructor(value = BASE_TIME) {
    this.#value = value;
  }

  nowIso(): string {
    return this.#value;
  }

  set(value: string): void {
    this.#value = value;
  }
}

export class IdSourceFixture implements SyncIdSource {
  readonly #counters = new Map<string, number>();

  nextId(prefix: 'syn' | 'exp' | 'chg' | 'set'): string {
    const next = (this.#counters.get(prefix) ?? 0) + 1;
    this.#counters.set(prefix, next);
    return `${prefix}-${String(next).padStart(4, '0')}`;
  }
}

export class ToggleFaultSeam {
  readonly #modes = new Map<CanonicalFaultPoint, FaultMode>();
  readonly checks: CanonicalFaultPoint[] = [];

  set(point: CanonicalFaultPoint, mode: FaultMode): void {
    this.#modes.set(point, mode);
  }

  clear(point?: CanonicalFaultPoint): void {
    if (point === undefined) this.#modes.clear();
    else this.#modes.delete(point);
  }

  isInjected(point: CanonicalFaultPoint): FaultMode {
    this.checks.push(point);
    return this.#modes.get(point) ?? { kind: 'none' };
  }
}

export class LogSink implements SyncLogger {
  readonly entries: SyncLogEntry[] = [];
  throwNext = false;
  throwAlways = false;

  emit(entry: SyncLogEntry): void {
    if (this.throwAlways) throw new Error('log sink unavailable');
    if (this.throwNext) {
      this.throwNext = false;
      throw new Error('log sink unavailable');
    }
    this.entries.push(entry);
  }
}

export class IdentityFixture {
  readonly calls: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    action: WikiAction;
  }[] = [];
  #refusal: {
    refusal: IdentityRefusalName;
    field?: string;
    subject?: string;
  } | null = null;

  allow(): void {
    this.#refusal = null;
  }

  setRefusal(refusal: IdentityRefusalName, options: { field?: string; subject?: string } = {}): void {
    this.#refusal = { refusal, ...options };
  }

  get identityPort(): IdentityPort {
    return this as unknown as IdentityPort;
  }

  async authorizeAction(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    action: WikiAction;
    resource?: string;
  }): Promise<Outcome<AuthorizationDecision>> {
    this.calls.push({ ctx: input.ctx, authority: input.authority, action: input.action });
    if (this.#refusal !== null) {
      return {
        ok: false,
        refusal: this.#refusal.refusal,
        ...(this.#refusal.field !== undefined ? { field: this.#refusal.field } : {}),
        ...(this.#refusal.subject !== undefined ? { subject: this.#refusal.subject } : {}),
      };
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
}

let ctxCounter = 0;

export function makeCtx(
  overrides: Partial<OperationContext> = {},
): OperationContext {
  ctxCounter += 1;
  return {
    requestId: `req-${ctxCounter}`,
    correlationId: `corr-${ctxCounter}`,
    surface: 'http',
    ...overrides,
  };
}

export function makeAuthority(
  overrides: Partial<ResolvedAuthority> = {},
): ResolvedAuthority {
  return {
    authorityRef: 'auth-wiki-A',
    principalId: 'acct-owner',
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    role: 'owner',
    encryptionLevel: 'public',
    authMethod: 'local_password',
    issuedAt: '2026-12-22T00:00:00.000Z',
    expiresAt: '2026-12-22T01:00:00.000Z',
    ...overrides,
  };
}

export function documentItem(
  id: string,
  revision: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { kind: 'document', document: { id, revision, ...extra } };
}

export function factItem(
  id: string,
  revision: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { kind: 'fact', fact: { id, revision, ...extra } };
}

export interface ExportPageOptions {
  readonly wikiId?: string;
  readonly wikiName?: string;
  readonly watermark?: string;
  readonly limit?: number;
  readonly cursor?: string | null;
  readonly complete?: boolean;
  readonly items?: readonly unknown[];
  readonly counts?: { readonly documents: number; readonly facts: number };
  readonly ontology?: unknown;
  readonly format?: unknown;
  readonly formatVersion?: unknown;
}

export function makeExportPage(options: ExportPageOptions = {}): Record<string, unknown> {
  const wikiId = options.wikiId ?? 'wiki-A';
  const items = options.items ?? [];
  let documents = 0;
  let facts = 0;
  for (const item of items) {
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const kind = (item as Record<string, unknown>)['kind'];
      if (kind === 'document') documents += 1;
      if (kind === 'fact') facts += 1;
    }
  }
  const complete = options.complete ?? true;
  const cursor = options.cursor !== undefined ? options.cursor : complete ? null : '42:1';
  return {
    format: options.format !== undefined ? options.format : 'provident-graph/1',
    format_version: options.formatVersion !== undefined ? options.formatVersion : 1,
    wiki_id: wikiId,
    wiki: { wiki_id: wikiId, name: options.wikiName ?? `Wiki ${wikiId}` },
    watermark: options.watermark ?? '42',
    limit: options.limit ?? 100,
    cursor,
    complete,
    counts: options.counts ?? { documents, facts },
    ...(options.ontology !== undefined ? { ontology: options.ontology } : {}),
    items,
  };
}

export function sseEvent(
  cursor: string,
  options: {
    readonly kind?: string;
    readonly revision?: string;
    readonly payload?: Readonly<Record<string, unknown>>;
  } = {},
): Record<string, unknown> {
  return {
    cursor,
    kind: options.kind ?? 'document.updated',
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
    payload: options.payload ?? {},
  };
}

export function makeSettingsValue(targetBytes: number): Record<string, unknown> {
  const overhead = Buffer.byteLength(JSON.stringify({ data: '' }), 'utf8');
  const padding = Math.max(0, targetBytes - overhead);
  return { data: 'x'.repeat(padding) };
}

export interface FixtureSettingRecord {
  schemaId: string;
  version: number;
  value: Readonly<Record<string, unknown>>;
  bookmark: string;
}

export interface FixtureRequest {
  readonly method: 'GET' | 'POST';
  readonly route: 'export' | 'changes' | 'settings-get' | 'settings-post' | 'settings-retire';
  readonly wikiId: string;
  readonly limit?: number;
  readonly cursor?: string | null;
  readonly maxResponseBytes?: number;
  readonly since?: string | null;
  readonly settingKey?: string;
  readonly schemaId?: string;
  readonly version?: number;
}

export interface ExportWireInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
  readonly limit: number;
  readonly cursor: ExportCursor | null;
  readonly maxResponseBytes?: number;
}

export interface ChangeWireInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
  readonly since: string | null;
}

export type ExportHandler = (
  input: ExportWireInput,
  index: number,
) => Promise<WireResult<unknown>> | WireResult<unknown>;

export type ChangeHandler = (
  input: ChangeWireInput,
  index: number,
) => Promise<WireResult<ChangeStreamWireBody>> | WireResult<ChangeStreamWireBody>;

export type SettingsHandler = (
  input: Record<string, unknown>,
  index: number,
) => Promise<WireResult<unknown>> | WireResult<unknown>;

export class WireFixture implements SyncWireClient {
  readonly requests: FixtureRequest[] = [];
  readonly counters = {
    changesRowsCreated: 0,
    revisionsBumped: 0,
    cursorAdvances: 0,
  };
  feedCursor: string | null = null;
  exportHandler: ExportHandler | null = null;
  changeHandler: ChangeHandler | null = null;
  getSettingsHandler: SettingsHandler | null = null;
  postSettingHandler: SettingsHandler | null = null;
  retireSettingHandler: SettingsHandler | null = null;
  readonly settings = new Map<string, Map<string, FixtureSettingRecord>>();
  #bookmarkCounter = 0;
  #exportIndex = 0;
  #changeIndex = 0;
  #settingsGetIndex = 0;
  #settingsPostIndex = 0;
  #settingsRetireIndex = 0;

  nextBookmark(): string {
    this.#bookmarkCounter += 1;
    return `b-gen-${this.#bookmarkCounter}`;
  }

  seedSetting(
    wikiId: string,
    settingKey: string,
    record: FixtureSettingRecord,
  ): void {
    let map = this.settings.get(wikiId);
    if (!map) {
      map = new Map<string, FixtureSettingRecord>();
      this.settings.set(wikiId, map);
    }
    map.set(settingKey, { ...record });
  }

  getSetting(wikiId: string, settingKey: string): FixtureSettingRecord | undefined {
    const record = this.settings.get(wikiId)?.get(settingKey);
    return record ? { ...record } : undefined;
  }

  engineSnapshot(): unknown {
    const settingsObj: Record<string, Record<string, FixtureSettingRecord>> = {};
    for (const [wikiId, map] of this.settings) {
      const inner: Record<string, FixtureSettingRecord> = {};
      for (const [key, record] of map) inner[key] = { ...record };
      settingsObj[wikiId] = inner;
    }
    return {
      counters: { ...this.counters },
      feedCursor: this.feedCursor,
      settings: settingsObj,
    };
  }

  async requestExportPage(input: ExportWireInput): Promise<WireResult<unknown>> {
    this.requests.push({
      method: 'GET',
      route: 'export',
      wikiId: input.wikiId,
      limit: input.limit,
      cursor: input.cursor,
      ...(input.maxResponseBytes !== undefined
        ? { maxResponseBytes: input.maxResponseBytes }
        : {}),
    });
    if (!this.exportHandler) {
      return { kind: 'unavailable', cause: 'protocol' };
    }
    const index = this.#exportIndex;
    this.#exportIndex += 1;
    return this.exportHandler(input, index);
  }

  async requestChangeStream(input: ChangeWireInput): Promise<WireResult<ChangeStreamWireBody>> {
    this.requests.push({
      method: 'GET',
      route: 'changes',
      wikiId: input.wikiId,
      since: input.since,
    });
    if (!this.changeHandler) {
      return { kind: 'ok', status: 200, body: { events: [], hasMore: false } };
    }
    const index = this.#changeIndex;
    this.#changeIndex += 1;
    return this.changeHandler(input, index);
  }

  async getSettings(input: {
    ctx: OperationContext;
    wikiId: string;
  }): Promise<WireResult<unknown>> {
    this.requests.push({ method: 'GET', route: 'settings-get', wikiId: input.wikiId });
    if (this.getSettingsHandler) {
      const index = this.#settingsGetIndex;
      this.#settingsGetIndex += 1;
      return this.getSettingsHandler({ ctx: input.ctx, wikiId: input.wikiId }, index);
    }
    const map = this.settings.get(input.wikiId);
    const records: Record<string, unknown>[] = [];
    let topBookmark = `b-view-${input.wikiId}`;
    if (map) {
      for (const [settingKey, record] of map) {
        topBookmark = record.bookmark;
        records.push({
          wiki_id: input.wikiId,
          setting_key: settingKey,
          schema_id: record.schemaId,
          version: record.version,
          value: record.value,
          bookmark: record.bookmark,
        });
      }
    }
    return {
      kind: 'ok',
      status: 200,
      body: {
        wiki_id: input.wikiId,
        bookmark: topBookmark,
        live_key_count: records.length,
        records,
      },
    };
  }

  async postSetting(input: {
    ctx: OperationContext;
    wikiId: string;
    schemaId: string;
    version: number;
    settingKey: string;
    value: Readonly<Record<string, unknown>>;
  }): Promise<WireResult<unknown>> {
    this.requests.push({
      method: 'POST',
      route: 'settings-post',
      wikiId: input.wikiId,
      settingKey: input.settingKey,
      schemaId: input.schemaId,
      version: input.version,
    });
    if (this.postSettingHandler) {
      const index = this.#settingsPostIndex;
      this.#settingsPostIndex += 1;
      return this.postSettingHandler({ ...input }, index);
    }
    let map = this.settings.get(input.wikiId);
    if (!map) {
      map = new Map<string, FixtureSettingRecord>();
      this.settings.set(input.wikiId, map);
    }
    const existing = map.get(input.settingKey);
    if (existing && existing.schemaId !== input.schemaId) {
      return { kind: 'refused', status: 409, upstreamRefusal: 'settings_ownership_conflict' };
    }
    const bookmark = this.nextBookmark();
    const record: FixtureSettingRecord = {
      schemaId: input.schemaId,
      version: input.version,
      value: input.value,
      bookmark,
    };
    map.set(input.settingKey, record);
    return {
      kind: 'ok',
      status: 200,
      body: {
        wiki_id: input.wikiId,
        setting_key: input.settingKey,
        schema_id: input.schemaId,
        version: input.version,
        value: input.value,
        bookmark,
      },
    };
  }

  async retireSetting(input: {
    ctx: OperationContext;
    wikiId: string;
    settingKey: string;
    schemaId: string;
  }): Promise<WireResult<unknown>> {
    this.requests.push({
      method: 'POST',
      route: 'settings-retire',
      wikiId: input.wikiId,
      settingKey: input.settingKey,
      schemaId: input.schemaId,
    });
    if (this.retireSettingHandler) {
      const index = this.#settingsRetireIndex;
      this.#settingsRetireIndex += 1;
      return this.retireSettingHandler({ ...input }, index);
    }
    const map = this.settings.get(input.wikiId);
    const existing = map?.get(input.settingKey);
    if (!existing) {
      return { kind: 'refused', status: 404, upstreamRefusal: 'wiki_not_found' };
    }
    if (existing.schemaId !== input.schemaId) {
      return { kind: 'refused', status: 409, upstreamRefusal: 'settings_ownership_conflict' };
    }
    map?.delete(input.settingKey);
    const bookmark = this.nextBookmark();
    return {
      kind: 'ok',
      status: 200,
      body: {
        wiki_id: input.wikiId,
        setting_key: input.settingKey,
        schema_id: input.schemaId,
        bookmark,
      },
    };
  }
}

export interface Harness {
  readonly port: GnosisExportPort;
  readonly service: GnosisSyncService;
  readonly wire: WireFixture;
  readonly identity: IdentityFixture;
  readonly clock: ClockFixture;
  readonly ids: IdSourceFixture;
  readonly logs: LogSink;
  readonly faults: ToggleFaultSeam;
}

export function createHarness(
  overrides: {
    readonly wire?: WireFixture;
    readonly identity?: IdentityFixture;
    readonly clock?: ClockFixture;
    readonly ids?: IdSourceFixture;
    readonly logs?: LogSink;
    readonly faults?: ToggleFaultSeam;
    readonly maxWatermarkRestarts?: number;
  } = {},
): Harness {
  const wire = overrides.wire ?? new WireFixture();
  const identity = overrides.identity ?? new IdentityFixture();
  const clock = overrides.clock ?? new ClockFixture();
  const ids = overrides.ids ?? new IdSourceFixture();
  const logs = overrides.logs ?? new LogSink();
  const faults = overrides.faults ?? new ToggleFaultSeam();
  const deps: GnosisSyncDeps = {
    identity: identity.identityPort,
    wire,
    clock,
    ids,
    logger: logs,
    faults,
    maxWatermarkRestarts: overrides.maxWatermarkRestarts ?? 2,
    cursorSigningKey: TEST_CURSOR_SIGNING_KEY,
  };
  const service = new GnosisSyncService(deps);
  return {
    port: service,
    service,
    wire,
    identity,
    clock,
    ids,
    logs,
    faults,
  };
}

export async function expectSuccess<T>(fn: () => Promise<Outcome<T>>): Promise<T> {
  let outcome: Outcome<T>;
  try {
    outcome = await fn();
  } catch (error) {
    assert.fail(`operation threw unexpectedly: ${String(error)}`);
  }
  assert.equal(outcome.ok, true, `expected success but got ${JSON.stringify(outcome)}`);
  if (!outcome.ok) throw new Error('unreachable');
  return outcome.value;
}

export interface ExpectedRefusal {
  readonly operation: string;
  readonly event: string;
  readonly level: 'warn' | 'error';
  readonly refusal: string;
  readonly field?: string;
  readonly subject?: string;
  readonly canaries?: readonly string[];
  readonly skipMutationCheck?: boolean;
  readonly extraLogs?: number;
  readonly checkRefusal?: boolean;
}

export interface RefusalResult<T> {
  readonly outcome: Extract<Outcome<T>, { ok: false }>;
  readonly log: SyncLogEntry;
}

export function assertLogShape(
  log: SyncLogEntry,
  expected: {
    readonly operation: string;
    readonly event?: string;
    readonly level?: string;
    readonly refusal?: string;
    readonly field?: string;
    readonly subject?: string;
  },
): void {
  assert.equal(log.subsystem, 'gnosis-sync');
  assert.equal(log.operation, expected.operation);
  if (expected.event !== undefined) assert.equal(log.event, expected.event);
  if (expected.level !== undefined) assert.equal(log.level, expected.level);
  if (expected.refusal !== undefined) assert.equal(log.refusal, expected.refusal);
  if (expected.field !== undefined) assert.equal(log.field, expected.field);
  if (expected.subject !== undefined) assert.equal(log.subject, expected.subject);
  assert.ok(typeof log.correlationId === 'string' && log.correlationId.length > 0);
  assert.ok(typeof log.requestId === 'string' && log.requestId.length > 0);
  assert.ok(log.detail !== undefined);
  assert.ok(
    Buffer.byteLength(JSON.stringify(log.detail), 'utf8') <=
      getLimitNumber('log_detail_bytes_max'),
  );
}

function assertNoCanaries(value: unknown, canaries: readonly string[] | undefined): void {
  if (!canaries) return;
  const text = JSON.stringify(value);
  for (const canary of canaries) {
    assert.equal(text.includes(canary), false, `canary leaked: ${canary}`);
  }
}

export async function expectRefusal<T>(
  h: Harness,
  fn: () => Promise<Outcome<T>>,
  expected: ExpectedRefusal,
): Promise<RefusalResult<T>> {
  const beforeState = JSON.stringify(h.wire.engineSnapshot());
  const beforeLogs = h.logs.entries.length;
  let outcome: Outcome<T>;
  try {
    outcome = await fn();
  } catch (error) {
    assert.fail(`operation threw unexpectedly: ${String(error)}`);
  }
  assert.equal(outcome.ok, false, `expected refusal ${expected.refusal} but succeeded`);
  if (outcome.ok) throw new Error('unreachable');
  assert.ok(
    getRefusal(outcome.refusal) !== undefined,
    `refusal ${outcome.refusal} is not in canonical refusal census`,
  );
  assert.ok(
    getRefusal(expected.refusal) !== undefined,
    `expected refusal ${expected.refusal} is not in canonical refusal census`,
  );
  if (expected.checkRefusal !== false) {
    assert.equal(outcome.refusal, expected.refusal);
  }
  if (expected.field !== undefined) assert.equal(outcome.field, expected.field);
  if (expected.subject !== undefined) assert.equal(outcome.subject, expected.subject);
  if (!expected.skipMutationCheck) {
    assert.equal(JSON.stringify(h.wire.engineSnapshot()), beforeState, 'refusal mutated engine state');
  }
  const newLogs = h.logs.entries.slice(beforeLogs);
  const expectedCount = 1 + (expected.extraLogs ?? 0);
  assert.equal(
    newLogs.length,
    expectedCount,
    `expected ${expectedCount} log(s), got ${JSON.stringify(newLogs)}`,
  );
  const log = newLogs[newLogs.length - 1] as SyncLogEntry;
  assert.ok(
    typeof log.refusal === 'string' && getRefusal(log.refusal) !== undefined,
    `log refusal ${String(log.refusal)} is not in canonical refusal census`,
  );
  assertLogShape(log, {
    operation: expected.operation,
    event: expected.event,
    level: expected.level,
    refusal: expected.refusal,
    field: expected.field,
    subject: expected.subject,
  });
  assertNoCanaries({ outcome, logs: newLogs }, expected.canaries);
  return { outcome, log };
}

export async function expectDeferred(
  h: Harness,
  fn: () => Promise<Outcome<import('../../src/gnosis-sync/ports/gnosis-export-port.ts').ExportPullResult>>,
  expected: {
    readonly canaries?: readonly string[];
    readonly operation?: string;
    readonly extraLogs?: number;
  } = {},
): Promise<void> {
  const beforeState = JSON.stringify(h.wire.engineSnapshot());
  const beforeLogs = h.logs.entries.length;
  let outcome: Outcome<import('../../src/gnosis-sync/ports/gnosis-export-port.ts').ExportPullResult>;
  try {
    outcome = await fn();
  } catch (error) {
    assert.fail(`operation threw unexpectedly: ${String(error)}`);
  }
  assert.equal(outcome.ok, true);
  if (!outcome.ok) throw new Error('unreachable');
  assert.equal(outcome.value.status, 'deferred');
  if (outcome.value.status === 'deferred') {
    assert.equal(outcome.value.refusal, 'upstream_unavailable');
    assert.ok(getRefusal(outcome.value.refusal) !== undefined);
  }
  assert.equal(JSON.stringify(h.wire.engineSnapshot()), beforeState, 'deferral mutated engine state');
  const newLogs = h.logs.entries.slice(beforeLogs);
  const expectedCount = 1 + (expected.extraLogs ?? 0);
  assert.equal(
    newLogs.length,
    expectedCount,
    `expected ${expectedCount} log(s), got ${JSON.stringify(newLogs)}`,
  );
  const log = newLogs[newLogs.length - 1] as SyncLogEntry;
  assertLogShape(log, {
    operation: expected.operation ?? 'pullExportSnapshot',
    event: 'export.snapshot.deferred',
    level: 'warn',
    refusal: 'upstream_unavailable',
    subject: 'gnosis.export',
  });
  assertNoCanaries({ outcome, logs: newLogs }, expected.canaries);
}

export function assertNoCanaryLeak(value: unknown, canaries: readonly string[]): void {
  assertNoCanaries(value, canaries);
}

export function assertRefusalName(value: string): asserts value is SyncRefusalName {
  assert.ok(typeof value === 'string' && value.length > 0);
}
