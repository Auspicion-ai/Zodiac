import { getLimitNumber } from '../../shared/canonical.ts';
import {
  hasOnlyKeys,
  isIsoDateString,
  isPlainObject,
  isSafeLogicalId,
  type PlainObject,
} from '../../shared/validation.ts';
import type {
  OperationContext,
  ResolvedAuthority,
  SyncPosture,
} from '../ports/gnosis-export-port.ts';
import { raiseRefusal } from '../errors/refusal-mapping.ts';
import type { SettingsValidator, ValidatedSettingInput } from '../settings/settings-record.ts';

const AUTH_METHODS = ['device_token', 'local_password', 'oidc'] as const;
const ROLES = ['owner', 'editor', 'viewer'] as const;
const ENCRYPTION_LEVELS = ['client_no_escrow', 'client_escrow_wrapped', 'public'] as const;
const SURFACES = ['http', 'mcp', 'internal'] as const;

const AUTHORITY_KEYS = [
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
] as const;

const AUTHORITY_REQUIRED = [
  'authorityRef',
  'principalId',
  'tenantId',
  'wikiId',
  'role',
  'encryptionLevel',
  'authMethod',
  'issuedAt',
  'expiresAt',
] as const;

function fail(field: string): never {
  raiseRefusal('validation_error', { field });
}

function safeExtraKeyLabel(key: string): string {
  return /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key) ? key : 'input';
}

function assertAllowedKeys(obj: PlainObject, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) fail(safeExtraKeyLabel(key));
  }
}

function assertRequiredKeys(obj: PlainObject, required: readonly string[]): void {
  for (const key of required) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) fail(key);
  }
}

export function validateOperationContext(raw: unknown): OperationContext {
  if (!isPlainObject(raw)) fail('ctx');
  if (!hasOnlyKeys(raw, ['requestId', 'correlationId', 'surface'])) fail('ctx');
  if (
    !Object.hasOwn(raw, 'requestId') ||
    !Object.hasOwn(raw, 'correlationId') ||
    !Object.hasOwn(raw, 'surface')
  ) {
    fail('ctx');
  }
  const maxId = getLimitNumber('correlation_id_bytes_max');
  const requestId = raw['requestId'];
  const correlationId = raw['correlationId'];
  const surface = raw['surface'];
  if (
    typeof requestId !== 'string' ||
    requestId.trim().length === 0 ||
    Buffer.byteLength(requestId, 'utf8') > maxId ||
    /[\0\r\n]/.test(requestId)
  ) {
    fail('ctx');
  }
  if (
    typeof correlationId !== 'string' ||
    correlationId.trim().length === 0 ||
    Buffer.byteLength(correlationId, 'utf8') > maxId ||
    /[\0\r\n]/.test(correlationId)
  ) {
    fail('ctx');
  }
  if (typeof surface !== 'string' || !(SURFACES as readonly string[]).includes(surface)) {
    fail('ctx');
  }
  return {
    requestId,
    correlationId,
    surface: surface as OperationContext['surface'],
  };
}

export function validateResolvedAuthority(raw: unknown): ResolvedAuthority {
  if (!isPlainObject(raw)) fail('authority');
  if (!hasOnlyKeys(raw, AUTHORITY_KEYS)) fail('authority');
  if (!AUTHORITY_REQUIRED.every((key) => Object.hasOwn(raw, key) && raw[key] !== undefined)) {
    fail('authority');
  }
  const authorityRef = raw['authorityRef'];
  const principalId = raw['principalId'];
  const tenantId = raw['tenantId'];
  const wikiId = raw['wikiId'];
  const role = raw['role'];
  const encryptionLevel = raw['encryptionLevel'];
  const authMethod = raw['authMethod'];
  const issuedAt = raw['issuedAt'];
  const expiresAt = raw['expiresAt'];
  const capabilityGrantId = raw['capabilityGrantId'];

  if (
    !isSafeLogicalId(authorityRef, 256) ||
    !isSafeLogicalId(principalId, 256) ||
    !isSafeLogicalId(tenantId, 256) ||
    !isSafeLogicalId(wikiId, 256)
  ) {
    fail('authority');
  }
  if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
    fail('authority');
  }
  if (
    typeof encryptionLevel !== 'string' ||
    !(ENCRYPTION_LEVELS as readonly string[]).includes(encryptionLevel)
  ) {
    fail('authority');
  }
  if (
    typeof authMethod !== 'string' ||
    !(AUTH_METHODS as readonly string[]).includes(authMethod)
  ) {
    fail('authority');
  }
  if (!isIsoDateString(issuedAt) || !isIsoDateString(expiresAt)) fail('authority');
  if (
    capabilityGrantId !== undefined &&
    !isSafeLogicalId(capabilityGrantId, 256)
  ) {
    fail('authority');
  }

  return {
    authorityRef,
    principalId,
    tenantId,
    wikiId,
    role: role as ResolvedAuthority['role'],
    encryptionLevel: encryptionLevel as ResolvedAuthority['encryptionLevel'],
    authMethod: authMethod as ResolvedAuthority['authMethod'],
    ...(capabilityGrantId !== undefined ? { capabilityGrantId } : {}),
    issuedAt,
    expiresAt,
  };
}

