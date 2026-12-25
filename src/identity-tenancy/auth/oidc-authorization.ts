import type { Clock, IdSource, TokenSource } from '../../shared/clock.ts';
import { OIDC_AUTH_TTL_MS } from '../constants.ts';
import { sha256Hex } from '../crypto.ts';
import type {
  OidcAuthorizationPurpose,
  OidcAuthorizationStart,
} from '../ports/identity-port.ts';
import type {
  InMemoryControlPlaneStore,
  StoredOidcAuthorization,
} from '../storage/control-plane.ts';

export class OidcAuthorizationStore {
  readonly #store: InMemoryControlPlaneStore;
  readonly #clock: Clock;
  readonly #idSource: IdSource;
  readonly #tokenSource: TokenSource;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    clock: Clock;
    idSource: IdSource;
    tokenSource: TokenSource;
  }) {
    this.#store = deps.store;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
    this.#tokenSource = deps.tokenSource;
  }

  async begin(input: {
    providerId: string;
    purpose: OidcAuthorizationPurpose;
    browserBinding: string;
    sessionRef?: string;
    accountId?: string;
  }): Promise<OidcAuthorizationStart> {
    const now = this.#clock.now();
    const authorizationId = this.#idSource.next('auth');
    const state = this.#tokenSource.randomOpaqueToken(32);
    const nonce = this.#tokenSource.randomOpaqueToken(32);
    const expiresAt = new Date(now.getTime() + OIDC_AUTH_TTL_MS).toISOString();
    const record: StoredOidcAuthorization = {
      authorizationId,
      providerId: input.providerId,
      purpose: input.purpose,
      ...(input.sessionRef !== undefined ? { sessionRef: input.sessionRef } : {}),
      ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
      browserBindingHash: sha256Hex(input.browserBinding),
      stateHash: sha256Hex(state),
      nonceHash: sha256Hex(nonce),
      createdAt: now.toISOString(),
      expiresAt,
    };
    this.#store.putOidcAuthorization(record);
    return {
      authorizationId,
      providerId: input.providerId,
      purpose: input.purpose,
      state,
      nonce,
      expiresAt,
    };
  }

  findUsable(input: {
    providerId: string;
    purpose: OidcAuthorizationPurpose;
    callback: { state: string; browserBinding: string };
    sessionRef?: string;
    accountId?: string;
    now: Date;
  }): StoredOidcAuthorization | undefined {
    const record = this.#store.getOidcAuthorizationByStateHash(sha256Hex(input.callback.state));
    if (!record) return undefined;
    if (record.consumedAt !== undefined) return undefined;
    if (Date.parse(record.expiresAt) <= input.now.getTime()) return undefined;
    if (record.providerId !== input.providerId) return undefined;
    if (record.purpose !== input.purpose) return undefined;
    if (sha256Hex(input.callback.browserBinding) !== record.browserBindingHash) return undefined;
    if (record.purpose === 'link') {
      if (record.sessionRef === undefined || record.sessionRef !== input.sessionRef) return undefined;
      if (record.accountId === undefined || record.accountId !== input.accountId) return undefined;
    } else {
      if (record.sessionRef !== undefined) return undefined;
    }
    return record;
  }

  consume(record: StoredOidcAuthorization, now: Date): StoredOidcAuthorization | undefined {
    const current = this.#store.getOidcAuthorizationByStateHash(record.stateHash);
    if (!current) return undefined;
    if (current.consumedAt !== undefined) return undefined;
    if (Date.parse(current.expiresAt) <= now.getTime()) return undefined;
    return this.#store.consumeOidcAuthorization(current.authorizationId, now.toISOString());
  }
}
