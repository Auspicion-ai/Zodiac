import type { ServiceApi } from '../composition/create-service-api.ts';
import type {
  RawMcpInvocation,
  RequestIds,
  ServiceEnvelope,
  ServiceRefusalName,
} from '../ports/service-surface-port.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { checkDepthAndSurface } from './request-bounds.ts';
import { markCallerClassRateLimitChecked } from './rate-limit-proof.ts';
import {
  JSON_RPC_CODES,
  MCP_PROTOCOL_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
  buildJsonRpcErrorPayload,
  buildMcpTools,
  encodeArguments,
  idsFromEnvelope,
  jsonRpcErrorCode,
  logServerInternalError,
  serverPreParseRefusal,
} from './transport-common.ts';

export interface McpJsonRpcContext {
  readonly ids: RequestIds;
  readonly inboundCorrelation: string | undefined;
  readonly clientKey: string;
  readonly remoteAddress: string | undefined;
}

export type McpJsonRpcOutcome =
  | {
      readonly kind: 'accepted';
      readonly status: 202;
      readonly ids: RequestIds;
    }
  | {
      readonly kind: 'json';
      readonly status: number;
      readonly payload: Record<string, unknown>;
      readonly ids: RequestIds;
      readonly id: string | number | null;
      readonly closeConnection: boolean;
      readonly internalLogged: boolean;
    };

function jsonOutcome(
  status: number,
  payload: Record<string, unknown>,
  ids: RequestIds,
  id: string | number | null,
  closeConnection = false,
  internalLogged = false,
): McpJsonRpcOutcome {
  return {
    kind: 'json',
    status,
    payload,
    ids,
    id,
    closeConnection,
    internalLogged,
  };
}

function refusalOutcome(
  api: ServiceApi,
  ids: RequestIds,
  id: string | number | null,
  refusal: ServiceRefusalName,
  options: {
    readonly field?: string;
    readonly subject?: string;
    readonly operation?: 'transport.preparse' | 'route.resolve';
    readonly mcpCode?: number;
    readonly closeConnection?: boolean;
  } = {},
): McpJsonRpcOutcome {
  const envelope = serverPreParseRefusal(
    api,
    ids,
    refusal,
    options.field,
    options.subject,
    options.operation ?? 'transport.preparse',
  );
  return jsonOutcome(
    envelope.httpStatus,
    buildJsonRpcErrorPayload(id, envelope, options.mcpCode ?? jsonRpcErrorCode(refusal)),
    ids,
    id,
    options.closeConnection ?? false,
  );
}

function internalErrorOutcome(
  api: ServiceApi,
  ids: RequestIds,
  id: string | number | null,
  closeConnection = false,
): McpJsonRpcOutcome {
  logServerInternalError(api, ids, 'transport.preparse');
  const envelope = api.refusalMapper.toPreParseRefusal(ids, 'internal_error');
  return jsonOutcome(
    envelope.httpStatus,
    buildJsonRpcErrorPayload(id, envelope, JSON_RPC_CODES.internalError),
    ids,
    id,
    closeConnection,
    true,
  );
}

function resultOutcome(
  id: string | number | null,
  result: unknown,
  ids: RequestIds,
): McpJsonRpcOutcome {
  return jsonOutcome(200, { jsonrpc: '2.0', id, result }, ids, id);
}

async function handleMcpToolCallRpc(
  api: ServiceApi,
  ctx: McpJsonRpcContext,
  id: string | number | null,
  params: unknown,
): Promise<McpJsonRpcOutcome> {
  if (!isPlainObject(params)) {
    return refusalOutcome(api, ctx.ids, id, 'validation_error', {
      field: 'params',
      mcpCode: JSON_RPC_CODES.invalidParams,
    });
  }
  const paramsRecord = params as Record<string, unknown>;
  const toolName = paramsRecord.name;
  if (typeof toolName !== 'string' || toolName.length === 0) {
    return refusalOutcome(api, ctx.ids, id, 'validation_error', {
      field: 'name',
      mcpCode: JSON_RPC_CODES.invalidParams,
    });
  }
  const args = paramsRecord.arguments;
  const argsBytes = encodeArguments(args);
  if (argsBytes === undefined) {
    return refusalOutcome(api, ctx.ids, id, 'validation_error', {
      field: 'arguments',
      mcpCode: JSON_RPC_CODES.invalidParams,
    });
  }
  if (argsBytes.byteLength > api.limits.bodyBytesMax()) {
    return refusalOutcome(api, ctx.ids, id, 'payload_too_large', {
      field: 'body',
      mcpCode: JSON_RPC_CODES.payloadTooLarge,
    });
  }
  const rawInvocation: RawMcpInvocation = {
    bytes: argsBytes,
    ...(argsBytes.byteLength > 0 ? { declaredLength: argsBytes.byteLength } : {}),
    ...(ctx.inboundCorrelation !== undefined
      ? { inboundCorrelationId: ctx.inboundCorrelation }
      : {}),
    toolName,
    ...(args !== undefined ? { arguments: args } : {}),
    clientKey: ctx.clientKey,
    ...(ctx.remoteAddress !== undefined ? { remoteAddress: ctx.remoteAddress } : {}),
  };
  markCallerClassRateLimitChecked(rawInvocation);
  let envelope: ServiceEnvelope;
  try {
    envelope = await api.mcpAdapter.handle(rawInvocation);
  } catch {
    logServerInternalError(api, ctx.ids, 'transport.preparse');
    const fallback = api.refusalMapper.toPreParseRefusal(ctx.ids, 'internal_error');
    return jsonOutcome(
      fallback.httpStatus,
      buildJsonRpcErrorPayload(id, fallback, JSON_RPC_CODES.internalError),
      ctx.ids,
      id,
      false,
      true,
    );
  }
  const ids = idsFromEnvelope(envelope, ctx.ids);
  if (envelope.ok) {
    const structuredContent = {
      ok: true,
      value: envelope.value,
      correlationId: envelope.correlationId,
      requestId: envelope.requestId,
    };
    let serialized: string;
    try {
      serialized = JSON.stringify(structuredContent);
      if (typeof serialized !== 'string') throw new Error('serialization failed');
    } catch {
      return internalErrorOutcome(api, ids, id, true);
    }
    return resultOutcome(
      id,
      {
        content: [{ type: 'text', text: serialized }],
        structuredContent,
        isError: false,
      },
      ids,
    );
  }
  return jsonOutcome(
    envelope.httpStatus,
    buildJsonRpcErrorPayload(id, envelope, jsonRpcErrorCode(envelope.refusal)),
    ids,
    id,
  );
}

