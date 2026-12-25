import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  CapabilityBindingScope,
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  PublicationGateDecision,
  PublicPublicationGatePath,
} from '../../publication/ports/publication-port.ts';
import type { CatalogCursor } from '../../catalog/ports/catalog-port.ts';
import type {
  CopyQuerySpec,
  Outcome,
  PublishedCursor,
  TargetEndAccess,
} from '../ports/interlink-port.ts';
import type {
  CrossInstanceCatalogPage,
  CrossInstanceChangePage,
  CrossInstanceTransportPort,
  RemoteAvailabilityDecision,
} from '../ports/cross-instance-transport-port.ts';
import type {
  InterlinkClock,
  InterlinkFaultInjector,
  TimeoutSeam,
} from '../bounds/runtime.ts';
import type { InterlinkLimitsAdapter } from '../bounds/limits-adapter.ts';
import { refuse, sanitizeDependencyRefusal, ok, type RefusalOutcome } from '../errors/refusal-mapping.ts';
import {
  extractSafeLogIds,
  type InterlinkLogger,
} from '../logging/redacted-events.ts';
import {
  isPublicPublicationGatePath,
  PUBLIC_PUBLICATION_GATE_PATHS,
} from '../publication/publication-gate.ts';
import { validateCopyItems } from '../catalog/copy-snapshot.ts';
import { validateCapabilityToken } from '../capabilities/token-validation.ts';
import {
  validatePublishedChangeEvents,
  mapEventValidationFailure,
} from '../links/event-log-bounds.ts';
import {
  safeGet,
  safePlainObject,
  validateAuthority,
  validateBindingScopeField,
  validateClosedInput,
  validateCopyQuery,
  validateCtxField,
  validateLimitField,
  validateSafeIdField,
  validateTargetAccessField,
  validationFailure,
  valid,
  type ValidationResult,
} from '../errors/input-validation.ts';
import { isSafeLogicalId } from '../../shared/validation.ts';

export interface CrossInstanceTransportAdapter {
  fetchPublishedCatalogPage(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly query: CopyQuerySpec;
    readonly limit: number;
    readonly cursor?: CatalogCursor;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<CrossInstanceCatalogPage>>;
  fetchPublishedChanges(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly since?: PublishedCursor;
    readonly limit: number;
    readonly targetAccess?: TargetEndAccess;
    readonly targetTenantId?: string;
    readonly targetReference?: string;
    readonly bindingScope?: CapabilityBindingScope;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<CrossInstanceChangePage>>;
  checkPublicGate(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly path: PublicPublicationGatePath;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<PublicationGateDecision>>;
  fetchTargetAuthority(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly targetTenantId: string;
    readonly targetReference: string;
    readonly capabilityToken: string;
    readonly bindingScope: CapabilityBindingScope;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<ResolvedAuthority>>;
  getRemoteAvailability(input: {
    readonly ctx: OperationContext;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<RemoteAvailabilityDecision>>;
  resetPublishedBaseline?(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly targetAccess?: TargetEndAccess;
    readonly targetTenantId?: string;
    readonly bindingScope?: CapabilityBindingScope;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<{ readonly targetWikiId: string; readonly headCursor: PublishedCursor | null; readonly sequence: number }>>;
}

export interface CrossInstanceTransportCoreOptions {
  readonly adapter: CrossInstanceTransportAdapter;
  readonly identity?: IdentityPort;
  readonly faults: InterlinkFaultInjector;
  readonly limits: InterlinkLimitsAdapter;
  readonly clock: InterlinkClock;
  readonly timeout: TimeoutSeam;
}

interface CatalogInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly query: CopyQuerySpec;
  readonly limit: number;
  readonly cursor?: CatalogCursor;
}

interface ChangeInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly since?: PublishedCursor;
  readonly limit: number;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly targetReference?: string;
  readonly bindingScope?: CapabilityBindingScope;
}

interface GateInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly path: PublicPublicationGatePath;
}

interface AuthorityInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly targetTenantId: string;
  readonly targetReference: string;
  readonly capabilityToken: string;
  readonly bindingScope: CapabilityBindingScope;
}

interface AvailabilityInput {
  readonly ctx: OperationContext;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
}

interface BaselineInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
}

function validateOptionalTenant(value: unknown): ValidationResult<string | undefined> {
  if (value === undefined) return valid(undefined);
  if (!isSafeLogicalId(value, 128)) return validationFailure('targetTenantId');
  return valid(value);
}

function validateOptionalReference(value: unknown): ValidationResult<string | undefined> {
  if (value === undefined) return valid(undefined);
  if (!isSafeLogicalId(value, 128)) return validationFailure('targetReference');
  return valid(value);
}

interface CoreOperationDeadline {
  readonly operation: string;
  readonly startMs: number;
}

const coreDeadlineStorage = new AsyncLocalStorage<CoreOperationDeadline>();

export class CrossInstanceTransportCore {
  readonly #adapter: CrossInstanceTransportAdapter;
  readonly #identity?: IdentityPort;
  readonly #faults: InterlinkFaultInjector;
  readonly #limits: InterlinkLimitsAdapter;
  readonly #clock: InterlinkClock;
  readonly #timeout: TimeoutSeam;

  constructor(options: CrossInstanceTransportCoreOptions) {
    this.#adapter = options.adapter;
    this.#identity = options.identity;
    this.#faults = options.faults;
    this.#limits = options.limits;
    this.#clock = options.clock;
    this.#timeout = options.timeout;
  }

  async #runWithDeadline<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    const startMs = Date.parse(this.#clock.now());
    return coreDeadlineStorage.run(
      { operation, startMs: Number.isFinite(startMs) ? startMs : 0 },
      fn,
    );
  }

  #effectiveStartMs(operation: string, fallback: number): number {
    const current = coreDeadlineStorage.getStore();
    if (current && current.operation === operation) return current.startMs;
    return fallback;
  }

