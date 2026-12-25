import { isPlainObject, type PlainObject } from '../../shared/validation.ts';
import { raiseRefusal } from '../errors/refusal-mapping.ts';

export const MAX_WIRE_DEPTH = 32;

export function assertPlainObject(
  value: unknown,
  field: string,
  subject?: string,
): PlainObject {
  if (!isPlainObject(value)) {
    raiseRefusal('validation_error', {
      field,
      ...(subject !== undefined ? { subject } : {}),
    });
  }
  return value;
}

export function assertMaxDepth(
  value: unknown,
  maxDepth: number,
  field: string,
  subject?: string,
): void {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    if (current.depth > maxDepth) {
      raiseRefusal('validation_error', {
        field,
        ...(subject !== undefined ? { subject } : {}),
      });
    }
    const v = current.value;
    if (Array.isArray(v)) {
      for (const item of v) stack.push({ value: item, depth: current.depth + 1 });
    } else if (isPlainObject(v)) {
      for (const item of Object.values(v)) {
        stack.push({ value: item, depth: current.depth + 1 });
      }
    }
  }
}

export function assertNoUnknownKeys(
  obj: PlainObject,
  allowed: readonly string[],
  field: string,
  subject?: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      raiseRefusal('validation_error', {
        field,
        ...(subject !== undefined ? { subject } : {}),
      });
    }
  }
}

export function serializedJsonBytes(
  value: unknown,
  field: string,
  subject?: string,
): number {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    raiseRefusal('validation_error', {
      field,
      ...(subject !== undefined ? { subject } : {}),
    });
  }
  if (text === undefined) return 0;
  return Buffer.byteLength(text, 'utf8');
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function defineDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function deepCloneFreeze<T>(value: T, depth = 0): T {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 64) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(deepCloneFreeze(item, depth + 1));
    Object.freeze(out);
    return out as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      defineDataProperty(out, key, deepCloneFreeze(value[key], depth + 1));
    }
    Object.freeze(out);
    return out as T;
  }
  return value;
}

export function pickDualField(
  obj: PlainObject,
  snake: string,
  camel: string,
  options: { readonly field?: string; readonly subject?: string } = {},
): { readonly present: boolean; readonly value: unknown; readonly key: string | null } {
  const hasSnake = Object.hasOwn(obj, snake);
  const hasCamel = Object.hasOwn(obj, camel);
  if (hasSnake && hasCamel) {
    raiseRefusal('validation_error', {
      field: options.field ?? camel,
      ...(options.subject !== undefined ? { subject: options.subject } : {}),
    });
  }
  if (hasSnake) return { present: true, value: obj[snake], key: snake };
  if (hasCamel) return { present: true, value: obj[camel], key: camel };
  return { present: false, value: undefined, key: null };
}
