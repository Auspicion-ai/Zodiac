import { isIsoDateString, isPlainObject } from '../../shared/validation.ts';
import type {
  Outcome,
  RepositoryId,
  RestoreAuthorization,
  RestoreId,
  RestoreQuarantineDirective,
  RestoreResult,
  SnapshotId,
} from '../ports/backup-repository-port.ts';
import { okOutcome, refuseBackup } from '../errors/refusal-mapping.ts';

export type PerWikiRestoreState = 'quarantined' | 'reconciled';

export interface RestoreRecord {
  readonly restoreId: RestoreId;
  readonly repositoryId: RepositoryId;
  readonly snapshotId: SnapshotId;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly affectedWikiIds: readonly string[];
  readonly scope: 'whole_store';
  readonly perWikiState: ReadonlyMap<string, PerWikiRestoreState>;
  readonly perWikiReconciledAt?: ReadonlyMap<string, string>;
  readonly quarantine: RestoreQuarantineDirective;
  // Durable restore evidence stored atomically with the restore record before
  // activation. Required; legacy/corrupt records lacking valid evidence fail
  // closed rather than being synthesized.
  readonly restoreAuthorization: RestoreAuthorization;
  readonly restoreResult: RestoreResult;
  readonly createdAt: string;
  readonly reconciledAt?: string;
  // Per-affected-wiki tenant scope used for durable store lookup (multi-wiki
  // restore where affected wikis may belong to different tenants). Absent =>
  // primary tenantId for every affected wiki.
  readonly scopeTenants?: ReadonlyMap<string, string>;
}

export interface ReplayCommitExpectation {
  readonly restoreId: RestoreId;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly snapshotId: SnapshotId;
  readonly repositoryId: RepositoryId;
}

export interface MutationSignalOptions {
  readonly signal?: AbortSignal;
}

export interface DurableRestoreQuarantineStore {
  commitRestoreAtomically(
    record: RestoreRecord,
    options?: MutationSignalOptions,
  ): Promise<Outcome<RestoreRecord>>;
  get(restoreId: RestoreId, tenantId: string, wikiId: string): Promise<Outcome<RestoreRecord | null>>;
  replayCommitted(
    expectation: ReplayCommitExpectation,
  ): Promise<Outcome<RestoreRecord | null>>;
  recoverOnStartup(now: string): Promise<Outcome<readonly RestoreRecord[]>>;
  markReconciled(
    restoreId: RestoreId,
    tenantId: string,
    wikiId: string,
    reconciledAt: string,
    options?: MutationSignalOptions,
  ): Promise<Outcome<RestoreRecord>>;
  // Internal lookup helpers used by QuarantineRegistry (authority-independent)
  // and status/reconcile paths. All lookups are tenant scoped.
  listForWiki(
    wikiId: string,
    tenantId: string,
  ): Promise<Outcome<readonly RestoreRecord[]>>;
  findRecord(
    restoreId: RestoreId,
    wikiId: string,
    tenantId: string,
  ): Promise<Outcome<RestoreRecord | null>>;
  lookupByRestoreId(
    restoreId: RestoreId,
    tenantId: string,
  ): Promise<Outcome<RestoreRecord | null>>;
}

function deepFreezeClone<T>(value: T): T {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((entry) => deepFreezeClone(entry))) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = deepFreezeClone(entry);
    }
    return Object.freeze(out) as T;
  }
  return value;
}

export function cloneRestoreAuthorization(
  authorization: RestoreAuthorization,
): RestoreAuthorization {
  return Object.freeze({
    restoreAuthorityId: authorization.restoreAuthorityId,
    restoreId: authorization.restoreId,
    affectedWikiIds: Object.freeze([...authorization.affectedWikiIds]),
    authorityKind: 'system_operator',
    issuedAt: authorization.issuedAt,
    expiresAt: authorization.expiresAt,
    state: 'active',
  });
}

