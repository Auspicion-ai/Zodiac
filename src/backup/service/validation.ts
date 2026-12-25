import { isIsoDateString, isPlainObject } from '../../shared/validation.ts';
import type {
  BackupPosture,
  BackupRefusalName,
  EncryptionLevel,
  ExpectedProvenance,
  OperationContext,
  PruneMode,
  RepositoryId,
  ResolvedAuthority,
  RestoreId,
  SecondFactorProof,
  SnapshotCursor,
  SnapshotId,
  Watermark,
} from '../ports/backup-repository-port.ts';
import type { BackupBounds } from '../bounds/limits-adapter.ts';

export interface ValidationErrorInfo {
  readonly refusal: BackupRefusalName;
  readonly field?: string;
  readonly subject?: string;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}

export type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ValidationErrorInfo };

type Plain = Record<string, unknown>;

function good<T>(value: T): Checked<T> {
  return { ok: true, value };
}

function bad(field: string, detail?: Readonly<Record<string, string | number | boolean>>): Checked<never> {
  return {
    ok: false,
    error: {
      refusal: 'validation_error',
      field,
      ...(detail !== undefined ? { detail } : {}),
    },
  };
}

function tooLarge(field: string): Checked<never> {
  return {
    ok: false,
    error: {
      refusal: 'payload_too_large',
      field,
      detail: { origin: 'local' },
    },
  };
}

function wikiMissing(): Checked<never> {
  return {
    ok: false,
    error: {
      refusal: 'wiki_not_found',
      field: 'wikiId',
    },
  };
}

function safePlain(value: unknown): Plain | null {
  try {
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

function bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/;

function checkStringValue(
  value: unknown,
  field: string,
  bounds: BackupBounds,
  options: { readonly maxBytes?: number; readonly requireNonEmpty?: boolean } = {},
): Checked<string> {
  if (typeof value !== 'string') return bad(field);
  const maxBytes = options.maxBytes ?? bounds.localFieldBytesMax;
  if (bytes(value) > maxBytes) return tooLarge(field);
  if (options.requireNonEmpty !== false && value.trim().length === 0) return bad(field);
  if (/[\0\r\n]/.test(value)) return bad(field);
  return good(value);
}

function checkLogicalId(
  value: unknown,
  field: string,
  bounds: BackupBounds,
  options: { readonly optional?: boolean } = {},
): Checked<string | undefined> {
  if (value === undefined) {
    return options.optional ? good(undefined) : bad(field);
  }
  const stringCheck = checkStringValue(value, field, bounds);
  if (!stringCheck.ok) return stringCheck;
  if (!SAFE_ID.test(stringCheck.value)) return bad(field);
  return good(stringCheck.value);
}

export function validateOperationContext(raw: unknown, bounds: BackupBounds): Checked<OperationContext> {
  const obj = safePlain(raw);
  if (obj === null) return bad('ctx');
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return bad('ctx');
  }
  for (const key of keys) {
    if (key !== 'requestId' && key !== 'correlationId' && key !== 'surface') {
      // Never echo attacker-controlled unknown key names into field/logs.
      return bad('ctx');
    }
  }
  for (const required of ['requestId', 'correlationId', 'surface']) {
    if (!Object.hasOwn(obj, required)) return bad(required);
  }
  const requestId = checkStringValue(obj['requestId'], 'requestId', bounds, {
    maxBytes: bounds.correlationIdBytesMax,
  });
  if (!requestId.ok) return requestId;
  const correlationId = checkStringValue(obj['correlationId'], 'correlationId', bounds, {
    maxBytes: bounds.correlationIdBytesMax,
  });
  if (!correlationId.ok) return correlationId;
  const surface = obj['surface'];
  if (surface !== 'http' && surface !== 'mcp' && surface !== 'internal') {
    return bad('surface');
  }
  return good({
    requestId: requestId.value,
    correlationId: correlationId.value,
    surface,
  });
}

export function validateAuthority(raw: unknown, bounds: BackupBounds): Checked<ResolvedAuthority> {
  const obj = safePlain(raw);
  if (obj === null) return bad('authority');
  const allowed = new Set([
    'authorityRef',
    'principalId',
    'tenantId',
    'wikiId',
    'role',
    'encryptionLevel',
    'authMethod',
    'capabilityGrantId',
    'issuedAt',
    'expiresAt',
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return bad('authority');
  }
  const required = [
    'authorityRef',
    'principalId',
    'tenantId',
    'wikiId',
    'role',
    'encryptionLevel',
    'authMethod',
    'issuedAt',
    'expiresAt',
  ];
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) return bad('authority');
  }
  for (const key of required) {
    const value = obj[key];
    if (typeof value !== 'string') return bad('authority');
    if (bytes(value) > bounds.localFieldBytesMax) {
      return tooLarge('authority');
    }
  }
  if (obj['capabilityGrantId'] !== undefined) {
    if (typeof obj['capabilityGrantId'] !== 'string' || obj['capabilityGrantId'].length === 0) {
      return bad('authority');
    }
    if (bytes(obj['capabilityGrantId']) > bounds.localFieldBytesMax) return tooLarge('authority');
  }
  const role = obj['role'];
  if (role !== 'owner' && role !== 'editor' && role !== 'viewer') return bad('authority');
  const level = obj['encryptionLevel'];
  if (level !== 'client_no_escrow' && level !== 'client_escrow_wrapped' && level !== 'public') {
    return bad('authority');
  }
  const authMethod = obj['authMethod'];
  if (authMethod !== 'device_token' && authMethod !== 'local_password' && authMethod !== 'oidc') {
    return bad('authority');
  }
  if (!isIsoDateString(obj['issuedAt']) || !isIsoDateString(obj['expiresAt'])) {
    return bad('authority');
  }
  return good({
    authorityRef: obj['authorityRef'] as string,
    principalId: obj['principalId'] as string,
    tenantId: obj['tenantId'] as string,
    wikiId: obj['wikiId'] as string,
    role,
    encryptionLevel: level as EncryptionLevel,
    authMethod,
    ...(obj['capabilityGrantId'] !== undefined
      ? { capabilityGrantId: obj['capabilityGrantId'] as string }
      : {}),
    issuedAt: obj['issuedAt'] as string,
    expiresAt: obj['expiresAt'] as string,
  });
}

