import {
  isIsoDateString,
  isPlainObject,
  isSafeLogicalId,
  isUniqueStringArray,
  type PlainObject,
} from '../../shared/validation.ts';
import type {
  EncryptionLevel,
  Outcome,
  PublicationRefusalName,
  RestoreAuthorization,
  ResolvedAuthority,
  WikiAction,
} from '../ports/publication-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import { isSafeFieldToken, isSafeSubjectToken, refuseOutcome, sanitizeFieldToken } from '../errors/refusal-mapping.ts';

export interface EnvelopeSpec {
  readonly allowed: readonly string[];
  readonly required: readonly string[];
}

export interface ValidationFailure {
  readonly refusal: PublicationRefusalName;
  readonly field?: string;
  readonly subject?: string;
}

export type EnvelopeResult =
  | { readonly ok: true; readonly obj: PlainObject }
  | { readonly ok: false; readonly failure: ValidationFailure };

export type ValueResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: ValidationFailure };

const CONTEXT_KEYS = new Set(['requestId', 'correlationId', 'surface']);
const SURFACES = new Set(['http', 'mcp', 'internal']);
const ROLES = new Set(['owner', 'editor', 'viewer']);
const ENCRYPTION_LEVELS = new Set(['client_no_escrow', 'client_escrow_wrapped', 'public']);
const AUTH_METHODS = new Set(['device_token', 'local_password', 'oidc']);
const ID_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/;

