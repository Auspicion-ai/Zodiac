import { getLimitNumber } from '../../shared/canonical.ts';

export interface InterlinkPolicyConfig {
  readonly notificationBatchDelaySeconds?: number;
  readonly retentionWindowDays?: number;
}

function positiveInteger(value: number | undefined, fallback: number, key: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new Error(`invalid interlink policy value for ${key}`);
  }
  return resolved;
}

export class InterlinkLimitsAdapter {
  readonly #notificationBatchDelaySeconds: number;
  readonly #retentionWindowDays: number;

  constructor(config: InterlinkPolicyConfig = {}) {
    this.#notificationBatchDelaySeconds = positiveInteger(
      config.notificationBatchDelaySeconds,
      getLimitNumber('notification_batch_delay_seconds'),
      'notificationBatchDelaySeconds',
    );
    this.#retentionWindowDays = positiveInteger(
      config.retentionWindowDays,
      getLimitNumber('retention_window_days'),
      'retentionWindowDays',
    );
  }

  apiPageSizeDefault(): number {
    return getLimitNumber('api_page_size_default');
  }

  apiPageSizeMax(): number {
    return getLimitNumber('api_page_size_max');
  }

  jsonRequestBodyBytesMax(): number {
    return getLimitNumber('json_request_body_bytes_max');
  }

  capabilityTokenBytesMax(): number {
    return getLimitNumber('capability_token_bytes_max');
  }

  deliveryRetryMax(): number {
    return getLimitNumber('interlink_delivery_retry_max');
  }

  logDetailBytesMax(): number {
    return getLimitNumber('log_detail_bytes_max');
  }

  requestTimeoutSeconds(): number {
    return getLimitNumber('request_timeout_seconds');
  }

  correlationIdBytesMax(): number {
    return getLimitNumber('correlation_id_bytes_max');
  }

  rateLimitRequestsPerMinute(): number {
    return getLimitNumber('rate_limit_requests_per_minute');
  }

  changeEventMaxDelaySeconds(): 0 {
    const value = getLimitNumber('change_event_max_delay_seconds');
    return value === 0 ? 0 : 0;
  }

  notificationBatchDelaySeconds(): number {
    return this.#notificationBatchDelaySeconds;
  }

  retentionWindowDays(): number {
    return this.#retentionWindowDays;
  }

  publicationEventLogRowsMax(): number {
    return getLimitNumber('publication_event_log_rows_max');
  }

  publicationEventLogBytesMax(): number {
    return getLimitNumber('publication_event_log_bytes_max');
  }

  copyMaxPages(): number {
    return getLimitNumber('interlink_copy_max_pages');
  }

  copyMaxBytes(): number {
    return getLimitNumber('interlink_copy_max_bytes');
  }
}
