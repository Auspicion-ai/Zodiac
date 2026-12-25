import type {
  AuthorizationDecision,
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  TenantRecord,
  WikiAction,
} from '../interface.ts';
import type { Outcome } from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import {
  REQUEST_TIMEOUT_MS,
  withTimeout,
  type OperationDeadline,
} from '../bounds/limits.ts';
import {
  isOutcome,
  ok,
  refuse,
  safeObjectSnapshot,
  safeSubject,
} from '../errors/refusal-mapping.ts';

export function validateResolvedAuthority(value: unknown): value is ResolvedAuthority {
  try {
    const raw = safeObjectSnapshot(value);
    if (raw === undefined) return false;
    for (const key of [
      'authorityRef',
      'principalId',
      'tenantId',
      'wikiId',
      'issuedAt',
      'expiresAt',
    ]) {
      if (typeof raw[key] !== 'string' || (raw[key] as string).length === 0) return false;
    }
    if (typeof raw.authorityRef !== 'string' || raw.authorityRef.length > 128) return false;
    if (typeof raw.principalId !== 'string' || raw.principalId.length > 128) return false;
    if (typeof raw.issuedAt !== 'string' || raw.issuedAt.length > 64) return false;
    if (typeof raw.expiresAt !== 'string' || raw.expiresAt.length > 64) return false;
    if (!safeSubject(raw.tenantId)) return false;
    if (!safeSubject(raw.wikiId)) return false;
    if (raw.role !== 'owner' && raw.role !== 'editor' && raw.role !== 'viewer') return false;
    if (
      raw.encryptionLevel !== 'client_no_escrow' &&
      raw.encryptionLevel !== 'client_escrow_wrapped' &&
      raw.encryptionLevel !== 'public'
    ) {
      return false;
    }
    if (
      raw.authMethod !== 'device_token' &&
      raw.authMethod !== 'local_password' &&
      raw.authMethod !== 'oidc'
    ) {
      return false;
    }
    if (
      raw.capabilityGrantId !== undefined &&
      (typeof raw.capabilityGrantId !== 'string' || raw.capabilityGrantId.length > 128)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function callPortOutcome<T>(
  call: () => Promise<{ readonly ok: boolean; readonly refusal?: string; readonly field?: string; readonly subject?: string; readonly value?: T }>,
  timeoutMs: number,
  failureField: string,
  deadline?: OperationDeadline,
): Promise<Outcome<T>> {
  const remaining = deadline !== undefined ? Math.min(timeoutMs, deadline.remaining()) : timeoutMs;
  if (remaining <= 0) return refuse<T>('internal_error', { field: failureField });
  try {
    const result = await withTimeout(
      Promise.resolve().then(call),
      remaining,
      () => refuse<T>('internal_error', { field: failureField }),
    );
    if (!isOutcome(result)) {
      return refuse<T>('internal_error', { field: failureField });
    }
    return result as Outcome<T>;
  } catch {
    return refuse<T>('internal_error', { field: failureField });
  }
}

export class AuthorityGate {
  readonly #identity: IdentityPort;
  readonly #timeoutMs: number;

  constructor(identity: IdentityPort, timeoutMs: number = REQUEST_TIMEOUT_MS) {
    this.#identity = identity;
    this.#timeoutMs = timeoutMs;
  }

  isOwner(authority: ResolvedAuthority): boolean {
    return authority.role === 'owner';
  }

  authorize(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    action: WikiAction,
    deadline?: OperationDeadline,
  ): Promise<Outcome<AuthorizationDecision>> {
    return callPortOutcome(
      () => this.#identity.authorizeAction({ ctx, authority, action }),
      this.#timeoutMs,
      'authority',
      deadline,
    );
  }

  getTenantRecord(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    tenantId: string,
    deadline?: OperationDeadline,
  ): Promise<Outcome<TenantRecord>> {
    return callPortOutcome(
      () => this.#identity.getTenantRecord({ ctx, authority, tenantId }),
      this.#timeoutMs,
      'tenant',
      deadline,
    );
  }

  requestTenantDeletion(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    tenantId: string,
    deadline?: OperationDeadline,
  ): Promise<Outcome<TenantRecord>> {
    return callPortOutcome(
      () => this.#identity.requestTenantDeletion({ ctx, authority, tenantId }),
      this.#timeoutMs,
      'identityRequest',
      deadline,
    );
  }
}

export { ok };