function validateSecondFactor(raw: unknown, bounds: BackupBounds): Checked<SecondFactorProof | undefined> {
  if (raw === undefined) return good(undefined);
  const obj = safePlain(raw);
  if (obj === null) return bad('secondFactor');
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (key !== 'method' && key !== 'proof') return bad('secondFactor');
  }
  if (!Object.hasOwn(obj, 'method') || !Object.hasOwn(obj, 'proof')) {
    return bad('secondFactor');
  }
  const method = obj['method'];
  if (method !== 'totp' && method !== 'webauthn' && method !== 'recovery_code') {
    return bad('secondFactor');
  }
  const proof = typeof obj['proof'] === 'string' ? obj['proof'] : undefined;
  if (proof === undefined) return bad('secondFactor');
  if (bytes(proof) > bounds.localFieldBytesMax) return tooLarge('secondFactor');
  if (proof.length === 0) return bad('secondFactor');
  return good({ method, proof });
}

function validateSignal(raw: unknown): Checked<AbortSignal | undefined> {
  if (raw === undefined) return good(undefined);
  if (raw === null || typeof raw !== 'object') return bad('signal');
  let aborted: unknown;
  let hasListener: unknown;
  try {
    aborted = (raw as { aborted?: unknown }).aborted;
    hasListener = (raw as { addEventListener?: unknown }).addEventListener;
  } catch {
    return bad('signal');
  }
  if (typeof aborted !== 'boolean' || typeof hasListener !== 'function') {
    return bad('signal');
  }
  return good(raw as AbortSignal);
}

interface BaseEnvelope {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly raw: Plain;
}

