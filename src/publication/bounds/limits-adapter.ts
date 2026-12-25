import { getLimit, getLimitNumber } from '../../shared/canonical.ts';

export interface LimitsAdapter {
  apiPageSizeDefault(): number;
  apiPageSizeMax(): number;
  jsonRequestBodyBytesMax(): number;
  logDetailBytesMax(): number;
  requestTimeoutSeconds(): number;
  correlationIdBytesMax(): number;
  rateLimitRequestsPerMinute(): number;
  retentionWindowDays(): number;
  publicationConfirmDelaySeconds(): number;
  changeEventMaxDelaySeconds(): number;
  notificationBatchDelaySeconds(): number;
  publicationEventLogRowsMax(): number;
  publicationEventLogBytesMax(): number;
  gnosisChangeBatchEventsMax(): number;
  gnosisChangeBatchBytesMax(): number;
}

export type PublicationLimitOverrides = Readonly<Record<string, number>>;

const KEYS = {
  apiPageSizeDefault: 'api_page_size_default',
  apiPageSizeMax: 'api_page_size_max',
  jsonRequestBodyBytesMax: 'json_request_body_bytes_max',
  logDetailBytesMax: 'log_detail_bytes_max',
  requestTimeoutSeconds: 'request_timeout_seconds',
  correlationIdBytesMax: 'correlation_id_bytes_max',
  rateLimitRequestsPerMinute: 'rate_limit_requests_per_minute',
  retentionWindowDays: 'retention_window_days',
  publicationConfirmDelaySeconds: 'publication_confirm_delay_seconds',
  changeEventMaxDelaySeconds: 'change_event_max_delay_seconds',
  notificationBatchDelaySeconds: 'notification_batch_delay_seconds',
  publicationEventLogRowsMax: 'publication_event_log_rows_max',
  publicationEventLogBytesMax: 'publication_event_log_bytes_max',
  gnosisChangeBatchEventsMax: 'gnosis_change_batch_events_max',
  gnosisChangeBatchBytesMax: 'gnosis_change_batch_bytes_max',
} as const;

// D-17/D-18 explicitly document deployment-configurable defaults even though
// canonical status is 'fixed'; all other fixed canonical limits are immutable.
const CONFIGURABLE_FIXED_KEYS = new Set([
  'retention_window_days',
  'publication_confirm_delay_seconds',
]);

function validateOverride(key: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`invalid publication limit override for ${key}`);
  }
  if (key !== KEYS.changeEventMaxDelaySeconds && value === 0) {
    throw new Error(`publication limit override for ${key} must be positive`);
  }
  const canonical = getLimit(key);
  if (canonical.status === 'fixed' && !CONFIGURABLE_FIXED_KEYS.has(key)) {
    throw new Error(`publication limit ${key} is fixed and cannot be overridden`);
  }
  return value;
}

export class CanonicalLimitsAdapter implements LimitsAdapter {
  readonly #overrides: ReadonlyMap<string, number>;

  constructor(overrides: PublicationLimitOverrides = {}) {
    const map = new Map<string, number>();
    const canonicalKeys = Object.values(KEYS) as readonly string[];
    for (const [key, value] of Object.entries(overrides)) {
      if (!(key in KEYS) && !canonicalKeys.includes(key)) {
        throw new Error(`unknown publication limit override: ${key}`);
      }
      const canonicalKey: string = key in KEYS ? KEYS[key as keyof typeof KEYS] : key;
      if (typeof value !== 'number') continue;
      map.set(canonicalKey, validateOverride(canonicalKey, value));
    }
    this.#overrides = map;
  }

  #read(key: string): number {
    const override = this.#overrides.get(key);
    if (override !== undefined) return override;
    return getLimitNumber(key);
  }

  apiPageSizeDefault(): number { return this.#read(KEYS.apiPageSizeDefault); }
  apiPageSizeMax(): number { return this.#read(KEYS.apiPageSizeMax); }
  jsonRequestBodyBytesMax(): number { return this.#read(KEYS.jsonRequestBodyBytesMax); }
  logDetailBytesMax(): number { return this.#read(KEYS.logDetailBytesMax); }
  requestTimeoutSeconds(): number { return this.#read(KEYS.requestTimeoutSeconds); }
  correlationIdBytesMax(): number { return this.#read(KEYS.correlationIdBytesMax); }
  rateLimitRequestsPerMinute(): number { return this.#read(KEYS.rateLimitRequestsPerMinute); }
  retentionWindowDays(): number { return this.#read(KEYS.retentionWindowDays); }
  publicationConfirmDelaySeconds(): number { return this.#read(KEYS.publicationConfirmDelaySeconds); }
  changeEventMaxDelaySeconds(): number { return this.#read(KEYS.changeEventMaxDelaySeconds); }
  notificationBatchDelaySeconds(): number { return this.#read(KEYS.notificationBatchDelaySeconds); }
  publicationEventLogRowsMax(): number { return this.#read(KEYS.publicationEventLogRowsMax); }
  publicationEventLogBytesMax(): number { return this.#read(KEYS.publicationEventLogBytesMax); }
  gnosisChangeBatchEventsMax(): number { return this.#read(KEYS.gnosisChangeBatchEventsMax); }
  gnosisChangeBatchBytesMax(): number { return this.#read(KEYS.gnosisChangeBatchBytesMax); }
}

export function createDefaultLimits(
  overrides: PublicationLimitOverrides = {},
): LimitsAdapter {
  return new CanonicalLimitsAdapter(overrides);
}
