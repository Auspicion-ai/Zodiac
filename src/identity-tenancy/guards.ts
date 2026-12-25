import { getLimitNumber } from '../shared/canonical.ts';
import type { Clock } from '../shared/clock.ts';
import { isPlainObject, type PlainObject } from '../shared/validation.ts';
import { freezeClone } from './clone.ts';
import { ComponentLogger, type LogIds } from './logging/redacted-events.ts';
import {
  assertOperationActive,
  createOperationScope,
  deactivateOperationScope,
  OperationCancelledError,
  runWithOperationScope,
  type OperationScope,
} from './operation-scope.ts';
import type {
  EncryptionLevel,
  IdentityRefusalName,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  Role,
  AuthMethod,
  SecondFactorMethod,
  SecondFactorProof,
  Surface,
} from './ports/identity-port.ts';

export interface FaultInjector {
  shouldFail(faultPoint: string, operation: string): boolean;
}

export class NoFaultInjector implements FaultInjector {
  shouldFail(): boolean {
    return false;
  }
}

export function toLogIdsFromInput(raw: unknown): LogIds {
  let requestId = '(unavailable)';
  let correlationId = '(unavailable)';
  if (isPlainObject(raw)) {
    const ctx = raw['ctx'];
    if (isPlainObject(ctx)) {
      const max = getLimitNumber('correlation_id_bytes_max');
      const r = ctx['requestId'];
      const c = ctx['correlationId'];
      if (typeof r === 'string' && r.trim().length > 0 && Buffer.byteLength(r, 'utf8') <= max && !/[\0\r\n]/.test(r)) {
        requestId = r;
      }
      if (typeof c === 'string' && c.trim().length > 0 && Buffer.byteLength(c, 'utf8') <= max && !/[\0\r\n]/.test(c)) {
        correlationId = c;
      }
    }
  }
  return { requestId, correlationId };
}

export class RefusalSignal {
  readonly refusal: IdentityRefusalName;
  readonly field?: string;
  readonly subject?: string;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    refusal: IdentityRefusalName,
    options: {
      field?: string;
      subject?: string;
      detail?: Readonly<Record<string, unknown>>;
    } = {},
  ) {
    this.refusal = refusal;
    if (options.field !== undefined) this.field = options.field;
    if (options.subject !== undefined) this.subject = options.subject;
    if (options.detail !== undefined) this.detail = options.detail;
  }
}

export function refuse(
  refusal: IdentityRefusalName,
  options: {
    field?: string;
    subject?: string;
    detail?: Readonly<Record<string, unknown>>;
  } = {},
): never {
  throw new RefusalSignal(refusal, options);
}

export interface OperationSpec<Raw extends PlainObject, Parsed> {
  readonly allowedKeys: readonly string[];
  readonly requiredKeys: readonly string[];
  readonly validate: (raw: Raw) => Parsed;
}

export interface OperationGuardConfig {
  readonly rateLimitPerMinute?: number;
  readonly requestTimeoutMs?: number;
  readonly operationDelayMs?: number | ((operation: string) => number | undefined);
}

interface RateWindow {
  windowStart: number;
  count: number;
}

class TimeoutSignal extends Error {}

const MAX_INPUT_DEPTH = 16;

function assertDepth(value: unknown, maxDepth: number): void {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    if (current.depth > maxDepth) {
      refuse('validation_error', { field: 'body' });
    }
    const v = current.value;
    if (Array.isArray(v)) {
      for (const item of v) stack.push({ value: item, depth: current.depth + 1 });
    } else if (isPlainObject(v)) {
      for (const item of Object.values(v)) stack.push({ value: item, depth: current.depth + 1 });
    }
  }
}

function serializedBodyBytes(raw: unknown): number {
  try {
    const text = JSON.stringify(raw);
    if (text === undefined) return 0;
    return Buffer.byteLength(text, 'utf8');
  } catch {
    refuse('validation_error', { field: 'body' });
  }
}