function validateEnvelope(
  input: unknown,
  required: readonly string[],
  allowed: readonly string[],
  bounds: BackupBounds,
): Checked<BaseEnvelope> {
  const obj = safePlain(input);
  if (obj === null) return bad('input');
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return bad('input');
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) return bad(key);
  }
  const allowedSet = new Set(allowed);
  for (const key of keys) {
    if (!allowedSet.has(key)) {
      // Fixed canonical field for unknown keys; attacker key names (paths,
      // newlines, sentinels) are never echoed in outcome/log fields.
      return bad('input');
    }
  }
  const ctx = validateOperationContext(obj['ctx'], bounds);
  if (!ctx.ok) return ctx;
  const authority = validateAuthority(obj['authority'], bounds);
  if (!authority.ok) return authority;
  const wikiId = checkLogicalId(obj['wikiId'], 'wikiId', bounds);
  if (!wikiId.ok) return wikiId;
  if (wikiId.value === undefined) return bad('wikiId');
  if (wikiId.value !== authority.value.wikiId) return wikiMissing();
  return good({
    ctx: ctx.value,
    authority: authority.value,
    wikiId: wikiId.value,
    raw: obj,
  });
}

function validateExpectedProvenance(
  raw: unknown,
  bounds: BackupBounds,
): Checked<ExpectedProvenance | undefined> {
  if (raw === undefined) return good(undefined);
  const obj = safePlain(raw);
  if (obj === null) return bad('expectedProvenance');
  const allowed = new Set(['wikiId', 'watermark', 'format', 'formatVersion']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return bad('expectedProvenance');
  }
  let wikiId: string | undefined;
  let watermark: Watermark | undefined;
  let format: 'provident-graph/1' | undefined;
  let formatVersion: 1 | undefined;
  if (obj['wikiId'] !== undefined) {
    if (typeof obj['wikiId'] !== 'string') return bad('expectedProvenance');
    if (bytes(obj['wikiId']) > bounds.localFieldBytesMax) return tooLarge('expectedProvenance');
    if (obj['wikiId'].length === 0) return bad('expectedProvenance');
    wikiId = obj['wikiId'];
  }
  if (obj['watermark'] !== undefined) {
    if (typeof obj['watermark'] !== 'string') return bad('expectedProvenance');
    if (bytes(obj['watermark']) > bounds.localFieldBytesMax) return tooLarge('expectedProvenance');
    if (obj['watermark'].trim().length === 0) return bad('expectedProvenance');
    watermark = obj['watermark'] as Watermark;
  }
  if (obj['format'] !== undefined) {
    if (obj['format'] !== 'provident-graph/1') return bad('expectedProvenance');
    format = 'provident-graph/1';
  }
  if (obj['formatVersion'] !== undefined) {
    if (obj['formatVersion'] !== 1) return bad('expectedProvenance');
    formatVersion = 1;
  }
  return good({
    ...(wikiId !== undefined ? { wikiId } : {}),
    ...(watermark !== undefined ? { watermark } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(formatVersion !== undefined ? { formatVersion } : {}),
  });
}

function checkOptionalRepositoryId(
  obj: Plain,
  bounds: BackupBounds,
): Checked<RepositoryId | undefined> {
  const value = obj['repositoryId'];
  if (value === undefined) return good(undefined);
  const checked = checkLogicalId(value, 'repositoryId', bounds);
  if (!checked.ok) return checked;
  return good(checked.value as RepositoryId);
}

export interface ValidatedWriteInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly posture: BackupPosture;
  readonly expectedPreviousSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof;
  readonly signal?: AbortSignal;
}