function safeGet(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== 'object') return undefined;
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function candidateSubject(raw: unknown, fallback = 'request'): string {
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
    const wikiId = safeGet(raw, 'wikiId');
    if (isSafeSubjectToken(wikiId)) return wikiId;
    const authority = safeGet(raw, 'authority');
    if (
      authority !== null &&
      typeof authority === 'object' &&
      !Array.isArray(authority) &&
      isSafeSubjectToken(safeGet(authority, 'wikiId'))
    ) {
      return safeGet(authority, 'wikiId') as string;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export function validateContext(
  ctx: unknown,
  limits: LimitsAdapter,
): Outcome<void> {
  try {
    if (!isPlainObject(ctx)) {
      return refuseOutcome('validation_error', { field: 'ctx' });
    }
    for (const key of Object.keys(ctx)) {
      if (!CONTEXT_KEYS.has(key)) {
        return refuseOutcome('validation_error', { field: 'context' });
      }
    }
    const max = limits.correlationIdBytesMax();
    const checkId = (key: 'requestId' | 'correlationId'): Outcome<string> => {
      const value = safeGet(ctx, key);
      if (typeof value !== 'string' || value.length === 0) {
        return refuseOutcome('validation_error', { field: key });
      }
      if (Buffer.byteLength(value, 'utf8') > max) {
        return refuseOutcome('validation_error', { field: key });
      }
      if (!ID_TOKEN.test(value)) {
        return refuseOutcome('validation_error', { field: key });
      }
      return { ok: true, value };
    };
    const requests = checkId('requestId');
    if (!requests.ok) return requests;
    const correlations = checkId('correlationId');
    if (!correlations.ok) return correlations;
    const surface = safeGet(ctx, 'surface');
    if (typeof surface !== 'string' || !SURFACES.has(surface)) {
      return refuseOutcome('validation_error', { field: 'surface' });
    }
    return { ok: true, value: undefined };
  } catch {
    return refuseOutcome('validation_error', { field: 'ctx' });
  }
}

export function validateEnvelope(
  raw: unknown,
  spec: EnvelopeSpec,
  limits: LimitsAdapter,
): EnvelopeResult {
  try {
    if (!isPlainObject(raw)) {
      return {
        ok: false,
        failure: { refusal: 'validation_error', field: 'input', subject: 'request' },
      };
    }
    const subject = candidateSubject(raw);
    const ctxResult = validateContext(safeGet(raw, 'ctx'), limits);
    if (!ctxResult.ok) {
      return {
        ok: false,
        failure: {
          refusal: ctxResult.refusal,
          ...(ctxResult.field !== undefined ? { field: ctxResult.field } : {}),
          subject,
        },
      };
    }
    let serialized: string;
    try {
      const json = JSON.stringify(raw);
      if (typeof json !== 'string') {
        return {
          ok: false,
          failure: { refusal: 'validation_error', field: 'body', subject },
        };
      }
      serialized = json;
    } catch {
      return {
        ok: false,
        failure: { refusal: 'validation_error', field: 'body', subject },
      };
    }
    if (Buffer.byteLength(serialized, 'utf8') > limits.jsonRequestBodyBytesMax()) {
      return {
        ok: false,
        failure: { refusal: 'payload_too_large', field: 'body', subject },
      };
    }
    const allowed = new Set(spec.allowed);
    let keys: string[];
    try {
      keys = Object.keys(raw);
    } catch {
      return {
        ok: false,
        failure: { refusal: 'validation_error', field: 'body', subject: 'request' },
      };
    }
    for (const key of keys) {
      if (!allowed.has(key)) {
        return {
          ok: false,
          failure: {
            refusal: 'validation_error',
            field: isSafeFieldToken(key) ? key : sanitizeFieldToken(key),
            subject,
          },
        };
      }
    }
    for (const key of spec.required) {
      if (!Object.hasOwn(raw, key) || safeGet(raw, key) === undefined) {
        return {
          ok: false,
          failure: { refusal: 'validation_error', field: key, subject },
        };
      }
    }
    return { ok: true, obj: raw };
  } catch {
    return {
      ok: false,
      failure: { refusal: 'validation_error', field: 'body', subject: 'request' },
    };
  }
}

export function validateWikiId(value: unknown): ValueResult<string> {
  if (!isSafeLogicalId(value, 128)) {
    return {
      ok: false,
      failure: { refusal: 'validation_error', field: 'wikiId', subject: candidateSubject({ wikiId: value }) },
    };
  }
  return { ok: true, value };
}

export function validateStringInput(
  value: unknown,
  field: string,
): ValueResult<string> {
  if (typeof value !== 'string' || value.trim().length === 0 || Buffer.byteLength(value, 'utf8') > 256) {
    return { ok: false, failure: { refusal: 'validation_error', field } };
  }
  return { ok: true, value };
}

export function validateSafeRef(
  value: unknown,
  field: string,
  maxBytes = 128,
): ValueResult<string> {
  if (!isSafeLogicalId(value, maxBytes)) {
    return { ok: false, failure: { refusal: 'validation_error', field } };
  }
  return { ok: true, value };
}

export function validateBooleanInput(value: unknown, field: string): ValueResult<boolean> {
  if (typeof value !== 'boolean') {
    return { ok: false, failure: { refusal: 'validation_error', field } };
  }
  return { ok: true, value };
}

export function validateEnumInput<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
): ValueResult<T> {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    return { ok: false, failure: { refusal: 'validation_error', field } };
  }
  return { ok: true, value: value as T };
}

export function validateLimit(
  value: unknown,
  limits: LimitsAdapter,
): ValueResult<number> {
  if (value === undefined) {
    return { ok: true, value: limits.apiPageSizeDefault() };
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > limits.apiPageSizeMax()
  ) {
    return { ok: false, failure: { refusal: 'validation_error', field: 'limit' } };
  }
  return { ok: true, value };
}