export function assertAllowedKeys(
  obj: PlainObject,
  allowed: readonly string[],
  prefix?: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      refuse('validation_error', { field: prefix ? `${prefix}.${key}` : key });
    }
  }
}

export function assertRequiredKeys(
  obj: PlainObject,
  required: readonly string[],
  prefix?: string,
): void {
  for (const key of required) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) {
      refuse('validation_error', { field: prefix ? `${prefix}.${key}` : key });
    }
  }
}

export function readPlainObject(
  obj: PlainObject,
  key: string,
  options: { required?: boolean; prefix?: string; allowedKeys?: readonly string[] } = {},
): PlainObject | undefined {
  const required = options.required ?? true;
  const field = options.prefix ? `${options.prefix}.${key}` : key;
  const value = obj[key];
  if (value === undefined) {
    if (required) refuse('validation_error', { field });
    return undefined;
  }
  if (!isPlainObject(value)) refuse('validation_error', { field });
  if (options.allowedKeys) assertAllowedKeys(value, options.allowedKeys, field);
  return value;
}

export function readString(
  obj: PlainObject,
  key: string,
  options: {
    required?: boolean;
    maxBytes?: number;
    nonEmpty?: boolean;
    safeId?: boolean;
    prefix?: string;
  } = {},
): string | undefined {
  const required = options.required ?? true;
  const maxBytes = options.maxBytes ?? 1024;
  const nonEmpty = options.nonEmpty ?? true;
  const field = options.prefix ? `${options.prefix}.${key}` : key;
  const value = obj[key];
  if (value === undefined) {
    if (required) refuse('validation_error', { field });
    return undefined;
  }
  if (typeof value !== 'string') refuse('validation_error', { field });
  if (nonEmpty && value.trim().length === 0) refuse('validation_error', { field });
  if (Buffer.byteLength(value, 'utf8') > maxBytes) refuse('validation_error', { field });
  if (options.safeId) {
    if (value.length === 0 || /[\/\\\0\r\n]/.test(value) || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(value)) {
      refuse('validation_error', { field });
    }
  }
  return value;
}

export function readBoolean(
  obj: PlainObject,
  key: string,
  options: { required?: boolean; prefix?: string } = {},
): boolean | undefined {
  const required = options.required ?? true;
  const field = options.prefix ? `${options.prefix}.${key}` : key;
  const value = obj[key];
  if (value === undefined) {
    if (required) refuse('validation_error', { field });
    return undefined;
  }
  if (typeof value !== 'boolean') refuse('validation_error', { field });
  return value;
}

export function readEnum<T extends string>(
  obj: PlainObject,
  key: string,
  values: readonly T[],
  options: { required?: boolean; prefix?: string } = {},
): T | undefined {
  const required = options.required ?? true;
  const field = options.prefix ? `${options.prefix}.${key}` : key;
  const value = obj[key];
  if (value === undefined) {
    if (required) refuse('validation_error', { field });
    return undefined;
  }
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    refuse('validation_error', { field });
  }
  return value as T;
}

export function readIsoDate(
  obj: PlainObject,
  key: string,
  options: { required?: boolean; prefix?: string } = {},
): string | undefined {
  const required = options.required ?? true;
  const field = options.prefix ? `${options.prefix}.${key}` : key;
  const value = obj[key];
  if (value === undefined) {
    if (required) refuse('validation_error', { field });
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0 || !Number.isFinite(Date.parse(value))) {
    refuse('validation_error', { field });
  }
  return value;
}

export function readStringArray(
  obj: PlainObject,
  key: string,
  options: { required?: boolean; prefix?: string } = {},
): string[] | undefined {
  const required = options.required ?? true;
  const field = options.prefix ? `${options.prefix}.${key}` : key;
  const value = obj[key];
  if (value === undefined) {
    if (required) refuse('validation_error', { field });
    return undefined;
  }
  if (!Array.isArray(value)) refuse('validation_error', { field });
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) refuse('validation_error', { field });
    out.push(item);
  }
  return out;
}