export function validateWriteInput(input: unknown, bounds: BackupBounds): Checked<ValidatedWriteInput> {
  const base = validateEnvelope(
    input,
    ['ctx', 'authority', 'wikiId'],
    [
      'ctx',
      'authority',
      'wikiId',
      'repositoryId',
      'posture',
      'expectedPreviousSnapshotId',
      'secondFactor',
      'signal',
    ],
    bounds,
  );
  if (!base.ok) return base;
  const { raw } = base.value;
  const repositoryId = checkOptionalRepositoryId(raw, bounds);
  if (!repositoryId.ok) return repositoryId;
  let posture: BackupPosture = 'direct';
  if (raw['posture'] !== undefined) {
    if (raw['posture'] !== 'direct' && raw['posture'] !== 'additive') {
      return bad('posture');
    }
    posture = raw['posture'];
  }
  let expectedPreviousSnapshotId: SnapshotId | null | undefined;
  if (raw['expectedPreviousSnapshotId'] !== undefined) {
    if (raw['expectedPreviousSnapshotId'] === null) {
      expectedPreviousSnapshotId = null;
    } else {
      const checked = checkLogicalId(
        raw['expectedPreviousSnapshotId'],
        'expectedPreviousSnapshotId',
        bounds,
      );
      if (!checked.ok) return checked;
      expectedPreviousSnapshotId = checked.value as SnapshotId;
    }
  }
  const secondFactor = validateSecondFactor(raw['secondFactor'], bounds);
  if (!secondFactor.ok) return secondFactor;
  const signal = validateSignal(raw['signal']);
  if (!signal.ok) return signal;
  return good({
    ctx: base.value.ctx,
    authority: base.value.authority,
    wikiId: base.value.wikiId,
    ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value } : {}),
    posture,
    ...(expectedPreviousSnapshotId !== undefined ? { expectedPreviousSnapshotId } : {}),
    ...(secondFactor.value !== undefined ? { secondFactor: secondFactor.value } : {}),
    ...(signal.value !== undefined ? { signal: signal.value } : {}),
  });
}

export interface ValidatedVerifyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly snapshotId: SnapshotId;
  readonly repositoryId?: RepositoryId;
  readonly expectedProvenance?: ExpectedProvenance;
  readonly secondFactor?: SecondFactorProof;
  readonly signal?: AbortSignal;
}

export function validateVerifyInput(input: unknown, bounds: BackupBounds): Checked<ValidatedVerifyInput> {
  const base = validateEnvelope(
    input,
    ['ctx', 'authority', 'wikiId', 'snapshotId'],
    [
      'ctx',
      'authority',
      'wikiId',
      'snapshotId',
      'repositoryId',
      'expectedProvenance',
      'secondFactor',
      'signal',
    ],
    bounds,
  );
  if (!base.ok) return base;
  const { raw } = base.value;
  const snapshotId = checkLogicalId(raw['snapshotId'], 'snapshotId', bounds);
  if (!snapshotId.ok) return snapshotId;
  if (snapshotId.value === undefined) return bad('snapshotId');
  const repositoryId = checkOptionalRepositoryId(raw, bounds);
  if (!repositoryId.ok) return repositoryId;
  const expectedProvenance = validateExpectedProvenance(raw['expectedProvenance'], bounds);
  if (!expectedProvenance.ok) return expectedProvenance;
  const secondFactor = validateSecondFactor(raw['secondFactor'], bounds);
  if (!secondFactor.ok) return secondFactor;
  const signal = validateSignal(raw['signal']);
  if (!signal.ok) return signal;
  return good({
    ctx: base.value.ctx,
    authority: base.value.authority,
    wikiId: base.value.wikiId,
    snapshotId: snapshotId.value as SnapshotId,
    ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value } : {}),
    ...(expectedProvenance.value !== undefined
      ? { expectedProvenance: expectedProvenance.value }
      : {}),
    ...(secondFactor.value !== undefined ? { secondFactor: secondFactor.value } : {}),
    ...(signal.value !== undefined ? { signal: signal.value } : {}),
  });
}

export interface ValidatedListInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly cursor?: SnapshotCursor;
  readonly limit: number;
  readonly signal?: AbortSignal;
}

