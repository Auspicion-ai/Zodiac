import type { Clock, IdSource, TokenSource } from '../../shared/clock.ts';
import { isPlainObject, type PlainObject } from '../../shared/validation.ts';
import { SESSION_TTL_MS } from '../constants.ts';
import { hashPassword, sha256Hex, verifyPasswordHash } from '../crypto.ts';
import {
  LOGIN_MAX_BYTES,
  OperationGuard,
  PASSWORD_MAX_BYTES,
  refuse,
  readString,
  type OperationSpec,
} from '../guards.ts';
import type { LogIds } from '../logging/redacted-events.ts';
import { assertOperationActive } from '../operation-scope.ts';
import { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  AccountRecord,
  AuthMethod,
  AuthenticatedSession,
  CreateLocalAccountInput,
  LocalAccountAuthInput,
  OperationContext,
  Outcome,
  Principal,
} from '../ports/identity-port.ts';
import type { InMemoryControlPlaneStore, StoredAccount, StoredSession } from '../storage/control-plane.ts';

export function toPublicAccount(account: StoredAccount): AccountRecord {
  const { accountId, login, displayName, kind, state, createdAt, updatedAt } = account;
  return {
    accountId,
    login,
    ...(displayName !== undefined ? { displayName } : {}),
    kind,
    state,
    createdAt,
    updatedAt,
  };
}

function normalizeLogin(login: string): string {
  return login.trim().toLowerCase();
}

type CreateAccountParsed = {
  ctx: OperationContext;
  login: string;
  password: string;
  displayName?: string;
};

type LocalAuthParsed = {
  ctx: OperationContext;
  login: string;
  password: string;
};

