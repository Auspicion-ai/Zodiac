import { getLimitNumber } from '../../shared/canonical.ts';

// Reads canonical limits from src/shared/canonical.ts. No new limit names are
// invented here; retention_window_days is configurable but defaults to the
// canonical D-17 value (30 days).
export interface BackupBounds {
  readonly pageSizeDefault: number;
  readonly pageSizeMax: number;
  readonly logDetailBytesMax: number;
  readonly correlationIdBytesMax: number;
  readonly requestTimeoutSeconds: number;
  readonly requestTimeoutMs: number;
  readonly retentionWindowDays: number;
  readonly localFieldBytesMax: number; // canonical json_request_body_bytes_max baseline
}

export function readCanonicalBounds(retentionWindowDays?: number): BackupBounds {
  const pageSizeDefault = getLimitNumber('api_page_size_default');
  const pageSizeMax = getLimitNumber('api_page_size_max');
  const logDetailBytesMax = getLimitNumber('log_detail_bytes_max');
  const correlationIdBytesMax = getLimitNumber('correlation_id_bytes_max');
  const requestTimeoutSeconds = getLimitNumber('request_timeout_seconds');
  const localFieldBytesMax = getLimitNumber('json_request_body_bytes_max');
  const defaultRetention = getLimitNumber('retention_window_days');
  const resolvedRetention =
    retentionWindowDays === undefined ? defaultRetention : retentionWindowDays;
  if (!Number.isInteger(resolvedRetention) || resolvedRetention < 1) {
    throw new Error('retentionWindowDays must be a positive integer');
  }
  return {
    pageSizeDefault,
    pageSizeMax,
    logDetailBytesMax,
    correlationIdBytesMax,
    requestTimeoutSeconds,
    requestTimeoutMs: requestTimeoutSeconds * 1000,
    retentionWindowDays: resolvedRetention,
    localFieldBytesMax,
  };
}

export function isWithinBytes(value: string, maxBytes: number): boolean {
  return Buffer.byteLength(value, 'utf8') <= maxBytes;
}