export function cloneRestoreResult(result: RestoreResult): RestoreResult {
  return Object.freeze({
    restoreId: result.restoreId,
    repositoryId: result.repositoryId,
    snapshotId: result.snapshotId,
    wikiId: result.wikiId,
    affectedWikiIds: Object.freeze([...result.affectedWikiIds]),
    scope: 'whole_store',
    state: 'quarantined',
    quarantine: cloneDirective(result.quarantine),
    provenance: deepFreezeClone(result.provenance),
    restoredAt: result.restoredAt,
  });
}

export function cloneRestoreRecord(record: RestoreRecord): RestoreRecord {
  const perWikiState = new Map<string, PerWikiRestoreState>();
  for (const [k, v] of record.perWikiState) perWikiState.set(k, v);
  let perWikiReconciledAt: Map<string, string> | undefined;
  if (record.perWikiReconciledAt) {
    perWikiReconciledAt = new Map();
    for (const [k, v] of record.perWikiReconciledAt) perWikiReconciledAt.set(k, v);
  }
  let scopeTenants: Map<string, string> | undefined;
  if (record.scopeTenants) {
    scopeTenants = new Map();
    for (const [k, v] of record.scopeTenants) scopeTenants.set(k, v);
  }
  return Object.freeze({
    restoreId: record.restoreId,
    repositoryId: record.repositoryId,
    snapshotId: record.snapshotId,
    wikiId: record.wikiId,
    tenantId: record.tenantId,
    affectedWikiIds: Object.freeze([...record.affectedWikiIds]),
    scope: 'whole_store',
    perWikiState,
    ...(perWikiReconciledAt !== undefined ? { perWikiReconciledAt } : {}),
    quarantine: cloneDirective(record.quarantine),
    restoreAuthorization: cloneRestoreAuthorization(record.restoreAuthorization),
    restoreResult: cloneRestoreResult(record.restoreResult),
    createdAt: record.createdAt,
    ...(record.reconciledAt !== undefined ? { reconciledAt: record.reconciledAt } : {}),
    ...(scopeTenants !== undefined ? { scopeTenants } : {}),
  });
}

