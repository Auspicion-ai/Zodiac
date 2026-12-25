import type { EncryptionLevel } from '../../identity-tenancy/ports/identity-port.ts';
import type { Outcome } from '../ports/interlink-port.ts';
import { refuse, ok } from '../errors/refusal-mapping.ts';

// Uses only the authorized/revalidated encryption level decision from identity
// (when supplied) or the publication gate; never the caller-supplied authority
// field before authorization.
export function checkVerifiedDecisionEncryption(
  decision: unknown,
  subject: string,
): Outcome<EncryptionLevel | undefined> {
  let level: unknown;
  try {
    if (decision && typeof decision === 'object') {
      level = (decision as Record<string, unknown>).encryptionLevel;
    }
  } catch {
    return refuse('internal_error', { subject });
  }
  if (level === undefined) return ok(undefined);
  if (level === 'public') return ok('public');
  if (level === 'client_no_escrow' || level === 'client_escrow_wrapped') {
    return refuse('encryption_lift_required', { subject });
  }
  return refuse('encryption_lift_required', { subject });
}
