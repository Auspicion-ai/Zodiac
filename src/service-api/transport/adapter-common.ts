import { isPlainObject } from '../../shared/validation.ts';
import type {
  AuthCredential,
  ExternalOperationContext,
  IdGenerator,
  RefusalEnvelope,
  RequestIds,
  ServiceEnvelope,
  ServiceOperationId,
} from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import { RefusalMapper, refuseValue } from '../errors/refusal-mapping.ts';
import {
  operationCommandAllowedKeys,
  operationTopAllowedKeys,
} from './operation-schemas.ts';

const CORRELATION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/;

export function resolveCorrelationId(
  inbound: unknown,
  limits: LimitsAdapter,
  ids: IdGenerator,
): string {
  try {
    if (
      typeof inbound === 'string' &&
      inbound.length > 0 &&
      Buffer.byteLength(inbound, 'utf8') <= limits.correlationIdBytesMax() &&
      CORRELATION_PATTERN.test(inbound)
    ) {
      return inbound;
    }
  } catch {
    // ignore hostile inbound value
  }
  return ids.correlationId();
}

export function safeHeaderLookup(
  headers: unknown,
  names: readonly string[],
): string | undefined {
  if (!isPlainObject(headers)) return undefined;
  try {
    const entries = Object.entries(headers as Record<string, unknown>);
    for (const [key, value] of entries) {
      const lower = key.toLowerCase();
      if (names.includes(lower) && typeof value === 'string' && value.length > 0) {
        return value;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function credentialFromHeaders(headers: unknown): AuthCredential | undefined {
  const auth = safeHeaderLookup(headers, ['authorization']);
  if (auth !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(auth);
    if (match && match[1]) {
      return { kind: 'device_token', token: match[1] };
    }
  }
  const sessionRef = safeHeaderLookup(headers, ['x-session-ref']);
  if (sessionRef !== undefined) {
    return { kind: 'session', sessionRef };
  }
  const capability = safeHeaderLookup(headers, ['x-capability-token']);
  const wikiId = safeHeaderLookup(headers, ['x-wiki-id']);
  if (capability !== undefined && wikiId !== undefined) {
    return { kind: 'capability_token', token: capability, wikiId };
  }
  const cookie = safeHeaderLookup(headers, ['cookie']);
  if (cookie !== undefined) {
    const match = /(?:^|;\s*)session=([^;]+)/.exec(cookie);
    if (match && match[1]) {
      return { kind: 'session', sessionRef: match[1] };
    }
  }
  return undefined;
}

export function applyPathParams(
  payload: Record<string, unknown>,
  operation: ServiceOperationId | undefined,
  pathParams: Readonly<Record<string, string>> | undefined,
): { readonly targetWikiId?: string; readonly conflicts: readonly string[] } {
  let targetWikiId: string | undefined;
  const conflicts: string[] = [];
  if (!pathParams) return { conflicts };
  const topAllowed = operation ? operationTopAllowedKeys(operation) : [];
  const cmdAllowed = operation ? operationCommandAllowedKeys(operation) : [];
  for (const [name, value] of Object.entries(pathParams)) {
    if (typeof value !== 'string' || value.length === 0) continue;
    if (topAllowed.includes(name)) {
      if (
        Object.hasOwn(payload, name) &&
        payload[name] !== undefined &&
        payload[name] !== value
      ) {
        conflicts.push(name);
      }
      payload[name] = value;
    } else if (cmdAllowed.includes(name)) {
      if (isPlainObject(payload.command)) {
        const cmd = payload.command as Record<string, unknown>;
        if (Object.hasOwn(cmd, name) && cmd[name] !== undefined && cmd[name] !== value) {
          conflicts.push(name);
        }
        payload.command = { ...cmd, [name]: value };
      } else {
        if (
          Object.hasOwn(payload, name) &&
          payload[name] !== undefined &&
          payload[name] !== value
        ) {
          conflicts.push(name);
        }
        payload[name] = value;
      }
    } else if (name === 'wikiId' || name === 'sourceWikiId' || name === 'targetWikiId') {
      targetWikiId = value;
      if (
        Object.hasOwn(payload, name) &&
        payload[name] !== undefined &&
        payload[name] !== value
      ) {
        conflicts.push(name);
      }
    }
  }
  return { ...(targetWikiId !== undefined ? { targetWikiId } : {}), conflicts };
}

export function mergeBodyAndQuery(
  body: unknown,
  params: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (isPlainObject(body)) {
    try {
      for (const key of Object.keys(body)) {
        out[key] = (body as Record<string, unknown>)[key];
      }
    } catch {
      // ignore hostile body
    }
  }
  if (isPlainObject(params)) {
    try {
      for (const key of Object.keys(params)) {
        out[key] = (params as Record<string, unknown>)[key];
      }
    } catch {
      // ignore hostile params
    }
  }
  return out;
}

export function deriveTargetFromPayload(
  payload: Readonly<Record<string, unknown>>,
  override?: string,
): string | undefined {
  if (typeof payload.wikiId === 'string' && payload.wikiId.length > 0) return payload.wikiId;
  if (typeof payload.sourceWikiId === 'string' && payload.sourceWikiId.length > 0) {
    return payload.sourceWikiId;
  }
  if (override !== undefined && override.length > 0) return override;
  if (typeof payload.targetWikiId === 'string' && payload.targetWikiId.length > 0) {
    return payload.targetWikiId;
  }
  if (isPlainObject(payload.command)) {
    const cmd = payload.command as Record<string, unknown>;
    if (typeof cmd.wikiId === 'string' && cmd.wikiId.length > 0) return cmd.wikiId;
  }
  return undefined;
}

export interface AdapterPreParseRefusal {
  readonly envelope: RefusalEnvelope;
}

export function preParseRefusal(input: {
  readonly ids: RequestIds;
  readonly refusal: import('../ports/service-surface-port.ts').ServiceRefusalName;
  readonly field?: string;
  readonly subject?: string;
  readonly log: RedactedLogEmitter;
  readonly mapper: RefusalMapper;
  readonly operation: ServiceOperationId | 'transport.preparse' | 'route.resolve';
  readonly event?: string;
}): AdapterPreParseRefusal {
  const refusal = input.refusal;
  input.log.refusal({
    level: refusal === 'internal_error' ? 'error' : 'warn',
    event: input.event ?? (refusal === 'internal_error' ? 'request.internal_error' : 'request.refused'),
    operation: input.operation,
    refusal,
    ids: input.ids,
    ...(input.field !== undefined ? { field: input.field } : {}),
    ...(input.subject !== undefined ? { subject: input.subject } : {}),
  });
  return {
    envelope: input.mapper.toPreParseRefusal(input.ids, refusal, input.field, input.subject),
  };
}

export function envelopeFromOutcome<T>(
  ids: RequestIds,
  outcome:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly refusal: import('../ports/service-surface-port.ts').ServiceRefusalName; readonly field?: string; readonly subject?: string },
  mapper: RefusalMapper,
): ServiceEnvelope<T> {
  if (outcome.ok) {
    return {
      ok: true,
      value: outcome.value,
      correlationId: ids.correlationId,
      requestId: ids.requestId,
    };
  }
  const refusal = outcome.refusal;
  return {
    ok: false,
    refusal,
    httpStatus: mapper.httpStatus(refusal),
    ...(outcome.field !== undefined ? { field: outcome.field } : {}),
    ...(outcome.subject !== undefined ? { subject: outcome.subject } : {}),
    correlationId: ids.correlationId,
    requestId: ids.requestId,
  };
}

export function externalContext(
  ids: RequestIds,
  surface: ExternalOperationContext['surface'],
): ExternalOperationContext {
  return {
    requestId: ids.requestId,
    correlationId: ids.correlationId,
    surface,
  };
}

export { refuseValue };
