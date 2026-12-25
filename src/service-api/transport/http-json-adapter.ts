import { isPlainObject } from '../../shared/validation.ts';
import type {
  AuthCredential,
  Clock,
  ExternalSurface,
  IdGenerator,
  PaginationInput,
  ParsedServiceRequest,
  RawHttpRequest,
  RawSizeProof,
  ServiceEnvelope,
  ServiceOperationId,
} from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import type { RefusalMapper } from '../errors/refusal-mapping.ts';
import type { RequestPipeline } from './request-pipeline.ts';
import type { RouteRegistry } from './route-registry.ts';
import { RequestBounds, isCompositionOperation } from './request-bounds.ts';
import { operationTopAllowedKeys, operationCommandAllowedKeys } from './operation-schemas.ts';
import {
  isCallerClassRateLimitChecked,
  markRateLimitChecked,
} from './rate-limit-proof.ts';
import {
  applyPathParams,
  credentialFromHeaders,
  preParseRefusal,
  resolveCorrelationId,
  safeHeaderLookup,
} from './adapter-common.ts';

const ENVELOPE_KEYS = new Set([
  'method',
  'path',
  'route',
  'body',
  'params',
  'query',
  'credential',
  'targetWikiId',
  'pagination',
  'surface',
]);

function copyRecord(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) return {};
  const out: Record<string, unknown> = {};
  try {
    for (const key of Object.keys(value)) {
      out[key] = (value as Record<string, unknown>)[key];
    }
  } catch {
    // ignore hostile getter
  }
  return out;
}

export class HttpJsonAdapter {
  readonly pipeline: RequestPipeline;
  readonly routes: RouteRegistry;
  readonly envelope: RefusalMapper;
  readonly log: RedactedLogEmitter;
  readonly limits: LimitsAdapter;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly bounds: RequestBounds;

  constructor(
    pipeline: RequestPipeline,
    routes: RouteRegistry,
    envelope: RefusalMapper,
    log: RedactedLogEmitter,
    limits: LimitsAdapter,
    clock: Clock,
    ids: IdGenerator,
  ) {
    this.pipeline = pipeline;
    this.routes = routes;
    this.envelope = envelope;
    this.log = log;
    this.limits = limits;
    this.clock = clock;
    this.ids = ids;
    this.bounds = new RequestBounds(limits);
  }

