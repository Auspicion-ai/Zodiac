import type { CatalogRefusalName, Outcome } from '../ports/catalog-port.ts';
import { sanitizeFieldToken } from '../bounds/limits.ts';

export const CATALOG_OWNED_REFUSALS: readonly CatalogRefusalName[] = [
  'validation_error',
  'forbidden',
  'wiki_not_found',
  'not_published',
  'encryption_lift_required',
  'key_unavailable',
  'quarantined',
  'resync_required',
  'cursor_invalid',
  'upstream_unavailable',
  'payload_too_large',
  'rate_limited',
  'internal_error',
];

const IDENTITY_REFUSAL_NAMES: readonly string[] = [
  'unauthenticated',
  'capability_invalid',
  'capability_revoked',
  'escrow_factor_required',
  'mcp_not_available',
];

const ALLOWED_CATALOG_REFUSALS = new Set<string>([
  ...CATALOG_OWNED_REFUSALS,
  ...IDENTITY_REFUSAL_NAMES,
]);

export function normalizeDependencyRefusal(refusal: string): CatalogRefusalName {
  return ALLOWED_CATALOG_REFUSALS.has(refusal)
    ? (refusal as CatalogRefusalName)
    : 'internal_error';
}

const WARN_REFUSALS = new Set<string>([
  'validation_error',
  'cursor_invalid',
  'payload_too_large',
  'rate_limited',
  'forbidden',
  'wiki_not_found',
  'not_published',
  'encryption_lift_required',
  'key_unavailable',
  'quarantined',
  'resync_required',
  'unauthenticated',
  'capability_invalid',
  'capability_revoked',
  'escrow_factor_required',
  'mcp_not_available',
]);

export function refusalLogLevel(refusal: CatalogRefusalName): 'warn' | 'error' {
  if (refusal === 'upstream_unavailable' || refusal === 'internal_error') return 'error';
  return WARN_REFUSALS.has(refusal) ? 'warn' : 'warn';
}

export function okOutcome<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

export function refuseOutcome<T = never>(
  refusal: CatalogRefusalName,
  details: { readonly field?: string; readonly subject?: string } = {},
): Outcome<T> {
  const field = sanitizeFieldToken(details.field);
  return {
    ok: false,
    refusal,
    ...(field !== undefined ? { field } : {}),
    ...(details.subject !== undefined ? { subject: details.subject } : {}),
  };
}

export function toInertRefusal<T>(
  refusal: CatalogRefusalName,
  field?: string,
  subject?: string,
): Outcome<T> {
  return refuseOutcome<T>(refusal, {
    ...(field !== undefined ? { field } : {}),
    ...(subject !== undefined ? { subject } : {}),
  });
}

export class RefusalAbort extends Error {
  readonly refusal: CatalogRefusalName;
  readonly field?: string;
  readonly subject?: string;

  constructor(
    refusal: CatalogRefusalName,
    details: { readonly field?: string; readonly subject?: string } = {},
  ) {
    super('catalog-refusal');
    this.name = 'RefusalAbort';
    this.refusal = refusal;
    this.field = details.field;
    this.subject = details.subject;
  }
}

export class StorageUnavailableError extends Error {
  constructor(message = 'storage-unavailable') {
    super(message);
    this.name = 'StorageUnavailableError';
  }
}

export class StoragePermissionError extends Error {
  constructor(message = 'storage-permission-denied') {
    super(message);
    this.name = 'StoragePermissionError';
  }
}

export function mapThrownToRefusal(error: unknown): {
  readonly refusal: CatalogRefusalName;
  readonly field?: string;
  readonly subject?: string;
} {
  if (error instanceof RefusalAbort) {
    return {
      refusal: error.refusal,
      ...(error.field !== undefined ? { field: error.field } : {}),
      ...(error.subject !== undefined ? { subject: error.subject } : {}),
    };
  }
  if (error instanceof StorageUnavailableError) {
    return { refusal: 'upstream_unavailable' };
  }
  if (error instanceof StoragePermissionError) {
    return { refusal: 'wiki_not_found' };
  }
  return { refusal: 'internal_error' };
}