export const ROLES: readonly Role[] = ['owner', 'editor', 'viewer'];
export const AUTH_METHODS: readonly AuthMethod[] = ['device_token', 'local_password', 'oidc'];
export const ENCRYPTION_LEVELS: readonly EncryptionLevel[] = [
  'client_no_escrow',
  'client_escrow_wrapped',
  'public',
];
export const SECOND_FACTOR_METHODS: readonly SecondFactorMethod[] = ['totp', 'webauthn', 'recovery_code'];
export const CAPABILITY_SCOPES = ['read', 'write'] as const;
export const CAPABILITY_BINDING_SCOPES = ['interlink.reference', 'interlink.live_pull'] as const;
export const REPOSITORY_KEY_OPERATIONS = [
  'repository.encrypt',
  'repository.decrypt',
  'repository.verify',
] as const;
export const WIKI_ACTIONS = [
  'wiki.read',
  'wiki.write',
  'wiki.manage_acl',
  'wiki.manage_capabilities',
  'wiki.publish',
  'wiki.index',
  'wiki.reference',
  'wiki.cite',
  'wiki.vector_egress',
  'wiki.lift_encryption',
  'wiki.delete',
  'key.recover',
  'key.repository',
  'key.destroy',
] as const;

export const PROOF_MAX_BYTES = 1024;
export const BROWSER_BINDING_MAX_BYTES = 1024;
export const TARGET_REFERENCE_MAX_BYTES = 512;
export const WIKI_NAME_MAX_BYTES = 256;
export const LABEL_MAX_BYTES = 256;
export const LOGIN_MAX_BYTES = 128;
export const PASSWORD_MAX_BYTES = 4096;

export function validateContext(raw: PlainObject): OperationContext {
  const ctx = readPlainObject(raw, 'ctx', { required: true }) as PlainObject;
  assertAllowedKeys(ctx, ['requestId', 'correlationId', 'surface'], 'ctx');
  assertRequiredKeys(ctx, ['requestId', 'correlationId', 'surface'], 'ctx');
  const maxId = getLimitNumber('correlation_id_bytes_max');
  const requestId = readString(ctx, 'requestId', { maxBytes: maxId, prefix: 'ctx' }) as string;
  const correlationId = readString(ctx, 'correlationId', { maxBytes: maxId, prefix: 'ctx' }) as string;
  if (/[\0\r\n]/.test(requestId)) refuse('validation_error', { field: 'ctx.requestId' });
  if (/[\0\r\n]/.test(correlationId)) refuse('validation_error', { field: 'ctx.correlationId' });
  const surface = readEnum<Surface>(ctx, 'surface', ['http', 'mcp', 'internal'], { prefix: 'ctx' }) as Surface;
  return { requestId, correlationId, surface };
}

