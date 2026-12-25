import type { KeyRecord } from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { isSafeLogicalId } from '../errors/refusal-mapping.ts';

export function isValidKeyRecordShape(value: unknown): value is KeyRecord {
  if (!isPlainObject(value)) return false;
  const raw = value as Record<string, unknown>;
  if (!isSafeLogicalId(raw.keyId, 64)) return false;
  if (!isSafeLogicalId(raw.wikiId, 64)) return false;
  if (!isSafeLogicalId(raw.tenantId, 64)) return false;
  if (
    raw.level !== 'client_no_escrow' &&
    raw.level !== 'client_escrow_wrapped' &&
    raw.level !== 'public'
  ) {
    return false;
  }
  if (raw.state !== 'active' && raw.state !== 'pending_destroy' && raw.state !== 'destroyed') {
    return false;
  }
  if (typeof raw.escrowPresent !== 'boolean') return false;
  if (!isSafeLogicalId(raw.repositoryKeyId, 128)) return false;
  if (raw.repositoryKeySource !== 'client_owned' && raw.repositoryKeySource !== 'public_managed') {
    return false;
  }
  if (
    typeof raw.repositoryKeyGeneration !== 'number' ||
    !Number.isInteger(raw.repositoryKeyGeneration) ||
    raw.repositoryKeyGeneration < 0
  ) {
    return false;
  }
  if (typeof raw.createdAt !== 'string' || raw.createdAt.length === 0) return false;
  if (raw.destroyRequestedAt !== undefined && typeof raw.destroyRequestedAt !== 'string') {
    return false;
  }
  if (raw.destroyedAt !== undefined && typeof raw.destroyedAt !== 'string') return false;
  return true;
}
