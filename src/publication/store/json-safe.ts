import type { Outcome } from '../ports/publication-port.ts';
import { isSafeFieldToken, refuseOutcome } from '../errors/refusal-mapping.ts';

/**
 * Canonical JSON-safe contract shared by the publication durable stores.
 *
 * Accepted values: null, boolean, string, finite number, arrays (Array.prototype
 * or null prototype), and plain objects (Object.prototype or null prototype).
 * Values are canonicalized by deep-copying with `-0` normalized to `0` and
 * original key order preserved.
 *
 * Rejected values (no mutation, canonical validation_error refusal):
 * undefined (object properties and array elements/holes), functions, symbols,
 * bigints, NaN/Infinity, non-plain objects (Date/Map/Set/Buffer/typed arrays/
 * class instances/array subclasses/proto-mutated arrays), cycles, accessor
 * properties (getters/setters are never invoked), symbol keys, non-enumerable
 * or extra array properties, and strings (keys or values) containing NUL
 * (`\u0000`). Hostile/throwing getters, Proxies and revoked Proxies fail
 * closed to validation_error without leaking values or raw errors.
 */
export type JsonSafeFailureReason =
  | 'unsupported_type'
  | 'non_plain_object'
  | 'cyclic_reference'
  | 'accessor_property'
  | 'symbol_key'
  | 'nul_string'
  | 'non_enumerable_property'
  | 'extra_array_property'
  | 'unreadable_input'
  | 'not_object';

export interface JsonSafeFailure {
  readonly ok: false;
  readonly refusal: 'validation_error';
  readonly field: string;
  readonly reason: JsonSafeFailureReason;
}

export interface JsonSafeSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export type JsonSafeValidationResult<T = unknown> =
  | JsonSafeSuccess<T>
  | JsonSafeFailure;

type CanonicalizeResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: JsonSafeFailureReason };

const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

function fail(reason: JsonSafeFailureReason): CanonicalizeResult {
  return { ok: false, reason };
}

function canonicalFieldToken(field: string): string {
  return isSafeFieldToken(field) ? field : 'input';
}