  async handle(raw: RawHttpRequest): Promise<ServiceEnvelope> {
    const requestId = this.ids.requestId();
    let correlationId = this.ids.correlationId();
    const ids = { requestId, correlationId };
    try {
      let inboundCorrelation: unknown;
      let bytes: unknown;
      let declaredLength: unknown;
      let headers: unknown;
      let clientKeyMaterial: string | undefined;
      try {
        const rawRecord = raw as unknown as Record<string, unknown> | undefined;
        inboundCorrelation = rawRecord?.inboundCorrelationId;
        bytes = rawRecord?.bytes;
        declaredLength = rawRecord?.declaredLength;
        headers = rawRecord?.headers;
        const rawClientKey = rawRecord?.clientKey;
        const rawRemote = rawRecord?.remoteAddress;
        if (typeof rawClientKey === 'string' && rawClientKey.trim().length > 0) {
          clientKeyMaterial = rawClientKey;
        } else if (typeof rawRemote === 'string' && rawRemote.trim().length > 0) {
          clientKeyMaterial = rawRemote;
        }
      } catch {
        inboundCorrelation = undefined;
        bytes = undefined;
        declaredLength = undefined;
        headers = undefined;
        clientKeyMaterial = undefined;
      }
      if (inboundCorrelation === undefined) {
        inboundCorrelation = safeHeaderLookup(headers, ['x-correlation-id', 'correlation-id']);
      }
      correlationId = resolveCorrelationId(inboundCorrelation, this.limits, this.ids);
      ids.correlationId = correlationId;
      const callerPreChecked =
        typeof raw === 'object' && raw !== null && isCallerClassRateLimitChecked(raw as object);
      if (!callerPreChecked) {
        const callerRateKey = this.pipeline.computeCallerClassKey(clientKeyMaterial);
        const rateOutcome = this.pipeline.deps.rateLimiter.check({
          key: callerRateKey,
          surface: 'http',
          operation: 'transport.preparse' as never,
        });
        if (!rateOutcome.ok) {
          return this.#rateRefusal(ids, rateOutcome, 'transport.preparse');
        }
      }
      if (!(bytes instanceof Uint8Array)) {
        return this.#refuse(ids, 'validation_error', 'body');
      }
      const bound = this.bounds.validateBodyLength(
        bytes.byteLength,
        typeof declaredLength === 'number' ? declaredLength : undefined,
      );
      if (!bound.ok) {
        return this.#refuse(ids, bound.refusal, bound.field);
      }
      let parsed: unknown = {};
      if (bytes.byteLength > 0) {
        const parsedOutcome = this.bounds.parseJson(bytes);
        if (!parsedOutcome.ok) {
          return this.#refuse(ids, parsedOutcome.refusal, parsedOutcome.field);
        }
        parsed = parsedOutcome.value;
      }
      if (!isPlainObject(parsed)) {
        return this.#refuse(ids, 'validation_error', 'body');
      }
      const parsedRecord = parsed as Record<string, unknown>;
      const surfaceCheck = this.bounds.validateSurfaceField(parsed);
      if (!surfaceCheck.ok) {
        return this.#refuse(ids, surfaceCheck.refusal, surfaceCheck.field);
      }

      let method = safeHeaderLookup(headers, ['method', ':method', 'x-http-method']);
      let path = safeHeaderLookup(headers, ['path', ':path', 'x-http-path', 'x-path']);
      let envelopeMode = false;
      if ((method === undefined || path === undefined) && typeof parsedRecord.method === 'string') {
        const candidatePath =
          typeof parsedRecord.path === 'string'
            ? parsedRecord.path
            : typeof parsedRecord.route === 'string'
              ? parsedRecord.route
              : undefined;
        if (candidatePath !== undefined) {
          method = parsedRecord.method;
          path = candidatePath;
          envelopeMode = true;
        }
      }
      if (method === undefined || path === undefined) {
        this.log.refusal({
          level: 'warn',
          event: 'request.refused',
          operation: 'route.resolve',
          refusal: 'route_not_found',
          ids,
          field: 'route',
        });
        return this.envelope.toPreParseRefusal(ids, 'route_not_found', 'route');
      }
      const route = this.routes.resolveHttp(method.toUpperCase(), path);
      if (!route.ok) {
        this.log.refusal({
          level: 'warn',
          event: 'request.refused',
          operation: 'route.resolve',
          refusal: route.refusal,
          ids,
          ...(route.field !== undefined ? { field: route.field } : {}),
        });
        return this.envelope.toPreParseRefusal(ids, route.refusal, route.field);
      }
      const binding = route.value;
      const operation = binding.operation;
      const compositionOperation = isCompositionOperation(operation)
        ? (operation as ServiceOperationId)
        : undefined;

      let payload: Record<string, unknown>;
      let credential: AuthCredential | undefined;
      let envelopeTargetWikiId: string | undefined;
      let pagination: PaginationInput | undefined;
      if (envelopeMode) {
        payload = copyRecord(parsedRecord.body);
        Object.assign(payload, copyRecord(parsedRecord.params));
        Object.assign(payload, copyRecord(parsedRecord.query));
        for (const [key, value] of Object.entries(parsedRecord)) {
          if (!ENVELOPE_KEYS.has(key)) payload[key] = value;
        }
        if (parsedRecord.credential !== undefined) {
          credential = parsedRecord.credential as AuthCredential;
        }
        if (parsedRecord.targetWikiId !== undefined) {
          if (payload.targetWikiId === undefined) payload.targetWikiId = parsedRecord.targetWikiId;
        }
        if (isPlainObject(parsedRecord.pagination)) {
          const p = parsedRecord.pagination as Record<string, unknown>;
          pagination = {
            ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
            ...(typeof p.cursor === 'string' ? { cursor: p.cursor } : {}),
          };
        }
      } else {
        payload = copyRecord(parsedRecord);
        if (payload.credential !== undefined) {
          credential = payload.credential as AuthCredential;
          delete payload.credential;
        }
        if (isPlainObject(payload.pagination)) {
          const p = payload.pagination as Record<string, unknown>;
          pagination = {
            ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
            ...(typeof p.cursor === 'string' ? { cursor: p.cursor } : {}),
          };
          delete payload.pagination;
        }
      }
      if (credential === undefined) {
        credential = credentialFromHeaders(headers);
      }
      if (pagination === undefined) {
        const limit = payload.limit;
        const cursor = payload.cursor;
        if (typeof limit === 'number' || typeof cursor === 'string') {
          pagination = {
            ...(typeof limit === 'number' ? { limit } : {}),
            ...(typeof cursor === 'string' ? { cursor } : {}),
          };
        }
      }
      void envelopeTargetWikiId;
      const topAllowed = compositionOperation ? operationTopAllowedKeys(compositionOperation) : [];
      const cmdAllowed = compositionOperation ? operationCommandAllowedKeys(compositionOperation) : [];
      const validationErrors: string[] = [];
      const declaresLocalWikiId = topAllowed.includes('localWikiId') || cmdAllowed.includes('localWikiId');
      let transportLocalWikiId: string | undefined;
      if (Object.hasOwn(payload, 'localWikiId')) {
        const lw = payload.localWikiId;
        if (!declaresLocalWikiId) {
          delete payload.localWikiId;
          if (typeof lw === 'string' && lw.trim().length > 0) {
            transportLocalWikiId = lw;
          } else if (lw !== undefined) {
            validationErrors.push('localWikiId');
          }
        } else if (typeof lw === 'string' && lw.trim().length > 0) {
          transportLocalWikiId = lw;
        }
      }
      const applied = applyPathParams(payload, compositionOperation, binding.pathParams);
      validationErrors.push(...applied.conflicts);
      const pathLocalWikiId =
        binding.pathParams?.wikiId ?? binding.pathParams?.sourceWikiId ?? applied.targetWikiId;
      if (
        !declaresLocalWikiId &&
        transportLocalWikiId !== undefined &&
        pathLocalWikiId !== undefined &&
        transportLocalWikiId !== pathLocalWikiId
      ) {
        validationErrors.push('localWikiId');
      }
      let targetWikiId: string | undefined;
      if (declaresLocalWikiId) {
        targetWikiId =
          typeof payload.localWikiId === 'string' && payload.localWikiId.length > 0
            ? payload.localWikiId
            : transportLocalWikiId;
      } else if (pathLocalWikiId !== undefined && pathLocalWikiId.length > 0) {
        targetWikiId = pathLocalWikiId;
      } else if (transportLocalWikiId !== undefined) {
        targetWikiId = transportLocalWikiId;
      } else if (typeof payload.wikiId === 'string' && payload.wikiId.length > 0) {
        targetWikiId = payload.wikiId;
      } else if (typeof payload.sourceWikiId === 'string' && payload.sourceWikiId.length > 0) {
        targetWikiId = payload.sourceWikiId;
      } else if (isPlainObject(payload.command)) {
        const cmd = payload.command as Record<string, unknown>;
        if (typeof cmd.wikiId === 'string' && cmd.wikiId.length > 0) targetWikiId = cmd.wikiId;
      }
      if (targetWikiId === undefined && credential?.kind === 'capability_token') {
        targetWikiId = credential.wikiId;
      }
      if (credential !== undefined) {
        const credentialRateKey = this.pipeline.computeCredentialRateLimitKey(credential);
        const credentialRateOutcome = this.pipeline.deps.rateLimiter.check({
          key: credentialRateKey,
          surface: 'http',
          operation: (compositionOperation ?? 'transport.preparse') as never,
        });
        if (!credentialRateOutcome.ok) {
          return this.#rateRefusal(ids, credentialRateOutcome, compositionOperation ?? 'transport.preparse');
        }
      }

      const rawProof: RawSizeProof = {
        rawBytes: bytes.byteLength,
        maxBytes: this.limits.bodyBytesMax(),
        bounded: true,
        parsed: true,
      };
      const request: ParsedServiceRequest = {
        ctx: {
          requestId: ids.requestId,
          correlationId: ids.correlationId,
          surface: 'http' as ExternalSurface,
        },
        operation: operation as unknown as ServiceOperationId,
        method: method.toUpperCase() as ParsedServiceRequest['method'],
        ...(credential !== undefined ? { credential } : {}),
        ...(targetWikiId !== undefined ? { targetWikiId } : {}),
        params: payload,
        body: payload,
        ...(pagination !== undefined ? { pagination } : {}),
        receivedAt: this.clock.now(),
        ...(validationErrors.length > 0 ? { validationErrors } : {}),
      };
      markRateLimitChecked(request);
      return await this.pipeline.handleRequest({ request, rawProof });
    } catch {
      this.log.refusal({
        level: 'error',
        event: 'request.internal_error',
        operation: 'transport.preparse',
        refusal: 'internal_error',
        ids,
      });
      return this.envelope.toPreParseRefusal(ids, 'internal_error');
    }
  }