export class AccountService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;
  readonly #tokenSource: TokenSource;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
    tokenSource: TokenSource;
  }) {
    this.#store = deps.store;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
    this.#tokenSource = deps.tokenSource;
  }

  async createLocalAccount(raw: unknown): Promise<Outcome<AccountRecord>> {
    const spec: OperationSpec<PlainObject, CreateAccountParsed> = {
      allowedKeys: ['ctx', 'login', 'password', 'displayName'],
      requiredKeys: ['ctx', 'login', 'password'],
      validate: (input) => {
        const login = readString(input, 'login', {
          maxBytes: LOGIN_MAX_BYTES,
          safeId: true,
        }) as string;
        const password = readString(input, 'password', {
          maxBytes: PASSWORD_MAX_BYTES,
          nonEmpty: true,
        }) as string;
        const displayName = readString(input, 'displayName', {
          required: false,
          maxBytes: 256,
          nonEmpty: false,
        });
        const ctx = parseContext(input);
        return {
          ctx,
          login,
          password,
          ...(displayName !== undefined ? { displayName } : {}),
        };
      },
    };
    return this.#guard.run('createLocalAccount', raw, spec, async (ctx, input) => {
      const normalized = normalizeLogin(input.login);
      if (this.#store.getAccountByLogin(normalized)) {
        refuse('validation_error', { field: 'login', detail: { reason: 'duplicate_login' } });
      }
      const now = this.#clock.now().toISOString();
      const accountId = this.#idSource.next('acct');
      const passwordHash = await hashPassword(input.password, this.#tokenSource);
      assertOperationActive();
      const account: StoredAccount = {
        accountId,
        login: normalized,
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        kind: 'local',
        state: 'active',
        createdAt: now,
        updatedAt: now,
        passwordHash,
      };
      this.#store.putAccount(account);
      this.#logger.audit({
        operation: 'createLocalAccount',
        ids: { requestId: ctx.requestId, correlationId: ctx.correlationId },
        subject: accountId,
        detail: { kind: 'local', login: normalized },
      });
      return toPublicAccount(account);
    });
  }

  async createOperatorAccountInternal(input: {
    login: string;
    password: string;
    displayName?: string;
  }): Promise<AccountRecord> {
    const normalized = normalizeLogin(input.login);
    if (this.#store.getAccountByLogin(normalized)) {
      throw new Error('duplicate operator login');
    }
    const now = this.#clock.now().toISOString();
    const accountId = this.#idSource.next('acct');
    const passwordHash = await hashPassword(input.password, this.#tokenSource);
    const account: StoredAccount = {
      accountId,
      login: normalized,
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      kind: 'operator',
      state: 'active',
      createdAt: now,
      updatedAt: now,
      passwordHash,
    };
    this.#store.putAccount(account);
    return toPublicAccount(account);
  }

  async authenticateLocalAccount(raw: unknown): Promise<Outcome<AuthenticatedSession>> {
    const spec: OperationSpec<PlainObject, LocalAuthParsed> = {
      allowedKeys: ['ctx', 'login', 'password'],
      requiredKeys: ['ctx', 'login', 'password'],
      validate: (input) => {
        const ctx = parseContext(input);
        const login = readString(input, 'login', {
          maxBytes: LOGIN_MAX_BYTES,
          safeId: true,
        }) as string;
        const password = readString(input, 'password', {
          maxBytes: PASSWORD_MAX_BYTES,
          nonEmpty: false,
        }) as string;
        if (password.trim().length === 0) {
          refuse('unauthenticated', { field: 'password' });
        }
        return { ctx, login, password };
      },
    };
    return this.#guard.run('authenticateLocalAccount', raw, spec, async (ctx, input) => {
      const account = this.#store.getAccountByLogin(normalizeLogin(input.login));
      if (!account || account.state !== 'active') {
        refuse('unauthenticated', { field: 'login' });
      }
      const passwordOk = await verifyPasswordHash(input.password, account.passwordHash);
      assertOperationActive();
      if (!passwordOk) {
        refuse('unauthenticated', { field: 'password' });
      }
      const session = await this.issueSession(account, 'local_password');
      this.#logger.audit({
        operation: 'authenticateLocalAccount',
        ids: { requestId: ctx.requestId, correlationId: ctx.correlationId },
        subject: account.accountId,
        detail: { authMethod: 'local_password' },
      });
      return session;
    });
  }

  async verifyPassword(accountId: string, password: string): Promise<boolean> {
    const account = this.#store.getAccountById(accountId);
    if (!account || account.state !== 'active') return false;
    return verifyPasswordHash(password, account.passwordHash);
  }

  async issueSession(
    account: StoredAccount,
    method: AuthMethod,
    deviceId?: string,
  ): Promise<AuthenticatedSession> {
    const now = this.#clock.now();
    const sessionRef = this.#idSource.next('sess');
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    const session: StoredSession = {
      sessionRef,
      accountId: account.accountId,
      authMethod: method,
      ...(deviceId !== undefined ? { deviceId } : {}),
      createdAt: now.toISOString(),
      expiresAt,
    };
    this.#store.putSession(session);
    return {
      sessionRef,
      principal: {
        accountId: account.accountId,
        accountKind: account.kind,
        authMethod: method,
        ...(deviceId !== undefined ? { deviceId } : {}),
      },
      expiresAt,
    };
  }

  async getActiveSession(sessionRef: string, now: Date): Promise<StoredSession | null> {
    const session = this.#store.getSession(sessionRef);
    if (!session) return null;
    if (session.revokedAt !== undefined) return null;
    if (Date.parse(session.expiresAt) <= now.getTime()) return null;
    const account = this.#store.getAccountById(session.accountId);
    if (!account || account.state !== 'active') return null;
    if (session.deviceId !== undefined) {
      const device = this.#store.getDeviceById(session.deviceId);
      if (!device || device.state !== 'active' || device.accountId !== session.accountId) return null;
      if (device.expiresAt !== undefined && Date.parse(device.expiresAt) <= now.getTime()) return null;
      if (device.revokedAt !== undefined) return null;
    }
    return session;
  }

  getAccount(accountId: string): StoredAccount | undefined {
    return this.#store.getAccountById(accountId);
  }

  hashTokenForLookup(value: string): string {
    return sha256Hex(value);
  }
}

function parseContext(input: PlainObject): OperationContext {
  const ctx = input['ctx'];
  if (!isPlainObject(ctx)) {
    refuse('validation_error', { field: 'ctx' });
  }
  const requestId = ctx['requestId'];
  const correlationId = ctx['correlationId'];
  const surface = ctx['surface'];
  if (
    typeof requestId !== 'string' ||
    typeof correlationId !== 'string' ||
    (surface !== 'http' && surface !== 'mcp' && surface !== 'internal')
  ) {
    refuse('validation_error', { field: 'ctx' });
  }
  return { requestId, correlationId, surface };
}

export function buildLogIds(ctx: OperationContext): LogIds {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

export function buildPrincipal(account: StoredAccount, method: AuthMethod, deviceId?: string): Principal {
  return {
    accountId: account.accountId,
    accountKind: account.kind,
    authMethod: method,
    ...(deviceId !== undefined ? { deviceId } : {}),
  };
}
