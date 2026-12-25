import { createHash, randomUUID } from 'node:crypto';
import type { ServiceApi } from '../composition/create-service-api.ts';
import type {
  IdGenerator,
  RefusalEnvelope,
  RequestIds,
  ServiceEnvelope,
  ServiceOperationId,
  ServiceRefusalName,
} from '../ports/service-surface-port.ts';
import { operationMcpInputSchema, type OperationMcpInputSchema } from './operation-schemas.ts';

export const SERVER_VERSION = '0.1.0';
export const SERVER_NAME = 'zodiac-service-api';
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export const JSON_RPC_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  payloadTooLarge: -32001,
  rateLimited: -32002,
  mcpNotAvailable: -32003,
  serverError: -32000,
} as const;

export const SERVER_IDS: IdGenerator = {
  requestId(): string {
    return `srv-req-${randomUUID()}`;
  },
  correlationId(): string {
    return `srv-corr-${randomUUID()}`;
  },
  rateLimitKey(credentialKeyMaterial: string): string {
    const digest = createHash('sha256')
      .update(typeof credentialKeyMaterial === 'string' ? credentialKeyMaterial : '')
      .digest('hex');
    return `rl-${digest.slice(0, 32)}`;
  },
};

export function freshIds(): RequestIds {
  return { requestId: SERVER_IDS.requestId(), correlationId: SERVER_IDS.correlationId() };
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: OperationMcpInputSchema;
}

export function buildMcpTools(api: ServiceApi): readonly McpToolDescriptor[] {
  const tools: McpToolDescriptor[] = [];
  for (const def of api.routes.definitions()) {
    if (def.mcpTool === undefined) continue;
    const signature = `${def.mcpTool}(input: ${def.toolInputType ?? '{}'})`;
    const schema =
      typeof def.operation === 'string' && def.operation.startsWith('compose')
        ? operationMcpInputSchema(def.operation as ServiceOperationId)
        : undefined;
    tools.push({
      name: def.mcpTool,
      description: signature,
      inputSchema:
        schema ?? {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
    });
  }
  return tools;
}

export function encodeArguments(args: unknown): Uint8Array | undefined {
  if (args === undefined) return new Uint8Array(0);
  try {
    const serialized = JSON.stringify(args);
    if (typeof serialized !== 'string') return undefined;
    return new TextEncoder().encode(serialized);
  } catch {
    return undefined;
  }
}

export function idsFromEnvelope(envelope: ServiceEnvelope, fallback: RequestIds): RequestIds {
  const rec = envelope as unknown as { readonly correlationId?: unknown; readonly requestId?: unknown };
  if (
    typeof rec.correlationId === 'string' &&
    rec.correlationId.length > 0 &&
    typeof rec.requestId === 'string' &&
    rec.requestId.length > 0
  ) {
    return { correlationId: rec.correlationId, requestId: rec.requestId };
  }
  return fallback;
}

export function jsonRpcErrorCode(refusal: ServiceRefusalName): number {
  switch (refusal) {
    case 'validation_error':
      return JSON_RPC_CODES.invalidParams;
    case 'route_not_found':
      return JSON_RPC_CODES.methodNotFound;
    case 'method_not_allowed':
      return JSON_RPC_CODES.invalidRequest;
    case 'mcp_not_available':
      return JSON_RPC_CODES.mcpNotAvailable;
    case 'payload_too_large':
      return JSON_RPC_CODES.payloadTooLarge;
    case 'rate_limited':
      return JSON_RPC_CODES.rateLimited;
    case 'internal_error':
      return JSON_RPC_CODES.internalError;
    default:
      return JSON_RPC_CODES.serverError;
  }
}

export function buildJsonRpcErrorPayload(
  id: string | number | null,
  envelope: RefusalEnvelope,
  code: number,
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    refusal: envelope.refusal,
    httpStatus: envelope.httpStatus,
    correlationId: envelope.correlationId,
    requestId: envelope.requestId,
  };
  if (envelope.field !== undefined) data.field = envelope.field;
  if (envelope.subject !== undefined) data.subject = envelope.subject;
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message: envelope.refusal,
      data,
    },
  };
}

export function logServerRefusal(
  api: ServiceApi,
  ids: RequestIds,
  operation: 'transport.preparse' | 'route.resolve',
  refusal: ServiceRefusalName,
  field?: string,
  subject?: string,
): void {
  try {
    api.log.refusal({
      level: refusal === 'internal_error' ? 'error' : 'warn',
      event: refusal === 'internal_error' ? 'request.internal_error' : 'request.refused',
      operation,
      refusal,
      ids,
      ...(field !== undefined ? { field } : {}),
      ...(subject !== undefined ? { subject } : {}),
    });
  } catch {
    // Logging failures must never escape the transport boundary.
  }
}

export function logServerInternalError(
  api: ServiceApi,
  ids: RequestIds,
  operation: 'transport.preparse' | 'route.resolve' = 'transport.preparse',
): void {
  logServerRefusal(api, ids, operation, 'internal_error');
}

export function logServerRateLimited(api: ServiceApi, ids: RequestIds): void {
  try {
    api.log.refusal({
      level: 'warn',
      event: 'request.rate_limited',
      operation: 'transport.preparse',
      refusal: 'rate_limited',
      ids,
      detail: { httpStatus: 429 },
    });
  } catch {
    // ignore logging failure
  }
}

export function logServerAborted(api: ServiceApi, ids: RequestIds): void {
  try {
    api.log.event({
      level: 'warn',
      event: 'request.aborted',
      operation: 'transport.preparse',
      ids,
    });
  } catch {
    // ignore logging failure
  }
}

export function serverPreParseRefusal(
  api: ServiceApi,
  ids: RequestIds,
  refusal: ServiceRefusalName,
  field?: string,
  subject?: string,
  operation: 'transport.preparse' | 'route.resolve' = 'transport.preparse',
): RefusalEnvelope {
  logServerRefusal(api, ids, operation, refusal, field, subject);
  return api.refusalMapper.toPreParseRefusal(ids, refusal, field, subject);
}

export function checkBoundaryRateLimit(
  api: ServiceApi,
  clientKey: string,
  surface: 'http' | 'mcp',
): { readonly ok: true } | { readonly ok: false; readonly refusal: 'rate_limited' } {
  const callerRateKey = api.pipeline.computeCallerClassKey(clientKey);
  const outcome = api.pipeline.deps.rateLimiter.check({
    key: callerRateKey,
    surface,
    operation: 'transport.preparse' as never,
  });
  if (outcome.ok) return { ok: true };
  return { ok: false, refusal: 'rate_limited' };
}