function canonicalize(value: unknown, ancestors: Set<object>): CanonicalizeResult {
  if (value === null) return { ok: true, value: null };
  const kind = typeof value;
  if (kind === 'boolean') return { ok: true, value };
  if (kind === 'string') {
    if ((value as string).includes('\u0000')) return fail('nul_string');
    return { ok: true, value };
  }
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) return fail('unsupported_type');
    // Normalize -0 to 0 (JSON round-trip canonical form).
    return { ok: true, value: (value as number) === 0 ? 0 : value };
  }
  if (kind !== 'object') {
    // undefined, function, symbol, bigint
    return fail('unsupported_type');
  }

  const obj = value as object;
  if (ancestors.has(obj)) return fail('cyclic_reference');

  if (Array.isArray(obj)) {
    const arrayProto = Object.getPrototypeOf(obj) as unknown;
    if (arrayProto !== Array.prototype && arrayProto !== null) {
      return fail('non_plain_object');
    }
    const lengthDescriptor = Object.getOwnPropertyDescriptor(obj, 'length');
    if (
      !lengthDescriptor ||
      'get' in lengthDescriptor ||
      'set' in lengthDescriptor ||
      !('value' in lengthDescriptor)
    ) {
      return fail('accessor_property');
    }
    const lengthValue = lengthDescriptor.value;
    if (
      typeof lengthValue !== 'number' ||
      !Number.isInteger(lengthValue) ||
      lengthValue < 0
    ) {
      return fail('unreadable_input');
    }
    const length = lengthValue;
    const ownKeys = Reflect.ownKeys(obj);
    for (const key of ownKeys) {
      if (typeof key === 'symbol') return fail('symbol_key');
      if (key === 'length') continue;
      if (key.includes('\u0000')) return fail('nul_string');
      if (!ARRAY_INDEX.test(key)) return fail('extra_array_property');
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index >= length) {
        return fail('extra_array_property');
      }
    }
    ancestors.add(obj);
    try {
      const out: unknown[] = new Array(length);
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(obj, String(index));
        if (!descriptor) return fail('unsupported_type');
        if ('get' in descriptor || 'set' in descriptor) {
          return fail('accessor_property');
        }
        if (!descriptor.enumerable) return fail('non_enumerable_property');
        const child = canonicalize(descriptor.value, ancestors);
        if (!child.ok) return child;
        out[index] = child.value;
      }
      return { ok: true, value: out };
    } finally {
      ancestors.delete(obj);
    }
  }

  const proto = Object.getPrototypeOf(obj) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return fail('non_plain_object');
  }

  const ownKeys = Reflect.ownKeys(obj);
  const seen = new Set<string>();
  ancestors.add(obj);
  try {
    const out: Record<string, unknown> = {};
    for (const key of ownKeys) {
      if (typeof key === 'symbol') return fail('symbol_key');
      if (key.includes('\u0000')) return fail('nul_string');
      if (seen.has(key)) return fail('unreadable_input');
      seen.add(key);
      const descriptor = Object.getOwnPropertyDescriptor(obj, key);
      if (!descriptor) return fail('unreadable_input');
      if ('get' in descriptor || 'set' in descriptor) {
        return fail('accessor_property');
      }
      if (!descriptor.enumerable) return fail('non_enumerable_property');
      const child = canonicalize(descriptor.value, ancestors);
      if (!child.ok) return child;
      // defineProperty keeps "__proto__" as an own data key instead of mutating.
      Object.defineProperty(out, key, {
        value: child.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { ok: true, value: out };
  } finally {
    ancestors.delete(obj);
  }
}

function failure(field: string, reason: JsonSafeFailureReason): JsonSafeFailure {
  return {
    ok: false,
    refusal: 'validation_error',
    field: canonicalFieldToken(field),
    reason,
  };
}

export function validateJsonSafe<T = unknown>(
  value: unknown,
  field = 'input',
): JsonSafeValidationResult<T> {
  try {
    const result = canonicalize(value, new Set<object>());
    if (!result.ok) return failure(field, result.reason);
    return { ok: true, value: result.value as T };
  } catch {
    return failure(field, 'unreadable_input');
  }
}

/** Validate a JSON-safe value whose top-level shape must be a plain object. */
export function validateJsonSafeObject<T = Record<string, unknown>>(
  value: unknown,
  field = 'input',
): JsonSafeValidationResult<T> {
  const result = validateJsonSafe<T>(value, field);
  if (!result.ok) return result;
  const canonical = result.value as unknown;
  if (
    canonical === null ||
    typeof canonical !== 'object' ||
    Array.isArray(canonical)
  ) {
    return failure(field, 'not_object');
  }
  return result;
}

/** Build the canonical Outcome refusal for a validation failure. */
export function jsonSafeRefusal(failureResult: JsonSafeFailure): Outcome<never> {
  const field = canonicalFieldToken(failureResult.field);
  return refuseOutcome('validation_error', { field });
}

/**
 * True for string ids/cursors allowed as store keys: non-NUL JSON-safe strings.
 * Non-strings and NUL-containing strings fail closed without raw value access.
 */
export function isJsonSafeStoreKey(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\u0000');
}

/** Build a canonical validation_error refusal for a named store field token. */
export function storeFieldRefusal(field: string): Outcome<never> {
  return jsonSafeRefusal({
    ok: false,
    refusal: 'validation_error',
    field,
    reason: 'unsupported_type',
  });
}

export interface OwnDataPathRead {
  readonly readable: boolean;
  readonly present: boolean;
  readonly value?: unknown;
}

/**
 * Read an own data-property path without invoking accessors. Used for
 * field-specific id/cursor validation before JSON-safe canonicalization;
 * unreadable/accessor/Proxy paths defer to the JSON-safe validator.
 */
export function readOwnDataPath(
  target: unknown,
  path: readonly string[],
): OwnDataPathRead {
  let current = target;
  for (const key of path) {
    if (current === null || typeof current !== 'object') {
      return { readable: true, present: false };
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, key);
    } catch {
      return { readable: false, present: false };
    }
    if (!descriptor) return { readable: true, present: false };
    if ('get' in descriptor || 'set' in descriptor) {
      return { readable: false, present: true };
    }
    current = descriptor.value;
  }
  return { readable: true, present: true, value: current };
}

export interface StoreKeyPathCheck {
  readonly path: readonly string[];
  readonly field: string;
  readonly allowNull?: boolean;
  readonly allowUndefined?: boolean;
}

/**
 * Validate string non-NUL store ids/cursors at the given paths. With
 * `canonical: false` only present own data properties are checked (deferring
 * accessors/Proxies and missing values to JSON-safe/post-validation). With
 * `canonical: true` missing required values are refused too.
 */
export function checkStoreKeyPaths(
  input: unknown,
  checks: readonly StoreKeyPathCheck[],
  canonical: boolean,
): Outcome<never> | undefined {
  for (const check of checks) {
    const read = readOwnDataPath(input, check.path);
    if (!read.readable) {
      if (!canonical) continue;
      return storeFieldRefusal(check.field);
    }
    if (!read.present) {
      if (check.allowUndefined) continue;
      if (!canonical) continue;
      return storeFieldRefusal(check.field);
    }
    if (read.value === undefined) {
      if (check.allowUndefined) continue;
      // Explicit undefined properties are also rejected later by JSON-safe;
      // refuse with the matching field token for consistency.
      return storeFieldRefusal(check.field);
    }
    if (read.value === null) {
      if (check.allowNull) continue;
      return storeFieldRefusal(check.field);
    }
    if (!isJsonSafeStoreKey(read.value)) {
      return storeFieldRefusal(check.field);
    }
  }
  return undefined;
}
