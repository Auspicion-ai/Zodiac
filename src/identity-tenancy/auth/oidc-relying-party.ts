import type { Clock, TokenSource } from '../../shared/clock.ts';
import { isPlainObject, type PlainObject } from '../../shared/validation.ts';
import { sha256Hex } from '../crypto.ts';
import { assertOperationActive, OperationCancelledError } from '../operation-scope.ts';
import {
  assertAllowedKeys,
  BROWSER_BINDING_MAX_BYTES,
  OperationGuard,
  refuse,
  readEnum,
  readPlainObject,
  readString,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  AuthenticatedSession,
  OidcAuthorizationPurpose,
  OidcAuthorizationStart,
  OidcCallbackPayload,
  OidcLinkRecord,
  OperationContext,
  Outcome,
} from '../ports/identity-port.ts';
import type { InMemoryControlPlaneStore } from '../storage/control-plane.ts';
import type { AccountService } from './accounts.ts';
import type { OidcAuthorizationStore } from './oidc-authorization.ts';

export interface OidcVerifiedClaims {
  readonly providerId: string;
  readonly subject: string;
  readonly nonce: string;
}

export type OidcVerifierResult =
  | { readonly ok: true; readonly value: OidcVerifiedClaims }
  | { readonly ok: false };

export interface OidcCallbackVerifier {
  verify(input: {
    providerId: string;
    callback: OidcCallbackPayload;
  }): Promise<OidcVerifierResult>;
}

export class FailClosedOidcCallbackVerifier implements OidcCallbackVerifier {
  async verify(): Promise<OidcVerifierResult> {
    return { ok: false };
  }
}

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

function parseCallbackField(
  callback: PlainObject,
  key: 'code' | 'state' | 'browserBinding',
): string {
  const value = callback[key];
  const max = key === 'browserBinding' ? BROWSER_BINDING_MAX_BYTES : 4096;
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    Buffer.byteLength(value, 'utf8') > max ||
    /[\0\r\n]/.test(value)
  ) {
    refuse('unauthenticated', { field: `callback.${key}` });
  }
  return value;
}

function validateCallbackPayload(raw: PlainObject): OidcCallbackPayload {
  const callback = readPlainObject(raw, 'callback', { required: true }) as PlainObject;
  assertAllowedKeys(callback, ['code', 'state', 'browserBinding'], 'callback');
  const state = parseCallbackField(callback, 'state');
  const browserBinding = parseCallbackField(callback, 'browserBinding');
  const code = parseCallbackField(callback, 'code');
  return { code, state, browserBinding };
}

type BeginParsed = {
  providerId: string;
  purpose: OidcAuthorizationPurpose;
  browserBinding: string;
  sessionRef?: string;
};

type CallbackParsed = { providerId: string; callback: OidcCallbackPayload };
type LinkParsed = { sessionRef: string; providerId: string; callback: OidcCallbackPayload };

