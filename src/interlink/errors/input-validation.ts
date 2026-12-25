import type {
  CapabilityBindingScope,
  EncryptionLevel,
  OperationContext,
  ResolvedAuthority,
} from '../../identity-tenancy/ports/identity-port.ts';
import type { CatalogItemKind } from '../../catalog/ports/catalog-port.ts';
import { isPlainObject, isSafeLogicalId, isIsoDateString } from '../../shared/validation.ts';
import type {
  CopyQuerySpec,
  LiveLinkEnd,
  ReferenceDirectionInput,
  ReferenceKind,
  ReferenceState,
  TargetEndAccess,
} from '../ports/interlink-port.ts';

export type ValidationFailure = {
  readonly ok: false;
  readonly refusal: 'validation_error' | 'payload_too_large';
  readonly field?: string;
};

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | ValidationFailure;

export function validationFailure(
  field?: string,
  refusal: 'validation_error' | 'payload_too_large' = 'validation_error',
): ValidationFailure {
  return {
    ok: false,
    refusal,
    ...(field !== undefined ? { field } : {}),
  };
}

export function valid<T>(value: T): ValidationResult<T> {
  return { ok: true, value };
}

export function safePlainObject(value: unknown): Record<string, unknown> | undefined {
  try {
    if (!isPlainObject(value)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

export function safeKeys(obj: Record<string, unknown>): string[] | undefined {
  try {
    return Object.keys(obj);
  } catch {
    return undefined;
  }
}

export function safeHas(obj: Record<string, unknown>, key: string): boolean {
  try {
    return Object.hasOwn(obj, key);
  } catch {
    return false;
  }
}

export function safeGet(obj: Record<string, unknown>, key: string): unknown {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

export function safeGetOk(
  obj: Record<string, unknown>,
  key: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false };
  }
}

type SizeResult =
  | { readonly status: 'ok'; readonly bytes: number }
  | { readonly status: 'too_large' }
  | { readonly status: 'unsafe' };

export function measureJsonBytes(input: unknown, maxBytes: number): SizeResult {
  const seen = new WeakSet<object>();
  let bytes = 0;

  function addString(value: string): boolean {
    const remaining = maxBytes - bytes;
    if (remaining <= 0) return true;
    // JSON escaping only increases byte length; reject oversized strings
    // before allocating a serialized copy.
    if (value.length > remaining) {
      bytes = maxBytes + 1;
      return true;
    }
    const rawBytes = Buffer.byteLength(value, 'utf8');
    if (rawBytes + 2 > remaining) {
      bytes = maxBytes + 1;
      return true;
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch {
      return false;
    }
    if (typeof serialized !== 'string') return false;
    bytes += Buffer.byteLength(serialized, 'utf8');
    return bytes > maxBytes;
  }

  function walk(value: unknown, depth: number): 'ok' | 'too_large' | 'unsafe' {
    if (depth > 64) return 'unsafe';
    if (value === null) {
      bytes += 4;
      return bytes > maxBytes ? 'too_large' : 'ok';
    }
    if (typeof value === 'string') {
      if (addString(value)) return 'too_large';
      return 'ok';
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return 'unsafe';
      bytes += String(value).length;
      return bytes > maxBytes ? 'too_large' : 'ok';
    }
    if (typeof value === 'boolean') {
      bytes += value ? 4 : 5;
      return bytes > maxBytes ? 'too_large' : 'ok';
    }
    if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
      return 'unsafe';
    }
    if (value === undefined) return 'unsafe';
    if (typeof value === 'object') {
      if (seen.has(value)) return 'unsafe';
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          bytes += 2;
          const length = value.length;
          if (!Number.isInteger(length) || length < 0) return 'unsafe';
          if (bytes + length * 2 > maxBytes) return 'too_large';
          for (let i = 0; i < length; i += 1) {
            if (i > 0) bytes += 1;
            let item: unknown;
            try {
              item = value[i];
            } catch {
              return 'unsafe';
            }
            const r = walk(item, depth + 1);
            if (r !== 'ok') return r;
          }
          return bytes > maxBytes ? 'too_large' : 'ok';
        }
        const proto = Object.getPrototypeOf(value) as unknown;
        if (proto !== Object.prototype && proto !== null) return 'unsafe';
        bytes += 2;
        let rawKeys: string[];
        try {
          rawKeys = Object.keys(value as Record<string, unknown>);
        } catch {
          return 'unsafe';
        }
        if (bytes + rawKeys.length * 4 > maxBytes) return 'too_large';
        let first = true;
        for (const key of rawKeys) {
          let child: unknown;
          try {
            child = (value as Record<string, unknown>)[key];
          } catch {
            return 'unsafe';
          }
          if (child === undefined) continue;
          if (!first) bytes += 1;
          first = false;
          if (addString(key)) return 'too_large';
          bytes += 1;
          const r = walk(child, depth + 1);
          if (r !== 'ok') return r;
        }
        return bytes > maxBytes ? 'too_large' : 'ok';
      } finally {
        seen.delete(value);
      }
    }
    return 'unsafe';
  }

  const result = walk(input, 0);
  if (result === 'ok') return { status: 'ok', bytes };
  if (result === 'too_large') return { status: 'too_large' };
  return { status: 'unsafe' };
}

