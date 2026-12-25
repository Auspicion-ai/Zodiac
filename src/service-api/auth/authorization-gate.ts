import type {
  AuthContext,
  ExternalOperationContext,
  Outcome,
  ServiceRefusalName,
} from '../ports/service-surface-port.ts';
import type {
  AuthorizationDecision,
  IdentityPort,
  OperationContext,
  WikiAction,
} from '../../identity-tenancy/ports/identity-port.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { normalizeOutcome } from '../errors/refusal-mapping.ts';

export class AuthorizationGate {
  readonly identity: IdentityPort;

  constructor(identity: IdentityPort) {
    this.identity = identity;
  }

  async authorize(input: {
    readonly ctx: OperationContext | ExternalOperationContext;
    readonly auth: AuthContext;
    readonly action: WikiAction;
    readonly resource?: string;
  }): Promise<Outcome<AuthorizationDecision>> {
    if (!isPlainObject(input.auth) || !isPlainObject(input.auth.authority)) {
      return { ok: false, refusal: 'unauthenticated', field: 'credential' };
    }
    const outcome = normalizeOutcome<AuthorizationDecision>(
      await this.identity.authorizeAction({
        ctx: input.ctx,
        authority: input.auth.authority,
        action: input.action,
        ...(input.resource !== undefined ? { resource: input.resource } : {}),
      }),
    );
    if (!outcome.ok) return outcome;
    const decision = outcome.value;
    if (
      !isPlainObject(decision) ||
      decision.allowed !== true ||
      decision.action !== input.action ||
      decision.wikiId !== input.auth.authority.wikiId ||
      decision.tenantId !== input.auth.authority.tenantId
    ) {
      return { ok: false, refusal: 'forbidden', subject: 'wikiId' };
    }
    return outcome;
  }

  async requireOwnerRead(input: {
    readonly ctx: OperationContext | ExternalOperationContext;
    readonly auth: AuthContext;
    readonly action: 'wiki.manage_acl';
    readonly resource?: string;
  }): Promise<Outcome<AuthorizationDecision>> {
    if (input.auth.authority.role !== 'owner') {
      return { ok: false, refusal: 'forbidden', subject: 'wikiId' };
    }
    return this.authorize({
      ctx: input.ctx,
      auth: input.auth,
      action: input.action,
      ...(input.resource !== undefined ? { resource: input.resource } : {}),
    });
  }

  async authorizeOwner(input: {
    readonly ctx: OperationContext | ExternalOperationContext;
    readonly auth: AuthContext;
    readonly action: WikiAction;
    readonly resource?: string;
  }): Promise<Outcome<AuthorizationDecision>> {
    if (input.auth.authority.role !== 'owner') {
      return { ok: false, refusal: 'forbidden', subject: 'wikiId' };
    }
    return this.authorize(input);
  }

  bindWiki(auth: AuthContext, targetWikiId: string): Outcome<true> {
    if (!isPlainObject(auth) || !isPlainObject(auth.authority)) {
      return { ok: false, refusal: 'unauthenticated', field: 'credential' };
    }
    if (auth.authority.wikiId !== targetWikiId) {
      return { ok: false, refusal: 'wiki_not_found', subject: 'wikiId' };
    }
    return { ok: true, value: true };
  }
}

export function forbiddenForRole(
  auth: AuthContext,
  subject: ServiceRefusalName extends never ? never : string = 'wikiId',
): Outcome<never> | undefined {
  if (isPlainObject(auth) && isPlainObject(auth.authority) && auth.authority.role !== 'owner') {
    return { ok: false, refusal: 'forbidden', subject };
  }
  return undefined;
}
