import { isPlainObject } from '../../shared/validation.ts';
import type {
  IdentityPort,
} from '../../identity-tenancy/ports/identity-port.ts';
import type { KeyCustodyPort } from '../../identity-tenancy/ports/key-custody-port.ts';
import type { GnosisExportPort } from '../../gnosis-sync/ports/gnosis-export-port.ts';
import type { BackupRepositoryPort } from '../../backup/ports/backup-repository-port.ts';
import type { CatalogPort } from '../../catalog/ports/catalog-port.ts';
import type { PublicationPort, DiscoveryPort } from '../../publication/ports/publication-port.ts';
import type { InterlinkPort } from '../../interlink/ports/interlink-port.ts';
import type { CrossInstanceTransportPort } from '../../interlink/ports/cross-instance-transport-port.ts';
import type { DeploymentLicenceSurface, ValidatedDeploymentProfile } from '../../deployment-licence/interface.ts';
import type { D4Parity } from '../parity/d4-parity.ts';
import type {
  AuthContext,
  Clock,
  ExternalSurface,
  HandleServiceRequestInput,
  IdGenerator,
  Outcome,
  ParsedServiceRequest,
  ServiceEnvelope,
  ServiceOperationId,
  ServiceRefusalName,
  SessionAuthContext,
  SurfaceOperationId,
} from '../ports/service-surface-port.ts';
import type { ServiceComposition } from '../ports/composition-operations.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RouteBinding, RouteRegistry } from './route-registry.ts';
import type { RateLimiter } from './rate-limiter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import { RequestBounds, isCompositionOperation } from './request-bounds.ts';
import { RequestAuthenticator } from '../auth/request-auth.ts';
import { AuthorizationGate } from '../auth/authorization-gate.ts';
import { SecurityCarveoutClassifier } from '../auth/security-carveout.ts';
import { RefusalMapper, normalizeOutcome, refuseValue, isServiceRefusalName } from '../errors/refusal-mapping.ts';
import { operationDeclaresLocalWikiId, operationTopAllowedKeys, operationCommandAllowedKeys, validateOperationPayload } from './operation-schemas.ts';
import { executeCompositionRequest } from './operation-dispatch.ts';
import { isRateLimitChecked } from './rate-limit-proof.ts';

export interface RequestPipelineDeps {
  readonly identity: IdentityPort;
  readonly keyCustody?: KeyCustodyPort;
  readonly gnosis?: GnosisExportPort;
  readonly backup?: BackupRepositoryPort;
  readonly catalog?: CatalogPort;
  readonly publication?: PublicationPort;
  readonly discovery?: DiscoveryPort;
  readonly interlink?: InterlinkPort;
  readonly crossInstance?: CrossInstanceTransportPort;
  readonly deployment?: DeploymentLicenceSurface;
  readonly composition: ServiceComposition;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly log: RedactedLogEmitter;
  readonly limits: LimitsAdapter;
  readonly rateLimiter: RateLimiter;
  readonly routeRegistry: RouteRegistry;
  readonly parity?: D4Parity;
  readonly profile?: ValidatedDeploymentProfile;
  readonly surfaceHandlers?: Partial<
    Record<
      SurfaceOperationId,
      (ctx: ParsedServiceRequest['ctx']) => Promise<Outcome<unknown>> | Outcome<unknown>
    >
  >;
}

function safeRecordFromValue(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) return {};
  const out: Record<string, unknown> = {};
  try {
    for (const key of Object.keys(value)) {
      out[key] = (value as Record<string, unknown>)[key];
    }
  } catch {
    return {};
  }
  return out;
}