export function validateAuthorityShape(value: unknown): ValueResult<ResolvedAuthority> {
  try {
    if (!isPlainObject(value)) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
    }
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
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) {
        return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
      }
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
      if (!Object.hasOwn(value, key) || safeGet(value, key) === undefined) {
        return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
      }
    }
    for (const key of ['authorityRef', 'principalId', 'tenantId', 'wikiId']) {
      if (!isSafeLogicalId(safeGet(value, key), key === 'wikiId' || key === 'tenantId' ? 128 : 256)) {
        return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
      }
    }
    const role = safeGet(value, 'role');
    if (typeof role !== 'string' || !ROLES.has(role)) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
    }
    const encryptionLevel = safeGet(value, 'encryptionLevel');
    if (typeof encryptionLevel !== 'string' || !ENCRYPTION_LEVELS.has(encryptionLevel)) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
    }
    const authMethod = safeGet(value, 'authMethod');
    if (typeof authMethod !== 'string' || !AUTH_METHODS.has(authMethod)) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
    }
    if (!isIsoDateString(safeGet(value, 'issuedAt')) || !isIsoDateString(safeGet(value, 'expiresAt'))) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
    }
    const capabilityGrantId = safeGet(value, 'capabilityGrantId');
    if (
      capabilityGrantId !== undefined &&
      !isSafeLogicalId(capabilityGrantId, 256)
    ) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
    }
    return { ok: true, value: value as unknown as ResolvedAuthority };
  } catch {
    return { ok: false, failure: { refusal: 'validation_error', field: 'authority' } };
  }
}

export function validateRestoreAuthorizationShape(
  value: unknown,
): ValueResult<RestoreAuthorization> {
  try {
    if (!isPlainObject(value)) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'restoreAuthorization' } };
    }
    const allowed = new Set([
      'restoreAuthorityId',
      'restoreId',
      'affectedWikiIds',
      'authorityKind',
      'issuedAt',
      'expiresAt',
      'state',
    ]);
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) {
        return { ok: false, failure: { refusal: 'validation_error', field: 'restoreAuthorization' } };
      }
    }
    for (const key of [...allowed]) {
      if (!Object.hasOwn(value, key) || safeGet(value, key) === undefined) {
        return { ok: false, failure: { refusal: 'validation_error', field: 'restoreAuthorization' } };
      }
    }
    if (
      !isSafeLogicalId(safeGet(value, 'restoreAuthorityId'), 256) ||
      !isSafeLogicalId(safeGet(value, 'restoreId'), 128)
    ) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'restoreAuthorization' } };
    }
    const affected = safeGet(value, 'affectedWikiIds');
    if (
      !Array.isArray(affected) ||
      affected.length === 0 ||
      !isUniqueStringArray(affected) ||
      !affected.every((w) => isSafeLogicalId(w, 128))
    ) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'restoreAuthorization' } };
    }
    if (typeof safeGet(value, 'authorityKind') !== 'string' || typeof safeGet(value, 'state') !== 'string') {
      return { ok: false, failure: { refusal: 'validation_error', field: 'restoreAuthorization' } };
    }
    if (!isIsoDateString(safeGet(value, 'issuedAt')) || !isIsoDateString(safeGet(value, 'expiresAt'))) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'restoreAuthorization' } };
    }
    return { ok: true, value: value as unknown as RestoreAuthorization };
  } catch {
    return { ok: false, failure: { refusal: 'validation_error', field: 'restoreAuthorization' } };
  }
}

export function validateAffectedWikiIds(value: unknown): ValueResult<readonly string[]> {
  try {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !isUniqueStringArray(value) ||
      !value.every((w) => isSafeLogicalId(w, 128))
    ) {
      return { ok: false, failure: { refusal: 'validation_error', field: 'affectedWikiIds' } };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, failure: { refusal: 'validation_error', field: 'affectedWikiIds' } };
  }
}

export function validateWikiActionAuthority(
  authority: ResolvedAuthority,
  wikiId: string,
  now: string,
): Outcome<void> {
  if (authority.wikiId !== wikiId) {
    return refuseOutcome('wiki_not_found', { field: 'wikiId', subject: wikiId });
  }
  if (isIsoDateString(authority.expiresAt) && Date.parse(authority.expiresAt) < Date.parse(now)) {
    return refuseOutcome('forbidden', { field: 'authority', subject: wikiId });
  }
  return { ok: true, value: undefined };
}

export type { WikiAction, EncryptionLevel };
