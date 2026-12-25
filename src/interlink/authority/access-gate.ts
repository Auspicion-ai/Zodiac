import type {
  AuthorizationDecision,
  OperationContext,
  ResolvedAuthority,
  WikiAction,
} from '../../identity-tenancy/ports/identity-port.ts';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { Outcome } from '../ports/interlink-port.ts';
import { checkRateLimit, callDependency } from '../errors/operation-support.ts';
import { refuse, sanitizeDependencyRefusal, type RefusalOutcome } from '../errors/refusal-mapping.ts';
import { checkVerifiedDecisionEncryption } from '../eligibility/encryption-gate.ts';

export async function authorizeWikiAction(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  authority: ResolvedAuthority,
  action: WikiAction,
  resource?: string,
): Promise<Outcome<AuthorizationDecision>> {
  const outcome = await callDependency(runtime, operation, () =>
    runtime.identity.authorizeAction({
      ctx,
      authority,
      action,
      ...(resource !== undefined ? { resource } : {}),
    }),
  );
  if (!outcome.ok) {
    return refuse(sanitizeDependencyRefusal(outcome.refusal), {
      ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
      ...(typeof outcome.subject === 'string' ? { subject: outcome.subject } : {}),
    });
  }
  return outcome;
}

export interface SourceAuthorizationFailure {
  readonly ok: false;
  readonly refusal: RefusalOutcome['refusal'];
  readonly field?: string;
  readonly subject: string;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}

export interface SourceAuthorizationSuccess {
  readonly ok: true;
  readonly decision: AuthorizationDecision;
}

// Authorization first (identity revalidates encryption level), then verified
// decision encryption check, then canonical rate limiting keyed by the verified
// tenant/wiki/principal.
export async function authorizeSourceAction(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  authority: ResolvedAuthority,
  action: WikiAction,
  resource: string | undefined,
  subject: string,
): Promise<SourceAuthorizationSuccess | SourceAuthorizationFailure> {
  const authorized = await authorizeWikiAction(runtime, operation, ctx, authority, action, resource);
  if (!authorized.ok) {
    return {
      ok: false,
      refusal: sanitizeDependencyRefusal(authorized.refusal),
      subject,
      ...(typeof authorized.field === 'string' ? { field: authorized.field } : {}),
    };
  }
  const decisionEncryption = checkVerifiedDecisionEncryption(authorized.value, subject);
  if (!decisionEncryption.ok) {
    return {
      ok: false,
      refusal: decisionEncryption.refusal,
      subject,
    };
  }
  const verified = authorized.value;
  const verifiedPrincipal =
    typeof authority.principalId === 'string' && authority.principalId.length > 0
      ? authority.principalId
      : authority.authorityRef;
  if (
    !checkRateLimit(runtime, operation, {
      tenantId: verified.tenantId,
      wikiId: verified.wikiId,
      principalId: verifiedPrincipal,
    })
  ) {
    return { ok: false, refusal: 'rate_limited', subject };
  }
  return { ok: true, decision: verified };
}
