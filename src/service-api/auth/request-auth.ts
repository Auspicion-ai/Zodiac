import type {
  AuthCredential,
  AuthContext,
  ExternalOperationContext,
  Outcome,
  SessionAuthContext,
} from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type {
  IdentityPort,
  Principal,
  ResolvedAuthority,
} from '../../identity-tenancy/ports/identity-port.ts';
import { normalizeOutcome } from '../errors/refusal-mapping.ts';

const SAFE_TOKEN_PATTERN = /^[^\s\u0000-\u001f]+$/;

function isBoundedToken(value: unknown, maxBytes: number): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (Buffer.byteLength(value, 'utf8') > maxBytes) return false;
  return SAFE_TOKEN_PATTERN.test(value);
}

function principalForAuthority(authority: ResolvedAuthority): Principal {
  return {
    accountId: authority.principalId,
    accountKind: 'local',
    authMethod: authority.authMethod,
  };
}

export class RequestAuthenticator {
  readonly identity: IdentityPort;
  readonly limits: LimitsAdapter;

  constructor(identity: IdentityPort, limits: LimitsAdapter) {
    this.identity = identity;
    this.limits = limits;
  }

  async authenticate(input: {
    readonly ctx: ExternalOperationContext;
    readonly credential?: AuthCredential;
    readonly targetWikiId?: string;
    readonly preAuth: boolean;
  }): Promise<Outcome<{ auth?: AuthContext; sessionAuth?: SessionAuthContext }>> {
    const credential = input.credential;
    if (credential === undefined) {
      if (input.preAuth) return { ok: true, value: {} };
      return { ok: false, refusal: 'unauthenticated', field: 'credential' };
    }
    if (typeof credential !== 'object' || credential === null) {
      return { ok: false, refusal: 'unauthenticated', field: 'credential' };
    }
    const kind = (credential as { kind?: unknown }).kind;
    if (kind === 'device_token') {
      const token = (credential as { token?: unknown }).token;
      if (!isBoundedToken(token, this.limits.deviceTokenBytesMax())) {
        return { ok: false, refusal: 'unauthenticated', field: 'token' };
      }
      const sessionOutcome = normalizeOutcome<{
        sessionRef: string;
        principal: Principal;
        expiresAt: string;
      }>(await this.identity.authenticateDeviceToken({ ctx: input.ctx, token }));
      if (!sessionOutcome.ok) {
        if (sessionOutcome.field === undefined && sessionOutcome.subject === undefined) {
          return { ok: false, refusal: sessionOutcome.refusal, field: 'token' };
        }
        return sessionOutcome;
      }
      const session = sessionOutcome.value;
      if (
        typeof session !== 'object' ||
        session === null ||
        typeof session.sessionRef !== 'string' ||
        session.sessionRef.length === 0 ||
        typeof session.principal !== 'object' ||
        session.principal === null
      ) {
        return { ok: false, refusal: 'internal_error' };
      }
      const sessionAuth: SessionAuthContext = {
        ctx: input.ctx,
        principal: session.principal,
        authMethod: 'device_token',
        sessionRef: session.sessionRef,
        ...(typeof session.expiresAt === 'string' ? { expiresAt: session.expiresAt } : {}),
      };
      if (input.targetWikiId === undefined) {
        return { ok: true, value: { sessionAuth } };
      }
      const authorityOutcome = normalizeOutcome<ResolvedAuthority>(
        await this.identity.resolveAuthority({
          ctx: input.ctx,
          sessionRef: session.sessionRef,
          wikiId: input.targetWikiId,
        }),
      );
      if (!authorityOutcome.ok) {
        if (authorityOutcome.field === undefined && authorityOutcome.subject === undefined) {
          return { ok: false, refusal: authorityOutcome.refusal, field: 'credential' };
        }
        return authorityOutcome;
      }
      const authority = authorityOutcome.value;
      if (
        typeof authority !== 'object' ||
        authority === null ||
        typeof authority.wikiId !== 'string' ||
        typeof authority.authorityRef !== 'string'
      ) {
        return { ok: false, refusal: 'internal_error' };
      }
      if (authority.wikiId !== input.targetWikiId) {
        return { ok: false, refusal: 'wiki_not_found', subject: 'wikiId' };
      }
      const auth: AuthContext = {
        principal: session.principal,
        authority,
        authMethod: 'device_token',
        sessionRef: session.sessionRef,
      };
      return { ok: true, value: { auth, sessionAuth } };
    }
    if (kind === 'session') {
      const sessionRef = (credential as { sessionRef?: unknown }).sessionRef;
      if (!isBoundedToken(sessionRef, this.limits.capabilityTokenBytesMax())) {
        return { ok: false, refusal: 'unauthenticated', field: 'credential' };
      }
      if (input.targetWikiId === undefined) {
        const bound = await this.bindSession({
          ctx: input.ctx,
          credential: { kind: 'session', sessionRef },
        });
        if (!bound.ok) return bound;
        return { ok: true, value: { sessionAuth: bound.value } };
      }
      const authorityOutcome = normalizeOutcome<ResolvedAuthority>(
        await this.identity.resolveAuthority({
          ctx: input.ctx,
          sessionRef,
          wikiId: input.targetWikiId,
        }),
      );
      if (!authorityOutcome.ok) {
        if (authorityOutcome.field === undefined && authorityOutcome.subject === undefined) {
          return { ok: false, refusal: authorityOutcome.refusal, field: 'credential' };
        }
        return authorityOutcome;
      }
      const authority = authorityOutcome.value;
      if (
        typeof authority !== 'object' ||
        authority === null ||
        typeof authority.wikiId !== 'string' ||
        typeof authority.authorityRef !== 'string'
      ) {
        return { ok: false, refusal: 'internal_error' };
      }
      if (authority.wikiId !== input.targetWikiId) {
        return { ok: false, refusal: 'wiki_not_found', subject: 'wikiId' };
      }
      const principal = principalForAuthority(authority);
      const auth: AuthContext = {
        principal,
        authority,
        authMethod: authority.authMethod,
        sessionRef,
      };
      const sessionAuth: SessionAuthContext = {
        ctx: input.ctx,
        principal,
        authMethod: authority.authMethod,
        sessionRef,
        expiresAt: authority.expiresAt,
      };
      return { ok: true, value: { auth, sessionAuth } };
    }
    if (kind === 'capability_token') {
      const token = (credential as { token?: unknown }).token;
      const wikiId = (credential as { wikiId?: unknown }).wikiId;
      if (
        !isBoundedToken(token, this.limits.capabilityTokenBytesMax()) ||
        typeof wikiId !== 'string' ||
        wikiId.trim().length === 0
      ) {
        return { ok: false, refusal: 'capability_invalid', field: 'capabilityToken' };
      }
      if (input.targetWikiId !== undefined && input.targetWikiId !== wikiId) {
        return { ok: false, refusal: 'wiki_not_found', subject: 'wikiId' };
      }
      const resolvedOutcome = normalizeOutcome<{
        grantId: string;
        wikiId: string;
        authority: ResolvedAuthority;
      }>(await this.identity.verifyCapabilityGrant({ ctx: input.ctx, wikiId, token }));
      if (!resolvedOutcome.ok) {
        if (resolvedOutcome.field === undefined && resolvedOutcome.subject === undefined) {
          return { ok: false, refusal: resolvedOutcome.refusal, field: 'capabilityToken' };
        }
        return resolvedOutcome;
      }
      const resolved = resolvedOutcome.value;
      if (
        typeof resolved !== 'object' ||
        resolved === null ||
        typeof resolved.grantId !== 'string' ||
        resolved.grantId.length === 0 ||
        typeof resolved.authority !== 'object' ||
        resolved.authority === null ||
        typeof resolved.authority.wikiId !== 'string' ||
        typeof resolved.authority.authorityRef !== 'string'
      ) {
        return { ok: false, refusal: 'internal_error' };
      }
      if (resolved.wikiId !== wikiId || resolved.authority.wikiId !== wikiId) {
        return { ok: false, refusal: 'wiki_not_found', subject: 'wikiId' };
      }
      const auth: AuthContext = {
        principal: principalForAuthority(resolved.authority),
        authority: resolved.authority,
        authMethod: resolved.authority.authMethod,
        capabilityGrantId: resolved.grantId,
      };
      return { ok: true, value: { auth } };
    }
    return { ok: false, refusal: 'unauthenticated', field: 'credential' };
  }