export function validateAuthority(raw: PlainObject, key = 'authority'): ResolvedAuthority {
  if (raw[key] === undefined) refuse('validation_error', { field: key });
  const authority = readPlainObject(raw, key, { required: true }) as PlainObject;
  assertAllowedKeys(
    authority,
    [
      'authorityRef',
      'principalId',
      'tenantId',
      'wikiId',
      'role',
      'encryptionLevel',
      'authMethod',
      'capabilityGrantId',
      'issuedAt',
      'expiresAt',
    ],
    key,
  );
  assertRequiredKeys(
    authority,
    [
      'authorityRef',
      'principalId',
      'tenantId',
      'wikiId',
      'role',
      'encryptionLevel',
      'authMethod',
      'issuedAt',
      'expiresAt',
    ],
    key,
  );
  const authorityRef = readString(authority, 'authorityRef', { safeId: true, maxBytes: 256, prefix: key }) as string;
  const principalId = readString(authority, 'principalId', { safeId: true, maxBytes: 256, prefix: key }) as string;
  const tenantId = readString(authority, 'tenantId', { safeId: true, maxBytes: 256, prefix: key }) as string;
  const wikiId = readString(authority, 'wikiId', { safeId: true, maxBytes: 256, prefix: key }) as string;
  const role = readEnum<Role>(authority, 'role', ROLES, { prefix: key }) as Role;
  const encryptionLevel = readEnum<EncryptionLevel>(authority, 'encryptionLevel', ENCRYPTION_LEVELS, {
    prefix: key,
  }) as EncryptionLevel;
  const authMethod = readEnum<AuthMethod>(authority, 'authMethod', AUTH_METHODS, { prefix: key }) as AuthMethod;
  const capabilityGrantId = readString(authority, 'capabilityGrantId', {
    required: false,
    safeId: true,
    maxBytes: 256,
    prefix: key,
  });
  const issuedAt = readIsoDate(authority, 'issuedAt', { prefix: key }) as string;
  const expiresAt = readIsoDate(authority, 'expiresAt', { prefix: key }) as string;
  return {
    authorityRef,
    principalId,
    tenantId,
    wikiId,
    role,
    encryptionLevel,
    authMethod,
    ...(capabilityGrantId !== undefined ? { capabilityGrantId } : {}),
    issuedAt,
    expiresAt,
  };
}

export function validateSecondFactorProof(
  raw: PlainObject,
  key = 'secondFactor',
  required = false,
): SecondFactorProof | undefined {
  if (raw[key] === undefined) {
    if (required) refuse('validation_error', { field: key });
    return undefined;
  }
  const proof = readPlainObject(raw, key, { required: true }) as PlainObject;
  assertAllowedKeys(proof, ['method', 'proof'], key);
  assertRequiredKeys(proof, ['method', 'proof'], key);
  const method = readEnum<SecondFactorMethod>(proof, 'method', SECOND_FACTOR_METHODS, {
    prefix: key,
  }) as SecondFactorMethod;
  const proofValue = readString(proof, 'proof', {
    required: true,
    maxBytes: PROOF_MAX_BYTES,
    prefix: key,
  }) as string;
  return { method, proof: proofValue };
}

export function deriveExternalContext(input: {
  readonly requestId: string;
  readonly correlationId: string;
  readonly derivedSurface: 'http' | 'mcp';
  readonly callerSurface?: unknown;
}): Outcome<OperationContext> {
  if (input.callerSurface !== undefined && input.callerSurface !== input.derivedSurface) {
    return { ok: false, refusal: 'validation_error', field: 'surface' };
  }
  const maxId = getLimitNumber('correlation_id_bytes_max');
  if (
    typeof input.requestId !== 'string' ||
    typeof input.correlationId !== 'string' ||
    input.requestId.trim().length === 0 ||
    input.correlationId.trim().length === 0 ||
    Buffer.byteLength(input.requestId, 'utf8') > maxId ||
    Buffer.byteLength(input.correlationId, 'utf8') > maxId ||
    /[\0\r\n]/.test(input.requestId) ||
    /[\0\r\n]/.test(input.correlationId)
  ) {
    return { ok: false, refusal: 'validation_error', field: 'ctx' };
  }
  return {
    ok: true,
    value: {
      requestId: input.requestId,
      correlationId: input.correlationId,
      surface: input.derivedSurface,
    },
  };
}

export class OperationGuard {
  readonly #clock: Clock;
  readonly #logger: ComponentLogger;
  readonly #rateLimitPerMinute: number;
  readonly #requestTimeoutMs: number;
  readonly #operationDelayMs?: number | ((operation: string) => number | undefined);
  readonly #rateWindows = new Map<string, RateWindow>();

  constructor(
    clock: Clock,
    logger: ComponentLogger,
    config: OperationGuardConfig = {},
  ) {
    this.#clock = clock;
    this.#logger = logger;
    this.#rateLimitPerMinute = config.rateLimitPerMinute ?? getLimitNumber('rate_limit_requests_per_minute');
    this.#requestTimeoutMs = config.requestTimeoutMs ?? getLimitNumber('request_timeout_seconds') * 1000;
    this.#operationDelayMs = config.operationDelayMs;
  }