function deriveRequestPayload(request: ParsedServiceRequest): Record<string, unknown> {
  const payload = safeRecordFromValue(request.body);
  Object.assign(payload, safeRecordFromValue(request.params));
  const topAllowed =
    typeof request.operation === 'string' && isCompositionOperation(request.operation)
      ? operationTopAllowedKeys(request.operation)
      : [];
  if (
    request.targetWikiId !== undefined &&
    payload.wikiId === undefined &&
    topAllowed.includes('wikiId')
  ) {
    payload.wikiId = request.targetWikiId;
  }
  if (
    request.targetWikiId !== undefined &&
    payload.targetWikiId === undefined &&
    topAllowed.includes('targetWikiId') &&
    !topAllowed.includes('localWikiId')
  ) {
    payload.targetWikiId = request.targetWikiId;
  }
  return payload;
}

function deriveTargetWiki(request: ParsedServiceRequest, payload: Record<string, unknown>): string | undefined {
  if (typeof payload.wikiId === 'string' && payload.wikiId.length > 0) return payload.wikiId;
  if (typeof payload.sourceWikiId === 'string' && payload.sourceWikiId.length > 0) return payload.sourceWikiId;
  if (typeof payload.localWikiId === 'string' && payload.localWikiId.length > 0) return payload.localWikiId;
  if (isPlainObject(payload.command)) {
    const cmd = payload.command as Record<string, unknown>;
    if (typeof cmd.wikiId === 'string' && cmd.wikiId.length > 0) return cmd.wikiId;
  }
  if (request.targetWikiId !== undefined && request.targetWikiId.length > 0) return request.targetWikiId;
  if (typeof payload.targetWikiId === 'string' && payload.targetWikiId.length > 0) return payload.targetWikiId;
  if (request.credential?.kind === 'capability_token' && typeof request.credential.wikiId === 'string') {
    return request.credential.wikiId;
  }
  return undefined;
}

export class RequestPipeline {
  readonly deps: RequestPipelineDeps;
  readonly bounds: RequestBounds;
  readonly authenticator: RequestAuthenticator;
  readonly authz: AuthorizationGate;
  readonly carveOut: SecurityCarveoutClassifier = new SecurityCarveoutClassifier();
  readonly refusalMapper: RefusalMapper = new RefusalMapper();

  constructor(deps: RequestPipelineDeps) {
    this.deps = deps;
    this.bounds = new RequestBounds(deps.limits);
    this.authenticator = new RequestAuthenticator(deps.identity, deps.limits);
    this.authz = new AuthorizationGate(deps.identity);
  }