  #rateRefusal(
    ids: { requestId: string; correlationId: string },
    outcome: { readonly refusal: string; readonly field?: string; readonly subject?: string },
    operation: import('../ports/service-surface-port.ts').ServiceOperationId | 'transport.preparse',
  ): ServiceEnvelope {
    if (outcome.refusal === 'validation_error') {
      const subject = outcome.subject ?? 'rate_limit.requests_per_minute';
      this.log.refusal({
        level: 'warn',
        event: 'request.refused',
        operation,
        refusal: 'validation_error',
        ids,
        subject,
        ...(outcome.field !== undefined ? { field: outcome.field } : {}),
      });
      return this.envelope.toPreParseRefusal(ids, 'validation_error', outcome.field, subject);
    }
    this.log.refusal({
      level: 'warn',
      event: 'request.rate_limited',
      operation,
      refusal: 'rate_limited',
      ids,
      detail: { httpStatus: 429 },
    });
    return this.envelope.toPreParseRefusal(ids, 'rate_limited');
  }

  #refuse(
    ids: { requestId: string; correlationId: string },
    refusal: import('../ports/service-surface-port.ts').ServiceRefusalName,
    field?: string,
  ): ServiceEnvelope {
    const result = preParseRefusal({
      ids,
      refusal,
      ...(field !== undefined ? { field } : {}),
      log: this.log,
      mapper: this.envelope,
      operation: 'transport.preparse',
    });
    return result.envelope;
  }
}
