import type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  WikiAction,
} from '../ports/gnosis-export-port.ts';
import { raiseRefusal } from '../errors/refusal-mapping.ts';

export interface AuthorityGateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export class AuthorityGate {
  readonly #identity: IdentityPort;

  constructor(identity: IdentityPort) {
    this.#identity = identity;
  }

  authorizeRead(input: AuthorityGateInput): Promise<ResolvedAuthority> {
    return this.#authorize('wiki.read', input);
  }

  authorizeWrite(input: AuthorityGateInput): Promise<ResolvedAuthority> {
    return this.#authorize('wiki.write', input);
  }

  async #authorize(action: WikiAction, input: AuthorityGateInput): Promise<ResolvedAuthority> {
    if (input.authority.wikiId !== input.wikiId) {
      raiseRefusal('wiki_not_found', {
        field: 'wikiId',
        subject: 'authority',
        detail: { stage: 'authority' },
      });
    }
    const decision = await this.#identity.authorizeAction({
      ctx: input.ctx,
      authority: input.authority,
      action,
    });
    if (!decision.ok) {
      raiseRefusal(decision.refusal, {
        ...(decision.field !== undefined ? { field: decision.field } : {}),
        subject: decision.subject ?? 'authority',
        detail: { stage: 'authority' },
      });
    }
    const granted = decision.value;
    if (
      granted.allowed !== true ||
      granted.action !== action ||
      granted.wikiId !== input.authority.wikiId ||
      granted.tenantId !== input.authority.tenantId
    ) {
      raiseRefusal('internal_error', {
        subject: 'authority',
        detail: { cause: 'unexpected' },
      });
    }
    return input.authority;
  }
}