  async handleRequest(input: HandleServiceRequestInput): Promise<ServiceEnvelope> {
    let request: ParsedServiceRequest | undefined;
    let ids = {
      requestId: this.deps.ids.requestId(),
      correlationId: this.deps.ids.correlationId(),
    };
    try {
      if (!isPlainObject(input) || !isPlainObject(input.request)) {
        this.#logPreParse(ids, 'transport.preparse', 'validation_error', 'request');
        return this.refusalMapper.toPreParseRefusal(ids, 'validation_error', 'request');
      }
      const candidate = input.request as unknown as Record<string, unknown>;
      if (isPlainObject(candidate.ctx)) {
        const ctx = candidate.ctx as Record<string, unknown>;
        if (
          typeof ctx.requestId === 'string' &&
          ctx.requestId.length > 0 &&
          typeof ctx.correlationId === 'string' &&
          ctx.correlationId.length > 0
        ) {
          ids = { requestId: ctx.requestId, correlationId: ctx.correlationId };
        }
      }
      const ctx = candidate.ctx;
      if (!isPlainObject(ctx)) {
        this.#logPreParse(ids, 'transport.preparse', 'validation_error', 'ctx');
        return this.refusalMapper.toPreParseRefusal(ids, 'validation_error', 'ctx');
      }
      const ctxRecord = ctx as Record<string, unknown>;
      const surface = ctxRecord.surface;
      if (surface !== 'http' && surface !== 'mcp') {
        this.#logPreParse(ids, 'transport.preparse', 'validation_error', 'surface');
        return this.refusalMapper.toPreParseRefusal(ids, 'validation_error', 'surface');
      }
      if (
        typeof ctxRecord.requestId !== 'string' ||
        ctxRecord.requestId.length === 0 ||
        typeof ctxRecord.correlationId !== 'string' ||
        ctxRecord.correlationId.length === 0 ||
        typeof candidate.operation !== 'string' ||
        typeof candidate.method !== 'string'
      ) {
        this.#logPreParse(ids, 'transport.preparse', 'validation_error', 'request');
        return this.refusalMapper.toPreParseRefusal(ids, 'validation_error', 'request');
      }
      request = input.request;
      const proofOutcome = this.bounds.verifyRawProof(request, input.rawProof);
      if (!proofOutcome.ok) {
        const op = this.#safeOperation(request);
        this.#logPreParse(ids, op, proofOutcome.refusal, proofOutcome.field);
        return this.refusalMapper.toPreParseRefusal(ids, proofOutcome.refusal, proofOutcome.field);
      }
      if (!isRateLimitChecked(request)) {
        const callerKey = this.computeCallerClassKey(request.ctx.clientKey);
        const callerOutcome = this.deps.rateLimiter.check({
          key: callerKey,
          surface: request.ctx.surface,
          operation: request.operation,
        });
        if (!callerOutcome.ok) {
          return this.#rateRefusalEnvelope(ids, this.#safeOperation(request), callerOutcome);
        }
        if (request.credential !== undefined) {
          const credentialKey = this.computeCredentialRateLimitKey(request.credential);
          const credentialOutcome = this.deps.rateLimiter.check({
            key: credentialKey,
            surface: request.ctx.surface,
            operation: request.operation,
          });
          if (!credentialOutcome.ok) {
            return this.#rateRefusalEnvelope(ids, this.#safeOperation(request), credentialOutcome);
          }
        }
      }
      const route = this.deps.routeRegistry.resolveOperation(request.operation, request.ctx.surface);
      if (!route.ok) {
        this.#logRoute(ids, route.refusal, route.field);
        return this.refusalMapper.toPreParseRefusal(ids, route.refusal, route.field);
      }
      const binding = route.value;
      if (binding.surface === 'http' && binding.httpMethod !== undefined && request.method !== binding.httpMethod) {
        this.#logRoute(ids, 'method_not_allowed', 'method');
        return this.refusalMapper.toPreParseRefusal(ids, 'method_not_allowed', 'method');
      }
      const carve = this.carveOut.check(binding.operation, request.ctx.surface);
      if (!carve.ok) {
        this.#logOperationRefusal(ids, binding.operation, carve.refusal, carve.subject, carve.field);
        return this.refusalMapper.toPreParseRefusal(ids, carve.refusal, carve.field, carve.subject);
      }
      const payload = deriveRequestPayload(request);
      if (isCompositionOperation(binding.operation) && operationDeclaresLocalWikiId(binding.operation)) {
        const localWiki = payload.localWikiId;
        if (
          typeof localWiki !== 'string' ||
          localWiki.trim().length === 0 ||
          Buffer.byteLength(localWiki, 'utf8') > 256 ||
          !/^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(localWiki) ||
          /[\\/]|\.\./.test(localWiki)
        ) {
          this.#logOperationRefusal(ids, binding.operation, 'validation_error', undefined, 'localWikiId');
          return this.refusalMapper.toPreParseRefusal(ids, 'validation_error', 'localWikiId');
        }
      }
      if (
        !binding.preAuth &&
        !binding.sessionOnly &&
        request.credential !== undefined &&
        deriveTargetWiki(request, payload) === undefined
      ) {
        this.#logOperationRefusal(ids, binding.operation, 'validation_error', undefined, 'localWikiId');
        return this.refusalMapper.toPreParseRefusal(ids, 'validation_error', 'localWikiId');
      }
      const authResult = await this.#authenticate(request, binding, payload);
      if (!authResult.ok) {
        this.#logOperationRefusal(ids, binding.operation, authResult.refusal, authResult.subject, authResult.field);
        return this.refusalMapper.toPreParseRefusal(ids, authResult.refusal, authResult.field, authResult.subject);
      }
      const auth = authResult.value.auth;
      const sessionAuth = authResult.value.sessionAuth;
      if (binding.operatorSessionRequired && sessionAuth === undefined) {
        this.#logOperationRefusal(ids, binding.operation, 'unauthenticated', undefined, 'credential');
        return this.refusalMapper.toPreParseRefusal(ids, 'unauthenticated', 'credential');
      }
      const authorizeResult = await this.#authorize(auth, binding, request, payload);
      if (!authorizeResult.ok) {
        this.#logOperationRefusal(ids, binding.operation, authorizeResult.refusal, authorizeResult.subject, authorizeResult.field);
        return this.refusalMapper.toPreParseRefusal(ids, authorizeResult.refusal, authorizeResult.field, authorizeResult.subject);
      }
      if (request.validationErrors !== undefined && request.validationErrors.length > 0) {
        const field = request.validationErrors[0];
        this.#logOperationRefusal(ids, binding.operation, 'validation_error', undefined, field);
        return this.refusalMapper.toPreParseRefusal(ids, 'validation_error', field);
      }
      if (isCompositionOperation(binding.operation)) {
        const topAllowed = operationTopAllowedKeys(binding.operation);
        const cmdAllowed = operationCommandAllowedKeys(binding.operation);
        if (
          Object.hasOwn(payload, 'localWikiId') &&
          !topAllowed.includes('localWikiId') &&
          !cmdAllowed.includes('localWikiId')
        ) {
          delete payload.localWikiId;
        }
        if (binding.surface === 'mcp') {
          const surfaceCheck = this.bounds.validateSurfaceField(payload);
          if (!surfaceCheck.ok) {
            this.#logOperationRefusal(ids, binding.operation, surfaceCheck.refusal, surfaceCheck.subject, surfaceCheck.field);
            return this.refusalMapper.toPreParseRefusal(ids, surfaceCheck.refusal, surfaceCheck.field, surfaceCheck.subject);
          }
        }
        const shape = validateOperationPayload(binding.operation, payload, this.deps.limits);
        if (!shape.ok) {
          this.#logOperationRefusal(ids, binding.operation, shape.refusal, shape.subject, shape.field);
          return this.refusalMapper.toPreParseRefusal(ids, shape.refusal, shape.field, shape.subject);
        }
      } else {
        const shape = this.bounds.validateMcpToolInput(binding, payload);
        if (!shape.ok) {
          this.#logOperationRefusal(ids, binding.operation, shape.refusal, shape.subject, shape.field);
          return this.refusalMapper.toPreParseRefusal(ids, shape.refusal, shape.field, shape.subject);
        }
      }

      let outcome: Outcome<unknown>;
      if (isCompositionOperation(binding.operation)) {
        outcome = await executeCompositionRequest(
          this.deps.composition,
          binding.operation,
          request,
          auth,
          sessionAuth,
          this.deps.profile,
        );
      } else {
        const surfaceHandler =
          this.deps.surfaceHandlers?.[binding.operation as SurfaceOperationId];
        if (surfaceHandler) {
          outcome = await surfaceHandler(request.ctx);
        } else {
          outcome = await binding.handler.run({ ctx: request.ctx, auth, sessionAuth, request });
        }
      }
      const normalized = normalizeOutcome<unknown>(outcome);
      if (!normalized.ok && !isCompositionOperation(binding.operation)) {
        this.#logOperationRefusal(ids, binding.operation, normalized.refusal, normalized.subject, normalized.field);
      }
      return this.refusalMapper.toEnvelope(request, normalized);
    } catch {
      const op = request ? this.#safeOperation(request) : 'transport.preparse';
      this.#logPreParse(ids, op, 'internal_error', undefined, 'request.internal_error');
      const envelope = this.refusalMapper.toPreParseRefusal(ids, 'internal_error');
      return envelope;
    }
  }

