import type {
  KeyCustodyPort,
  KeyRecord,
  OperationContext,
  Outcome,
  ResolvedAuthority,
} from '../ports/catalog-port.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';

// Metadata-only key check. Never calls releaseEscrowKey and never unwraps or
// inspects key material. Public-level wikis never require a key for access; an
// unavailable/destroyed key record still propagates key_unavailable so callers
// never operate on inconsistent metadata.
export async function checkKeyMetadata(input: {
  readonly keyCustody: KeyCustodyPort;
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
}): Promise<Outcome<KeyRecord | null>> {
  const result = await input.keyCustody.getKeyRecord({
    ctx: input.ctx,
    authority: input.authority,
  });
  if (!result.ok) {
    return refuseOutcome(result.refusal, {
      ...(result.field !== undefined ? { field: result.field } : {}),
      ...(result.subject !== undefined ? { subject: result.subject } : {}),
    });
  }
  const record: KeyRecord | null = result.value as KeyRecord | null;
  if (
    record === null ||
    typeof record !== 'object' ||
    record.wikiId !== input.authority.wikiId ||
    record.tenantId !== input.authority.tenantId
  ) {
    return refuseOutcome('key_unavailable', { subject: 'wiki' });
  }
  if (record.state !== 'active') {
    return refuseOutcome('key_unavailable', { subject: 'wiki' });
  }
  return okOutcome(record);
}
