import { getLimitNumber } from '../../shared/canonical.ts';
import { isPlainObject } from '../../shared/validation.ts';
import type { SyncLogEntry, SyncLogger } from '../ports/gnosis-export-port.ts';

export interface LogIds {
  readonly requestId: string;
  readonly correlationId: string;
}

const FALLBACK_ID = '(unavailable)';

/**
 * Extract caller log ids from raw input defensively. Hostile getters/Proxies
 * must not escape; extraction failure falls back to unavailable ids.
 */
export function toLogIdsFromInput(raw: unknown): LogIds {
  let requestId = FALLBACK_ID;
  let correlationId = FALLBACK_ID;
  try {
    if (isPlainObject(raw)) {
      const ctx = raw['ctx'];
      if (isPlainObject(ctx)) {
        const max = getLimitNumber('correlation_id_bytes_max');
        const r = ctx['requestId'];
        const c = ctx['correlationId'];
        if (
          typeof r === 'string' &&
          r.trim().length > 0 &&
          Buffer.byteLength(r, 'utf8') <= max &&
          !/[\0\r\n]/.test(r)
        ) {
          requestId = r;
        }
        if (
          typeof c === 'string' &&
          c.trim().length > 0 &&
          Buffer.byteLength(c, 'utf8') <= max &&
          !/[\0\r\n]/.test(c)
        ) {
          correlationId = c;
        }
      }
    }
  } catch {
    return { requestId: FALLBACK_ID, correlationId: FALLBACK_ID };
  }
  return { requestId, correlationId };
}

const ALLOWED_DETAIL_KEYS = new Set([
  'stage',
  'pageOrdinal',
  'ordinal',
  'watermark',
  'previousWatermark',
  'newWatermark',
  'restartCount',
  'pageCount',
  'itemCount',
  'ignoredUnknownCount',
  'formatVersion',
  'bytes',
  'liveKeyCount',
  'bookmarkPresent',
  'eventCount',
  'hasMore',
  'nextCursorPresent',
  'retryAfterMs',
  'cause',
  'wikiId',
  'recordCount',
]);

const NUMERIC_DETAIL_KEYS = new Set([
  'pageOrdinal',
  'ordinal',
  'restartCount',
  'pageCount',
  'itemCount',
  'ignoredUnknownCount',
  'formatVersion',
  'bytes',
  'liveKeyCount',
  'eventCount',
  'retryAfterMs',
  'recordCount',
]);

const BOOLEAN_DETAIL_KEYS = new Set(['bookmarkPresent', 'hasMore', 'nextCursorPresent']);

const WATERMARK_DETAIL_KEYS = new Set(['watermark', 'previousWatermark', 'newWatermark']);
const LABEL_DETAIL_KEYS = new Set(['stage', 'cause']);
const WIKI_ID_DETAIL_KEYS = new Set(['wikiId']);

const SAFE_LABEL_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_FIELD_PATTERN = /^[A-Za-z0-9_.\[\]-]{1,160}$/;
const SAFE_WIKI_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,255}$/;

function sanitizeDetail(
  detail: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string | number | boolean>> {
  if (!detail) return {};
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (!ALLOWED_DETAIL_KEYS.has(key)) continue;
    if (NUMERIC_DETAIL_KEYS.has(key)) {
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
      continue;
    }
    if (BOOLEAN_DETAIL_KEYS.has(key)) {
      if (typeof value === 'boolean') out[key] = value;
      continue;
    }
    if (WATERMARK_DETAIL_KEYS.has(key)) {
      if (typeof value === 'string' && /^[0-9]{1,64}$/.test(value)) out[key] = value;
      continue;
    }
    if (LABEL_DETAIL_KEYS.has(key)) {
      if (typeof value === 'string' && SAFE_LABEL_PATTERN.test(value)) out[key] = value;
      continue;
    }
    if (WIKI_ID_DETAIL_KEYS.has(key)) {
      if (typeof value === 'string' && SAFE_WIKI_ID_PATTERN.test(value)) out[key] = value;
      continue;
    }
  }
  const maxBytes = getLimitNumber('log_detail_bytes_max');
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= maxBytes) return out;
  const trimmed: Record<string, string | number | boolean> = {};
  let used = 2;
  for (const [key, value] of Object.entries(out)) {
    const piece = Buffer.byteLength(JSON.stringify({ [key]: value }), 'utf8');
    if (used + piece > maxBytes - 2) break;
    trimmed[key] = value;
    used += piece;
  }
  return trimmed;
}

function sanitizeFieldLike(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return SAFE_FIELD_PATTERN.test(value) ? value : 'input';
}

function sanitizeSubject(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return SAFE_LABEL_PATTERN.test(value) ? value : undefined;
}

/**
 * Redacts/allowlists detail and normalises the canonical structured log
 * envelope before emitting it to the configured sink.
 */
export class SyncLoggerAdapter implements SyncLogger {
  readonly #sink: SyncLogger;

  constructor(sink: SyncLogger) {
    this.#sink = sink;
  }

  emit(entry: SyncLogEntry): void {
    const field = sanitizeFieldLike(entry.field);
    const subject = sanitizeSubject(entry.subject);
    const sanitized: SyncLogEntry = {
      level: entry.level,
      subsystem: 'gnosis-sync',
      event: entry.event,
      operation: entry.operation,
      ...(entry.refusal !== undefined ? { refusal: entry.refusal } : {}),
      correlationId: entry.correlationId,
      requestId: entry.requestId,
      ...(field !== undefined ? { field } : {}),
      ...(subject !== undefined ? { subject } : {}),
      detail: sanitizeDetail(entry.detail),
    };
    this.#sink.emit(sanitized);
  }
}
