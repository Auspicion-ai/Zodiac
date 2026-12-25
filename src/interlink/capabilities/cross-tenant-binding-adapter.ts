import type {
  CapabilityBindingScope,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingResolved,
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
} from '../../identity-tenancy/ports/identity-port.ts';
import type { Outcome } from '../ports/interlink-port.ts';
import { refuse, sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';

export interface CrossTenantBindingAdapter {
  issue(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly sourceWikiId: string;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
    readonly expiresAt?: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;
  verify(input: {
    readonly ctx: OperationContext;
    readonly token: string;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
  }): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;
  revoke(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly sourceWikiId: string;
    readonly bindingId: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;
}

export class CrossTenantBindingAdapterImpl implements CrossTenantBindingAdapter {
  readonly #identity: IdentityPort;

  constructor(identity: IdentityPort) {
    this.#identity = identity;
  }

  async issue(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly sourceWikiId: string;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
    readonly expiresAt?: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingIssued>> {
    const outcome = await this.#identity.issueCrossTenantCapabilityBinding({
      ctx: input.ctx,
      authority: input.authority,
      sourceWikiId: input.sourceWikiId,
      targetTenantId: input.targetTenantId,
      targetWikiId: input.targetWikiId,
      targetReference: input.targetReference,
      scope: input.scope,
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    });
    return normalizeOutcome(outcome);
  }

  async verify(input: {
    readonly ctx: OperationContext;
    readonly token: string;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
  }): Promise<Outcome<CrossTenantCapabilityBindingResolved>> {
    const outcome = await this.#identity.verifyCrossTenantCapabilityBinding({
      ctx: input.ctx,
      token: input.token,
      targetTenantId: input.targetTenantId,
      targetWikiId: input.targetWikiId,
      targetReference: input.targetReference,
      scope: input.scope,
    });
    return normalizeOutcome(outcome);
  }

  async revoke(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly sourceWikiId: string;
    readonly bindingId: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingRecord>> {
    const outcome = await this.#identity.revokeCrossTenantCapabilityBinding({
      ctx: input.ctx,
      authority: input.authority,
      sourceWikiId: input.sourceWikiId,
      bindingId: input.bindingId,
    });
    return normalizeOutcome(outcome);
  }
}

function normalizeOutcome<T>(outcome: Outcome<T> | unknown): Outcome<T> {
  try {
    if (!outcome || typeof outcome !== 'object') return refuse('internal_error');
    const value = outcome as Record<string, unknown>;
    if (value.ok === true) return { ok: true, value: value.value as T };
    if (value.ok === false) {
      return refuse(sanitizeDependencyRefusal(value.refusal), {
        ...(typeof value.field === 'string' ? { field: value.field } : {}),
        ...(typeof value.subject === 'string' ? { subject: value.subject } : {}),
      });
    }
    return refuse('internal_error');
  } catch {
    return refuse('internal_error');
  }
}