  async run<Raw extends PlainObject, Parsed, T>(
    operation: string,
    rawInput: unknown,
    spec: OperationSpec<Raw, Parsed>,
    handler: (ctx: OperationContext, input: Parsed) => Promise<T>,
  ): Promise<Outcome<T>> {
    const fallbackIds = toLogIdsFromInput(rawInput);
    const scope = createOperationScope(operation);
    return runWithOperationScope(scope, async () => {
      try {
        if (!isPlainObject(rawInput)) {
          refuse('validation_error', { field: 'body' });
        }
        const raw = rawInput as Raw;
        assertDepth(raw, MAX_INPUT_DEPTH);
        const maxBody = getLimitNumber('json_request_body_bytes_max');
        if (serializedBodyBytes(raw) > maxBody) {
          refuse('payload_too_large', { field: 'body', subject: 'request_body' });
        }
        assertAllowedKeys(raw, spec.allowedKeys);
        assertRequiredKeys(raw, spec.requiredKeys);
        const ctx = validateContext(raw);
        const ids: LogIds = { requestId: ctx.requestId, correlationId: ctx.correlationId };
        const parsed = spec.validate(raw);
        if (ctx.surface === 'mcp') {
          refuse('mcp_not_available', { field: 'surface' });
        }
        this.#applyRateLimit(operation);
        const work = this.#invokeHandler(operation, scope, ctx, parsed, handler);
        const value = await this.#withTimeout(work, scope);
        return { ok: true, value: freezeClone(value) };
      } catch (error) {
        const ids = fallbackIds;
        if (error instanceof RefusalSignal) {
          this.#logger.refusal({
            operation,
            ids,
            refusal: error.refusal,
            ...(error.field !== undefined ? { field: error.field } : {}),
            ...(error.subject !== undefined ? { subject: error.subject } : {}),
            detail: error.detail ?? {},
          });
          return {
            ok: false,
            refusal: error.refusal,
            ...(error.field !== undefined ? { field: error.field } : {}),
            ...(error.subject !== undefined ? { subject: error.subject } : {}),
          };
        }
        this.#logger.refusal({
          operation,
          ids,
          refusal: 'internal_error',
          subject: 'operation',
          detail: {
            cause:
              error instanceof TimeoutSignal
                ? 'timeout'
                : error instanceof OperationCancelledError
                  ? 'cancelled'
                  : 'unexpected',
          },
        });
        return { ok: false, refusal: 'internal_error' };
      } finally {
        deactivateOperationScope(scope);
      }
    });
  }

  async #invokeHandler<Parsed, T>(
    operation: string,
    scope: OperationScope,
    ctx: OperationContext,
    parsed: Parsed,
    handler: (ctx: OperationContext, input: Parsed) => Promise<T>,
  ): Promise<T> {
    const configured = this.#operationDelayMs;
    const delay = typeof configured === 'function' ? configured(operation) : configured;
    if (delay !== undefined && delay > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
      if (!scope.active) throw new OperationCancelledError();
    }
    assertOperationActive();
    return handler(ctx, parsed);
  }

  #applyRateLimit(operation: string): void {
    const now = this.#clock.now().getTime();
    const window = this.#rateWindows.get(operation);
    if (!window || now - window.windowStart >= 60_000) {
      this.#rateWindows.set(operation, { windowStart: now, count: 1 });
      return;
    }
    if (window.count >= this.#rateLimitPerMinute) {
      refuse('rate_limited', { subject: 'rate_limit', detail: { operation } });
    }
    window.count += 1;
  }

  async #withTimeout<T>(work: Promise<T>, scope: OperationScope): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        deactivateOperationScope(scope);
        reject(new TimeoutSignal('timeout'));
      }, this.#requestTimeoutMs);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
