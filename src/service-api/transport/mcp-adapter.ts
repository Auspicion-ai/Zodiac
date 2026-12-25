import { isPlainObject } from '../../shared/validation.ts';
import type {
  AuthCredential,
  Clock,
  IdGenerator,
  PaginationInput,
  ParsedServiceRequest,
  RawMcpInvocation,
  RawSizeProof,
  ServiceEnvelope,
  ServiceOperationId,
} from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import type { SecurityCarveoutClassifier } from '../auth/security-carveout.ts';
import type { RefusalMapper } from '../errors/refusal-mapping.ts';
import type { RequestPipeline } from './request-pipeline.ts';
import type { RouteRegistry } from './route-registry.ts';
import { RequestBounds, checkDepthAndSurface, isCompositionOperation } from './request-bounds.ts';
import { operationTopAllowedKeys, operationCommandAllowedKeys } from './operation-schemas.ts';
import {
  deriveTargetFromPayload,
  preParseRefusal,
  resolveCorrelationId,
} from './adapter-common.ts';
import {
  isCallerClassRateLimitChecked,
  markRateLimitChecked,
} from './rate-limit-proof.ts';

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

export class McpAdapter {
  readonly pipeline: RequestPipeline;
  readonly routes: RouteRegistry;
  readonly carveOut: SecurityCarveoutClassifier;
  readonly envelope: RefusalMapper;
  readonly log: RedactedLogEmitter;
  readonly limits: LimitsAdapter;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly bounds: RequestBounds;

  constructor(
    pipeline: RequestPipeline,
    routes: RouteRegistry,
    carveOut: SecurityCarveoutClassifier,
    envelope: RefusalMapper,
    log: RedactedLogEmitter,
    limits: LimitsAdapter,
    clock: Clock,
    ids: IdGenerator,
  ) {
    this.pipeline = pipeline;
    this.routes = routes;
    this.carveOut = carveOut;
    this.envelope = envelope;
    this.log = log;
    this.limits = limits;
    this.clock = clock;
    this.ids = ids;
    this.bounds = new RequestBounds(limits);
  }

