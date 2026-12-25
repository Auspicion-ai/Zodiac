import type { TenantRecord } from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { isSafeLogicalId } from '../errors/refusal-mapping.ts';

export function isValidTenantRecordShape(value: unknown): value is TenantRecord {
  if (!isPlainObject(value)) return false;
  const raw = value as Record<string, unknown>;
  if (!isSafeLogicalId(raw.tenantId, 64)) return false;
  if (!isSafeLogicalId(raw.wikiId, 64)) return false;
  if (raw.region !== undefined && typeof raw.region !== 'string') return false;
  if (typeof raw.databaseId !== 'string' || raw.databaseId.length === 0) return false;
  if (
    raw.state !== 'provisioning' &&
    raw.state !== 'active' &&
    raw.state !== 'deletion_requested' &&
    raw.state !== 'deleted'
  ) {
    return false;
  }
  if (typeof raw.createdAt !== 'string' || raw.createdAt.length === 0) return false;
  if (raw.deletionRequestedAt !== undefined && typeof raw.deletionRequestedAt !== 'string') {
    return false;
  }
  if (raw.deletedAt !== undefined && typeof raw.deletedAt !== 'string') return false;
  return true;
}