export function validateClosedInput(
  raw: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
  maxBodyBytes: number,
): ValidationResult<Record<string, unknown>> {
  const obj = safePlainObject(raw);
  if (!obj) return validationFailure('body');
  const size = measureJsonBytes(obj, maxBodyBytes);
  if (size.status === 'too_large') return validationFailure('body', 'payload_too_large');
  const keys = safeKeys(obj);
  if (!keys) return validationFailure('body');
  for (const required of requiredKeys) {
    if (!safeHas(obj, required)) return validationFailure(required);
    const read = safeGetOk(obj, required);
    if (!read.ok) return validationFailure(required);
  }
  const allowed = new Set(allowedKeys);
  for (const key of keys) {
    if (!allowed.has(key)) return validationFailure(key.length > 0 ? key : 'body');
  }
  return valid(obj);
}

export function validateCtxField(
  obj: Record<string, unknown>,
  maxCorrelationBytes: number,
): ValidationResult<OperationContext> {
  const rawCtx = safeGet(obj, 'ctx');
  const ctx = safePlainObject(rawCtx);
  if (!ctx) return validationFailure('ctx');
  const keys = safeKeys(ctx);
  if (!keys) return validationFailure('ctx');
  const allowed = new Set(['requestId', 'correlationId', 'surface']);
  for (const key of keys) {
    if (!allowed.has(key)) return validationFailure(`ctx.${key}`);
  }
  for (const key of ['requestId', 'correlationId', 'surface'] as const) {
    if (!safeHas(ctx, key)) return validationFailure(`ctx.${key}`);
    if (!safeGetOk(ctx, key).ok) return validationFailure(`ctx.${key}`);
  }
  const requestId = safeGet(ctx, 'requestId');
  const correlationId = safeGet(ctx, 'correlationId');
  const surface = safeGet(ctx, 'surface');
  if (typeof requestId !== 'string' || requestId.trim().length === 0) {
    return validationFailure('ctx.requestId');
  }
  if (typeof correlationId !== 'string' || correlationId.trim().length === 0) {
    return validationFailure('ctx.correlationId');
  }
  if (Buffer.byteLength(correlationId, 'utf8') > maxCorrelationBytes) {
    return validationFailure('ctx.correlationId');
  }
  if (Buffer.byteLength(requestId, 'utf8') > maxCorrelationBytes) {
    return validationFailure('ctx.requestId');
  }
  if (surface !== 'http' && surface !== 'mcp' && surface !== 'internal') {
    return validationFailure('ctx.surface');
  }
  return valid({ requestId, correlationId, surface });
}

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

