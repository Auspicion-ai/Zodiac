import { createHash } from 'node:crypto';

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function stableDigest(value: unknown): string {
  const sortValue = (raw: unknown): unknown => {
    if (Array.isArray(raw)) return raw.map(sortValue);
    if (raw !== null && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(obj).sort()) {
        out[key] = sortValue(obj[key]);
      }
      return out;
    }
    return raw;
  };
  return sha256Hex(JSON.stringify(sortValue(value)));
}
