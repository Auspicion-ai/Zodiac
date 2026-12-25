function deepFreezeInternal(value: unknown, seen: Set<unknown>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeInternal(item, seen);
    Object.freeze(value);
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    deepFreezeInternal(record[key], seen);
  }
  Object.freeze(record);
  return value;
}

export function deepClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  return structuredClone(value);
}

export function freezeClone<T>(value: T): T {
  const cloned = deepClone(value);
  deepFreezeInternal(cloned, new Set<unknown>());
  return cloned as T;
}

export function frozenClone<T>(value: T): T {
  return freezeClone(value);
}
