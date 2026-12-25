import { isPlainObject } from '../../shared/validation.ts';
import type { Outcome, PaginationInput, ParsedServiceRequest, RawSizeProof } from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RouteBinding } from './route-registry.ts';
import { validateOperationPayload } from './operation-schemas.ts';

const MAX_JSON_DEPTH = 256;

interface StackFrame {
  readonly value: unknown;
  readonly depth: number;
}

export class RequestBounds {
  readonly limits: LimitsAdapter;

  constructor(limits: LimitsAdapter) {
    this.limits = limits;
  }

  validateOperationShape(value: unknown, allowedKeys: readonly string[]): Outcome<Readonly<Record<string, unknown>>> {
    if (!isPlainObject(value)) {
      return { ok: false, refusal: 'validation_error', field: 'body' };
    }
    const allowed = new Set(allowedKeys);
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) return { ok: false, refusal: 'validation_error', field: key };
    }
    return { ok: true, value };
  }

  validateOperation(
    operation: ParsedServiceRequest['operation'],
    value: unknown,
  ): Outcome<Readonly<Record<string, unknown>>> {
    return validateOperationPayload(operation, value, this.limits);
  }

  validatePageLimit(limit: unknown): Outcome<number | undefined> {
    if (limit === undefined) return { ok: true, value: undefined };
    const max = this.limits.pageSizeMax();
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > max) {
      return { ok: false, refusal: 'validation_error', field: 'limit' };
    }
    return { ok: true, value: limit };
  }

  validateOpaquePagination(pagination: PaginationInput | undefined): Outcome<true> {
    if (pagination === undefined) return { ok: true, value: true };
    if (!isPlainObject(pagination)) {
      return { ok: false, refusal: 'validation_error', field: 'pagination' };
    }
    for (const key of Object.keys(pagination)) {
      if (key !== 'limit' && key !== 'cursor') {
        return { ok: false, refusal: 'validation_error', field: key };
      }
    }
    if (Object.hasOwn(pagination, 'cursor')) {
      const cursor = pagination.cursor;
      if (typeof cursor !== 'string' || cursor.length === 0) {
        return { ok: false, refusal: 'validation_error', field: 'cursor' };
      }
    }
    if (Object.hasOwn(pagination, 'limit')) {
      const res = this.validatePageLimit(pagination.limit);
      if (!res.ok) return res;
    }
    return { ok: true, value: true };
  }

  verifyRawProof(_request: ParsedServiceRequest, proof: RawSizeProof): Outcome<true> {
    if (!isPlainObject(proof)) {
      return { ok: false, refusal: 'validation_error', field: 'rawProof' };
    }
    const p = proof as unknown as Record<string, unknown>;
    const maxBytes = this.limits.bodyBytesMax();
    if (p.bounded !== true || p.parsed !== true) {
      return { ok: false, refusal: 'validation_error', field: 'rawProof' };
    }
    if (
      typeof p.rawBytes !== 'number' ||
      !Number.isInteger(p.rawBytes) ||
      p.rawBytes < 0 ||
      typeof p.maxBytes !== 'number' ||
      !Number.isInteger(p.maxBytes) ||
      p.maxBytes < 0 ||
      p.rawBytes > p.maxBytes ||
      p.maxBytes > maxBytes ||
      p.maxBytes !== maxBytes
    ) {
      return { ok: false, refusal: 'validation_error', field: 'rawProof' };
    }
    return { ok: true, value: true };
  }

  validateBodyLength(byteLength: number, declaredLength?: number): Outcome<true> {
    const max = this.limits.bodyBytesMax();
    if (typeof byteLength !== 'number' || !Number.isInteger(byteLength) || byteLength < 0) {
      return { ok: false, refusal: 'validation_error', field: 'body' };
    }
    if (declaredLength !== undefined) {
      if (typeof declaredLength !== 'number' || !Number.isInteger(declaredLength) || declaredLength < 0) {
        return { ok: false, refusal: 'validation_error', field: 'body' };
      }
    }
    if (byteLength > max || (declaredLength !== undefined && declaredLength > max)) {
      return { ok: false, refusal: 'payload_too_large', field: 'body' };
    }
    return { ok: true, value: true };
  }

  parseJson(bytes: Uint8Array): Outcome<unknown> {
    if (!(bytes instanceof Uint8Array)) {
      return { ok: false, refusal: 'validation_error', field: 'body' };
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, refusal: 'validation_error', field: 'body' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return { ok: false, refusal: 'validation_error', field: 'body' };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, refusal: 'validation_error', field: 'body' };
    }
    const depth = checkDepthAndSurface(parsed);
    if (depth.depthExceeded) {
      return { ok: false, refusal: 'validation_error', field: 'body' };
    }
    if (depth.hasSurfaceKey) {
      return { ok: false, refusal: 'validation_error', field: 'surface' };
    }
    return { ok: true, value: parsed };
  }

  validateSurfaceField(value: unknown): Outcome<true> {
    const check = checkDepthAndSurface(value);
    if (check.hasSurfaceKey) {
      return { ok: false, refusal: 'validation_error', field: 'surface' };
    }
    return { ok: true, value: true };
  }

  validateCrossInstanceGatePath(path: unknown): Outcome<'searchability' | 'reference' | 'citation' | 'vector_egress'> {
    if (
      path === 'searchability' ||
      path === 'reference' ||
      path === 'citation' ||
      path === 'vector_egress'
    ) {
      return { ok: true, value: path };
    }
    return { ok: false, refusal: 'validation_error', field: 'path' };
  }

  validateMcpToolInput(
    binding: RouteBinding,
    args: unknown,
  ): Outcome<Readonly<Record<string, unknown>>> {
    const value = args === undefined || args === null ? {} : args;
    if (!isPlainObject(value)) {
      return { ok: false, refusal: 'validation_error', field: 'arguments' };
    }
    const surfaceCheck = this.validateSurfaceField(value);
    if (!surfaceCheck.ok) return surfaceCheck;
    if (isCompositionOperation(binding.operation)) {
      return this.validateOperation(binding.operation, value);
    }
    // Surface operations (health/readiness/parity) take an empty input object.
    for (const key of Object.keys(value)) {
      return { ok: false, refusal: 'validation_error', field: key };
    }
    return { ok: true, value };
  }
}

export function isCompositionOperation(operation: string): operation is ParsedServiceRequest['operation'] {
  return operation.startsWith('compose');
}

interface WalkResult {
  readonly hasSurfaceKey: boolean;
  readonly depthExceeded: boolean;
}

export function checkDepthAndSurface(root: unknown): WalkResult {
  let hasSurfaceKey = false;
  let depthExceeded = false;
  const stack: StackFrame[] = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop() as StackFrame;
    if (frame.depth > MAX_JSON_DEPTH) {
      depthExceeded = true;
      continue;
    }
    const value = frame.value;
    if (Array.isArray(value)) {
      for (const item of value) {
        stack.push({ value: item, depth: frame.depth + 1 });
      }
      continue;
    }
    if (typeof value === 'object' && value !== null) {
      let keys: string[];
      try {
        keys = Object.keys(value as Record<string, unknown>);
      } catch {
        hasSurfaceKey = true;
        continue;
      }
      for (const key of keys) {
        if (key === 'surface') hasSurfaceKey = true;
        let child: unknown;
        try {
          child = (value as Record<string, unknown>)[key];
        } catch {
          hasSurfaceKey = true;
          continue;
        }
        if (typeof child === 'object' && child !== null) {
          stack.push({ value: child, depth: frame.depth + 1 });
        }
      }
    }
  }
  return { hasSurfaceKey, depthExceeded };
}
