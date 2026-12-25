import type {
  IdentityPort,
  OperationContext,
  Outcome,
  ResolvedAuthority,
} from '../ports/backup-repository-port.ts';
import { okOutcome, refuseBackup } from '../errors/refusal-mapping.ts';

export interface AclLookupResult {
  readonly present: boolean;
  readonly defaultVisibility: 'private';
}

export interface AclCheck {
  hasAclForPrincipal(
    ctx: OperationContext,
    authority: ResolvedAuthority,
  ): Promise<Outcome<AclLookupResult>>;
}

export class IdentityAclCheck implements AclCheck {
  readonly #identity: IdentityPort;

  constructor(identity: IdentityPort) {
    this.#identity = identity;
  }

  async hasAclForPrincipal(
    ctx: OperationContext,
    authority: ResolvedAuthority,
  ): Promise<Outcome<AclLookupResult>> {
    let lookup;
    try {
      lookup = await this.#identity.getAclRow({
        ctx,
        authority,
        wikiId: authority.wikiId,
        accountId: authority.principalId,
      });
    } catch {
      return refuseBackup('internal_error');
    }
    if (!lookup.ok) {
      return refuseBackup(lookup.refusal, {
        ...(lookup.field !== undefined ? { field: lookup.field } : {}),
        ...(lookup.subject !== undefined ? { subject: lookup.subject } : {}),
      });
    }
    const row = lookup.value.row;
    const present =
      row !== null &&
      typeof row === 'object' &&
      row.wikiId === authority.wikiId &&
      row.accountId === authority.principalId;
    return okOutcome({
      present,
      defaultVisibility: lookup.value.defaultVisibility === 'private' ? 'private' : 'private',
    });
  }
}