export function validateAuthority(
  raw: unknown,
  field = 'authority',
): ValidationResult<ResolvedAuthority> {
  const obj = safePlainObject(raw);
  if (!obj) return validationFailure(field);
  const keys = safeKeys(obj);
  if (!keys) return validationFailure(field);
  const allowed = new Set<string>(AUTHORITY_KEYS);
  for (const key of keys) {
    if (!allowed.has(key)) return validationFailure(field);
  }
  for (const key of AUTHORITY_REQUIRED) {
    if (!safeHas(obj, key)) return validationFailure(field);
    if (!safeGetOk(obj, key).ok) return validationFailure(field);
  }
  const authorityRef = safeGet(obj, 'authorityRef');
  const principalId = safeGet(obj, 'principalId');
  const tenantId = safeGet(obj, 'tenantId');
  const wikiId = safeGet(obj, 'wikiId');
  const role = safeGet(obj, 'role');
  const encryptionLevel = safeGet(obj, 'encryptionLevel');
  const authMethod = safeGet(obj, 'authMethod');
  const capabilityGrantId = safeGet(obj, 'capabilityGrantId');
  const issuedAt = safeGet(obj, 'issuedAt');
  const expiresAt = safeGet(obj, 'expiresAt');
  if (typeof authorityRef !== 'string' || authorityRef.length === 0) return validationFailure(field);
  if (typeof principalId !== 'string' || principalId.length === 0) return validationFailure(field);
  if (!isSafeLogicalId(tenantId)) return validationFailure(field);
  if (!isSafeLogicalId(wikiId)) return validationFailure(field);
  if (role !== 'owner' && role !== 'editor' && role !== 'viewer') return validationFailure(field);
  if (
    encryptionLevel !== 'public' &&
    encryptionLevel !== 'client_no_escrow' &&
    encryptionLevel !== 'client_escrow_wrapped'
  ) {
    return validationFailure(field);
  }
  if (authMethod !== 'device_token' && authMethod !== 'local_password' && authMethod !== 'oidc') {
    return validationFailure(field);
  }
  if (typeof issuedAt !== 'string' || typeof expiresAt !== 'string') {
    return validationFailure(field);
  }
  if (capabilityGrantId !== undefined && typeof capabilityGrantId !== 'string') {
    return validationFailure(field);
  }
  return valid({
    authorityRef,
    principalId,
    tenantId,
    wikiId,
    role,
    encryptionLevel: encryptionLevel as EncryptionLevel,
    authMethod,
    ...(capabilityGrantId !== undefined ? { capabilityGrantId } : {}),
    issuedAt,
    expiresAt,
  });
}

export function validateTargetAccessField(
  raw: unknown,
): ValidationResult<TargetEndAccess | undefined> {
  if (raw === undefined) return valid(undefined);
  const obj = safePlainObject(raw);
  if (!obj) return validationFailure('targetAccess');
  const keys = safeKeys(obj);
  if (!keys) return validationFailure('targetAccess');
  const mode = safeGet(obj, 'mode');
  if (mode === 'authority') {
    for (const key of keys) {
      if (key !== 'mode' && key !== 'authority') return validationFailure('targetAccess');
    }
    if (!safeHas(obj, 'authority')) return validationFailure('targetAccess');
    const authority = validateAuthority(safeGet(obj, 'authority'), 'targetAccess');
    if (!authority.ok) return validationFailure('targetAccess');
    return valid({ mode: 'authority', authority: authority.value });
  }
  if (mode === 'capability') {
    for (const key of keys) {
      if (key !== 'mode' && key !== 'capabilityToken') return validationFailure('targetAccess');
    }
    if (!safeHas(obj, 'capabilityToken')) return validationFailure('targetAccess');
    const token = safeGet(obj, 'capabilityToken');
    if (typeof token !== 'string') {
      return validationFailure('targetAccess');
    }
    return valid({ mode: 'capability', capabilityToken: token });
  }
  return validationFailure('targetAccess');
}

export function validateSafeIdField(
  value: unknown,
  field: string,
  maxBytes = 128,
): ValidationResult<string> {
  if (!isSafeLogicalId(value, maxBytes)) return validationFailure(field);
  return valid(value);
}

export function validateLimitField(
  raw: unknown,
  defaultLimit: number,
  maxLimit: number,
): ValidationResult<number> {
  if (raw === undefined) return valid(defaultLimit);
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > maxLimit) {
    return validationFailure('limit');
  }
  return valid(raw);
}

