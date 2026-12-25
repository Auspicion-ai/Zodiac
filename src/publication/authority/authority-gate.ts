import type {
  IdentityPort,
  OperationContext,
  Outcome,
  PublicationRefusalName,
  RestoreAuthorization,
  ResolvedAuthority,
  WikiAction,
} from '../ports/publication-port.ts';
import { okOutcome, refuseOutcome, sanitizeRefusal } from '../errors/refusal-mapping.ts';
import type { TimeoutSeam } from '../bounds/timeout.ts';
import { validateWikiActionAuthority } from '../service/input-validation.ts';

export interface AuthorityGateDeps {
  readonly identity: IdentityPort;
  readonly timeout: TimeoutSeam;
}

export class AuthorityGate {
  readonly #identity: IdentityPort;
  readonly #timeout: TimeoutSeam;

  constructor(deps: AuthorityGateDeps) {
    this.#identity = deps.identity;
    this.#timeout = deps.timeout;
  }

  async requireAction(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly action: WikiAction;
    readonly operation: string;
    readonly now: string;
  }): Promise<Outcome<{ readonly authority: ResolvedAuthority }>> {
    const binding = validateWikiActionAuthority(input.authority, input.wikiId, input.now);
    if (!binding.ok) return binding;
    if (this.#timeout.expired(input.operation)) {
      return refuseOutcome('upstream_unavailable', {
        field: 'identity',
        subject: input.wikiId,
      });
    }
    try {
      const decision = await this.#identity.authorizeAction({
        ctx: input.ctx,
        authority: input.authority,
        action: input.action,
      });
      if (!decision.ok) {
        const refusal = sanitizeRefusal(decision.refusal, 'upstream_unavailable');
        if (refusal === 'wiki_not_found') {
          return refuseOutcome(refusal, {
            field: 'wikiId',
            subject: input.wikiId,
          });
        }
        if (refusal === 'forbidden') {
          return refuseOutcome(refusal, {
            field: 'authority',
            subject: input.wikiId,
          });
        }
        return refuseOutcome(refusal, {
          field: 'authority',
          subject: input.wikiId,
        });
      }
      return okOutcome({ authority: input.authority });
    } catch {
      return refuseOutcome('upstream_unavailable', {
        field: 'identity',
        subject: input.wikiId,
      });
    }
  }

  async requireRestoreAuthority(input: {
    readonly restoreAuthorization: RestoreAuthorization;
    readonly restoreId: string;
    readonly affectedWikiIds: readonly string[];
    readonly now: string;
  }): Promise<Outcome<{ readonly restoreAuthorization: RestoreAuthorization }>> {
    const auth = input.restoreAuthorization;
    const forbidden = (): Outcome<never> =>
      refuseOutcome('forbidden', {
        field: 'restoreAuthorization',
        subject: 'restore.authority',
      });
    if (auth.authorityKind !== 'system_operator') return forbidden();
    if (auth.state !== 'active') return forbidden();
    if (auth.restoreId !== input.restoreId) return forbidden();
    if (Date.parse(input.now) > Date.parse(auth.expiresAt)) return forbidden();
    if (input.affectedWikiIds.length === 0) return forbidden();
    if (new Set(input.affectedWikiIds).size !== input.affectedWikiIds.length) return forbidden();
    const requested = [...input.affectedWikiIds].sort();
    const granted = [...auth.affectedWikiIds].sort();
    if (requested.length !== granted.length) return forbidden();
    for (let i = 0; i < requested.length; i += 1) {
      if (requested[i] !== granted[i]) return forbidden();
    }
    return okOutcome({ restoreAuthorization: auth });
  }
}