export function validateListInput(input: unknown, bounds: BackupBounds): Checked<ValidatedListInput> {
  const base = validateEnvelope(
    input,
    ['ctx', 'authority', 'wikiId'],
    ['ctx', 'authority', 'wikiId', 'repositoryId', 'cursor', 'limit', 'signal'],
    bounds,
  );
  if (!base.ok) return base;
  const { raw } = base.value;
  const repositoryId = checkOptionalRepositoryId(raw, bounds);
  if (!repositoryId.ok) return repositoryId;
  let cursor: SnapshotCursor | undefined;
  if (raw['cursor'] !== undefined) {
    if (typeof raw['cursor'] !== 'string') return bad('cursor');
    if (bytes(raw['cursor']) > bounds.localFieldBytesMax) return tooLarge('cursor');
    cursor = raw['cursor'] as SnapshotCursor;
  }
  let limit = bounds.pageSizeDefault;
  if (raw['limit'] !== undefined) {
    const value = raw['limit'];
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > bounds.pageSizeMax
    ) {
      return bad('limit');
    }
    limit = value;
  }
  const signal = validateSignal(raw['signal']);
  if (!signal.ok) return signal;
  return good({
    ctx: base.value.ctx,
    authority: base.value.authority,
    wikiId: base.value.wikiId,
    ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    limit,
    ...(signal.value !== undefined ? { signal: signal.value } : {}),
  });
}

export interface ValidatedPruneInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly mode: PruneMode;
  readonly snapshotIds?: readonly SnapshotId[];
  readonly expectedLatestSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof;
  readonly signal?: AbortSignal;
}

export function validatePruneInput(input: unknown, bounds: BackupBounds): Checked<ValidatedPruneInput> {
  const base = validateEnvelope(
    input,
    ['ctx', 'authority', 'wikiId', 'mode'],
    [
      'ctx',
      'authority',
      'wikiId',
      'repositoryId',
      'mode',
      'snapshotIds',
      'expectedLatestSnapshotId',
      'secondFactor',
      'signal',
    ],
    bounds,
  );
  if (!base.ok) return base;
  const { raw } = base.value;
  const repositoryId = checkOptionalRepositoryId(raw, bounds);
  if (!repositoryId.ok) return repositoryId;
  const modeRaw = raw['mode'];
  if (modeRaw !== 'explicit_snapshots' && modeRaw !== 'deleted_wiki_generations') {
    return bad('mode');
  }
  const mode: PruneMode = modeRaw;
  let snapshotIds: SnapshotId[] | undefined;
  if (mode === 'explicit_snapshots') {
    const value = raw['snapshotIds'];
    if (!Array.isArray(value) || value.length === 0) return bad('snapshotIds');
    const seen = new Set<string>();
    const out: SnapshotId[] = [];
    for (const entry of value) {
      if (typeof entry !== 'string') return bad('snapshotIds');
      if (bytes(entry) > bounds.localFieldBytesMax) return tooLarge('snapshotIds');
      if (!SAFE_ID.test(entry)) return bad('snapshotIds');
      if (seen.has(entry)) return bad('snapshotIds');
      seen.add(entry);
      out.push(entry as SnapshotId);
    }
    snapshotIds = out;
  } else if (raw['snapshotIds'] !== undefined) {
    return bad('snapshotIds');
  }
  let expectedLatestSnapshotId: SnapshotId | null | undefined;
  if (raw['expectedLatestSnapshotId'] !== undefined) {
    if (raw['expectedLatestSnapshotId'] === null) {
      expectedLatestSnapshotId = null;
    } else {
      const checked = checkLogicalId(
        raw['expectedLatestSnapshotId'],
        'expectedLatestSnapshotId',
        bounds,
      );
      if (!checked.ok) return checked;
      expectedLatestSnapshotId = checked.value as SnapshotId;
    }
  }
  const secondFactor = validateSecondFactor(raw['secondFactor'], bounds);
  if (!secondFactor.ok) return secondFactor;
  const signal = validateSignal(raw['signal']);
  if (!signal.ok) return signal;
  return good({
    ctx: base.value.ctx,
    authority: base.value.authority,
    wikiId: base.value.wikiId,
    ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value } : {}),
    mode,
    ...(snapshotIds !== undefined ? { snapshotIds } : {}),
    ...(expectedLatestSnapshotId !== undefined ? { expectedLatestSnapshotId } : {}),
    ...(secondFactor.value !== undefined ? { secondFactor: secondFactor.value } : {}),
    ...(signal.value !== undefined ? { signal: signal.value } : {}),
  });
}

export interface ValidatedRestoreInput {
  readonly ctx: OperationContext;
  readonly restoreId: RestoreId;
  readonly operatorSessionRef: string;
  readonly authority: ResolvedAuthority;
  readonly keyAuthorities?: readonly ResolvedAuthority[];
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly snapshotId: SnapshotId;
  readonly scope: 'whole_store';
  readonly secondFactor?: SecondFactorProof;
  readonly signal?: AbortSignal;
}