  #deadlineExceeded(operation: string, startMs: number): boolean {
    if (this.#timeout.expired(operation)) return true;
    const now = Date.parse(this.#clock.now());
    if (!Number.isFinite(now) || !Number.isFinite(startMs)) return false;
    return now - startMs >= this.#limits.requestTimeoutSeconds() * 1000;
  }

  #remainingMs(operation: string, startMs: number): number {
    if (this.#timeout.expired(operation)) return 0;
    const limitMs = this.#limits.requestTimeoutSeconds() * 1000;
    const now = Date.parse(this.#clock.now());
    if (!Number.isFinite(now) || !Number.isFinite(startMs)) return limitMs;
    return Math.max(0, limitMs - (now - startMs));
  }

  async #race<T>(
    operation: string,
    fn: () => Promise<T>,
    timeoutMs: number,
  ): Promise<import('../bounds/runtime.ts').TimeoutRaceResult<T>> {
    if (this.#timeout.race) {
      return this.#timeout.race(operation, fn, timeoutMs);
    }
    try {
      return { kind: 'value', value: await fn() };
    } catch (error) {
      return { kind: 'error', error };
    }
  }

  async #callAdapter<T>(
    operation: string,
    fn: (signal: AbortSignal, deadlineMs: number) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    const startMs = this.#effectiveStartMs(operation, Date.parse(this.#clock.now()));
    if (this.#deadlineExceeded(operation, startMs)) return refuse('upstream_unavailable');
    const remainingMs = this.#remainingMs(operation, startMs);
    if (remainingMs <= 0) return refuse('upstream_unavailable');
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        // Best-effort abort.
      }
    }, remainingMs);
    let raced: import('../bounds/runtime.ts').TimeoutRaceResult<Outcome<T>>;
    try {
      raced = await this.#race(
        operation,
        () => fn(controller.signal, remainingMs),
        remainingMs,
      );
    } finally {
      clearTimeout(timer);
    }
    if (raced.kind === 'timeout') {
      try {
        controller.abort();
      } catch {
        // Best-effort abort.
      }
      return refuse('upstream_unavailable');
    }
    if (raced.kind === 'error') {
      try {
        controller.abort();
      } catch {
        // Best-effort abort.
      }
      return refuse('upstream_unavailable');
    }
    if (this.#deadlineExceeded(operation, startMs)) {
      try {
        controller.abort();
      } catch {
        // Best-effort abort.
      }
      return refuse('upstream_unavailable');
    }
    try {
      const raw = raced.value as unknown;
      if (!raw || typeof raw !== 'object') return refuse('internal_error');
      const outcome = raw as Record<string, unknown>;
      if (outcome.ok === true) return { ok: true, value: outcome.value as T };
      if (outcome.ok === false) {
        return refuse(sanitizeDependencyRefusal(outcome.refusal), {
          ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
          ...(typeof outcome.subject === 'string' ? { subject: outcome.subject } : {}),
        });
      }
      return refuse('internal_error');
    } catch {
      return refuse('internal_error');
    }
  }


  async #authorizeAuthority(input: {
    readonly operation: string;
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly resource?: string;
  }): Promise<Outcome<void>> {
    if (!this.#identity) return refuse('internal_error', { subject: input.authority.wikiId });
    const startMs = this.#effectiveStartMs(input.operation, Date.parse(this.#clock.now()));
    if (this.#deadlineExceeded(input.operation, startMs)) {
      return refuse('upstream_unavailable', { subject: input.authority.wikiId });
    }
    const remainingMs = this.#remainingMs(input.operation, startMs);
    if (remainingMs <= 0) {
      return refuse('upstream_unavailable', { subject: input.authority.wikiId });
    }
    const raced = await this.#race(
      input.operation,
      () =>
        this.#identity!.authorizeAction({
          ctx: input.ctx,
          authority: input.authority,
          action: 'wiki.read',
          ...(input.resource !== undefined ? { resource: input.resource } : {}),
        }),
      remainingMs,
    );
    if (raced.kind === 'timeout' || raced.kind === 'error') {
      return refuse('upstream_unavailable', { subject: input.authority.wikiId });
    }
    if (this.#deadlineExceeded(input.operation, startMs)) {
      return refuse('upstream_unavailable', { subject: input.authority.wikiId });
    }
    try {
      const outcome = raced.value as unknown;
      if (!outcome || typeof outcome !== 'object') {
        return refuse('internal_error', { subject: input.authority.wikiId });
      }
      const record = outcome as Record<string, unknown>;
      if (record.ok === true) return { ok: true, value: undefined };
      if (record.ok === false) {
        const refusal = sanitizeDependencyRefusal(record.refusal);
        const mapped = refusal === 'wiki_not_found' ? 'forbidden' : refusal;
        return refuse(mapped, {
          ...(typeof record.field === 'string' ? { field: record.field } : {}),
          subject: input.authority.wikiId,
        });
      }
      return refuse('internal_error', { subject: input.authority.wikiId });
    } catch {
      return refuse('internal_error', { subject: input.authority.wikiId });
    }
  }

  async #verifyCapability(input: {
    readonly operation: string;
    readonly ctx: OperationContext;
    readonly token: string;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
  }): Promise<Outcome<{ readonly verifiedAt: string }>> {
    if (!this.#identity) return refuse('internal_error');
    const startMs = this.#effectiveStartMs(input.operation, Date.parse(this.#clock.now()));
    if (this.#deadlineExceeded(input.operation, startMs)) {
      return refuse('upstream_unavailable', { subject: input.targetWikiId });
    }
    const remainingMs = this.#remainingMs(input.operation, startMs);
    if (remainingMs <= 0) {
      return refuse('upstream_unavailable', { subject: input.targetWikiId });
    }
    const raced = await this.#race(
      input.operation,
      () =>
        this.#identity!.verifyCrossTenantCapabilityBinding({
          ctx: input.ctx,
          token: input.token,
          targetTenantId: input.targetTenantId,
          targetWikiId: input.targetWikiId,
          targetReference: input.targetReference,
          scope: input.scope,
        }),
      remainingMs,
    );
    if (raced.kind === 'timeout') return refuse('upstream_unavailable', { subject: input.targetWikiId });
    if (raced.kind === 'error') return refuse('upstream_unavailable', { subject: input.targetWikiId });
    if (this.#deadlineExceeded(input.operation, startMs)) {
      return refuse('upstream_unavailable', { subject: input.targetWikiId });
    }
    try {
      const outcome = raced.value;
      if (!outcome || typeof outcome !== 'object') {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (!outcome.ok) {
        const refusal = sanitizeDependencyRefusal(outcome.refusal);
        if (refusal === 'capability_invalid') {
          return refuse('capability_invalid', { field: 'capabilityToken' });
        }
        if (refusal === 'capability_revoked') {
          return refuse('capability_revoked', { subject: input.targetWikiId });
        }
        if (refusal === 'forbidden' || refusal === 'wiki_not_found') {
          return refuse('forbidden', { subject: input.targetWikiId });
        }
        return refuse(refusal, {
          ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
          subject: input.targetWikiId,
        });
      }
      const binding = outcome.value.binding;
      if (!binding || typeof binding !== 'object') {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (binding.state !== 'active') {
        return refuse('capability_revoked', { subject: input.targetWikiId });
      }
      if (
        binding.targetTenantId !== input.targetTenantId ||
        binding.targetWikiId !== input.targetWikiId ||
        binding.targetReference !== input.targetReference ||
        binding.scope !== input.scope
      ) {
        return refuse('forbidden', { subject: input.targetWikiId });
      }
      if (binding.expiresAt !== undefined) {
        const expires = Date.parse(binding.expiresAt);
        const now = Date.parse(this.#clock.now());
        if (!Number.isFinite(expires) || (Number.isFinite(now) && expires <= now)) {
          return refuse('capability_revoked', { subject: input.targetWikiId });
        }
      }
      return ok({ verifiedAt: outcome.value.verifiedAt });
    } catch {
      return refuse('internal_error', { subject: input.targetWikiId });
    }
  }

  #transportFault(operation: string, targetWikiId: string): boolean {
    return this.#faults.shouldFail('fault.interlink.transport', { operation, targetWikiId });
  }

  #validateCatalogInput(raw: unknown): ValidationResult<CatalogInput> {
    const closed = validateClosedInput(
      raw,
      ['ctx', 'targetWikiId', 'query', 'limit', 'cursor'],
      ['ctx', 'targetWikiId', 'query', 'limit'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateCtxField(obj, this.#limits.correlationIdBytesMax());
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const query = validateCopyQuery(safeGet(obj, 'query'));
    if (!query.ok) return query;
    const rawLimit = safeGet(obj, 'limit');
    if (rawLimit === undefined) return validationFailure('limit');
    const limit = validateLimitField(rawLimit, this.#limits.apiPageSizeDefault(), this.#limits.apiPageSizeMax());
    if (!limit.ok) return limit;
    let cursor: CatalogCursor | undefined;
    if (safeGet(obj, 'cursor') !== undefined) {
      const rawCursor = safeGet(obj, 'cursor');
      if (typeof rawCursor !== 'string' || rawCursor.length === 0) return validationFailure('cursor');
      cursor = rawCursor as CatalogCursor;
    }
    return valid({
      ctx: ctx.value,
      targetWikiId: targetWikiId.value,
      query: query.value,
      limit: limit.value,
      ...(cursor !== undefined ? { cursor } : {}),
    });
  }

  #validateChangeInput(raw: unknown): ValidationResult<ChangeInput> {
    const closed = validateClosedInput(
      raw,
      [
        'ctx',
        'targetWikiId',
        'since',
        'limit',
        'targetAccess',
        'targetTenantId',
        'targetReference',
        'bindingScope',
      ],
      ['ctx', 'targetWikiId', 'limit'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateCtxField(obj, this.#limits.correlationIdBytesMax());
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const rawLimit = safeGet(obj, 'limit');
    if (rawLimit === undefined) return validationFailure('limit');
    const limit = validateLimitField(rawLimit, this.#limits.apiPageSizeDefault(), this.#limits.apiPageSizeMax());
    if (!limit.ok) return limit;
    let since: PublishedCursor | undefined;
    if (safeGet(obj, 'since') !== undefined) {
      const rawSince = safeGet(obj, 'since');
      if (typeof rawSince !== 'string' || rawSince.length === 0) return validationFailure('since');
      since = rawSince as PublishedCursor;
    }
    const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
    if (!targetAccess.ok) return targetAccess;
    const targetTenantId = validateOptionalTenant(safeGet(obj, 'targetTenantId'));
    if (!targetTenantId.ok) return targetTenantId;
    const targetReference = validateOptionalReference(safeGet(obj, 'targetReference'));
    if (!targetReference.ok) return targetReference;
    const bindingScope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
    if (!bindingScope.ok) return bindingScope;
    return valid({
      ctx: ctx.value,
      targetWikiId: targetWikiId.value,
      limit: limit.value,
      ...(since !== undefined ? { since } : {}),
      ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
      ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
      ...(targetReference.value !== undefined ? { targetReference: targetReference.value } : {}),
      ...(bindingScope.value !== undefined ? { bindingScope: bindingScope.value } : {}),
    });
  }

  #validateGateInput(raw: unknown): ValidationResult<GateInput> {
    const closed = validateClosedInput(
      raw,
      ['ctx', 'targetWikiId', 'path'],
      ['ctx', 'targetWikiId', 'path'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateCtxField(obj, this.#limits.correlationIdBytesMax());
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const path = safeGet(obj, 'path');
    if (!isPublicPublicationGatePath(path)) return validationFailure('path');
    return valid({ ctx: ctx.value, targetWikiId: targetWikiId.value, path });
  }

  #validateAvailabilityInput(raw: unknown): ValidationResult<AvailabilityInput> {
    const closed = validateClosedInput(
      raw,
      ['ctx', 'targetTenantId', 'targetWikiId'],
      ['ctx', 'targetTenantId', 'targetWikiId'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateCtxField(obj, this.#limits.correlationIdBytesMax());
    if (!ctx.ok) return ctx;
    const targetTenantId = validateSafeIdField(safeGet(obj, 'targetTenantId'), 'targetTenantId');
    if (!targetTenantId.ok) return targetTenantId;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    return valid({
      ctx: ctx.value,
      targetTenantId: targetTenantId.value,
      targetWikiId: targetWikiId.value,
    });
  }

  #validateAuthorityInput(raw: unknown): ValidationResult<AuthorityInput> {
    const closed = validateClosedInput(
      raw,
      ['ctx', 'targetWikiId', 'targetTenantId', 'targetReference', 'capabilityToken', 'bindingScope'],
      ['ctx', 'targetWikiId', 'targetTenantId', 'targetReference', 'capabilityToken', 'bindingScope'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateCtxField(obj, this.#limits.correlationIdBytesMax());
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const targetTenantId = validateSafeIdField(safeGet(obj, 'targetTenantId'), 'targetTenantId');
    if (!targetTenantId.ok) return targetTenantId;
    const targetReference = validateSafeIdField(safeGet(obj, 'targetReference'), 'targetReference');
    if (!targetReference.ok) return targetReference;
    const scope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
    if (!scope.ok || scope.value === undefined) return validationFailure('bindingScope');
    const token = safeGet(obj, 'capabilityToken');
    if (typeof token !== 'string') return validationFailure('capabilityToken');
    return valid({
      ctx: ctx.value,
      targetWikiId: targetWikiId.value,
      targetTenantId: targetTenantId.value,
      targetReference: targetReference.value,
      capabilityToken: token,
      bindingScope: scope.value,
    });
  }

  #validateBaselineInput(raw: unknown): ValidationResult<BaselineInput> {
    const closed = validateClosedInput(
      raw,
      ['ctx', 'targetWikiId', 'targetAccess', 'targetTenantId', 'bindingScope'],
      ['ctx', 'targetWikiId'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateCtxField(obj, this.#limits.correlationIdBytesMax());
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
    if (!targetAccess.ok) return targetAccess;
    const targetTenantId = validateOptionalTenant(safeGet(obj, 'targetTenantId'));
    if (!targetTenantId.ok) return targetTenantId;
    const bindingScope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
    if (!bindingScope.ok) return bindingScope;
    return valid({
      ctx: ctx.value,
      targetWikiId: targetWikiId.value,
      ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
      ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
      ...(bindingScope.value !== undefined ? { bindingScope: bindingScope.value } : {}),
    });
  }

  async #fetchPublishedCatalogPage(raw: unknown): Promise<Outcome<CrossInstanceCatalogPage>> {
    const validation = this.#validateCatalogInput(raw);
    if (!validation.ok) {
      return refuse(validation.refusal, {
        ...(validation.field !== undefined ? { field: validation.field } : {}),
      });
    }
    const input = validation.value;
    if (this.#transportFault('fetchPublishedCatalogPage', input.targetWikiId)) {
      return refuse('upstream_unavailable', { subject: input.targetWikiId });
    }
    const outcome = await this.#callAdapter(
      'fetchPublishedCatalogPage',
      (signal, deadlineMs) =>
        this.#adapter.fetchPublishedCatalogPage({ ...input, signal, deadlineMs }),
    );
    if (!outcome.ok) {
      return refuse(sanitizeDependencyRefusal(outcome.refusal), {
        ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        subject: input.targetWikiId,
      });
    }
    try {
      const page = outcome.value;
      if (!page || typeof page !== 'object') return refuse('internal_error', { subject: input.targetWikiId });
      if (page.targetWikiId !== input.targetWikiId) return refuse('internal_error', { subject: input.targetWikiId });
      const validated = validateCopyItems(page.items, { limit: input.limit, limits: this.#limits });
      if (!validated.ok) {
        return refuse(validated.refusal, {
          ...(validated.field !== undefined ? { field: validated.field } : {}),
          subject: input.targetWikiId,
        });
      }
      const nextCursor =
        page.nextCursor === null || page.nextCursor === undefined
          ? null
          : typeof page.nextCursor === 'string' && page.nextCursor.length > 0
            ? page.nextCursor
            : undefined;
      if (nextCursor === undefined) return refuse('internal_error', { subject: input.targetWikiId });
      if (typeof page.hasMore !== 'boolean') return refuse('internal_error', { subject: input.targetWikiId });
      if (page.hasMore !== (nextCursor !== null)) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      return ok({
        targetWikiId: input.targetWikiId,
        items: validated.items,
        nextCursor,
        hasMore: page.hasMore,
      });
    } catch {
      return refuse('internal_error', { subject: input.targetWikiId });
    }
  }

  async #fetchPublishedChanges(raw: unknown): Promise<Outcome<CrossInstanceChangePage>> {
    const validation = this.#validateChangeInput(raw);
    if (!validation.ok) {
      return refuse(validation.refusal, {
        ...(validation.field !== undefined ? { field: validation.field } : {}),
      });
    }
    const input = validation.value;
    let capabilityToken: string | undefined;
    if (input.targetAccess?.mode === 'capability') {
      const tokenCheck = validateCapabilityToken(input.targetAccess.capabilityToken, this.#limits);
      if (!tokenCheck.ok) return tokenCheck;
      capabilityToken = tokenCheck.value;
      if (input.targetTenantId === undefined) {
        return refuse('validation_error', { field: 'targetTenantId' });
      }
      if (input.targetReference === undefined) {
        return refuse('validation_error', { field: 'targetReference' });
      }
      if (input.bindingScope === undefined) {
        return refuse('validation_error', { field: 'bindingScope' });
      }
    } else if (input.targetAccess?.mode === 'authority') {
      const authority = input.targetAccess.authority;
      if (
        authority.wikiId !== input.targetWikiId ||
        (input.targetTenantId !== undefined && authority.tenantId !== input.targetTenantId)
      ) {
        return refuse('forbidden', { subject: input.targetWikiId });
      }
      if (authority.encryptionLevel !== 'public') {
        return refuse('encryption_lift_required', { subject: input.targetWikiId });
      }
      const authorized = await this.#authorizeAuthority({
        operation: 'fetchPublishedChanges',
        ctx: input.ctx,
        authority,
        resource: input.targetReference ?? input.targetWikiId,
      });
      if (!authorized.ok) return authorized;
    }
    if (this.#transportFault('fetchPublishedChanges', input.targetWikiId)) {
      return refuse('upstream_unavailable', { subject: input.targetWikiId });
    }
    if (input.targetAccess?.mode === 'capability') {
      const verified = await this.#verifyCapability({
        operation: 'fetchPublishedChanges',
        ctx: input.ctx,
        token: capabilityToken!,
        targetTenantId: input.targetTenantId!,
        targetWikiId: input.targetWikiId,
        targetReference: input.targetReference!,
        scope: input.bindingScope!,
      });
      if (!verified.ok) return verified;
    }
    const outcome = await this.#callAdapter(
      'fetchPublishedChanges',
      (signal, deadlineMs) =>
        this.#adapter.fetchPublishedChanges({ ...input, signal, deadlineMs }),
    );
    if (!outcome.ok) {
      return refuse(sanitizeDependencyRefusal(outcome.refusal), {
        ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        subject: input.targetWikiId,
      });
    }
    try {
      const page = outcome.value;
      if (!page || typeof page !== 'object') return refuse('internal_error', { subject: input.targetWikiId });
      if (page.targetWikiId !== input.targetWikiId) return refuse('internal_error', { subject: input.targetWikiId });
      const eventsValidation = validatePublishedChangeEvents({
        rawEvents: page.events,
        expectedWikiId: input.targetWikiId,
        limits: this.#limits,
      });
      if (!eventsValidation.ok) {
        return mapEventValidationFailure(eventsValidation, input.targetWikiId);
      }
      if (eventsValidation.value.length > input.limit) {
        return refuse('payload_too_large', { field: 'events', subject: input.targetWikiId });
      }
      const nextCursor =
        page.nextCursor === null || page.nextCursor === undefined
          ? null
          : typeof page.nextCursor === 'string' && page.nextCursor.length > 0
            ? page.nextCursor
            : undefined;
      if (nextCursor === undefined) return refuse('internal_error', { subject: input.targetWikiId });
      if (typeof page.hasMore !== 'boolean') return refuse('internal_error', { subject: input.targetWikiId });
      if (page.hasMore && nextCursor === null) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      return ok({
        targetWikiId: input.targetWikiId,
        events: eventsValidation.value,
        nextCursor,
        hasMore: page.hasMore,
      });
    } catch {
      return refuse('internal_error', { subject: input.targetWikiId });
    }
  }

  async #checkPublicGate(raw: unknown): Promise<Outcome<PublicationGateDecision>> {
    const validation = this.#validateGateInput(raw);
    if (!validation.ok) {
      return refuse(validation.refusal, {
        ...(validation.field !== undefined ? { field: validation.field } : {}),
      });
    }
    const input = validation.value;
    if (this.#transportFault('checkPublicGate', input.targetWikiId)) {
      return refuse('upstream_unavailable', { subject: input.targetWikiId });
    }
    const outcome = await this.#callAdapter(
      'checkPublicGate',
      (signal, deadlineMs) =>
        this.#adapter.checkPublicGate({ ...input, signal, deadlineMs }),
    );
    if (!outcome.ok) {
      return refuse(sanitizeDependencyRefusal(outcome.refusal), {
        ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        subject: input.targetWikiId,
      });
    }
    try {
      const decision = outcome.value;
      if (!decision || typeof decision !== 'object') return refuse('internal_error', { subject: input.targetWikiId });
      if (decision.allowed !== true) return refuse('internal_error', { subject: input.targetWikiId });
      if (decision.wikiId !== input.targetWikiId) return refuse('internal_error', { subject: input.targetWikiId });
      if (decision.path !== input.path) return refuse('internal_error', { subject: input.targetWikiId });
      if (input.path === 'vector_egress' && decision.path !== 'vector_egress') {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (!PUBLIC_PUBLICATION_GATE_PATHS.includes(decision.path)) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (typeof decision.publicationRevision !== 'number' || !Number.isFinite(decision.publicationRevision)) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      return ok({
        allowed: true,
        wikiId: decision.wikiId,
        path: decision.path,
        publicationRevision: decision.publicationRevision,
      });
    } catch {
      return refuse('internal_error', { subject: input.targetWikiId });
    }
  }

  async #getRemoteAvailability(raw: unknown): Promise<Outcome<RemoteAvailabilityDecision>> {
    const validation = this.#validateAvailabilityInput(raw);
    if (!validation.ok) {
      return refuse(validation.refusal, {
        ...(validation.field !== undefined ? { field: validation.field } : {}),
      });
    }
    const input = validation.value;
    if (this.#transportFault('getRemoteAvailability', input.targetWikiId)) {
      return refuse('upstream_unavailable', { subject: input.targetWikiId });
    }
    const outcome = await this.#callAdapter(
      'getRemoteAvailability',
      (signal, deadlineMs) =>
        this.#adapter.getRemoteAvailability({ ...input, signal, deadlineMs }),
    );
    if (!outcome.ok) {
      return refuse(sanitizeDependencyRefusal(outcome.refusal), {
        ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        subject: input.targetWikiId,
      });
    }
    try {
      const decision = outcome.value;
      if (!decision || typeof decision !== 'object') {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (
        decision.targetWikiId !== input.targetWikiId ||
        decision.targetTenantId !== input.targetTenantId
      ) {
        return refuse('forbidden', { subject: input.targetWikiId });
      }
      if (typeof decision.publiclyAvailable !== 'boolean') {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (typeof decision.tombstoned !== 'boolean') {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (
        typeof decision.publicationRevision !== 'number' ||
        !Number.isFinite(decision.publicationRevision)
      ) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (decision.tombstoneId !== undefined && typeof decision.tombstoneId !== 'string') {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      return ok({
        targetWikiId: decision.targetWikiId,
        targetTenantId: decision.targetTenantId,
        publiclyAvailable: decision.publiclyAvailable,
        tombstoned: decision.tombstoned,
        publicationRevision: decision.publicationRevision,
        ...(decision.tombstoneId !== undefined ? { tombstoneId: decision.tombstoneId } : {}),
      });
    } catch {
      return refuse('internal_error', { subject: input.targetWikiId });
    }
  }

  async #fetchTargetAuthority(raw: unknown): Promise<Outcome<ResolvedAuthority>> {
    const validation = this.#validateAuthorityInput(raw);
    if (!validation.ok) {
      return refuse(validation.refusal, {
        ...(validation.field !== undefined ? { field: validation.field } : {}),
      });
    }
    const input = validation.value;
    const tokenCheck = validateCapabilityToken(input.capabilityToken, this.#limits);
    if (!tokenCheck.ok) {
      return refuse(tokenCheck.refusal, {
        ...(tokenCheck.field !== undefined ? { field: tokenCheck.field } : {}),
        subject: input.targetWikiId,
      });
    }
    if (this.#transportFault('fetchTargetAuthority', input.targetWikiId)) {
      return refuse('upstream_unavailable', { subject: input.targetWikiId });
    }

    const availability = await this.#callAdapter(
      'fetchTargetAuthority',
      (signal, deadlineMs) =>
        this.#adapter.getRemoteAvailability({
          ctx: input.ctx,
          targetWikiId: input.targetWikiId,
          targetTenantId: input.targetTenantId,
          signal,
          deadlineMs,
        }),
    );
    if (!availability.ok) {
      const refusal = sanitizeDependencyRefusal(availability.refusal);
      return refuse(refusal === 'wiki_not_found' ? 'not_published' : refusal, {
        ...(typeof availability.field === 'string' ? { field: availability.field } : {}),
        subject: input.targetWikiId,
      });
    }
    try {
      const decision = availability.value;
      if (
        !decision ||
        typeof decision !== 'object' ||
        decision.targetWikiId !== input.targetWikiId ||
        decision.targetTenantId !== input.targetTenantId
      ) {
        return refuse('forbidden', { subject: input.targetWikiId });
      }
      if (
        typeof decision.publiclyAvailable !== 'boolean' ||
        typeof decision.tombstoned !== 'boolean' ||
        typeof decision.publicationRevision !== 'number'
      ) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (!decision.publiclyAvailable || decision.tombstoned) {
        return refuse('not_published', { subject: input.targetWikiId });
      }
    } catch {
      return refuse('internal_error', { subject: input.targetWikiId });
    }

    const gate = await this.#callAdapter(
      'fetchTargetAuthority',
      (signal, deadlineMs) =>
        this.#adapter.checkPublicGate({
          ctx: input.ctx,
          targetWikiId: input.targetWikiId,
          path: 'reference',
          signal,
          deadlineMs,
        }),
    );
    if (!gate.ok) {
      const refusal = sanitizeDependencyRefusal(gate.refusal);
      return refuse(refusal === 'wiki_not_found' ? 'not_published' : refusal, {
        ...(typeof gate.field === 'string' ? { field: gate.field } : {}),
        subject: input.targetWikiId,
      });
    }
    try {
      const decision = gate.value;
      if (
        !decision ||
        typeof decision !== 'object' ||
        decision.allowed !== true ||
        decision.wikiId !== input.targetWikiId ||
        decision.path !== 'reference'
      ) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
    } catch {
      return refuse('internal_error', { subject: input.targetWikiId });
    }

    const verified = await this.#verifyCapability({
      operation: 'fetchTargetAuthority',
      ctx: input.ctx,
      token: tokenCheck.value,
      targetTenantId: input.targetTenantId,
      targetWikiId: input.targetWikiId,
      targetReference: input.targetReference,
      scope: input.bindingScope,
    });
    if (!verified.ok) return verified;

    const outcome = await this.#callAdapter(
      'fetchTargetAuthority',
      (signal, deadlineMs) =>
        this.#adapter.fetchTargetAuthority({
          ctx: input.ctx,
          targetWikiId: input.targetWikiId,
          targetTenantId: input.targetTenantId,
          targetReference: input.targetReference,
          capabilityToken: tokenCheck.value,
          bindingScope: input.bindingScope,
          signal,
          deadlineMs,
        }),
    );
    if (!outcome.ok) {
      return refuse(sanitizeDependencyRefusal(outcome.refusal), {
        ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        subject: input.targetWikiId,
      });
    }
    const authority = validateAuthority(outcome.value, 'authority');
    if (!authority.ok) return refuse('internal_error', { subject: input.targetWikiId });
    if (
      authority.value.wikiId !== input.targetWikiId ||
      authority.value.tenantId !== input.targetTenantId
    ) {
      return refuse('forbidden', { subject: input.targetWikiId });
    }
    if (authority.value.encryptionLevel !== 'public') {
      return refuse('encryption_lift_required', { subject: input.targetWikiId });
    }
    return ok(authority.value);
  }

  async #resetTargetBaseline(raw: unknown): Promise<Outcome<{ readonly targetWikiId: string; readonly headCursor: PublishedCursor | null; readonly sequence: number }>> {
    const validation = this.#validateBaselineInput(raw);
    if (!validation.ok) {
      return refuse(validation.refusal, {
        ...(validation.field !== undefined ? { field: validation.field } : {}),
      });
    }
    const input = validation.value;
    if (this.#transportFault('resetTargetBaseline', input.targetWikiId)) {
      return refuse('upstream_unavailable', { subject: input.targetWikiId });
    }
    if (!this.#adapter.resetPublishedBaseline) {
      return ok({ targetWikiId: input.targetWikiId, headCursor: null, sequence: 0 });
    }
    const outcome = await this.#callAdapter(
      'resetTargetBaseline',
      (signal, deadlineMs) =>
        this.#adapter.resetPublishedBaseline!({ ...input, signal, deadlineMs }),
    );
    if (!outcome.ok) {
      return refuse(sanitizeDependencyRefusal(outcome.refusal), {
        ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        subject: input.targetWikiId,
      });
    }
    try {
      const value = outcome.value;
      if (!value || typeof value !== 'object' || value.targetWikiId !== input.targetWikiId) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      if (typeof value.sequence !== 'number' || !Number.isInteger(value.sequence) || value.sequence < 0) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      const headCursor =
        value.headCursor === null || value.headCursor === undefined
          ? null
          : typeof value.headCursor === 'string'
            ? (value.headCursor as PublishedCursor)
            : undefined;
      if (headCursor === undefined) return refuse('internal_error', { subject: input.targetWikiId });
      return ok({ targetWikiId: value.targetWikiId, headCursor, sequence: value.sequence });
    } catch {
      return refuse('internal_error', { subject: input.targetWikiId });
    }
  }
  async fetchPublishedCatalogPage(raw: unknown): Promise<Outcome<CrossInstanceCatalogPage>> {
    return this.#runWithDeadline('fetchPublishedCatalogPage', () =>
      this.#fetchPublishedCatalogPage(raw),
    );
  }

  async fetchPublishedChanges(raw: unknown): Promise<Outcome<CrossInstanceChangePage>> {
    return this.#runWithDeadline('fetchPublishedChanges', () =>
      this.#fetchPublishedChanges(raw),
    );
  }

  async checkPublicGate(raw: unknown): Promise<Outcome<PublicationGateDecision>> {
    return this.#runWithDeadline('checkPublicGate', () => this.#checkPublicGate(raw));
  }

  async getRemoteAvailability(raw: unknown): Promise<Outcome<RemoteAvailabilityDecision>> {
    return this.#runWithDeadline('getRemoteAvailability', () =>
      this.#getRemoteAvailability(raw),
    );
  }

  async fetchTargetAuthority(raw: unknown): Promise<Outcome<ResolvedAuthority>> {
    return this.#runWithDeadline('fetchTargetAuthority', () =>
      this.#fetchTargetAuthority(raw),
    );
  }

  async resetTargetBaseline(raw: unknown): Promise<Outcome<{ readonly targetWikiId: string; readonly headCursor: PublishedCursor | null; readonly sequence: number }>> {
    return this.#runWithDeadline('resetTargetBaseline', () =>
      this.#resetTargetBaseline(raw),
    );
  }

}