export function validateWikiId(value: unknown): string {
  if (!isSafeLogicalId(value, 256)) fail('wikiId');
  return value;
}

export interface ValidatedExportPullInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly limit: number;
  readonly posture: SyncPosture;
}

export function validateExportPullInput(raw: unknown): ValidatedExportPullInput {
  if (!isPlainObject(raw)) fail('input');
  assertAllowedKeys(raw, ['ctx', 'authority', 'wikiId', 'limit', 'posture']);
  assertRequiredKeys(raw, ['ctx', 'authority', 'wikiId']);
  const ctx = validateOperationContext(raw['ctx']);
  const authority = validateResolvedAuthority(raw['authority']);
  const wikiId = validateWikiId(raw['wikiId']);

  const minLimit = getLimitNumber('gnosis_export_page_limit_min');
  const maxLimit = getLimitNumber('gnosis_export_page_limit_max');
  const rawLimit = raw['limit'];
  let limit: number;
  if (rawLimit === undefined) {
    limit = maxLimit;
  } else {
    if (
      typeof rawLimit !== 'number' ||
      !Number.isInteger(rawLimit) ||
      rawLimit < minLimit ||
      rawLimit > maxLimit
    ) {
      fail('limit');
    }
    limit = rawLimit;
  }

  const rawPosture = raw['posture'];
  let posture: SyncPosture;
  if (rawPosture === undefined) {
    posture = 'direct';
  } else {
    if (rawPosture !== 'direct' && rawPosture !== 'additive') fail('posture');
    posture = rawPosture;
  }

  return { ctx, authority, wikiId, limit, posture };
}

export interface ValidatedPullChangeBatchInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly sincePresent: boolean;
  readonly sinceRaw: unknown;
}

export function validatePullChangeBatchInput(raw: unknown): ValidatedPullChangeBatchInput {
  if (!isPlainObject(raw)) fail('input');
  assertAllowedKeys(raw, ['ctx', 'authority', 'wikiId', 'since']);
  assertRequiredKeys(raw, ['ctx', 'authority', 'wikiId']);
  const ctx = validateOperationContext(raw['ctx']);
  const authority = validateResolvedAuthority(raw['authority']);
  const wikiId = validateWikiId(raw['wikiId']);
  const sincePresent = Object.hasOwn(raw, 'since') && raw['since'] !== undefined;
  return {
    ctx,
    authority,
    wikiId,
    sincePresent,
    sinceRaw: sincePresent ? raw['since'] : undefined,
  };
}

export interface ValidatedReadWikiSettingsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export function validateReadWikiSettingsInput(raw: unknown): ValidatedReadWikiSettingsInput {
  if (!isPlainObject(raw)) fail('input');
  assertAllowedKeys(raw, ['ctx', 'authority', 'wikiId']);
  assertRequiredKeys(raw, ['ctx', 'authority', 'wikiId']);
  return {
    ctx: validateOperationContext(raw['ctx']),
    authority: validateResolvedAuthority(raw['authority']),
    wikiId: validateWikiId(raw['wikiId']),
  };
}

export interface ValidatedReplaceSettingInput extends ValidatedReadWikiSettingsInput, ValidatedSettingInput {}

export function validateReplaceSettingInput(
  raw: unknown,
  validator: SettingsValidator,
): ValidatedReplaceSettingInput {
  if (!isPlainObject(raw)) fail('input');
  assertAllowedKeys(raw, [
    'ctx',
    'authority',
    'wikiId',
    'settingKey',
    'schemaId',
    'version',
    'value',
  ]);
  assertRequiredKeys(raw, ['ctx', 'authority', 'wikiId', 'settingKey', 'schemaId', 'version']);
  const ctx = validateOperationContext(raw['ctx']);
  const authority = validateResolvedAuthority(raw['authority']);
  const wikiId = validateWikiId(raw['wikiId']);
  const settingKey = validator.validateSettingKey(raw['settingKey']);
  const schemaId = validator.validateSchemaId(raw['schemaId']);
  const version = validator.validateVersion(raw['version']);
  const validatedValue = validator.validateValue(raw['value']);
  return {
    ctx,
    authority,
    wikiId,
    settingKey,
    schemaId,
    version,
    value: validatedValue.value,
    valueBytes: validatedValue.bytes,
  };
}

export interface ValidatedRetireSettingInput extends ValidatedReadWikiSettingsInput {
  readonly settingKey: string;
  readonly schemaId: string;
}

export function validateRetireSettingInput(
  raw: unknown,
  validator: SettingsValidator,
): ValidatedRetireSettingInput {
  if (!isPlainObject(raw)) fail('input');
  assertAllowedKeys(raw, ['ctx', 'authority', 'wikiId', 'settingKey', 'schemaId']);
  assertRequiredKeys(raw, ['ctx', 'authority', 'wikiId', 'settingKey', 'schemaId']);
  const ctx = validateOperationContext(raw['ctx']);
  const authority = validateResolvedAuthority(raw['authority']);
  const wikiId = validateWikiId(raw['wikiId']);
  const settingKey = validator.validateSettingKey(raw['settingKey']);
  const schemaId = validator.validateSchemaId(raw['schemaId']);
  return { ctx, authority, wikiId, settingKey, schemaId };
}