export function validateRestoreInput(input: unknown, bounds: BackupBounds): Checked<ValidatedRestoreInput> {
  const base = validateEnvelope(
    input,
    ['ctx', 'restoreId', 'operatorSessionRef', 'authority', 'wikiId', 'snapshotId', 'scope'],
    [
      'ctx',
      'restoreId',
      'operatorSessionRef',
      'authority',
      'keyAuthorities',
      'wikiId',
      'repositoryId',
      'snapshotId',
      'scope',
      'secondFactor',
      'signal',
    ],
    bounds,
  );
  if (!base.ok) return base;
  const { raw } = base.value;
  const restoreId = checkLogicalId(raw['restoreId'], 'restoreId', bounds);
  if (!restoreId.ok) return restoreId;
  if (restoreId.value === undefined) return bad('restoreId');
  const sessionRef = checkStringValue(raw['operatorSessionRef'], 'operatorSessionRef', bounds);
  if (!sessionRef.ok) return sessionRef;
  let keyAuthorities: ResolvedAuthority[] | undefined;
  if (raw['keyAuthorities'] !== undefined) {
    const value = raw['keyAuthorities'];
    if (!Array.isArray(value)) return bad('keyAuthorities');
    const out: ResolvedAuthority[] = [];
    for (const entry of value) {
      const checked = validateAuthority(entry, bounds);
      if (!checked.ok) {
        if (checked.error.refusal === 'payload_too_large') {
          return tooLarge('keyAuthorities');
        }
        return bad('keyAuthorities');
      }
      out.push(checked.value);
    }
    keyAuthorities = out;
  }
  const repositoryId = checkOptionalRepositoryId(raw, bounds);
  if (!repositoryId.ok) return repositoryId;
  const snapshotId = checkLogicalId(raw['snapshotId'], 'snapshotId', bounds);
  if (!snapshotId.ok) return snapshotId;
  if (snapshotId.value === undefined) return bad('snapshotId');
  if (raw['scope'] !== 'whole_store') return bad('scope');
  const secondFactor = validateSecondFactor(raw['secondFactor'], bounds);
  if (!secondFactor.ok) return secondFactor;
  const signal = validateSignal(raw['signal']);
  if (!signal.ok) return signal;
  return good({
    ctx: base.value.ctx,
    restoreId: restoreId.value as RestoreId,
    operatorSessionRef: sessionRef.value,
    authority: base.value.authority,
    ...(keyAuthorities !== undefined ? { keyAuthorities } : {}),
    wikiId: base.value.wikiId,
    ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value } : {}),
    snapshotId: snapshotId.value as SnapshotId,
    scope: 'whole_store',
    ...(secondFactor.value !== undefined ? { secondFactor: secondFactor.value } : {}),
    ...(signal.value !== undefined ? { signal: signal.value } : {}),
  });
}

export interface ValidatedRestoreIdInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly restoreId: RestoreId;
  readonly signal?: AbortSignal;
}

export function validateRestoreIdInput(
  input: unknown,
  bounds: BackupBounds,
): Checked<ValidatedRestoreIdInput> {
  const base = validateEnvelope(
    input,
    ['ctx', 'authority', 'wikiId', 'restoreId'],
    ['ctx', 'authority', 'wikiId', 'restoreId', 'signal'],
    bounds,
  );
  if (!base.ok) return base;
  const restoreId = checkLogicalId(base.value.raw['restoreId'], 'restoreId', bounds);
  if (!restoreId.ok) return restoreId;
  if (restoreId.value === undefined) return bad('restoreId');
  const signal = validateSignal(base.value.raw['signal']);
  if (!signal.ok) return signal;
  return good({
    ctx: base.value.ctx,
    authority: base.value.authority,
    wikiId: base.value.wikiId,
    restoreId: restoreId.value as RestoreId,
    ...(signal.value !== undefined ? { signal: signal.value } : {}),
  });
}
