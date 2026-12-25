import { getLimitNumber } from './canonical.ts';

export interface StructuredLogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly subsystem: string;
  readonly event: string;
  readonly operation: string;
  readonly refusal?: string;
  readonly requestId?: string;
  readonly correlationId?: string;
  readonly subject?: string;
  readonly field?: string;
  readonly detail: Readonly<Record<string, string | number | boolean>>;
}

export interface StructuredLogger {
  log(entry: StructuredLogEntry): void;
  refusal(entry: StructuredLogEntry): void;
  audit(entry: StructuredLogEntry): void;
}

const SECRET_KEY_PATTERN =
  /(token|secret|password|passphrase|cookie|capability|proof|escrow|wrapped|key|authorization|credential|assertion|session)/i;
const RAW_PATH_PATTERN = /(?:^\/|^[A-Za-z]:\\|file:\/\/|\.\.\/)/;
const MAX_DETAIL_VALUE = 512;

export function redactDetail(
  detail: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string | number | boolean>> {
  if (!detail) return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) continue;
    if (SECRET_KEY_PATTERN.test(key)) {
      out[key] = '[redacted]';
      continue;
    }
    if (value === null || value === undefined) continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      out[key] = value;
      continue;
    }
    if (typeof value === 'boolean') {
      out[key] = value;
      continue;
    }
    if (typeof value === 'string') {
      const trimmed = value.length > MAX_DETAIL_VALUE ? `${value.slice(0, MAX_DETAIL_VALUE)}…` : value;
      out[key] = RAW_PATH_PATTERN.test(trimmed) ? '[redacted-path]' : trimmed;
      continue;
    }
    out[key] = '[redacted]';
  }
  const serialized = JSON.stringify(out);
  const maxBytes = getLimitNumber('log_detail_bytes_max');
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return out;
  const trimmed: Record<string, string | number | boolean> = {};
  let approx = 2;
  for (const [key, value] of Object.entries(out)) {
    const piece = JSON.stringify({ [key]: value }).length;
    if (approx + piece > maxBytes - 16) break;
    trimmed[key] = value;
    approx += piece;
  }
  return trimmed;
}

export function assertNoSecretLeak(value: unknown, canaries: readonly string[]): boolean {
  const text = JSON.stringify(value);
  return canaries.every((c) => !text.includes(c));
}

export class InMemoryLogger implements StructuredLogger {
  readonly entries: StructuredLogEntry[] = [];

  log(entry: StructuredLogEntry): void {
    this.entries.push({ ...entry, detail: redactDetail(entry.detail) });
  }

  refusal(entry: StructuredLogEntry): void {
    this.log(entry);
  }

  audit(entry: StructuredLogEntry): void {
    this.log(entry);
  }
}