export function validateDirectionField(raw: unknown): ValidationResult<ReferenceDirectionInput> {
  if (raw !== 'local_to_remote' && raw !== 'remote_to_local') {
    return validationFailure('direction');
  }
  return valid(raw);
}

export function validateKindField(raw: unknown): ValidationResult<ReferenceKind> {
  if (raw !== 'live_link' && raw !== 'copy') return validationFailure('kind');
  return valid(raw);
}

export function validateStateField(raw: unknown): ValidationResult<ReferenceState> {
  if (raw !== 'active' && raw !== 'revoked' && raw !== 'tombstoned') {
    return validationFailure('state');
  }
  return valid(raw);
}

export function validateEndField(raw: unknown): ValidationResult<LiveLinkEnd> {
  if (raw !== 'source' && raw !== 'target') return validationFailure('end');
  return valid(raw);
}

export function validateBindingScopeField(
  raw: unknown,
): ValidationResult<CapabilityBindingScope | undefined> {
  if (raw === undefined) return valid(undefined);
  if (raw !== 'interlink.reference' && raw !== 'interlink.live_pull') {
    return validationFailure('bindingScope');
  }
  return valid(raw);
}

function hasCycle(root: unknown): boolean {
  const onPath = new WeakSet<object>();
  const done = new WeakSet<object>();
  const visit = (value: unknown, depth: number): boolean => {
    if (!value || typeof value !== 'object') return false;
    if (onPath.has(value)) return true;
    if (done.has(value)) return false;
    if (depth > 64) return true;
    onPath.add(value);
    try {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (visit(item, depth + 1)) return true;
        }
      } else {
        let keys: string[];
        try {
          keys = Object.keys(value as Record<string, unknown>);
        } catch {
          return true;
        }
        for (const key of keys) {
          let child: unknown;
          try {
            child = (value as Record<string, unknown>)[key];
          } catch {
            return true;
          }
          if (visit(child, depth + 1)) return true;
        }
      }
    } finally {
      onPath.delete(value);
    }
    done.add(value);
    return false;
  };
  return visit(root, 0);
}

export function validateCopyQuery(raw: unknown): ValidationResult<CopyQuerySpec> {
  const obj = safePlainObject(raw);
  if (!obj) return validationFailure('query');
  if (hasCycle(obj)) return validationFailure('query');
  if (safeHas(obj, 'embedding')) return validationFailure('query.embedding');
  const keys = safeKeys(obj);
  if (!keys) return validationFailure('query');
  const allowed = new Set(['text', 'kinds', 'itemId']);
  for (const key of keys) {
    if (!allowed.has(key)) return validationFailure(`query.${key}`);
    if (!safeGetOk(obj, key).ok) return validationFailure(`query.${key}`);
  }
  let text: string | undefined;
  let kinds: CatalogItemKind[] | undefined;
  let itemId: string | undefined;
  if (safeHas(obj, 'text')) {
    const value = safeGet(obj, 'text');
    if (value !== undefined) {
      if (typeof value !== 'string') return validationFailure('query.text');
      text = value;
    }
  }
  if (safeHas(obj, 'kinds')) {
    const value = safeGet(obj, 'kinds');
    if (value !== undefined) {
      if (!Array.isArray(value)) return validationFailure('query.kinds');
      const out: CatalogItemKind[] = [];
      for (const entry of value) {
        if (entry !== 'document' && entry !== 'fact') return validationFailure('query.kinds');
        out.push(entry);
      }
      kinds = out;
    }
  }
  if (safeHas(obj, 'itemId')) {
    const value = safeGet(obj, 'itemId');
    if (value !== undefined) {
      if (!isSafeLogicalId(value, 128)) return validationFailure('query.itemId');
      itemId = value;
    }
  }
  return valid({
    ...(text !== undefined ? { text } : {}),
    ...(kinds !== undefined ? { kinds } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
  });
}

export function validateExpiresAtField(
  raw: unknown,
  nowMs: number,
): ValidationResult<string | undefined> {
  if (raw === undefined) return valid(undefined);
  if (!isIsoDateString(raw)) return validationFailure('expiresAt');
  if (Date.parse(raw) <= nowMs) return validationFailure('expiresAt');
  return valid(raw);
}