export class OidcRelyingParty {
  readonly #store: InMemoryControlPlaneStore;
  readonly #accounts: AccountService;
  readonly #authStore: OidcAuthorizationStore;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #tokenSource: TokenSource;
  readonly #verifiers = new Map<string, OidcCallbackVerifier>();
  readonly #configuredProviders: ReadonlySet<string>;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    accounts: AccountService;
    authStore: OidcAuthorizationStore;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    tokenSource: TokenSource;
    verifier?: OidcCallbackVerifier;
    configuredProviders?: readonly string[];
    providers?: readonly { readonly providerId: string; readonly verifier: OidcCallbackVerifier }[];
  }) {
    this.#store = deps.store;
    this.#accounts = deps.accounts;
    this.#authStore = deps.authStore;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#tokenSource = deps.tokenSource;
    const configured = new Set<string>();
    for (const provider of deps.providers ?? []) {
      configured.add(provider.providerId);
      this.#verifiers.set(provider.providerId, provider.verifier);
    }
    for (const providerId of deps.configuredProviders ?? []) {
      configured.add(providerId);
      if (deps.verifier !== undefined && !this.#verifiers.has(providerId)) {
        this.#verifiers.set(providerId, deps.verifier);
      }
    }
    this.#configuredProviders = configured;
  }

  #isConfiguredProvider(providerId: string): boolean {
    return this.#configuredProviders.has(providerId);
  }

  #verifierFor(providerId: string): OidcCallbackVerifier {
    return this.#verifiers.get(providerId) ?? new FailClosedOidcCallbackVerifier();
  }

  async beginOidcAuthorization(raw: unknown): Promise<Outcome<OidcAuthorizationStart>> {
    const spec: OperationSpec<PlainObject, BeginParsed> = {
      allowedKeys: ['ctx', 'providerId', 'purpose', 'browserBinding', 'sessionRef'],
      requiredKeys: ['ctx', 'providerId', 'purpose', 'browserBinding'],
      validate: (input) => {
        const providerId = readString(input, 'providerId', { safeId: true, maxBytes: 128 }) as string;
        if (!this.#isConfiguredProvider(providerId)) {
          refuse('validation_error', { field: 'providerId', detail: { reason: 'unconfigured_provider' } });
        }
        const purpose = readEnum<OidcAuthorizationPurpose>(input, 'purpose', ['login', 'link']) as OidcAuthorizationPurpose;
        const browserBinding = readString(input, 'browserBinding', {
          maxBytes: BROWSER_BINDING_MAX_BYTES,
        }) as string;
        if (/[\0\r\n]/.test(browserBinding)) {
          refuse('validation_error', { field: 'browserBinding' });
        }
        const sessionRef = readString(input, 'sessionRef', {
          required: false,
          safeId: true,
          maxBytes: 256,
        });
        if (purpose === 'link' && sessionRef === undefined) {
          refuse('validation_error', { field: 'sessionRef' });
        }
        if (purpose === 'login' && sessionRef !== undefined) {
          refuse('validation_error', { field: 'sessionRef' });
        }
        return {
          providerId,
          purpose,
          browserBinding,
          ...(sessionRef !== undefined ? { sessionRef } : {}),
        };
      },
    };
    return this.#guard.run('beginOidcAuthorization', raw, spec, async (ctx, input) => {
      let accountId: string | undefined;
      if (input.purpose === 'link') {
        const session = await this.#accounts.getActiveSession(input.sessionRef as string, this.#clock.now());
        if (!session) refuse('unauthenticated', { subject: 'session' });
        accountId = session.accountId;
      }
      const start = await this.#authStore.begin({
        providerId: input.providerId,
        purpose: input.purpose,
        browserBinding: input.browserBinding,
        ...(input.sessionRef !== undefined ? { sessionRef: input.sessionRef } : {}),
        ...(accountId !== undefined ? { accountId } : {}),
      });
      this.#logger.audit({
        operation: 'beginOidcAuthorization',
        ids: idsOf(ctx),
        subject: start.authorizationId,
        detail: { providerId: input.providerId, purpose: input.purpose },
      });
      return start;
    });
  }

  async authenticateOidcCallback(raw: unknown): Promise<Outcome<AuthenticatedSession>> {
    const spec: OperationSpec<PlainObject, CallbackParsed> = {
      allowedKeys: ['ctx', 'providerId', 'callback'],
      requiredKeys: ['ctx', 'providerId', 'callback'],
      validate: (input) => {
        const providerId = readString(input, 'providerId', { safeId: true, maxBytes: 128 }) as string;
        if (!this.#isConfiguredProvider(providerId)) {
          refuse('unauthenticated', { field: 'providerId', detail: { reason: 'unconfigured_provider' } });
        }
        const callback = validateCallbackPayload(input);
        return { providerId, callback };
      },
    };
    return this.#guard.run('authenticateOidcCallback', raw, spec, async (ctx, input) => {
      const now = this.#clock.now();
      const record = this.#authStore.findUsable({
        providerId: input.providerId,
        purpose: 'login',
        callback: input.callback,
        now,
      });
      if (!record) {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'authorization_state' } });
      }
      const claims = await this.#verifyCallback(input.providerId, input.callback);
      if (sha256Hex(claims.nonce) !== record.nonceHash) {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'nonce' } });
      }
      const link = this.#store.getOidcLink(input.providerId, claims.subject);
      if (!link) {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'unlinked_subject' } });
      }
      const account = this.#accounts.getAccount(link.accountId);
      if (!account || account.state !== 'active') {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'account' } });
      }
      const refreshed = this.#authStore.findUsable({
        providerId: input.providerId,
        purpose: 'login',
        callback: input.callback,
        now,
      });
      if (!refreshed) {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'authorization_state' } });
      }
      const consumed = this.#authStore.consume(refreshed, now);
      if (!consumed) {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'authorization_state' } });
      }
      const session = await this.#accounts.issueSession(account, 'oidc');
      this.#logger.audit({
        operation: 'authenticateOidcCallback',
        ids: idsOf(ctx),
        subject: account.accountId,
        detail: { authMethod: 'oidc' },
      });
      return session;
    });
  }

  async linkOidcSubject(raw: unknown): Promise<Outcome<OidcLinkRecord>> {
    const spec: OperationSpec<PlainObject, LinkParsed> = {
      allowedKeys: ['ctx', 'sessionRef', 'providerId', 'callback'],
      requiredKeys: ['ctx', 'sessionRef', 'providerId', 'callback'],
      validate: (input) => {
        const sessionRef = readString(input, 'sessionRef', { safeId: true, maxBytes: 256 }) as string;
        const providerId = readString(input, 'providerId', { safeId: true, maxBytes: 128 }) as string;
        if (!this.#isConfiguredProvider(providerId)) {
          refuse('unauthenticated', { field: 'providerId', detail: { reason: 'unconfigured_provider' } });
        }
        const callback = validateCallbackPayload(input);
        return { sessionRef, providerId, callback };
      },
    };
    return this.#guard.run('linkOidcSubject', raw, spec, async (ctx, input) => {
      const now = this.#clock.now();
      const session = await this.#accounts.getActiveSession(input.sessionRef, now);
      if (!session) refuse('unauthenticated', { subject: 'session' });
      const record = this.#authStore.findUsable({
        providerId: input.providerId,
        purpose: 'link',
        callback: input.callback,
        sessionRef: input.sessionRef,
        accountId: session.accountId,
        now,
      });
      if (!record) {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'authorization_state' } });
      }
      const claims = await this.#verifyCallback(input.providerId, input.callback);
      if (sha256Hex(claims.nonce) !== record.nonceHash) {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'nonce' } });
      }
      const existing = this.#store.getOidcLink(input.providerId, claims.subject);
      if (existing && existing.accountId !== session.accountId) {
        refuse('forbidden', { subject: 'oidc.subject' });
      }
      const refreshed = this.#authStore.findUsable({
        providerId: input.providerId,
        purpose: 'link',
        callback: input.callback,
        sessionRef: input.sessionRef,
        accountId: session.accountId,
        now,
      });
      if (!refreshed) {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'authorization_state' } });
      }
      const consumed = this.#authStore.consume(refreshed, now);
      if (!consumed) {
        refuse('unauthenticated', { field: 'callback', detail: { reason: 'authorization_state' } });
      }
      if (existing && existing.accountId === session.accountId) {
        this.#logger.audit({
          operation: 'linkOidcSubject',
          ids: idsOf(ctx),
          subject: session.accountId,
          detail: { providerId: input.providerId, idempotent: true },
        });
        return existing;
      }
      const link: OidcLinkRecord = {
        providerId: input.providerId,
        subject: claims.subject,
        accountId: session.accountId,
        linkedAt: now.toISOString(),
      };
      this.#store.putOidcLink(link);
      this.#logger.audit({
        operation: 'linkOidcSubject',
        ids: idsOf(ctx),
        subject: session.accountId,
        detail: { providerId: input.providerId },
      });
      return link;
    });
  }

  async #verifyCallback(
    providerId: string,
    callback: OidcCallbackPayload,
  ): Promise<OidcVerifiedClaims> {
    let result: OidcVerifierResult;
    try {
      const verifier = this.#verifierFor(providerId);
      assertOperationActive();
      result = await verifier.verify({ providerId, callback });
      assertOperationActive();
    } catch (error) {
      if (error instanceof OperationCancelledError) throw error;
      refuse('unauthenticated', { field: 'callback', detail: { reason: 'provider' } });
    }
    if (!result.ok) {
      refuse('unauthenticated', { field: 'callback', detail: { reason: 'provider' } });
    }
    const value = result.value;
    if (
      value.providerId !== providerId ||
      typeof value.subject !== 'string' ||
      value.subject.trim().length === 0 ||
      Buffer.byteLength(value.subject, 'utf8') > 512 ||
      typeof value.nonce !== 'string' ||
      value.nonce.trim().length === 0
    ) {
      refuse('unauthenticated', { field: 'callback', detail: { reason: 'claims' } });
    }
    return value;
  }

}