function safeSubjectId(raw: unknown): string | undefined {
  try {
    const obj = safePlainObject(raw);
    if (!obj) return undefined;
    const targetWikiId = safeGet(obj, 'targetWikiId');
    return isSafeLogicalId(targetWikiId) ? targetWikiId : undefined;
  } catch {
    return undefined;
  }
}

export class CrossInstanceTransportPortImpl implements CrossInstanceTransportPort {
  readonly #core: CrossInstanceTransportCore;
  readonly #logger: InterlinkLogger;

  constructor(options: { readonly core: CrossInstanceTransportCore; readonly logger: InterlinkLogger }) {
    this.#core = options.core;
    this.#logger = options.logger;
  }

  async #finish<T>(
    operation: string,
    raw: unknown,
    run: () => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    const ids = extractSafeLogIds(
      (() => {
        try {
          const obj = safePlainObject(raw);
          return obj ? safeGet(obj, 'ctx') : undefined;
        } catch {
          return undefined;
        }
      })(),
      128,
    );
    let outcome: Outcome<T>;
    try {
      outcome = await run();
    } catch {
      outcome = refuse('internal_error');
    }
    const subject = safeSubjectId(raw);
    if (!outcome.ok) {
      this.#logger.refusal({
        operation,
        refusal: outcome.refusal,
        ids,
        ...(subject !== undefined ? { subject } : {}),
        ...(outcome.field !== undefined ? { field: outcome.field } : {}),
      });
      return outcome;
    }
    this.#logger.audit({
      event: 'interlink.transport.called',
      operation,
      ids,
      ...(subject !== undefined ? { subject } : {}),
      detail: { transport: 'outbound_published_only' },
    });
    return outcome;
  }

  fetchPublishedCatalogPage(input: {
    ctx: OperationContext;
    targetWikiId: string;
    query: CopyQuerySpec;
    limit: number;
    cursor?: CatalogCursor;
  }): Promise<Outcome<CrossInstanceCatalogPage>> {
    return this.#finish('fetchPublishedCatalogPage', input as unknown, () =>
      this.#core.fetchPublishedCatalogPage(input as unknown),
    );
  }

  fetchPublishedChanges(input: {
    ctx: OperationContext;
    targetWikiId: string;
    since?: PublishedCursor;
    limit: number;
    targetAccess?: TargetEndAccess;
    targetTenantId?: string;
    targetReference?: string;
    bindingScope?: CapabilityBindingScope;
  }): Promise<Outcome<CrossInstanceChangePage>> {
    return this.#finish('fetchPublishedChanges', input as unknown, () =>
      this.#core.fetchPublishedChanges(input as unknown),
    );
  }

  checkPublicGate(input: {
    ctx: OperationContext;
    targetWikiId: string;
    path: PublicPublicationGatePath;
  }): Promise<Outcome<PublicationGateDecision>> {
    return this.#finish('checkPublicGate', input as unknown, () =>
      this.#core.checkPublicGate(input as unknown),
    );
  }

  fetchTargetAuthority(input: {
    ctx: OperationContext;
    targetWikiId: string;
    targetTenantId: string;
    targetReference: string;
    capabilityToken: string;
    bindingScope: CapabilityBindingScope;
  }): Promise<Outcome<ResolvedAuthority>> {
    return this.#finish('fetchTargetAuthority', input as unknown, () =>
      this.#core.fetchTargetAuthority(input as unknown),
    );
  }

  getRemoteAvailability(input: {
    ctx: OperationContext;
    targetTenantId: string;
    targetWikiId: string;
  }): Promise<Outcome<RemoteAvailabilityDecision>> {
    return this.#finish('getRemoteAvailability', input as unknown, () =>
      this.#core.getRemoteAvailability(input as unknown),
    );
  }

  async resetPublishedBaseline(input: {
    ctx: OperationContext;
    targetWikiId: string;
    targetAccess?: TargetEndAccess;
    targetTenantId?: string;
    bindingScope?: CapabilityBindingScope;
  }): Promise<
    Outcome<{
      readonly targetWikiId: string;
      readonly headCursor: PublishedCursor | null;
      readonly sequence: number;
    }>
  > {
    const reset = (
      this.#core as unknown as {
        readonly resetTargetBaseline?: (raw: unknown) => Promise<
          Outcome<{
            readonly targetWikiId: string;
            readonly headCursor: PublishedCursor | null;
            readonly sequence: number;
          }>
        >;
      }
    ).resetTargetBaseline;
    if (typeof reset !== 'function') return refuse('internal_error');
    return this.#finish('resetPublishedBaseline', input as unknown, () =>
      reset.call(this.#core, input as unknown),
    );
  }
}

