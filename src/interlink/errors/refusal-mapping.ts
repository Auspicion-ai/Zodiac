import type {
  InterlinkOwnedRefusalName,
  InterlinkRefusalName,
  Outcome,
} from '../ports/interlink-port.ts';

export const INTERLINK_OWNED_REFUSALS: readonly InterlinkOwnedRefusalName[] = [
  'validation_error',
  'forbidden',
  'wiki_not_found',
  'not_published',
  'encryption_lift_required',
  'capability_invalid',
  'capability_revoked',
  'resync_required',
  'cursor_invalid',
  'upstream_unavailable',
  'payload_too_large',
  'rate_limited',
  'internal_error',
];

// Declared interlink/identity/publication/catalog refusal union only.
const DECLARED_REFUSALS = new Set<string>([
  ...INTERLINK_OWNED_REFUSALS,
  // identity-tenancy
  'unauthenticated',
  'key_unavailable',
  'escrow_factor_required',
  'mcp_not_available',
  // publication
  'publication_irreversible',
  // catalog
  'quarantined',
]);

const OWNED_SET = new Set<string>(INTERLINK_OWNED_REFUSALS);

export function isInterlinkOwnedRefusal(name: string): name is InterlinkOwnedRefusalName {
  return OWNED_SET.has(name);
}

export function sanitizeDependencyRefusal(name: unknown): InterlinkRefusalName {
  if (typeof name === 'string' && DECLARED_REFUSALS.has(name)) {
    return name as InterlinkRefusalName;
  }
  return 'internal_error';
}

export function refusalLevel(refusal: InterlinkRefusalName): 'warn' | 'error' {
  return refusal === 'upstream_unavailable' || refusal === 'internal_error' ? 'error' : 'warn';
}

export type RefusalOutcome = {
  readonly ok: false;
  readonly refusal: InterlinkRefusalName;
  readonly field?: string;
  readonly subject?: string;
};

export function refuse(
  refusal: InterlinkRefusalName,
  details: { readonly field?: string; readonly subject?: string } = {},
): RefusalOutcome {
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
