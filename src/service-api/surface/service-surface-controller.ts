import type {
  ExternalOperationContext,
  GetHealthInput,
  GetParitySurfaceInput,
  GetReadinessInput,
  HandleServiceRequestInput,
  Outcome,
  ParitySurfaceReport,
  RequestIds,
  ServiceEnvelope,
  ServiceHealth,
  ServiceReadiness,
  ServiceSurfacePort,
} from '../ports/service-surface-port.ts';
import type { RequestPipeline } from '../transport/request-pipeline.ts';
import type { HealthService } from '../health/health-service.ts';
import type { D4Parity } from '../parity/d4-parity.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import { RefusalMapper, refuseValue } from '../errors/refusal-mapping.ts';
import { envelopeFromOutcome } from '../transport/adapter-common.ts';

function extractIds(ctx: unknown): RequestIds {
  if (typeof ctx === 'object' && ctx !== null) {
    try {
      const c = ctx as Record<string, unknown>;
      if (
        typeof c.requestId === 'string' &&
        c.requestId.length > 0 &&
        typeof c.correlationId === 'string' &&
        c.correlationId.length > 0
      ) {
        return { requestId: c.requestId, correlationId: c.correlationId };
      }
    } catch {
      // ignore
    }
  }
  return { requestId: 'surface-request', correlationId: 'surface-correlation' };
}

function validateSurfaceCtx(ctx: unknown): Outcome<ExternalOperationContext> {
  if (typeof ctx !== 'object' || ctx === null) {
    return refuseValue('validation_error', { field: 'ctx' });
  }
  try {
    const c = ctx as Record<string, unknown>;
    if (c.surface !== 'http' && c.surface !== 'mcp') {
      return refuseValue('validation_error', { field: 'surface' });
    }
    if (
      typeof c.requestId !== 'string' ||
      c.requestId.length === 0 ||
      typeof c.correlationId !== 'string' ||
      c.correlationId.length === 0
    ) {
      return refuseValue('validation_error', { field: 'ctx' });
    }
  } catch {
    return refuseValue('validation_error', { field: 'ctx' });
  }
  return { ok: true, value: ctx as ExternalOperationContext };
}

export class ServiceSurfaceController implements ServiceSurfacePort {
  readonly pipeline: RequestPipeline;
  readonly healthService: HealthService;
  readonly parity: D4Parity;
  readonly log?: RedactedLogEmitter;
  readonly mapper: RefusalMapper = new RefusalMapper();

  constructor(
    pipeline: RequestPipeline,
    health: HealthService,
    parity: D4Parity,
    log?: RedactedLogEmitter,
  ) {
    this.pipeline = pipeline;
    this.healthService = health;
    this.parity = parity;
    this.log = log;
  }

  async handleRequest(input: HandleServiceRequestInput): Promise<ServiceEnvelope> {
    return this.pipeline.handleRequest(input);
  }

  async getHealth(input: GetHealthInput): Promise<ServiceEnvelope<ServiceHealth>> {
    return this.#surfaceCall(input, 'getHealth', () => this.healthService.health((input as GetHealthInput).ctx));
  }

  async getReadiness(input: GetReadinessInput): Promise<ServiceEnvelope<ServiceReadiness>> {
    return this.#surfaceCall(input, 'getReadiness', () => this.healthService.readiness((input as GetReadinessInput).ctx));
  }

  async getParitySurface(input: GetParitySurfaceInput): Promise<ServiceEnvelope<ParitySurfaceReport>> {
    return this.#surfaceCall(input, 'getParitySurface', () => this.parity.report((input as GetParitySurfaceInput).ctx));
  }

  #surfaceCall<T>(input: unknown, operation: 'getHealth' | 'getReadiness' | 'getParitySurface', fn: () => Outcome<T>): ServiceEnvelope<T> {
    let ctx: unknown;
    try {
      ctx = typeof input === 'object' && input !== null ? (input as Record<string, unknown>).ctx : undefined;
    } catch {
      ctx = undefined;
    }
    const ids = extractIds(ctx);
    let outcome: Outcome<T>;
    try {
      const valid = validateSurfaceCtx(ctx);
      if (!valid.ok) {
        outcome = valid as unknown as Outcome<T>;
      } else {
        const clientKey = typeof valid.value.clientKey === 'string' ? valid.value.clientKey : undefined;
        const rateKey = this.pipeline.computeCallerClassKey(clientKey);
        const rate = this.pipeline.deps.rateLimiter.check({
          key: rateKey,
          surface: valid.value.surface,
          operation,
        });
        if (!rate.ok) {
          outcome =
            rate.refusal === 'validation_error'
              ? refuseValue<T>('validation_error', {
                  ...(rate.field !== undefined ? { field: rate.field } : {}),
                  subject: rate.subject ?? 'rate_limit.requests_per_minute',
                })
              : refuseValue<T>('rate_limited');
        } else {
          outcome = fn();
        }
      }
    } catch {
      outcome = refuseValue<T>('internal_error');
    }
    if (!outcome.ok && this.log) {
      this.log.refusal({
        level: outcome.refusal === 'internal_error' ? 'error' : 'warn',
        event:
          outcome.refusal === 'internal_error'
            ? 'request.internal_error'
            : outcome.refusal === 'rate_limited'
              ? 'request.rate_limited'
              : 'request.refused',
        operation: operation as never,
        refusal: outcome.refusal,
        ids,
        ...(outcome.field !== undefined ? { field: outcome.field } : {}),
        ...(outcome.subject !== undefined ? { subject: outcome.subject } : {}),
        ...(outcome.refusal === 'rate_limited' ? { detail: { httpStatus: 429 } } : {}),
      });
    }
    return envelopeFromOutcome(ids, outcome, this.mapper);
  }
}