export async function handleMcpJsonRpcBytes(
  api: ServiceApi,
  ctx: McpJsonRpcContext,
  bodyBytes: Uint8Array,
): Promise<McpJsonRpcOutcome> {
  let parsed: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes);
    parsed = JSON.parse(text);
  } catch {
    return refusalOutcome(api, ctx.ids, null, 'validation_error', {
      field: 'body',
      mcpCode: JSON_RPC_CODES.parseError,
    });
  }
  if (!isPlainObject(parsed)) {
    // JSON-RPC batch arrays are rejected by this profile as invalid request.
    return refusalOutcome(api, ctx.ids, null, 'validation_error', {
      field: 'body',
      mcpCode: JSON_RPC_CODES.invalidRequest,
    });
  }
  const record = parsed as Record<string, unknown>;
  const hasId = Object.hasOwn(record, 'id') && record.id !== undefined;
  const rawId = record.id;
  if (
    hasId &&
    rawId !== null &&
    typeof rawId !== 'string' &&
    !(typeof rawId === 'number' && Number.isFinite(rawId))
  ) {
    return refusalOutcome(api, ctx.ids, null, 'validation_error', {
      field: 'id',
      mcpCode: JSON_RPC_CODES.invalidRequest,
    });
  }
  const id: string | number | null =
    typeof rawId === 'string' || (typeof rawId === 'number' && Number.isFinite(rawId))
      ? rawId
      : null;
  const shapeCheck = checkDepthAndSurface(record);
  if (shapeCheck.depthExceeded) {
    return refusalOutcome(api, ctx.ids, id, 'validation_error', {
      field: 'body',
      mcpCode: JSON_RPC_CODES.invalidRequest,
    });
  }
  if (shapeCheck.hasSurfaceKey) {
    return refusalOutcome(api, ctx.ids, id, 'validation_error', {
      field: 'surface',
      mcpCode: JSON_RPC_CODES.invalidRequest,
    });
  }
  if (record.jsonrpc !== '2.0') {
    return refusalOutcome(api, ctx.ids, id, 'validation_error', {
      field: 'jsonrpc',
      mcpCode: JSON_RPC_CODES.invalidRequest,
    });
  }
  if (typeof record.method !== 'string' || record.method.length === 0) {
    return refusalOutcome(api, ctx.ids, id, 'validation_error', {
      field: 'method',
      mcpCode: JSON_RPC_CODES.invalidRequest,
    });
  }
  const methodName = record.method;
  if (!hasId) {
    // JSON-RPC notifications (including notifications/initialized) are
    // accepted with no response body and never invoke tools.
    return { kind: 'accepted', status: 202, ids: ctx.ids };
  }
  if (methodName === 'initialize') {
    const params = record.params;
    if (!isPlainObject(params)) {
      return refusalOutcome(api, ctx.ids, id, 'validation_error', {
        field: 'params',
        mcpCode: JSON_RPC_CODES.invalidParams,
      });
    }
    const protocolVersion = (params as Record<string, unknown>).protocolVersion;
    if (typeof protocolVersion !== 'string' || protocolVersion.length === 0) {
      return refusalOutcome(api, ctx.ids, id, 'validation_error', {
        field: 'protocolVersion',
        mcpCode: JSON_RPC_CODES.invalidParams,
      });
    }
    return resultOutcome(
      id,
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
      ctx.ids,
    );
  }
  if (methodName === 'ping') {
    return resultOutcome(id, {}, ctx.ids);
  }
  if (methodName === 'tools/list') {
    try {
      return resultOutcome(id, { tools: buildMcpTools(api) }, ctx.ids);
    } catch {
      return internalErrorOutcome(api, ctx.ids, id, true);
    }
  }
  if (methodName === 'tools/call') {
    return handleMcpToolCallRpc(api, ctx, id, record.params);
  }
  return refusalOutcome(api, ctx.ids, id, 'route_not_found', {
    field: 'method',
    operation: 'route.resolve',
    mcpCode: JSON_RPC_CODES.methodNotFound,
  });
}
