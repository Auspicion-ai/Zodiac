import { hasCanonicalRefusal } from '../../shared/canonical.ts';
import type {
  Outcome,
  PublicationRefusalName,
} from '../ports/publication-port.ts';

export const PUBLICATION_OWNED_REFUSALS: readonly PublicationRefusalName[] = [
  'validation_error',
  'forbidden',
  'wiki_not_found',
  'not_published',
  'encryption_lift_required',
  'publication_irreversible',
  'resync_required',
  'cursor_invalid',
  'upstream_unavailable',
  'rate_limited',
  'payload_too_large',
  'internal_error',
];

const PUBLICATION_REFUSAL_NAMES: ReadonlySet<string> = new Set([
  ...PUBLICATION_OWNED_REFUSALS,
  'unauthenticated',
  'capability_invalid',
  'capability_revoked',
  'key_unavailable',
  'escrow_factor_required',
  'mcp_not_available',
  'settings_ownership_conflict',
  'quarantined',
  'snapshot_not_found',
  'snapshot_integrity_failed',
  'snapshot_conflict',
]);

export function sanitizeRefusal(
  value: unknown,
  fallback: PublicationRefusalName = 'upstream_unavailable',
): PublicationRefusalName {
  if (
    typeof value !== 'string' ||
    !hasCanonicalRefusal(value) ||
    !PUBLICATION_REFUSAL_NAMES.has(value)
  ) {
    return fallback;
  }
  return value as PublicationRefusalName;
}

const ERROR_REFUSALS = new Set<string>(['upstream_unavailable', 'internal_error']);

export function refusalSeverity(
  refusal: PublicationRefusalName,
): 'warn' | 'error' {
  return ERROR_REFUSALS.has(refusal) ? 'error' : 'warn';
}

export function okOutcome<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

export function refuseOutcome(
  refusal: PublicationRefusalName,
  details: { readonly field?: string; readonly subject?: string } = {},
): Outcome<never> {
  return {
    ok: false,
    refusal: sanitizeRefusal(refusal, 'internal_error'),
    ...(details.field !== undefined ? { field: details.field } : {}),
    ...(details.subject !== undefined ? { subject: details.subject } : {}),
  };
}

export function isSafeFieldToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 64 &&
    /^[A-Za-z][A-Za-z0-9_.-]*$/.test(value)
  );
}

export function sanitizeFieldToken(value: unknown): string {
  return isSafeFieldToken(value) ? value : 'invalidField';
}

export function isSafeSubjectToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 128 &&
    !/[\/\\\0\r\n]/.test(value) &&
    /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(value)
  );
}

export function sanitizeSubjectToken(value: unknown, fallback = 'request'): string {
  return isSafeSubjectToken(value) ? value : fallback;
}