  #safeOperation(request: ParsedServiceRequest): ServiceOperationId | 'transport.preparse' {
    try {
      if (typeof request.operation === 'string' && request.operation.startsWith('compose')) {
        return request.operation as ServiceOperationId;
      }
    } catch {
      // ignore
    }
    return 'transport.preparse';
  }

  computeCallerClassKey(clientKey?: string): string {
    try {
      if (typeof clientKey === 'string' && clientKey.trim().length > 0) {
        const bounded =
          Buffer.byteLength(clientKey, 'utf8') > 512
            ? Buffer.from(clientKey, 'utf8').subarray(0, 512).toString('utf8')
            : clientKey;
        return this.deps.ids.rateLimitKey(`caller:${bounded}`);
      }
      return this.deps.ids.rateLimitKey('caller:anonymous');
    } catch {
      return this.deps.ids.rateLimitKey('caller:anonymous');
    }
  }

  computeCredentialRateLimitKey(credential: ParsedServiceRequest['credential']): string {
    try {
      if (credential && typeof credential === 'object') {
        if (credential.kind === 'device_token') return this.deps.ids.rateLimitKey(`credential:device:${credential.token}`);
        if (credential.kind === 'session') return this.deps.ids.rateLimitKey(`credential:session:${credential.sessionRef}`);
        if (credential.kind === 'capability_token') {
          return this.deps.ids.rateLimitKey(`credential:capability:${credential.token}:${credential.wikiId}`);
        }
      }
    } catch {
      // fallthrough
    }
    return this.deps.ids.rateLimitKey('credential:invalid');
  }

  computeRateLimitKey(input: {
    readonly credential?: ParsedServiceRequest['credential'];
    readonly clientKey?: string;
  }): string {
    if (input.credential !== undefined) return this.computeCredentialRateLimitKey(input.credential);
    return this.computeCallerClassKey(input.clientKey);
  }

  #rateRefusalEnvelope(
    ids: { requestId: string; correlationId: string },
    operation: ServiceOperationId | 'transport.preparse' | 'route.resolve',
    outcome: { readonly refusal: ServiceRefusalName; readonly field?: string; readonly subject?: string },
  ): ServiceEnvelope {
    if (outcome.refusal === 'validation_error') {
      const subject = outcome.subject ?? 'rate_limit.requests_per_minute';
      this.deps.log.refusal({
        level: 'warn',
        event: 'request.refused',
        operation,
        refusal: 'validation_error',
        ids,
        subject,
        ...(outcome.field !== undefined ? { field: outcome.field } : {}),
      });
      return this.refusalMapper.toPreParseRefusal(ids, 'validation_error', outcome.field, subject);
    }
    this.#logPreParse(ids, operation, outcome.refusal, undefined, 'request.rate_limited', {
      httpStatus: 429,
    });
    return this.refusalMapper.toPreParseRefusal(ids, outcome.refusal);
  }

  async #authenticate(
    request: ParsedServiceRequest,
    binding: RouteBinding,
    payload: Record<string, unknown>,
  ): Promise<Outcome<{ auth?: AuthContext; sessionAuth?: SessionAuthContext }>> {
    const ctx = request.ctx;
    const credential = request.credential;
    if (binding.preAuth) {
      if (binding.optionalAuth && credential !== undefined) {
        const target = deriveTargetWiki(request, payload);
        return this.authenticator.authenticate({
          ctx,
          credential,
          ...(target !== undefined ? { targetWikiId: target } : {}),
          preAuth: false,
        });
      }
      return { ok: true, value: {} };
    }
    if (binding.sessionOnly) {
      if (credential === undefined) {
        return { ok: false, refusal: 'unauthenticated', field: 'credential' };
      }
      let kind: unknown;
      try {
        kind = (credential as { kind?: unknown }).kind;
      } catch {
        return { ok: false, refusal: 'unauthenticated', field: 'credential' };
      }
      if (kind !== 'session' && kind !== 'device_token') {
        return { ok: false, refusal: 'unauthenticated', field: 'credential' };
      }
      const bound = await this.authenticator.authenticate({
        ctx,
        credential,
        preAuth: false,
      });
      if (!bound.ok) return bound;
      if (!bound.value.sessionAuth) {
        return { ok: false, refusal: 'unauthenticated', field: 'credential' };
      }
      return { ok: true, value: { sessionAuth: bound.value.sessionAuth } };
    }
    if (credential === undefined) {
      return { ok: false, refusal: 'unauthenticated', field: 'credential' };
    }
    const target = deriveTargetWiki(request, payload);
    const result = await this.authenticator.authenticate({
      ctx,
      credential,
      ...(target !== undefined ? { targetWikiId: target } : {}),
      preAuth: false,
    });
    if (!result.ok) return result;
    if (!result.value.auth) {
      return { ok: false, refusal: 'unauthenticated', field: 'credential' };
    }
    return result;
  }

  async #authorize(
    auth: AuthContext | undefined,
    binding: RouteBinding,
    request: ParsedServiceRequest,
    payload: Record<string, unknown>,
  ): Promise<Outcome<true>> {
    if (!binding.requiredAction) return { ok: true, value: true };
    if (!auth) return { ok: false, refusal: 'unauthenticated', field: 'credential' };
    const target = deriveTargetWiki(request, payload);
    if (!binding.targetIsRemote && target !== undefined) {
      const bound = this.authz.bindWiki(auth, target);
      if (!bound.ok) return bound;
    }
    if (binding.ownerRoleRequired && auth.authority.role !== 'owner') {
      return { ok: false, refusal: 'forbidden', subject: 'wikiId' };
    }
    const resource = binding.targetIsRemote ? auth.authority.wikiId : target ?? auth.authority.wikiId;
    if (binding.ownerOnlyRead) {
      const decision = await this.authz.requireOwnerRead({
        ctx: request.ctx,
        auth,
        action: 'wiki.manage_acl',
        resource,
      });
      if (!decision.ok) return decision;
    } else {
      const decision = await this.authz.authorize({
        ctx: request.ctx,
        auth,
        action: binding.requiredAction,
        resource,
      });
      if (!decision.ok) return decision;
    }
    if (binding.requiresPublicLevel && auth.authority.encryptionLevel !== 'public') {
      return { ok: false, refusal: 'encryption_lift_required', field: 'encryptionLevel' };
    }
    return { ok: true, value: true };
  }

  #logPreParse(
    ids: { requestId: string; correlationId: string },
    operation: ServiceOperationId | 'transport.preparse' | 'route.resolve',
    refusal: string,
    field?: string,
    event = 'request.refused',
    detail?: Readonly<Record<string, string | number | boolean | null>>,
  ): void {
    const safeRefusal = isServiceRefusalName(refusal) ? refusal : 'internal_error';
    this.deps.log.refusal({
      level: safeRefusal === 'internal_error' ? 'error' : 'warn',
      event,
      operation,
      refusal: safeRefusal,
      ids,
      ...(field !== undefined ? { field } : {}),
      ...(detail !== undefined ? { detail } : {}),
    });
  }

  #logRoute(ids: { requestId: string; correlationId: string }, refusal: string, field?: string): void {
    this.#logPreParse(ids, 'route.resolve', refusal, field);
  }

  #logOperationRefusal(
    ids: { requestId: string; correlationId: string },
    operation: string,
    refusal: string,
    subject?: string,
    field?: string,
  ): void {
    const safeRefusal = isServiceRefusalName(refusal) ? refusal : 'internal_error';
    this.deps.log.refusal({
      level: safeRefusal === 'internal_error' ? 'error' : 'warn',
      event: safeRefusal === 'internal_error' ? 'request.internal_error' : 'request.refused',
      operation: operation as never,
      refusal: safeRefusal,
      ids,
      ...(field !== undefined ? { field } : {}),
      ...(subject !== undefined ? { subject } : {}),
    });
  }
}
