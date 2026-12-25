import { getLimitNumber } from '../../shared/canonical.ts';
import type { Clock, IdSource, TokenSource } from '../../shared/clock.ts';
import { isPlainObject, type PlainObject } from '../../shared/validation.ts';
import { sha256Hex } from '../crypto.ts';
import {
  LABEL_MAX_BYTES,
  OperationGuard,
  refuse,
  readString,
  type FaultInjector,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  AuthenticatedSession,
  DeviceEnrollment,
  DeviceRecord,
  OperationContext,
  Outcome,
} from '../ports/identity-port.ts';
import type { InMemoryControlPlaneStore, StoredDevice } from '../storage/control-plane.ts';
import type { AccountService } from './accounts.ts';

export function toPublicDevice(device: StoredDevice): DeviceRecord {
  const { deviceId, accountId, label, state, createdAt, lastUsedAt, expiresAt, revokedAt } = device;
  return {
    deviceId,
    accountId,
    ...(label !== undefined ? { label } : {}),
    state,
    createdAt,
    ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
  };
}

type EnrollParsed = { sessionRef: string; label?: string };
type RevokeParsed = { sessionRef: string; deviceId: string };
type AuthDeviceParsed = { token: string };

export class DeviceTokenService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #accounts: AccountService;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;
  readonly #tokenSource: TokenSource;
  readonly #faults: FaultInjector;
  readonly #deviceTtlMs?: number;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    accounts: AccountService;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
    tokenSource: TokenSource;
    faults: FaultInjector;
    deviceTtlMs?: number;
  }) {
    this.#store = deps.store;
    this.#accounts = deps.accounts;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
    this.#tokenSource = deps.tokenSource;
    this.#faults = deps.faults;
    this.#deviceTtlMs = deps.deviceTtlMs;
  }

  async enrollDevice(raw: unknown): Promise<Outcome<DeviceEnrollment>> {
    const spec: OperationSpec<PlainObject, EnrollParsed> = {
      allowedKeys: ['ctx', 'sessionRef', 'label'],
      requiredKeys: ['ctx', 'sessionRef'],
      validate: (input) => {
        const sessionRef = readString(input, 'sessionRef', { safeId: true, maxBytes: 256 }) as string;
        const label = readString(input, 'label', {
          required: false,
          maxBytes: LABEL_MAX_BYTES,
          nonEmpty: false,
        });
        return { sessionRef, ...(label !== undefined ? { label } : {}) };
      },
    };
    return this.#guard.run('enrollDevice', raw, spec, async (ctx, input) => {
      const session = await requireSession(this.#accounts, input.sessionRef, this.#clock.now());
      const account = this.#accounts.getAccount(session.accountId);
      if (!account || account.state !== 'active') {
        refuse('unauthenticated', { subject: 'session' });
      }
      const token = this.#tokenSource.randomOpaqueToken(32);
      const maxTokenBytes = getLimitNumber('device_token_bytes_max');
      if (Buffer.byteLength(token, 'utf8') > maxTokenBytes) {
        refuse('internal_error', { detail: { reason: 'token_bound' } });
      }
      const now = this.#clock.now();
      const deviceId = this.#idSource.next('dev');
      const expiresAt =
        this.#deviceTtlMs !== undefined
          ? new Date(now.getTime() + this.#deviceTtlMs).toISOString()
          : undefined;
      const device: StoredDevice = {
        deviceId,
        accountId: account.accountId,
        ...(input.label !== undefined ? { label: input.label } : {}),
        tokenHash: sha256Hex(token),
        state: 'active',
        createdAt: now.toISOString(),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      };
      this.#store.putDevice(device);
      this.#logger.audit({
        operation: 'enrollDevice',
        ids: idsOf(ctx),
        subject: deviceId,
        detail: { state: 'active' },
      });
      return {
        device: toPublicDevice(device),
        deviceToken: token,
      };
    });
  }

  async authenticateDeviceToken(raw: unknown): Promise<Outcome<AuthenticatedSession>> {
    const spec: OperationSpec<PlainObject, AuthDeviceParsed> = {
      allowedKeys: ['ctx', 'token'],
      requiredKeys: ['ctx'],
      validate: (input) => {
        const token = input['token'];
        const maxTokenBytes = getLimitNumber('device_token_bytes_max');
        if (
          typeof token !== 'string' ||
          token.trim().length === 0 ||
          Buffer.byteLength(token, 'utf8') > maxTokenBytes
        ) {
          refuse('unauthenticated', { field: 'token' });
        }
        return { token };
      },
    };
    return this.#guard.run('authenticateDeviceToken', raw, spec, async (ctx, input) => {
      if (this.#faults.shouldFail('fault.identity.token_verify', 'authenticateDeviceToken')) {
        refuse('internal_error', { detail: { faultPoint: 'fault.identity.token_verify' } });
      }
      const now = this.#clock.now();
      const device = this.#store.getDeviceByTokenHash(sha256Hex(input.token));
      if (!device || device.state !== 'active' || device.revokedAt !== undefined) {
        refuse('unauthenticated', { field: 'token' });
      }
      if (device.expiresAt !== undefined && Date.parse(device.expiresAt) <= now.getTime()) {
        refuse('unauthenticated', { field: 'token' });
      }
      const account = this.#accounts.getAccount(device.accountId);
      if (!account || account.state !== 'active') {
        refuse('unauthenticated', { field: 'token' });
      }
      const session = await this.#accounts.issueSession(account, 'device_token', device.deviceId);
      this.#store.putDevice({ ...device, lastUsedAt: now.toISOString() });
      this.#logger.audit({
        operation: 'authenticateDeviceToken',
        ids: idsOf(ctx),
        subject: device.deviceId,
        detail: { authMethod: 'device_token' },
      });
      return session;
    });
  }

  async revokeDevice(raw: unknown): Promise<Outcome<DeviceRecord>> {
    const spec: OperationSpec<PlainObject, RevokeParsed> = {
      allowedKeys: ['ctx', 'sessionRef', 'deviceId'],
      requiredKeys: ['ctx', 'sessionRef', 'deviceId'],
      validate: (input) => ({
        sessionRef: readString(input, 'sessionRef', { safeId: true, maxBytes: 256 }) as string,
        deviceId: readString(input, 'deviceId', { safeId: true, maxBytes: 256 }) as string,
      }),
    };
    return this.#guard.run('revokeDevice', raw, spec, async (ctx, input) => {
      const session = await requireSession(this.#accounts, input.sessionRef, this.#clock.now());
      const device = this.#store.getDeviceById(input.deviceId);
      if (!device) {
        refuse('validation_error', { field: 'deviceId' });
      }
      if (device.accountId !== session.accountId) {
        refuse('forbidden', { subject: input.deviceId });
      }
      if (device.state === 'revoked') {
        this.#logger.audit({
          operation: 'revokeDevice',
          ids: idsOf(ctx),
          subject: device.deviceId,
          detail: { state: 'revoked', idempotent: true },
        });
        return toPublicDevice(device);
      }
      const revokedAt = this.#clock.now().toISOString();
      const updated: StoredDevice = { ...device, state: 'revoked', revokedAt };
      this.#store.putDevice(updated);
      this.#logger.audit({
        operation: 'revokeDevice',
        ids: idsOf(ctx),
        subject: device.deviceId,
        detail: { state: 'revoked' },
      });
      return toPublicDevice(updated);
    });
  }

  async isDeviceActive(deviceId: string, now: Date): Promise<boolean> {
    const device = this.#store.getDeviceById(deviceId);
    if (!device || device.state !== 'active' || device.revokedAt !== undefined) return false;
    if (device.expiresAt !== undefined && Date.parse(device.expiresAt) <= now.getTime()) return false;
    const account = this.#accounts.getAccount(device.accountId);
    return !!account && account.state === 'active';
  }
}

async function requireSession(
  accounts: AccountService,
  sessionRef: string,
  now: Date,
) {
  if (!isPlainObject({ sessionRef })) {
    refuse('validation_error', { field: 'sessionRef' });
  }
  const session = await accounts.getActiveSession(sessionRef, now);
  if (!session) refuse('unauthenticated', { subject: 'session' });
  return session;
}

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}
