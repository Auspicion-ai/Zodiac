import type {
  DeploymentOwnedRefusalName,
  DeploymentRefusalName,
  IdentityRefusalName,
  Outcome,
  SafeLogicalId,
  SafeLogicalRef,
  SafeRegion,
} from '../interface.ts';
import { CORRELATION_ID_BYTES_MAX, utf8ByteLength } from '../bounds/limits.ts';

const SAFE_LOGICAL_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,62}[A-Za-z0-9])?$/;
const SAFE_LOGICAL_REF_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,126}[A-Za-z0-9])?$/;
const SAFE_REGION_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const SAFE_FIELD_SEGMENT = '[A-Za-z_][A-Za-z0-9_]*(?:\\[\\d{1,5}\\])?';
const SAFE_FIELD_RE = new RegExp(`^${SAFE_FIELD_SEGMENT}(?:\\.${SAFE_FIELD_SEGMENT})*$`);
const SAFE_CONTEXT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/;

function hasUnsafeCharacters(value: string): boolean {
  return /[\/\\%\s\0-\x1f\x7f]/.test(value) || value.includes('..');
}

function looksLikeBase64Token(value: string): boolean {
  if (!/^[A-Za-z0-9]+$/.test(value)) return false;
  if (value.length < 8 || value.length % 4 !== 0) return false;
  return /[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value);
}

export function isSafeLogicalId(value: unknown, maxBytes = 64): value is SafeLogicalId {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (utf8ByteLength(value) > maxBytes) return false;
  if (hasUnsafeCharacters(value)) return false;
  if (looksLikeBase64Token(value)) return false;
  return SAFE_LOGICAL_ID_RE.test(value);
}

export function isSafeLogicalRef(value: unknown): value is SafeLogicalRef {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (utf8ByteLength(value) > 128) return false;
  if (hasUnsafeCharacters(value)) return false;
  if (looksLikeBase64Token(value)) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return false;
  return SAFE_LOGICAL_REF_RE.test(value);
}

export function isSafeRegion(value: unknown): value is SafeRegion {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (utf8ByteLength(value) > 32) return false;
  if (/[\/\\%\s\0-\x1f\x7f]/.test(value)) return false;
  return SAFE_REGION_RE.test(value);
}

export function isSafeField(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (utf8ByteLength(value) > 128) return false;
  if (hasUnsafeCharacters(value)) return false;
  if (looksLikeBase64Token(value)) return false;
  return SAFE_FIELD_RE.test(value);
}

export function isSafeContextId(value: unknown, maxBytes = CORRELATION_ID_BYTES_MAX): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (utf8ByteLength(value) > maxBytes) return false;
  if (hasUnsafeCharacters(value)) return false;
  return SAFE_CONTEXT_ID_RE.test(value);
}

export function safeSubject(value: unknown): string | undefined {
  return isSafeLogicalId(value, 64) ? value : undefined;
}

export function safeFieldName(value: unknown): string | undefined {
  return isSafeField(value) ? value : undefined;
}

export function guardedRead(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return undefined;
  }
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function safeObjectSnapshot(value: unknown): Record<string, unknown> | undefined {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Object.keys(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const entry = (value as Record<string, unknown>)[key];
      Object.defineProperty(out, key, {
        value: entry,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } catch {
    return undefined;
  }
}

export const DEPLOYMENT_OWNED_REFUSALS: readonly DeploymentOwnedRefusalName[] = Object.freeze([
  'validation_error',
  'forbidden',
  'licence_boundary_violation',
  'rate_limited',
  'payload_too_large',
  'internal_error',
]);

export const IDENTITY_REFUSAL_NAMES: readonly IdentityRefusalName[] = Object.freeze([
  'validation_error',
  'unauthenticated',
  'forbidden',
  'wiki_not_found',
  'encryption_lift_required',
  'capability_invalid',
  'capability_revoked',
  'key_unavailable',
  'escrow_factor_required',
  'rate_limited',
  'payload_too_large',
  'mcp_not_available',
  'internal_error',
]);

export const DEPLOYMENT_REFUSAL_NAMES: readonly DeploymentRefusalName[] = Object.freeze([
  ...new Set<DeploymentRefusalName>([
    ...DEPLOYMENT_OWNED_REFUSALS,
    ...IDENTITY_REFUSAL_NAMES,
    'licence_boundary_violation',
  ]),
]);

const refusalSet = new Set<string>(DEPLOYMENT_REFUSAL_NAMES);

export function isDeploymentRefusalName(value: unknown): value is DeploymentRefusalName {
  return typeof value === 'string' && refusalSet.has(value);
}

export function isIdentityRefusalName(value: unknown): value is IdentityRefusalName {
  return typeof value === 'string' && (IDENTITY_REFUSAL_NAMES as readonly string[]).includes(value);
}

export function refuse<T = never>(
  refusal: DeploymentRefusalName,
  details: { readonly field?: string; readonly subject?: string } = {},
): Outcome<T> {
  return {
    ok: false,
    refusal,
    ...(details.field !== undefined ? { field: details.field } : {}),
    ...(details.subject !== undefined ? { subject: details.subject } : {}),
  };
}

export function ok<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

export function isOutcome(value: unknown): value is Outcome<unknown> {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const raw = value as Record<string, unknown>;
    if (raw.ok === true) return Object.hasOwn(raw, 'value');
    if (raw.ok === false) return isDeploymentRefusalName(raw.refusal);
    return false;
  } catch {
    return false;
  }
}
