import type {
  Principal,
  ResolvedAuthority,
  AuthMethod,
  ExternalOperationContext,
  SessionAuthContext,
  AuthContext,
} from '../ports/service-surface-port.ts';

export function principalFromAuthority(authority: ResolvedAuthority): Principal {
  return {
    accountId: authority.principalId,
    accountKind: 'local',
    authMethod: authority.authMethod,
    ...(authority.capabilityGrantId !== undefined
      ? { deviceId: undefined }
      : {}),
  };
}

export function sessionAuthContext(input: {
  readonly ctx: ExternalOperationContext;
  readonly principal: Principal;
  readonly authMethod: AuthMethod;
  readonly sessionRef: string;
  readonly expiresAt?: string;
}): SessionAuthContext {
  return {
    ctx: input.ctx,
    principal: input.principal,
    authMethod: input.authMethod,
    sessionRef: input.sessionRef,
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  };
}

export function isValidSessionAuthContext(value: unknown): value is SessionAuthContext {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.sessionRef !== 'string' || v.sessionRef.length === 0) return false;
  if (typeof v.authMethod !== 'string') return false;
  if (typeof v.ctx !== 'object' || v.ctx === null) return false;
  if (typeof v.principal !== 'object' || v.principal === null) return false;
  return true;
}

export function isValidAuthContext(value: unknown): value is AuthContext {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.principal !== 'object' || v.principal === null) return false;
  if (typeof v.authority !== 'object' || v.authority === null) return false;
  if (typeof v.authMethod !== 'string') return false;
  const authority = v.authority as Record<string, unknown>;
  return (
    typeof authority.authorityRef === 'string' &&
    typeof authority.principalId === 'string' &&
    typeof authority.tenantId === 'string' &&
    typeof authority.wikiId === 'string' &&
    typeof authority.role === 'string' &&
    typeof authority.encryptionLevel === 'string'
  );
}