export function cloneDirective(directive: RestoreQuarantineDirective): RestoreQuarantineDirective {
  return Object.freeze({
    restoreId: directive.restoreId,
    repositoryId: directive.repositoryId,
    snapshotId: directive.snapshotId,
    wikiId: directive.wikiId,
    affectedWikiIds: Object.freeze([...directive.affectedWikiIds]),
    state: 'quarantined',
    durable: true,
    persistedAt: directive.persistedAt,
  });
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function validateRestoreQuarantineDirective(
  candidate: unknown,
  expected: RestoreQuarantineDirective,
): Outcome<true> {
  let candidateObj: Record<string, unknown>;
  try {
    if (!isPlainObject(candidate)) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    candidateObj = candidate;
  } catch {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  const allowedKeys = new Set([
    'restoreId',
    'repositoryId',
    'snapshotId',
    'wikiId',
    'affectedWikiIds',
    'state',
    'durable',
    'persistedAt',
  ]);
  for (const key of Object.keys(candidateObj)) {
    if (!allowedKeys.has(key)) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
  }
  if (candidateObj['restoreId'] !== expected.restoreId) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  if (candidateObj['repositoryId'] !== expected.repositoryId) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  if (candidateObj['snapshotId'] !== expected.snapshotId) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  if (candidateObj['wikiId'] !== expected.wikiId) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  const affected = candidateObj['affectedWikiIds'];
  if (
    !Array.isArray(affected) ||
    !affected.every((v) => typeof v === 'string') ||
    !arraysEqual(affected as string[], expected.affectedWikiIds)
  ) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  if (candidateObj['state'] !== 'quarantined') {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  if (candidateObj['durable'] !== true) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  if (
    candidateObj['persistedAt'] !== expected.persistedAt ||
    typeof candidateObj['persistedAt'] !== 'string' ||
    !isIsoDateString(candidateObj['persistedAt'])
  ) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  return okOutcome(true);
}

export function expectedDirectiveForRecord(
  record: RestoreRecord,
): RestoreQuarantineDirective {
  return {
    restoreId: record.restoreId,
    repositoryId: record.repositoryId,
    snapshotId: record.snapshotId,
    wikiId: record.wikiId,
    affectedWikiIds: [...record.affectedWikiIds],
    state: 'quarantined',
    durable: true,
    persistedAt: record.createdAt,
  };
}

export function directiveMatchesRecord(
  record: RestoreRecord,
  directive: RestoreQuarantineDirective,
): boolean {
  return (
    directive.restoreId === record.restoreId &&
    directive.repositoryId === record.repositoryId &&
    directive.snapshotId === record.snapshotId &&
    directive.wikiId === record.wikiId &&
    arraysEqual(directive.affectedWikiIds, record.affectedWikiIds) &&
    directive.state === 'quarantined' &&
    directive.durable === true &&
    typeof directive.persistedAt === 'string' &&
    directive.persistedAt === record.createdAt &&
    isIsoDateString(directive.persistedAt)
  );
}

function isMapLike(value: unknown): value is Map<string, unknown> {
  return value instanceof Map;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export function validateRestoreRecordState(record: RestoreRecord): Outcome<true> {
  if (!record || typeof record !== 'object') {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  if (
    typeof record.restoreId !== 'string' ||
    record.restoreId.length === 0 ||
    typeof record.repositoryId !== 'string' ||
    record.repositoryId.length === 0 ||
    typeof record.snapshotId !== 'string' ||
    record.snapshotId.length === 0 ||
    typeof record.wikiId !== 'string' ||
    record.wikiId.length === 0 ||
    typeof record.tenantId !== 'string' ||
    record.tenantId.length === 0 ||
    record.scope !== 'whole_store' ||
    !Array.isArray(record.affectedWikiIds) ||
    record.affectedWikiIds.length === 0 ||
    !record.affectedWikiIds.every((w) => typeof w === 'string' && w.length > 0) ||
    new Set(record.affectedWikiIds).size !== record.affectedWikiIds.length ||
    !record.affectedWikiIds.includes(record.wikiId) ||
    !isIsoDateString(record.createdAt)
  ) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  const affectedSet = new Set(record.affectedWikiIds);
  if (!isMapLike(record.perWikiState)) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  const perWikiStateMap = record.perWikiState as ReadonlyMap<string, unknown>;
  if (!setsEqual(new Set(perWikiStateMap.keys()), affectedSet)) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  const reconciledWikiIds: string[] = [];
  for (const wikiId of record.affectedWikiIds) {
    const state = perWikiStateMap.get(wikiId);
    if (state !== 'quarantined' && state !== 'reconciled') {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    if (state === 'reconciled') reconciledWikiIds.push(wikiId);
  }
  if (record.scopeTenants !== undefined) {
    if (!isMapLike(record.scopeTenants)) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    const scopeTenantsMap = record.scopeTenants as ReadonlyMap<string, unknown>;
    if (!setsEqual(new Set(scopeTenantsMap.keys()), affectedSet)) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    for (const wikiId of record.affectedWikiIds) {
      const tenant = scopeTenantsMap.get(wikiId);
      if (typeof tenant !== 'string' || tenant.length === 0) {
        return refuseBackup('quarantined', { subject: 'restore.quarantine' });
      }
    }
  }
  const reconciledSet = new Set(reconciledWikiIds);
  if (record.perWikiReconciledAt !== undefined) {
    if (!isMapLike(record.perWikiReconciledAt)) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    const perWikiAt = record.perWikiReconciledAt as ReadonlyMap<string, unknown>;
    if (!setsEqual(new Set(perWikiAt.keys()), reconciledSet)) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    for (const wikiId of reconciledWikiIds) {
      const at = perWikiAt.get(wikiId);
      if (typeof at !== 'string' || !isIsoDateString(at)) {
        return refuseBackup('quarantined', { subject: 'restore.quarantine' });
      }
    }
  } else if (reconciledWikiIds.length > 0) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  const allReconciled =
    reconciledWikiIds.length === record.affectedWikiIds.length && record.affectedWikiIds.length > 0;
  if (allReconciled) {
    if (record.reconciledAt === undefined || !isIsoDateString(record.reconciledAt)) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
  } else if (record.reconciledAt !== undefined) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  return okOutcome(true);
}

function safePlain(value: unknown): Record<string, unknown> | null {
  try {
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

function hasExactKeys(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  const ownKeys = Object.keys(obj);
  if (ownKeys.length !== keys.length) return false;
  const allowed = new Set(keys);
  return ownKeys.every((key) => allowed.has(key));
}

function validateStoredProvenance(raw: unknown, expectedWikiId: string): boolean {
  try {
    const obj = safePlain(raw);
    if (obj === null) return false;
    if (
      !hasExactKeys(obj, [
        'wikiId',
        'wikiName',
        'watermark',
        'format',
        'formatVersion',
        'perItemRevisions',
        'counts',
        'capturedAt',
      ])
    ) {
      return false;
    }
    if (obj['wikiId'] !== expectedWikiId) return false;
    if (typeof obj['wikiName'] !== 'string' || obj['wikiName'].length === 0) return false;
    if (typeof obj['watermark'] !== 'string' || obj['watermark'].trim().length === 0) {
      return false;
    }
    if (obj['format'] !== 'provident-graph/1' || obj['formatVersion'] !== 1) return false;
    const perItem = obj['perItemRevisions'];
    if (!Array.isArray(perItem)) return false;
    for (const entry of perItem) {
      const rev = safePlain(entry);
      if (rev === null) return false;
      if (!hasExactKeys(rev, ['kind', 'itemId', 'revision'])) return false;
      if (typeof rev['kind'] !== 'string' || rev['kind'].length === 0) return false;
      if (typeof rev['itemId'] !== 'string' || rev['itemId'].length === 0) return false;
      if (typeof rev['revision'] !== 'string' || rev['revision'].length === 0) return false;
    }
    const counts = safePlain(obj['counts']);
    if (counts === null) return false;
    if (!hasExactKeys(counts, ['documents', 'facts', 'ignoredUnknown'])) return false;
    for (const key of ['documents', 'facts', 'ignoredUnknown']) {
      const value = counts[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return false;
    }
    if (!isIsoDateString(obj['capturedAt'])) return false;
    return true;
  } catch {
    return false;
  }
}

export function validateRestoreAuthorization(
  raw: unknown,
  record: RestoreRecord,
): Outcome<true> {
  try {
    const obj = safePlain(raw);
    if (obj === null) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    if (
      !hasExactKeys(obj, [
        'restoreAuthorityId',
        'restoreId',
        'affectedWikiIds',
        'authorityKind',
        'issuedAt',
        'expiresAt',
        'state',
      ])
    ) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    if (
      typeof obj['restoreAuthorityId'] !== 'string' ||
      obj['restoreAuthorityId'].length === 0 ||
      obj['restoreId'] !== record.restoreId ||
      obj['authorityKind'] !== 'system_operator' ||
      obj['state'] !== 'active' ||
      !isIsoDateString(obj['issuedAt']) ||
      !isIsoDateString(obj['expiresAt'])
    ) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    const affected = obj['affectedWikiIds'];
    if (
      !Array.isArray(affected) ||
      !affected.every((w) => typeof w === 'string') ||
      !arraysEqual(affected as string[], record.affectedWikiIds)
    ) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    return okOutcome(true);
  } catch {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
}

export function validateRestoreResultEvidence(
  raw: unknown,
  record: RestoreRecord,
): Outcome<true> {
  try {
    const obj = safePlain(raw);
    if (obj === null) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    if (
      !hasExactKeys(obj, [
        'restoreId',
        'repositoryId',
        'snapshotId',
        'wikiId',
        'affectedWikiIds',
        'scope',
        'state',
        'quarantine',
        'provenance',
        'restoredAt',
      ])
    ) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    if (
      obj['restoreId'] !== record.restoreId ||
      obj['repositoryId'] !== record.repositoryId ||
      obj['snapshotId'] !== record.snapshotId ||
      obj['wikiId'] !== record.wikiId ||
      obj['scope'] !== 'whole_store' ||
      obj['state'] !== 'quarantined' ||
      obj['restoredAt'] !== record.createdAt ||
      !isIsoDateString(obj['restoredAt'])
    ) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    const affected = obj['affectedWikiIds'];
    if (
      !Array.isArray(affected) ||
      !affected.every((w) => typeof w === 'string') ||
      !arraysEqual(affected as string[], record.affectedWikiIds)
    ) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    const quarantine = obj['quarantine'];
    const directiveCheck = validateRestoreQuarantineDirective(quarantine, record.quarantine);
    if (!directiveCheck.ok) return directiveCheck;
    if (!validateStoredProvenance(obj['provenance'], record.wikiId)) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    return okOutcome(true);
  } catch {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
}

export function validateRestoreRecordQuarantine(record: RestoreRecord): Outcome<true> {
  const state = validateRestoreRecordState(record);
  if (!state.ok) return state;
  if (!record.quarantine || typeof record.quarantine !== 'object') {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  if (!directiveMatchesRecord(record, record.quarantine)) {
    return refuseBackup('quarantined', { subject: 'restore.quarantine' });
  }
  const directive = validateRestoreQuarantineDirective(
    record.quarantine,
    expectedDirectiveForRecord(record),
  );
  if (!directive.ok) return directive;
  const authorization = validateRestoreAuthorization(record.restoreAuthorization, record);
  if (!authorization.ok) return authorization;
  return validateRestoreResultEvidence(record.restoreResult, record);
}

export function recordBackingKey(
  tenantId: string,
  wikiId: string,
  restoreId: string,
): string {
  return `${tenantId}\u0000${wikiId}\u0000${restoreId}`;
}

export class InMemoryQuarantineBacking {
  // Keyed by the durable tenant-scoped tuple (tenantId, wikiId, restoreId).
  readonly records = new Map<string, RestoreRecord>();

  count(): number {
    return this.records.size;
  }

  hasRestore(restoreId: string): boolean {
    for (const record of this.records.values()) {
      if (record.restoreId === restoreId) return true;
    }
    return false;
  }

  getByRestoreId(restoreId: string): RestoreRecord | undefined {
    for (const record of this.records.values()) {
      if (record.restoreId === restoreId) return record;
    }
    return undefined;
  }

  replaceRecord(record: RestoreRecord): void {
    this.records.set(
      recordBackingKey(record.tenantId, record.wikiId, record.restoreId),
      record,
    );
  }

  all(): readonly RestoreRecord[] {
    return [...this.records.values()];
  }
}

export type QuarantineCrashMode = 'none' | 'before_commit' | 'after_commit_before_response';

export class InMemoryDurableRestoreQuarantineStore implements DurableRestoreQuarantineStore {
  readonly #backing: InMemoryQuarantineBacking;
  #crashMode: QuarantineCrashMode = 'none';
  #failNextCommit = false;

  constructor(backing: InMemoryQuarantineBacking = new InMemoryQuarantineBacking()) {
    this.#backing = backing;
  }

  get backing(): InMemoryQuarantineBacking {
    return this.#backing;
  }

  setCrashMode(mode: QuarantineCrashMode): void {
    this.#crashMode = mode;
  }

  failNextCommit(): void {
    this.#failNextCommit = true;
  }

  #scopeTenant(record: RestoreRecord, wikiId: string): string {
    if (!(record.scopeTenants instanceof Map)) return record.tenantId;
    const value = record.scopeTenants.get(wikiId);
    return typeof value === 'string' ? value : record.tenantId;
  }

  #scopeMatches(record: RestoreRecord, tenantId: string, wikiId: string): boolean {
    return (
      record.affectedWikiIds.includes(wikiId) &&
      this.#scopeTenant(record, wikiId) === tenantId
    );
  }

  #findByScope(
    restoreId: RestoreId,
    tenantId: string,
    wikiId: string,
  ): RestoreRecord | undefined {
    for (const record of this.#backing.records.values()) {
      if (record.restoreId !== restoreId) continue;
      // Primary tuple match allows tampered scopeTenants/perWikiState to be
      // found and rejected fail-closed rather than hidden as not_found.
      if (record.tenantId === tenantId && record.wikiId === wikiId) return record;
      if (this.#scopeMatches(record, tenantId, wikiId)) return record;
    }
    return undefined;
  }

  #findByTenant(restoreId: RestoreId, tenantId: string): RestoreRecord | undefined {
    for (const record of this.#backing.records.values()) {
      if (record.restoreId !== restoreId) continue;
      if (record.tenantId === tenantId) return record;
      if (record.scopeTenants instanceof Map) {
        for (const scopedTenant of record.scopeTenants.values()) {
          if (scopedTenant === tenantId) return record;
        }
      }
    }
    return undefined;
  }

  async commitRestoreAtomically(
    record: RestoreRecord,
    options: MutationSignalOptions = {},
  ): Promise<Outcome<RestoreRecord>> {
    if (options.signal?.aborted === true) {
      return refuseBackup('upstream_unavailable');
    }
    if (
      !record ||
      typeof record !== 'object' ||
      typeof record.tenantId !== 'string' ||
      record.tenantId.length === 0 ||
      typeof record.wikiId !== 'string' ||
      record.wikiId.length === 0 ||
      record.scope !== 'whole_store' ||
      !Array.isArray(record.affectedWikiIds) ||
      record.affectedWikiIds.length === 0 ||
      new Set(record.affectedWikiIds).size !== record.affectedWikiIds.length ||
      !record.affectedWikiIds.includes(record.wikiId) ||
      !isMapLike(record.perWikiState) ||
      !(record.perWikiState as ReadonlyMap<string, unknown>) ||
      !record.affectedWikiIds.every(
        (w) => (record.perWikiState as ReadonlyMap<string, unknown>).get(w) === 'quarantined',
      ) ||
      (record.scopeTenants !== undefined &&
        (!isMapLike(record.scopeTenants) ||
          !record.affectedWikiIds.every(
            (w) =>
              typeof (record.scopeTenants as ReadonlyMap<string, unknown>).get(w) === 'string',
          )))
    ) {
      return refuseBackup('quarantined', { subject: 'restore.quarantine' });
    }
    const recordQuarantine = validateRestoreRecordQuarantine(record);
    if (!recordQuarantine.ok) return recordQuarantine;

    const key = recordBackingKey(record.tenantId, record.wikiId, record.restoreId);
    const existing = this.#backing.records.get(key);
    if (existing) {
      const existingQuarantine = validateRestoreRecordQuarantine(existing);
      if (!existingQuarantine.ok) return existingQuarantine;
      if (
        existing.snapshotId === record.snapshotId &&
        existing.repositoryId === record.repositoryId &&
        existing.wikiId === record.wikiId
      ) {
        return okOutcome(cloneRestoreRecord(existing));
      }
      return refuseBackup('snapshot_conflict', { field: 'restoreId' });
    }

    // Atomic quarantine gate for every affected wiki (including secondary
    // wikis in a multi-wiki restore), scoped by (tenantId, wikiId).
    for (const affectedWikiId of record.affectedWikiIds) {
      const affectedTenantId = this.#scopeTenant(record, affectedWikiId);
      for (const existingRecord of this.#backing.records.values()) {
        if (!this.#scopeMatches(existingRecord, affectedTenantId, affectedWikiId)) continue;
        if (existingRecord.perWikiState.get(affectedWikiId) === 'quarantined') {
          return refuseBackup('quarantined', { subject: 'restore.quarantine' });
        }
      }
    }

    if (this.#crashMode === 'before_commit') {
      return refuseBackup('upstream_unavailable');
    }
    if (this.#failNextCommit) {
      this.#failNextCommit = false;
      return refuseBackup('upstream_unavailable');
    }
    if (this.#crashMode === 'after_commit_before_response') {
      const stored = cloneRestoreRecord(record);
      this.#backing.records.set(key, stored);
      return refuseBackup('upstream_unavailable');
    }
    const stored = cloneRestoreRecord(record);
    this.#backing.records.set(key, stored);
    return okOutcome(cloneRestoreRecord(stored));
  }

  async get(
    restoreId: RestoreId,
    tenantId: string,
    wikiId: string,
  ): Promise<Outcome<RestoreRecord | null>> {
    const record = this.#findByScope(restoreId, tenantId, wikiId);
    if (!record) return okOutcome(null);
    const valid = validateRestoreRecordQuarantine(record);
    if (!valid.ok) return valid;
    return okOutcome(cloneRestoreRecord(record));
  }

  async replayCommitted(
    expectation: ReplayCommitExpectation,
  ): Promise<Outcome<RestoreRecord | null>> {
    const record = this.#findByScope(
      expectation.restoreId,
      expectation.tenantId,
      expectation.wikiId,
    );
    if (!record) return okOutcome(null);
    const valid = validateRestoreRecordQuarantine(record);
    if (!valid.ok) return valid;
    if (
      record.snapshotId !== expectation.snapshotId ||
      record.repositoryId !== expectation.repositoryId ||
      record.wikiId !== expectation.wikiId
    ) {
      return refuseBackup('snapshot_conflict', { field: 'restoreId' });
    }
    return okOutcome(cloneRestoreRecord(record));
  }

  async lookupByRestoreId(
    restoreId: RestoreId,
    tenantId: string,
  ): Promise<Outcome<RestoreRecord | null>> {
    const record = this.#findByTenant(restoreId, tenantId);
    if (!record) return okOutcome(null);
    const valid = validateRestoreRecordQuarantine(record);
    if (!valid.ok) return valid;
    return okOutcome(cloneRestoreRecord(record));
  }

  async recoverOnStartup(_now: string): Promise<Outcome<readonly RestoreRecord[]>> {
    const records = this.#backing.all();
    for (const record of records) {
      const valid = validateRestoreRecordQuarantine(record);
      if (!valid.ok) return valid;
    }
    return okOutcome(records.map((record) => cloneRestoreRecord(record)));
  }

  async markReconciled(
    restoreId: RestoreId,
    tenantId: string,
    wikiId: string,
    reconciledAt: string,
    options: MutationSignalOptions = {},
  ): Promise<Outcome<RestoreRecord>> {
    if (options.signal?.aborted === true) {
      return refuseBackup('upstream_unavailable');
    }
    const existing = this.#findByScope(restoreId, tenantId, wikiId);
    if (!existing) {
      return refuseBackup('snapshot_not_found', { field: 'restoreId' });
    }
    const valid = validateRestoreRecordQuarantine(existing);
    if (!valid.ok) return valid;
    if (existing.perWikiState.get(wikiId) === 'reconciled') {
      // Idempotent replay: preserve the original reconciliation timestamp and
      // do not reset or duplicate progress.
      return okOutcome(cloneRestoreRecord(existing));
    }
    const perWikiState = new Map(existing.perWikiState);
    perWikiState.set(wikiId, 'reconciled');
    const perWikiReconciledAt = new Map(existing.perWikiReconciledAt ?? []);
    perWikiReconciledAt.set(wikiId, reconciledAt);
    let allReconciled = true;
    for (const wiki of existing.affectedWikiIds) {
      if (perWikiState.get(wiki) !== 'reconciled') {
        allReconciled = false;
        break;
      }
    }
    const updated: RestoreRecord = {
      ...existing,
      perWikiState,
      perWikiReconciledAt,
      ...(allReconciled
        ? { reconciledAt: existing.reconciledAt ?? reconciledAt }
        : {}),
    };
    const key = recordBackingKey(existing.tenantId, existing.wikiId, existing.restoreId);
    this.#backing.records.set(key, cloneRestoreRecord(updated));
    return okOutcome(cloneRestoreRecord(updated));
  }

  async listForWiki(
    wikiId: string,
    tenantId: string,
  ): Promise<Outcome<readonly RestoreRecord[]>> {
    const out: RestoreRecord[] = [];
    for (const record of this.#backing.records.values()) {
      const primaryMatch = record.tenantId === tenantId && record.wikiId === wikiId;
      if (!primaryMatch && !this.#scopeMatches(record, tenantId, wikiId)) continue;
      const valid = validateRestoreRecordQuarantine(record);
      if (!valid.ok) return valid;
      out.push(cloneRestoreRecord(record));
    }
    out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    return okOutcome(out);
  }

  async findRecord(
    restoreId: RestoreId,
    wikiId: string,
    tenantId: string,
  ): Promise<Outcome<RestoreRecord | null>> {
    const record = this.#findByScope(restoreId, tenantId, wikiId);
    if (!record) return okOutcome(null);
    const valid = validateRestoreRecordQuarantine(record);
    if (!valid.ok) return valid;
    return okOutcome(cloneRestoreRecord(record));
  }
}
