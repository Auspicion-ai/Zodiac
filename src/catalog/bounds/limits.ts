import { getLimit, getLimitNumber } from '../../shared/canonical.ts';

export const CATALOG_LIMITS = {
  jsonRequestBodyBytesMax: getLimitNumber('json_request_body_bytes_max'),
  apiPageSizeDefault: getLimitNumber('api_page_size_default'),
  apiPageSizeMax: getLimitNumber('api_page_size_max'),
  correlationIdBytesMax: getLimitNumber('correlation_id_bytes_max'),
  logDetailBytesMax: getLimitNumber('log_detail_bytes_max'),
  requestTimeoutSeconds: getLimitNumber('request_timeout_seconds'),
  rateLimitRequestsPerMinute: getLimitNumber('rate_limit_requests_per_minute'),
  retentionWindowDays: getLimitNumber('retention_window_days'),
  gnosisExportStagedBytesMax: getLimitNumber('gnosis_export_staged_bytes_max'),
  gnosisExportPagesMax: getLimitNumber('gnosis_export_pages_max'),
  gnosisChangeBatchEventsMax: getLimitNumber('gnosis_change_batch_events_max'),
  gnosisChangeBatchBytesMax: getLimitNumber('gnosis_change_batch_bytes_max'),
  gnosisExportPageLimitMin: getLimitNumber('gnosis_export_page_limit_min'),
  gnosisExportPageLimitMax: getLimitNumber('gnosis_export_page_limit_max'),
} as const;

export function canonicalNotApplicableFacts(): {
  readonly countFloor: string;
  readonly exportPageBytesMax: string;
} {
  return {
    countFloor: getLimit('catalog_count_floor').status,
    exportPageBytesMax: getLimit('gnosis_export_page_bytes_max').status,
  };
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

// Byte length of a JSON-serializable envelope value. Returns Infinity if the
// value cannot be serialized (malformed input is handled separately).
export function jsonEnvelopeByteLength(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') return Number.POSITIVE_INFINITY;
    return Buffer.byteLength(serialized, 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function retentionWindowMs(days: number): number {
  return days * 24 * 60 * 60 * 1000;
}

// Upper bound keeping retention finalize dates safely inside the JavaScript
// Date range (100,000 years) so invalid config never becomes a RangeError.
export const MAX_RETENTION_WINDOW_DAYS = 36_500_000;

export const UNKNOWN_FIELD = 'validation.unknown_key';

// Bound and sanitize a structured-log/outcome field token. Only safe dotted
// identifiers (with optional [] array segments) are allowed; unknown keys map
// to a generic bounded token so never-trusted input key names cannot leak into
// outcomes or logs.
export function sanitizeFieldToken(field: unknown): string | undefined {
  if (field === undefined) return undefined;
  if (typeof field !== 'string') return UNKNOWN_FIELD;
  if (field.length === 0 || field.length > 64) return UNKNOWN_FIELD;
  if (/[\u0000-\u001f\u007f\/\\]/.test(field)) return UNKNOWN_FIELD;
  if (!/^[A-Za-z][A-Za-z0-9_]*(?:\[\])?(?:\.[A-Za-z0-9_]+)*$/.test(field)) {
    return UNKNOWN_FIELD;
  }
  return field;
}
