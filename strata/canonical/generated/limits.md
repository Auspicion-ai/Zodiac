# Canonical limits (generated)

_Generated from `strata/canonical/limits.json`; do not hand-edit._

| Key | Phase | Value | Unit | Status | Decision | Note |
| --- | --- | --- | --- | --- | --- | --- |
| `gnosis_export_page_limit_min` | P1 | 1 | items | fixed |  | docs/gnosis-required-contract.md §2.1 |
| `gnosis_export_page_limit_max` | P1 | 100 | items | fixed |  | docs/gnosis-required-contract.md §2.1 |
| `gnosis_export_page_bytes_max` | P1 | — | bytes | not_applicable | D-22 | No per-document byte cap; Gnosis pagination handles arbitrarily large documents. Total staging bounds still apply. |
| `settings_record_bytes_max` | P1 | 8192 | bytes | fixed |  | docs/gnosis-required-contract.md §2.3 |
| `settings_live_keys_max` | P1 | 16 | keys | fixed |  | docs/gnosis-required-contract.md §2.3 |
| `catalog_count_floor` | P1 | — | matches | not_applicable | D-23 | Private wikis are not externally indexed; external aggregates contain no private contribution, so no count floor is required. |
| `retention_window_days` | P1 | 30 | days | fixed | D-17 | Configurable soft-delete window with documented default 30 days; then hard-delete and key/repository rotation. |
| `publication_confirm_delay_seconds` | P1 | 86400 | seconds | fixed | D-18 | Two-step confirmation plus cancellation delay; documented default 24 hours, configurable per deployment. |
| `change_event_max_delay_seconds` | P1 | 0 | seconds | fixed | D-19 | Change events are pushed in real time through the database outbox stream. |
| `json_request_body_bytes_max` | P1 | 65536 | bytes | baseline |  | L1 baseline HTTP JSON request body bound; may be tightened per route but never exceeded. |
| `api_page_size_default` | P1 | 50 | items | baseline |  |  |
| `api_page_size_max` | P1 | 100 | items | baseline |  |  |
| `capability_token_bytes_max` | P1 | 4096 | bytes | baseline |  |  |
| `device_token_bytes_max` | P1 | 512 | bytes | baseline |  |  |
| `publication_event_log_rows_max` | P1 | 10000 | rows | baseline | D-30 | Per-wiki event-log row cap with pruning/compaction and resync/rebuild on pruned cursors; configurable. |
| `log_detail_bytes_max` | P1 | 4096 | bytes | baseline |  | Maximum serialized redacted detail field in structured logs. |
| `request_timeout_seconds` | P1 | 30 | seconds | baseline |  | Default external request deadline; per-route override may tighten only. |
| `correlation_id_bytes_max` | P1 | 128 | bytes | baseline |  |  |
| `rate_limit_requests_per_minute` | P1 | 600 | requests | baseline |  | Deployment-configurable baseline; no route may disable bounding. |
| `gnosis_export_staged_bytes_max` | P1 | 268435456 | bytes | baseline |  | Total staged export bytes per snapshot attempt; staging is discarded on breach. |
| `gnosis_export_pages_max` | P1 | 10000 | pages | baseline |  | Total export pages per snapshot attempt; endless advancing cursors are refused. |
| `gnosis_change_batch_events_max` | P1 | 1000 | events | baseline |  |  |
| `gnosis_change_batch_bytes_max` | P1 | 16777216 | bytes | baseline |  |  |
| `interlink_delivery_retry_max` | P1 | 5 | attempts | baseline |  |  |
| `publication_event_log_bytes_max` | P1 | 67108864 | bytes | baseline | D-30 | Per-wiki event-log byte cap paired with row cap; configurable. |
| `notification_batch_delay_seconds` | P1 | 300 | seconds | baseline | D-19 | Notifications are batched; default batch delay 5 minutes, configurable/documented. |
| `interlink_copy_max_pages` | P1 | 1000 | pages | baseline |  | Bounded continuation bound for a single local-to-remote copy reference (D-26/D-30 bounded work). |
| `interlink_copy_max_bytes` | P1 | 67108864 | bytes | baseline |  | Bounded accumulated item payload bytes for a single local-to-remote copy reference. |
