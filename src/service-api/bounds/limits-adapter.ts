import { getLimit, getLimitNumber } from '../../shared/canonical.ts';
import type { Outcome } from '../ports/service-surface-port.ts';

export interface LimitsOverrides {
  readonly retentionWindowDays?: number;
  readonly publicationConfirmDelaySeconds?: number;
  readonly notificationBatchDelaySeconds?: number;
  readonly publicationEventLogRowsMax?: number;
  readonly publicationEventLogBytesMax?: number;
  readonly rateLimitRequestsPerMinute?: number;
  readonly requestTimeoutSeconds?: number;
}

export interface LimitsConfig {
  readonly overrides?: LimitsOverrides;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isPositiveInt(value: unknown): value is number {
  return isPositiveFinite(value) && Number.isInteger(value);
}

export class LimitsAdapter {
  readonly #overrides: LimitsOverrides;

  constructor(config: LimitsConfig | LimitsOverrides = {}) {
    const maybeConfig = config as LimitsConfig;
    this.#overrides = maybeConfig.overrides ?? (config as LimitsOverrides);
  }

  bodyBytesMax(): number {
    return getLimitNumber('json_request_body_bytes_max');
  }

  pageSizeDefault(): number {
    return getLimitNumber('api_page_size_default');
  }

  pageSizeMax(): number {
    return getLimitNumber('api_page_size_max');
  }

  capabilityTokenBytesMax(): number {
    return getLimitNumber('capability_token_bytes_max');
  }

  deviceTokenBytesMax(): number {
    return getLimitNumber('device_token_bytes_max');
  }

  settingsRecordBytesMax(): number {
    return getLimitNumber('settings_record_bytes_max');
  }

  settingsLiveKeysMax(): number {
    return getLimitNumber('settings_live_keys_max');
  }

  gnosisExportPageLimitMin(): number {
    return getLimitNumber('gnosis_export_page_limit_min');
  }

  gnosisExportPageLimitMax(): number {
    return getLimitNumber('gnosis_export_page_limit_max');
  }

  gnosisExportStagedBytesMax(): number {
    return getLimitNumber('gnosis_export_staged_bytes_max');
  }

  gnosisExportPagesMax(): number {
    return getLimitNumber('gnosis_export_pages_max');
  }

  gnosisChangeBatchEventsMax(): number {
    return getLimitNumber('gnosis_change_batch_events_max');
  }

  gnosisChangeBatchBytesMax(): number {
    return getLimitNumber('gnosis_change_batch_bytes_max');
  }

  interlinkDeliveryRetryMax(): number {
    return getLimitNumber('interlink_delivery_retry_max');
  }

  interlinkCopyMaxPages(): number {
    return getLimitNumber('interlink_copy_max_pages');
  }

  interlinkCopyMaxBytes(): number {
    return getLimitNumber('interlink_copy_max_bytes');
  }

  logDetailBytesMax(): number {
    return getLimitNumber('log_detail_bytes_max');
  }

  correlationIdBytesMax(): number {
    return getLimitNumber('correlation_id_bytes_max');
  }

  requestTimeoutSeconds(): number {
    return this.#overrides.requestTimeoutSeconds ?? getLimitNumber('request_timeout_seconds');
  }

  requestTimeoutMs(): number {
    return Math.max(1, Math.floor(this.requestTimeoutSeconds() * 1000));
  }

  rateLimitRequestsPerMinute(): number {
    return this.#overrides.rateLimitRequestsPerMinute ?? getLimitNumber('rate_limit_requests_per_minute');
  }

  retentionWindowDays(): number {
    return getLimitNumber('retention_window_days');
  }

  publicationConfirmDelaySeconds(): number {
    return getLimitNumber('publication_confirm_delay_seconds');
  }

  changeEventMaxDelaySeconds(): number {
    return getLimitNumber('change_event_max_delay_seconds');
  }

  notificationBatchDelaySeconds(): number {
    return getLimitNumber('notification_batch_delay_seconds');
  }

  publicationEventLogRowsMax(): number {
    return getLimitNumber('publication_event_log_rows_max');
  }

  publicationEventLogBytesMax(): number {
    return getLimitNumber('publication_event_log_bytes_max');
  }

  gnosisExportPageBytesMax(): 'not_applicable' {
    const limit = getLimit('gnosis_export_page_bytes_max');
    if (limit.status !== 'not_applicable' || limit.value !== null) {
      return 'not_applicable';
    }
    return 'not_applicable';
  }

  catalogCountFloor(): 'not_applicable' {
    const limit = getLimit('catalog_count_floor');
    if (limit.status !== 'not_applicable' || limit.value !== null) {
      return 'not_applicable';
    }
    return 'not_applicable';
  }

  validateConfig(): Outcome<true> {
    const o = this.#overrides;
    const timeoutBaseline = getLimitNumber('request_timeout_seconds');
    if (o.requestTimeoutSeconds !== undefined) {
      if (!isPositiveFinite(o.requestTimeoutSeconds) || o.requestTimeoutSeconds > timeoutBaseline) {
        return { ok: false, refusal: 'validation_error', subject: 'transport.timeout' };
      }
    }
    if (o.rateLimitRequestsPerMinute !== undefined) {
      if (!isPositiveFinite(o.rateLimitRequestsPerMinute) || !Number.isInteger(o.rateLimitRequestsPerMinute)) {
        return { ok: false, refusal: 'validation_error', subject: 'rate_limit.requests_per_minute' };
      }
    }
    // Publication owns D-17/D-18/D-19/D-30 retention/cadence/event-log
    // configuration; service-api rejects any caller override rather than
    // normalizing a second owner.
    if (o.retentionWindowDays !== undefined) {
      return { ok: false, refusal: 'validation_error', subject: 'retention_window_days' };
    }
    if (o.publicationConfirmDelaySeconds !== undefined) {
      return { ok: false, refusal: 'validation_error', subject: 'publication_confirm_delay_seconds' };
    }
    if (o.notificationBatchDelaySeconds !== undefined) {
      return { ok: false, refusal: 'validation_error', subject: 'notification_batch_delay_seconds' };
    }
    if (o.publicationEventLogRowsMax !== undefined) {
      return { ok: false, refusal: 'validation_error', subject: 'publication_event_log_rows_max' };
    }
    if (o.publicationEventLogBytesMax !== undefined) {
      return { ok: false, refusal: 'validation_error', subject: 'publication_event_log_bytes_max' };
    }
    return { ok: true, value: true };
  }
}