  async handle(raw: RawMcpInvocation): Promise<ServiceEnvelope> {
    const ids = {
      requestId: this.ids.requestId(),
      correlationId: this.ids.correlationId(),
    };
    try {
      let inboundCorrelation: unknown;
      try {
        inboundCorrelation = (raw as { inboundCorrelationId?: unknown } | undefined)?.inboundCorrelationId;
      } catch {
        inboundCorrelation = undefined;
      }
      ids.correlationId = resolveCorrelationId(inboundCorrelation, this.limits, this.ids);

      let bytes: unknown;
      let declaredLength: unknown;
      let rawArguments: unknown;
      let rawToolName: unknown;
      let clientKeyMaterial: string | undefined;
      try {
        const rawRecord = raw as unknown as Record<string, unknown> | undefined;
        bytes = rawRecord?.bytes;
        declaredLength = rawRecord?.declaredLength;
        rawArguments = rawRecord?.arguments;
        rawToolName = rawRecord?.toolName;
        const rawClientKey = rawRecord?.clientKey;
        const rawRemote = rawRecord?.remoteAddress;
        if (typeof rawClientKey === 'string' && rawClientKey.trim().length > 0) {
          clientKeyMaterial = rawClientKey;
        } else if (typeof rawRemote === 'string' && rawRemote.trim().length > 0) {
          clientKeyMaterial = rawRemote;
        }
      } catch {
        bytes = undefined;
        declaredLength = undefined;
        rawArguments = undefined;
        rawToolName = undefined;
        clientKeyMaterial = undefined;
      }
      const callerPreChecked =
        typeof raw === 'object' && raw !== null && isCallerClassRateLimitChecked(raw as object);
      if (!callerPreChecked) {
        const callerRateKey = this.pipeline.computeCallerClassKey(clientKeyMaterial);
        const rateOutcome = this.pipeline.deps.rateLimiter.check({
          key: callerRateKey,
          surface: 'mcp',
          operation: 'transport.preparse' as never,
        });
        if (!rateOutcome.ok) {
          return this.#rateRefusal(ids, rateOutcome, 'transport.preparse');
        }
      }
      if (!(bytes instanceof Uint8Array)) {
        return this.#refuse(ids, 'validation_error', 'body', 'transport.preparse');
      }
      const bound = this.bounds.validateBodyLength(
        bytes.byteLength,
        typeof declaredLength === 'number' ? declaredLength : undefined,
      );
      if (!bound.ok) {
        return this.#refuse(ids, bound.refusal, bound.field, 'transport.preparse');
      }
      let parsedValue: unknown = undefined;
      if (bytes.byteLength > 0) {
        const parsedOutcome = this.bounds.parseJson(bytes);
        if (!parsedOutcome.ok) {
          return this.#refuse(ids, parsedOutcome.refusal, parsedOutcome.field, 'transport.preparse');
        }
        parsedValue = parsedOutcome.value;
      }
      let payloadInput: unknown;
      if (rawArguments !== undefined) {
        payloadInput = rawArguments;
      } else if (parsedValue !== undefined) {
        if (isPlainObject(parsedValue)) {
          const p = parsedValue as Record<string, unknown>;
          if (p.arguments !== undefined) payloadInput = p.arguments;
          else if (p.input !== undefined) payloadInput = p.input;
          else payloadInput = parsedValue;
        } else {
          payloadInput = parsedValue;
        }
      } else {
        payloadInput = {};
      }
      let rawBytes = bytes.byteLength;
      if (rawArguments !== undefined) {
        let serializedArgs: string;
        try {
          const serialized = JSON.stringify(rawArguments);
          if (serialized === undefined) {
            return this.#refuse(ids, 'validation_error', 'body', 'transport.preparse');
          }
          serializedArgs = serialized;
        } catch {
          return this.#refuse(ids, 'validation_error', 'body', 'transport.preparse');
        }
        const argsBytes = Buffer.byteLength(serializedArgs, 'utf8');
        if (argsBytes > this.limits.bodyBytesMax()) {
          return this.#refuse(ids, 'payload_too_large', 'body', 'transport.preparse');
        }
        const depthCheck = checkDepthAndSurface(rawArguments);
        if (depthCheck.depthExceeded) {
          return this.#refuse(ids, 'validation_error', 'body', 'transport.preparse');
        }
        if (depthCheck.hasSurfaceKey) {
          return this.#refuse(ids, 'validation_error', 'surface', 'transport.preparse');
        }
        if (rawBytes === 0) rawBytes = argsBytes;
      }
      if (rawBytes === 0) {
        try {
          const serialized = JSON.stringify(payloadInput ?? {});
          rawBytes = serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8');
        } catch {
          rawBytes = 0;
        }
        if (rawBytes > this.limits.bodyBytesMax()) {
          return this.#refuse(ids, 'payload_too_large', 'body', 'transport.preparse');
        }
      }
      if (!isPlainObject(payloadInput)) {
        return this.#refuse(ids, 'validation_error', 'body', 'transport.preparse');
      }
      const surfaceCheck = this.bounds.validateSurfaceField(payloadInput);
      if (!surfaceCheck.ok) {
        return this.#refuse(ids, surfaceCheck.refusal, surfaceCheck.field, 'transport.preparse');
      }

      let toolName: unknown = rawToolName;
      if ((typeof toolName !== 'string' || toolName.length === 0) && isPlainObject(parsedValue)) {
        const p = parsedValue as Record<string, unknown>;
        if (typeof p.toolName === 'string') toolName = p.toolName;
        else if (typeof p.tool === 'string') toolName = p.tool;
      }
      if (typeof toolName !== 'string' || toolName.length === 0) {
        this.log.refusal({
          level: 'warn',
          event: 'request.refused',
          operation: 'route.resolve',
          refusal: 'route_not_found',
          ids,
          field: 'operation',
        });
        return this.envelope.toPreParseRefusal(ids, 'route_not_found', 'operation');
      }
      const route = this.routes.resolveMcpTool(toolName);
      if (!route.ok) {
        const classified = this.carveOut.classify(toolName, 'mcp');
        if (classified === 'security_configuration') {
          this.log.refusal({
            level: 'warn',
            event: 'request.refused',
            operation: toolName as never,
            refusal: 'mcp_not_available',
            ids,
            subject: 'mcp.security_configuration',
          });
          return this.envelope.toPreParseRefusal(
            ids,
            'mcp_not_available',
            undefined,
            'mcp.security_configuration',
          );
        }
        this.log.refusal({
          level: 'warn',
          event: 'request.refused',
          operation: 'route.resolve',
          refusal: 'route_not_found',
          ids,
          field: 'operation',
        });
        return this.envelope.toPreParseRefusal(ids, 'route_not_found', 'operation');
      }
      const binding = route.value;
      const rawCredential = isPlainObject(payloadInput) ? (payloadInput as Record<string, unknown>).credential : undefined;
      if (rawCredential !== undefined) {
        const credentialRateKey = this.pipeline.computeCredentialRateLimitKey(rawCredential as AuthCredential);
        const credentialRateOutcome = this.pipeline.deps.rateLimiter.check({
          key: credentialRateKey,
          surface: 'mcp',
          operation: binding.operation as never,
        });
        if (!credentialRateOutcome.ok) {
          return this.#rateRefusal(ids, credentialRateOutcome, binding.operation as never);
        }
      }
      const carve = this.carveOut.check(binding.operation, 'mcp');
      if (!carve.ok) {
        this.log.refusal({
          level: 'warn',
          event: 'request.refused',
          operation: binding.operation as never,
          refusal: carve.refusal,
          ids,
          ...(carve.subject !== undefined ? { subject: carve.subject } : {}),
          ...(carve.field !== undefined ? { field: carve.field } : {}),
        });
        return this.envelope.toPreParseRefusal(ids, carve.refusal, carve.field, carve.subject);
      }

      const payload = copyRecord(payloadInput);
      let credential: AuthCredential | undefined;
      if (payload.credential !== undefined) {
        credential = payload.credential as AuthCredential;
        delete payload.credential;
      }
      const composed = isCompositionOperation(binding.operation)
        ? (binding.operation as ServiceOperationId)
        : undefined;
      const topAllowed = composed ? operationTopAllowedKeys(composed) : [];
      const cmdAllowed = composed ? operationCommandAllowedKeys(composed) : [];
      const declaresLocalWikiId = topAllowed.includes('localWikiId') || cmdAllowed.includes('localWikiId');
      const validationErrors: string[] = [];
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
      let targetWikiId: string | undefined;
      if (declaresLocalWikiId) {
        if (typeof payload.localWikiId === 'string' && payload.localWikiId.length > 0) {
          targetWikiId = payload.localWikiId;
        } else {
          targetWikiId = transportLocalWikiId;
        }
      } else {
        targetWikiId = transportLocalWikiId ?? deriveTargetFromPayload(payload);
      }
      if (targetWikiId === undefined && credential?.kind === 'capability_token') {
        targetWikiId = credential.wikiId;
      }
      let pagination: PaginationInput | undefined;
      if (typeof payload.limit === 'number' || typeof payload.cursor === 'string') {
        pagination = {
          ...(typeof payload.limit === 'number' ? { limit: payload.limit } : {}),
          ...(typeof payload.cursor === 'string' ? { cursor: payload.cursor } : {}),
        };
      }
      const rawProof: RawSizeProof = {
        rawBytes,
        maxBytes: this.limits.bodyBytesMax(),
        bounded: true,
        parsed: true,
      };
      const request: ParsedServiceRequest = {
        ctx: {
          requestId: ids.requestId,
          correlationId: ids.correlationId,
          surface: 'mcp',
        },
        operation: binding.operation as unknown as ServiceOperationId,
        method: 'POST',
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
    operation: 'transport.preparse' | 'route.resolve' = 'transport.preparse',
  ): ServiceEnvelope {
    const result = preParseRefusal({
      ids,
      refusal,
      ...(field !== undefined ? { field } : {}),
      log: this.log,
      mapper: this.envelope,
      operation,
    });
    return result.envelope;
  }
}
