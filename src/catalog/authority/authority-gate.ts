import type { AclRow } from '../../identity-tenancy/ports/identity-port.ts';
import type {
  IdentityPort,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  WikiAction,
} from '../ports/catalog-port.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';
import { validateAuthorityShape } from '../index/item-validator.ts';

export async function bindAuthority(input: {
  readonly identity: IdentityPort;
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly action: WikiAction;
}): Promise<Outcome<ResolvedAuthority>> {
  const authorityCheck = validateAuthorityShape(input.authority);
  if (!authorityCheck.ok) return authorityCheck;
  const authority = authorityCheck.value;
  if (authority.wikiId !== input.wikiId) {
    return refuseOutcome('wiki_not_found', { subject: input.wikiId });
  }
  const decision = await input.identity.authorizeAction({
    ctx: input.ctx,
    authority,
    action: input.action,
  });
  if (!decision.ok) {
    return refuseOutcome(decision.refusal, {
      ...(decision.field !== undefined ? { field: decision.field } : {}),
      ...(decision.subject !== undefined ? { subject: decision.subject } : {}),
    });
  }
  if (
    decision.value.allowed !== true ||
    decision.value.action !== input.action ||
    decision.value.wikiId !== input.wikiId ||
    decision.value.tenantId !== authority.tenantId
  ) {
    return refuseOutcome('forbidden', { subject: input.wikiId });
  }
  return okOutcome(authority);
}

export function requirePublicLevel(
  authority: ResolvedAuthority,
): Outcome<ResolvedAuthority> {
  if (authority.encryptionLevel !== 'public') {
    return refuseOutcome('encryption_lift_required', { field: 'encryptionLevel' });
  }
  return okOutcome(authority);
}

export async function requireAclRow(input: {
  readonly identity: IdentityPort;
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly nullRefusal?: 'wiki_not_found' | 'not_published' | 'quarantined';
}): Promise<Outcome<AclRow>> {
  const lookup = await input.identity.getAclRow({
    ctx: input.ctx,
    authority: input.authority,
    wikiId: input.wikiId,
    accountId: input.authority.principalId,
  });
  if (!lookup.ok) {
    return refuseOutcome(lookup.refusal, {
      ...(lookup.field !== undefined ? { field: lookup.field } : {}),
      ...(lookup.subject !== undefined ? { subject: lookup.subject } : {}),
    });
  }
  if (lookup.value.wikiId !== input.wikiId) {
    return refuseOutcome('wiki_not_found', { subject: input.wikiId });
  }
  // Missing ACL rows always read private; the caller maps this to the
  // operation-specific canonical refusal.
  if (lookup.value.row === null) {
    return refuseOutcome(input.nullRefusal ?? 'wiki_not_found', {
      subject: input.wikiId,
    });
  }
  if (lookup.value.row.wikiId !== input.wikiId) {
    return refuseOutcome(input.nullRefusal ?? 'wiki_not_found', {
      subject: input.wikiId,
    });
  }
  return okOutcome(lookup.value.row);
}