  async bindSession(input: {
    readonly ctx: ExternalOperationContext;
    readonly credential: Extract<AuthCredential, { kind: 'session' | 'device_token' }>;
  }): Promise<Outcome<SessionAuthContext>> {
    const credential = input.credential as unknown;
    if (typeof credential !== 'object' || credential === null) {
      return { ok: false, refusal: 'unauthenticated', field: 'credential' };
    }
    const kind = (credential as { kind?: unknown }).kind;
    if (kind === 'device_token') {
      const token = (credential as { token?: unknown }).token;
      if (!isBoundedToken(token, this.limits.deviceTokenBytesMax())) {
        return { ok: false, refusal: 'unauthenticated', field: 'token' };
      }
      const sessionOutcome = normalizeOutcome<{
        sessionRef: string;
        principal: Principal;
        expiresAt: string;
      }>(await this.identity.authenticateDeviceToken({ ctx: input.ctx, token }));
      if (!sessionOutcome.ok) {
        if (sessionOutcome.field === undefined && sessionOutcome.subject === undefined) {
          return { ok: false, refusal: sessionOutcome.refusal, field: 'token' };
        }
        return sessionOutcome;
      }
      const session = sessionOutcome.value;
      if (
        typeof session !== 'object' ||
        session === null ||
        typeof session.sessionRef !== 'string' ||
        session.sessionRef.length === 0 ||
        typeof session.principal !== 'object' ||
        session.principal === null
      ) {
        return { ok: false, refusal: 'internal_error' };
      }
      return {
        ok: true,
        value: {
          ctx: input.ctx,
          principal: session.principal,
          authMethod: 'device_token',
          sessionRef: session.sessionRef,
          ...(typeof session.expiresAt === 'string' ? { expiresAt: session.expiresAt } : {}),
        },
      };
    }
    if (kind === 'session') {
      const sessionRef = (credential as { sessionRef?: unknown }).sessionRef;
      if (!isBoundedToken(sessionRef, this.limits.capabilityTokenBytesMax())) {
        return { ok: false, refusal: 'unauthenticated', field: 'credential' };
      }
      const principal: Principal = {
        accountId: 'bound-session',
        accountKind: 'local',
        authMethod: 'local_password',
      };
      return {
        ok: true,
        value: {
          ctx: input.ctx,
          principal,
          authMethod: 'local_password',
          sessionRef,
        },
      };
    }
    return { ok: false, refusal: 'unauthenticated', field: 'credential' };
  }
}
