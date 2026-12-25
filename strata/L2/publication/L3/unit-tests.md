# L3 — `publication` unit tests

**Component:** `publication` (prefix `PUB`, wave 4)
**Design:** `strata/L2/publication/L3/design.md`
**Authority:** Canonical refusal names, limits, fault points, vectors and
batteries are single-sourced in `strata/canonical/*.json`; rulings `D-01`–`D-30`
are accepted.

## 1. Harness, fixtures and deterministic seams

- In-process port calls against `PublicationService`/`DiscoveryService` with
  in-memory `PublicationStore` (per-wiki fence, revision/attempt fencing),
  `RedactedLogger` sink, deterministic `Clock`, fixed ids/cursors/watermarks.
- Port doubles: `IdentityPort` (action matrix, missing ACL, restore authority,
  encryption-level lift fixture), `KeyCustodyPort` (`getKeyRecord` only;
  `releaseEscrowKey` asserted uncalled), `CatalogPort` (projection/deletion/
  quarantine/race hooks), `GnosisExportPort` (`pullChangeBatch` cursor/floor/
  stale-head/outbox fixtures), `BackupRepositoryPort` (`pruneSnapshots`),
  `SolomonClient` (advertise/withdraw/failure/race hooks).
- Canonical limits fixture exposes `api_page_size_default/max`,
  `json_request_body_bytes_max`, `log_detail_bytes_max`,
  `request_timeout_seconds`, `correlation_id_bytes_max`,
  `rate_limit_requests_per_minute`, `retention_window_days` (30),
  `publication_confirm_delay_seconds` (86400),
  `change_event_max_delay_seconds` (0), `notification_batch_delay_seconds`
  (300), `publication_event_log_rows_max` (10000),
  `publication_event_log_bytes_max` (67108864), configurable with documented
  defaults.
- Faults: `fault.publication.event_emit`, `fault.publication.delete_sweep`,
  `fault.discovery.advertise`; upstream faults via port doubles; timeout seam.
- Log assertion convention: every malformed/invalid row asserts exactly one
  structured log (`level`, `subsystem:'publication'`, event, operation,
  canonical refusal, correlationId/requestId, field/subject, redacted detail
  within `log_detail_bytes_max`, no secrets/paths/bodies/stack traces), `{ok:false}`,
  no mutation, no uncaught throw/unhandled rejection. `LOG(...)` abbreviates that
  standard assertion with listed severity/event/refusal/field.

## 2. Unit case table

| ID | Type / trigger | Expected outcome | Log assertion / AV |
| --- | --- | --- | --- |
| PUB-UT-01 | Happy: `getPublicationState` fresh public wiki | `ok` private default, encryptionLevel public, revision 1, closure closed, pendingTransition null, projection/factSheet none, deletion null | Success; AV-03 control |
| PUB-UT-02 | Happy: `getPublicationState` published | `ok` stored published record open closure/projection/factSheet; no payloads/counts | Success; AV-03 control |
| PUB-UT-03 | Happy: two-step publish public wiki | request -> confirm -> clock>=publishAfter -> complete; `ok` published, closure open, pendingTransition null, projection projected, factSheet ready, one projection call, no Solomon | Success; info logs request/confirm/committed; AV-06 control |
| PUB-UT-04 | Happy: repeat complete on published | `ok` same record; no duplicate projection/ad/event/revision | Success; AV-06 |
| PUB-UT-05 | Happy: gate searchability public published | `ok` allowed path/revision | Success; AV-03/AV-06 control |
| PUB-UT-06 | Happy: other authority gate paths | discoverability/citability/citation/vector_egress/reference allowed on published public-level ready | Success; AV-03/AV-06 control |
| PUB-UT-07 | Happy: `checkPublicPublicationGate` all four public paths | searchability/reference/vector_egress allowed; citation allowed when citable ready; no target authority | Success; AV-03/AV-06 control |
| PUB-UT-08 | Happy: `reprojectPublishedWiki` | `ok` updates projection/factSheet, revision++, post-call recheck | Success; info projection_projected; AV-06 control |
| PUB-UT-09 | Happy: `gateCitation` published ready | `ok` state ready `citable:true` ref/revision; no counts | Success; AV-04 control |
| PUB-UT-10 | Happy: `gateCitation` published pending | `ok` state pending `citable:false`; no citation issued | Success; AV-03/AV-04 |
| PUB-UT-11 | Happy: `getPublicFactSheet` ready | `ok` state ready `citable:true` descriptor; no facts/counts | Success; AV-04 control |
| PUB-UT-12 | Happy: `getPublicFactSheet` pending | `ok` state pending `citable:false`; stable ref | Success; AV-03/AV-04 |
| PUB-UT-13 | Happy: `checkPublicAvailability` published open | `ok` publiclyAvailable true wikiId revision | Success; AV-03/AV-07 control |
| PUB-UT-14 | Happy: `pullPublishedChanges` initial real-time outbox | `ok` events with `releasedAt`=enqueue/stream t0, monotonic sequence/cursors, metadata only, hasMore; head/bindings updated atomically | Success; info/stream audit; AV-18 control |
| PUB-UT-15 | Happy: incremental feed pagination `limit:1` | `ok` one event, hasMore true; next returns remaining; no duplicates | Success; AV-18 control |
| PUB-UT-16 | Happy: up-to-date feed cursor | `ok` events [], hasMore false, nextCursor===since; no mutation | Success; AV-18 control |
| PUB-UT-17 | Happy: `resyncPublishedFeed` stale head | `pullChangeBatch` called with `since` omitted; atomic replace head/bindings/log on success; FeedBaseline; old cursor invalid/pruned refusal; no stale head reuse | Success; info feed_baseline_reset; AV-10/AV-18 |
| PUB-UT-18 | Happy: `pullNotificationBatches` before/after delay | Before deliverAfter (300s) empty; after returns batch, delivered marking; feed events already real-time at t0 | Success; AV-18/AV-09 |
| PUB-UT-19 | Happy: `requestWikiDeletion` published | `ok` status sweepId, gateClosed true, sweepInitialized true, retentionWindowDays 30, earliestFinalizeAt=+30d, closure closed/tombstoned(reason deletion), tombstoneId, discovery withdraw_pending, interlink blocked tombstone, backup/finalize blocked retention | Success; info deletion_requested; AV-07 control |
| PUB-UT-20 | Happy: repeat deletion request idempotent | `ok` same status; no duplicate steps/reset | Success; AV-07 |
| PUB-UT-21 | Happy: private-never-published deletion | `ok`; discovery step done local no-op; zero Solomon calls; no ad record; closure closed/tombstoned | Success; AV-07/AV-08 |
| PUB-UT-22 | Happy: `runDeletionSweep` immediate published | `ok`; discovery withdrawn, catalog delete, tenant request done; `privateRowsPurged` mirrors catalog; interlink blocked tombstone; backup/finalize blocked retention; zero prune/finalize before window; state in_progress | Success; AV-07/AV-08 |
| PUB-UT-23 | Happy: `getDeletionSweepStatus` | `ok` status with sweepId/retention/earliest/gateClosed/flags/tombstonePropagation/completionBlockedBy/keyState; no payloads/counts | Success; AV-07 control |
| PUB-UT-24 | Happy: `derivePublicationDeletionGate` well-formed status | gate wikiId/tenantId bound, publicationState deletion_pending, gateClosed true, sweepInitialized true, sweepId=status.sweepId, source publication_deletion_sweep, pure | Success; AV-07 control |
| PUB-UT-25 | Happy: `recordTombstonePropagation` propagated | `ok` status tombstonePropagation propagated, interlink step done, completionBlockedBy drops tombstone_propagation retains retention_window | Success; info tombstone_propagated; AV-07/AV-09 |
| PUB-UT-26 | Happy: `recordTombstonePropagation` recorded_lazy | requires auditRef; `ok` status recorded_lazy + auditRef, interlink step done; truthful completion | Success; info tombstone_propagated; AV-07/AV-09 |
| PUB-UT-27 | Happy: `finalizeWikiDeletion` at/after window | clock>=earliestFinalizeAt; prune once, finalize tenant once, key metadata read only; steps done; state complete; blockers cleared | Success; info deletion_finalized/sweep_completed; AV-07 |
| PUB-UT-28 | Happy: `closePublicGatesForRestore` all affected | authority covers w1,w2; directive complete true, closed w1/w2, persistedAt; closures closed reason restore_quarantine; public gates not_published; idempotent retry | Success; info restore_gates_closed; AV-07 |
| PUB-UT-29 | Happy: `releaseRestorePublicGate` reconciled published | Catalog state not quarantined; published wiki closure reopened; result released true/open | Success; info restore_gate_released; AV-07 |
| PUB-UT-30 | Happy: `releaseRestorePublicGate` reconciled private | reconciled private wiki closure stays closed; result released false/closed | Success; AV-07 |
| PUB-UT-31 | Happy: `advertiseWiki` no vectors published public | `ok` advertised record; discoverability gate; Solomon once; post-call revalidation/conditional save | Success; info advertised; AV-08 control |
| PUB-UT-32 | Happy: `advertiseWiki` vectors public | `ok`; discoverability + vector_egress gates; no embeddings/comparison; Solomon once | Success; AV-08/AV-04 control |
| PUB-UT-33 | Happy: advertise idempotent | same flags/revision `ok`, zero extra Solomon | Success; AV-08 |
| PUB-UT-34 | Happy: `withdrawWiki` deletion success | `ok` withdrawn; one Solomon withdraw; info withdrawn | Success; AV-08/AV-07 |
| PUB-UT-35 | Happy: `withdrawWiki` already withdrawn / private deletion no-op | idempotent ok zero extra calls; private never published zero Solomon calls | Success; AV-08/AV-07 |
| PUB-UT-36 | Happy: `getDiscoveryRecord` | absent default not_advertised no mutation; stored record returned | Success; AV-08 control |
| PUB-UT-37 | Happy: `getPublicationTombstone` active/deleted | active published ok tombstoned false + revision; deleted ok tombstoned true + tombstoneId/tombstonedAt | Success; AV-03/AV-07 control |
| PUB-UT-38 | Malformed: getPublicationState missing wikiId | `validation_error` field wikiId; no mutation | LOG(warn, `publication.state_refused`, `getPublicationState`, `validation_error`, field `wikiId`, subject wiki); AV-10 |
| PUB-UT-39 | Malformed: getPublicationState extra key | `validation_error` field extra; no mutation | LOG(warn, `publication.state_refused`, `getPublicationState`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-40 | Invalid: getPublicationState invisible/mismatch | `wiki_not_found`; no mutation | LOG(warn, `publication.state_refused`, `getPublicationState`, `wiki_not_found`, field `wikiId`, subject wiki); AV-03 |
| PUB-UT-41 | Invalid: getPublicationState forbidden | `forbidden`; no mutation | LOG(warn, `publication.state_refused`, `getPublicationState`, `forbidden`, field `authority`, subject wiki); AV-03 |
| PUB-UT-42 | Malformed: transition missing step | `validation_error` field step; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `step`, subject wiki); AV-10 |
| PUB-UT-43 | Malformed: transition extra key | `validation_error` field extra; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-44 | Malformed: transition wrong type to | `validation_error` field to; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `to`, subject wiki); AV-10 |
| PUB-UT-45 | Invalid: transition unknown target archived | `validation_error` field to; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `to`, subject wiki); AV-10 |
| PUB-UT-46 | Invalid: private->private | `validation_error` field to; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `to`, subject wiki); AV-10 |
| PUB-UT-47 | Invalid: published->private | `publication_irreversible`; no mutation; EX-03 | LOG(warn, `publication.transition_refused`, `transitionPublication`, `publication_irreversible`, field `to`, subject wiki); AV-06/AV-07 |
| PUB-UT-48 | Invalid: publish deleting/deleted | `validation_error` field state; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `state`, subject wiki); AV-06/AV-07 |
| PUB-UT-49 | Invalid: transition unauthorized viewer | `forbidden`; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `forbidden`, field `authority`, subject wiki); AV-06 |
| PUB-UT-50 | Invalid: transition missing ACL | `wiki_not_found`; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `wiki_not_found`, field `wikiId`, subject wiki); AV-03/AV-06 |
| PUB-UT-51 | Malformed/oversize transition body | `payload_too_large` field body; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `payload_too_large`, field `body`, subject wiki); AV-10 |
| PUB-UT-52 | Invalid: client-encrypted publish request | `encryption_lift_required`, field encryptionLevel; no pending/commit/projection; no unwrap | LOG(warn, `publication.transition_refused`, `transitionPublication`, `encryption_lift_required`, field `encryptionLevel`, subject wiki); AV-06/AV-07/AV-01 |
| PUB-UT-53 | Invalid: client-encrypted confirm/complete | `encryption_lift_required`; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `encryption_lift_required`, field `encryptionLevel`, subject wiki); AV-06/AV-07 |
| PUB-UT-54 | Invalid: second request while pending | `validation_error` field transition; existing pending unchanged | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `transition`, subject wiki); AV-06/AV-10 |
| PUB-UT-55 | Invalid: confirm wrong transitionId | `validation_error` field transition; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `transition`, subject wiki); AV-06/AV-10 |
| PUB-UT-56 | Invalid: complete awaiting_confirmation | `validation_error` field transition; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `transition`, subject wiki); AV-06 |
| PUB-UT-57 | Invalid: complete before publishAfter | `validation_error` field publishAfter; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `publishAfter`, subject wiki); AV-06 |
| PUB-UT-58 | Invalid: cancel at/after publishAfter | `publication_irreversible` subject publication.confirm_delay; no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `publication_irreversible`, subject `publication.confirm_delay`, subject wiki); AV-06 |
| PUB-UT-59 | Invalid: gate unknown path export | `validation_error` field path; no mutation | LOG(warn, `publication.gate_refused`, `checkPublicationGate`, `validation_error`, field `path`, subject wiki); AV-10 |
| PUB-UT-60 | Invalid: authority gate private | `not_published`; no data/mutation | LOG(warn, `publication.gate_refused`, `checkPublicationGate`, `not_published`, field `path`, subject `wiki-private`); AV-03 |
| PUB-UT-61 | Invalid: authority gate invisible/mismatch | `wiki_not_found`; no mutation | LOG(warn, `publication.gate_refused`, `checkPublicationGate`, `wiki_not_found`, field `wikiId`, subject wiki); AV-03 |
| PUB-UT-62 | Invalid: authority gate forbidden | `forbidden`; no mutation | LOG(warn, `publication.gate_refused`, `checkPublicationGate`, `forbidden`, field `authority`, subject wiki); AV-03/AV-06 |
| PUB-UT-63 | Invalid: authority gate rate limited | `rate_limited`; no mutation | LOG(warn, `publication.gate_refused`, `checkPublicationGate`, `rate_limited`, field `rateLimit`, subject wiki); AV-10 |
| PUB-UT-64 | Invalid: public gate unknown path | `validation_error` field path; no mutation | LOG(warn, `publication.gate_refused`, `checkPublicPublicationGate`, `validation_error`, field `path`, subject wiki); AV-10 |
| PUB-UT-65 | Invalid: public gate private/unknown/deleted | identical `not_published` no oracle; no mutation | LOG(warn, `publication.gate_refused`, `checkPublicPublicationGate`, `not_published`, field `path`, subject `wiki-private`); AV-03 |
| PUB-UT-66 | Invalid: public gate client-encrypted | authority-free public gate collapses client-encrypted/private/unknown/deleting/deleted identically to `not_published`; no data/vector | LOG(warn, `publication.gate_refused`, `checkPublicPublicationGate`, `not_published`, fixed/no oracle field/subject policy); AV-03/AV-06 |
| PUB-UT-67 | Invalid: public gate citation pending fact sheet | `not_published` (not citable); vector_egress path still independent/not substituted | LOG(warn, `publication.gate_refused`, `checkPublicPublicationGate`, `not_published`, field `path`, subject wiki); AV-03/AV-04 |
| PUB-UT-68 | Invalid: checkPublicAvailability private/unknown/deleted | identical `not_published`; no mutation | LOG(warn, `publication.gate_refused`, `checkPublicAvailability`, `not_published`, field `wikiId`, subject `wiki-private`); AV-03 |
| PUB-UT-69 | Invalid: checkPublicAvailability client-encrypted | authority-free public availability collapses client-encrypted with private/unknown/deleting/deleted to identical `not_published`; no data | LOG(warn, `publication.gate_refused`, `checkPublicAvailability`, `not_published`, no-oracle field/subject); AV-03/AV-06 |
| PUB-UT-70 | Invalid: getPublicationTombstone private/unknown | identical `not_published`; no mutation | LOG(warn, `publication.gate_refused`, `getPublicationTombstone`, `not_published`, field `wikiId`, subject `wiki-private`); AV-03 |
| PUB-UT-71 | Invalid: getPublicationTombstone client-encrypted | public tombstone collapses client-encrypted with private/unknown to identical `not_published`; no data | LOG(warn, `publication.gate_refused`, `getPublicationTombstone`, `not_published`, no-oracle field/subject); AV-03/AV-06 |
| PUB-UT-72 | Invalid: reproject private | `not_published`; no catalog/no mutation | LOG(warn, `publication.projection_refused`, `reprojectPublishedWiki`, `not_published`, field `wikiId`, subject wiki); AV-03/AV-07 |
| PUB-UT-73 | Invalid: reproject deleting | `not_published`; no mutation | LOG(warn, `publication.projection_refused`, `reprojectPublishedWiki`, `not_published`, field `wikiId`, subject wiki); AV-07 |
| PUB-UT-74 | Invalid: reproject client-encrypted | `encryption_lift_required`; no projection/mutation | LOG(warn, `publication.projection_refused`, `reprojectPublishedWiki`, `encryption_lift_required`, field `encryptionLevel`, subject wiki); AV-06/AV-07 |
| PUB-UT-75 | Malformed: reproject extra key | `validation_error` field extra; no mutation | LOG(warn, `publication.projection_refused`, `reprojectPublishedWiki`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-76 | Invalid: reproject unauthorized | `forbidden`; no mutation | LOG(warn, `publication.projection_refused`, `reprojectPublishedWiki`, `forbidden`, field `authority`, subject wiki); AV-06 |
| PUB-UT-77 | Failure: reproject catalog upstream_unavailable | propagated; publication untouched | LOG(error, `publication.projection_refused`, `reprojectPublishedWiki`, `upstream_unavailable`, field `catalog`, subject wiki); AV-07 |
| PUB-UT-78 | Failure: reproject catalog quarantined | propagated; publication untouched; D-08/D-27 | LOG(warn, `publication.projection_refused`, `reprojectPublishedWiki`, `quarantined`, field `catalog`, subject wiki); AV-07 |
| PUB-UT-79 | Malformed: gateCitation extra key | `validation_error` field extra; no mutation | LOG(warn, `publication.citation_refused`, `gateCitation`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-80 | Oversize: gateCitation body | `payload_too_large` field body; no mutation | LOG(warn, `publication.citation_refused`, `gateCitation`, `payload_too_large`, field `body`, subject wiki); AV-10 |
| PUB-UT-81 | Invalid: gateCitation private | `not_published`; no ref/content/counts | LOG(warn, `publication.citation_refused`, `gateCitation`, `not_published`, field `wikiId`, subject `wiki-private`); AV-03/AV-04 |
| PUB-UT-82 | Invalid: gateCitation client-encrypted | public citation collapses client-encrypted with private/unknown to identical `not_published`; no ref/fact sheet | LOG(warn, `publication.citation_refused`, `gateCitation`, `not_published`, no-oracle field/subject); AV-03/AV-06 |
| PUB-UT-83 | Invalid: getPublicFactSheet unknown | `not_published` identical shape; no oracle | LOG(warn, `publication.citation_refused`, `getPublicFactSheet`, `not_published`, field `wikiId`, subject `wiki-unknown`); AV-03 |
| PUB-UT-84 | Malformed: getPublicFactSheet extra key | `validation_error` field extra; no mutation | LOG(warn, `publication.citation_refused`, `getPublicFactSheet`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-85 | Invalid: getPublicFactSheet client-encrypted | public fact sheet collapses client-encrypted with private/unknown to identical `not_published`; no descriptor | LOG(warn, `publication.citation_refused`, `getPublicFactSheet`, `not_published`, no-oracle field/subject); AV-03/AV-06 |
| PUB-UT-86 | Invalid: gateCitation rate limited | `rate_limited`; no mutation | LOG(warn, `publication.citation_refused`, `gateCitation`, `rate_limited`, field `rateLimit`, subject wiki); AV-10/AV-03 |
| PUB-UT-87 | Malformed: pullPublishedChanges extra key | `validation_error` field extra; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-88 | Malformed: feed cadenceOverride extra | `validation_error` field cadenceOverride; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `validation_error`, field `cadenceOverride`, subject wiki); AV-18/AV-10 |
| PUB-UT-89 | Malformed: feed limit 101 | `validation_error` field limit; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `validation_error`, field `limit`, subject wiki); AV-10 |
| PUB-UT-90 | Malformed: feed limit wrong type | `validation_error` field limit; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `validation_error`, field `limit`, subject wiki); AV-10 |
| PUB-UT-91 | Invalid: feed private | `not_published`; no upstream/outbox/no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `not_published`, field `wikiId`, subject `wiki-private`); AV-03/AV-09 |
| PUB-UT-92 | Invalid: feed deleting/deleted | `not_published`; no upstream/no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `not_published`, field `wikiId`, subject `wiki-deleting`); AV-07/AV-09 |
| PUB-UT-93 | Invalid: feed pending transition | `not_published`; no upstream/no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `not_published`, field `wikiId`, subject `wiki-pending`); AV-03/AV-09 |
| PUB-UT-94 | Invalid: feed client-encrypted | `encryption_lift_required`; no upstream/no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `encryption_lift_required`, field `encryptionLevel`, subject wiki); AV-06/AV-09 |
| PUB-UT-95 | Invalid: feed invisible/mismatch | `wiki_not_found`; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `wiki_not_found`, field `wikiId`, subject wiki); AV-03 |
| PUB-UT-96 | Invalid: feed forbidden | `forbidden`; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `forbidden`, field `authority`, subject wiki); AV-03 |
| PUB-UT-97 | Invalid cursor: malformed local since | `cursor_invalid`; zero upstream/outbox; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `cursor_invalid`, field `cursor`, subject wiki); AV-10 |
| PUB-UT-98 | Invalid cursor: foreign local since | `cursor_invalid`; zero upstream; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `cursor_invalid`, field `cursor`, subject wiki); AV-10 |
| PUB-UT-99 | Invalid cursor: pruned below floor | `resync_required`; zero upstream; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `resync_required`, field `cursor`, subject wiki); AV-10 |
| PUB-UT-100 | Failure: upstream resync_required on head | propagated; no head/bindings/log mutation; no gap append | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `resync_required`, field `cursor`, subject wiki); AV-10/AV-18 |
| PUB-UT-101 | Oversize: feed input body | `payload_too_large` field body; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `payload_too_large`, field `body`, subject wiki); AV-10 |
| PUB-UT-102 | Invalid: feed rate limited | `rate_limited`; no mutation | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `rate_limited`, field `rateLimit`, subject wiki); AV-10 |
| PUB-UT-103 | Malformed: resyncPublishedFeed extra key | `validation_error` field extra; no upstream/no mutation | LOG(warn, `publication.feed_refused`, `resyncPublishedFeed`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-104 | Invalid: resyncPublishedFeed private | `not_published`; no upstream/no mutation | LOG(warn, `publication.feed_refused`, `resyncPublishedFeed`, `not_published`, field `wikiId`, subject `wiki-private`); AV-03 |
| PUB-UT-105 | Invalid: resyncPublishedFeed client-encrypted | `encryption_lift_required`; no upstream/no mutation | LOG(warn, `publication.feed_refused`, `resyncPublishedFeed`, `encryption_lift_required`, field `encryptionLevel`, subject wiki); AV-06 |
| PUB-UT-106 | Invalid: resyncPublishedFeed unauthorized | `forbidden`; no mutation | LOG(warn, `publication.feed_refused`, `resyncPublishedFeed`, `forbidden`, field `authority`, subject wiki); AV-03 |
| PUB-UT-107 | Failure: resyncPublishedFeed upstream_unavailable | propagated; stale head/bindings/log untouched | LOG(error, `publication.feed_refused`, `resyncPublishedFeed`, `upstream_unavailable`, field `gnosis`, subject wiki); AV-10 |
| PUB-UT-108 | Malformed: pullNotificationBatches extra key | `validation_error` field extra; no mutation | LOG(warn, `publication.feed_refused`, `pullNotificationBatches`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-109 | Invalid: pullNotificationBatches private | `not_published`; no batches/mutation | LOG(warn, `publication.feed_refused`, `pullNotificationBatches`, `not_published`, field `wikiId`, subject `wiki-private`); AV-03 |
| PUB-UT-110 | Malformed: requestWikiDeletion extra key | `validation_error` field extra; no mutation | LOG(warn, `publication.deletion_refused`, `requestWikiDeletion`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-111 | Invalid: requestWikiDeletion unauthorized | `forbidden`; no mutation | LOG(warn, `publication.deletion_refused`, `requestWikiDeletion`, `forbidden`, field `authority`, subject wiki); AV-06/AV-07 |
| PUB-UT-112 | Invalid: requestWikiDeletion missing ACL | `wiki_not_found`; no mutation | LOG(warn, `publication.deletion_refused`, `requestWikiDeletion`, `wiki_not_found`, field `wikiId`, subject wiki); AV-03/AV-07 |
| PUB-UT-113 | Invalid: runDeletionSweep no deletion record | `validation_error` field state; no remote calls | LOG(warn, `publication.deletion_refused`, `runDeletionSweep`, `validation_error`, field `state`, subject wiki); AV-07 |
| PUB-UT-114 | Invalid: runDeletionSweep expired authority | `forbidden`; zero steps run | LOG(warn, `publication.deletion_refused`, `runDeletionSweep`, `forbidden`, field `authority`, subject wiki); AV-07 |
| PUB-UT-115 | Malformed: runDeletionSweep extra key | `validation_error` field extra; no step run | LOG(warn, `publication.deletion_refused`, `runDeletionSweep`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-116 | Invalid: finalizeWikiDeletion before window | `forbidden` subject deletion.retention_window; no mutation/prune/finalize | LOG(warn, `publication.deletion_refused`, `finalizeWikiDeletion`, `forbidden`, subject `deletion.retention_window`; subject wiki); AV-07 |
| PUB-UT-117 | Invalid: finalizeWikiDeletion no deletion record | `validation_error` field state; no remote calls | LOG(warn, `publication.deletion_refused`, `finalizeWikiDeletion`, `validation_error`, field `state`, subject wiki); AV-07 |
| PUB-UT-118 | Invalid: finalizeWikiDeletion unauthorized/expired | `forbidden`; no remote calls | LOG(warn, `publication.deletion_refused`, `finalizeWikiDeletion`, `forbidden`, field `authority`, subject wiki); AV-07 |
| PUB-UT-119 | Invalid state: getDeletionSweepStatus no deletion | `validation_error` field state; no mutation | LOG(warn, `publication.deletion_refused`, `getDeletionSweepStatus`, `validation_error`, field `state`, subject wiki); AV-07 |
| PUB-UT-120 | Malformed: getDeletionSweepStatus extra key | `validation_error` field extra; no mutation | LOG(warn, `publication.deletion_refused`, `getDeletionSweepStatus`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-121 | Invalid: recordTombstonePropagation lazy without auditRef | `validation_error` field auditRef; no mutation | LOG(warn, `publication.deletion_refused`, `recordTombstonePropagation`, `validation_error`, field `auditRef`, subject wiki); AV-10 |
| PUB-UT-122 | Invalid: recordTombstonePropagation no deletion | `validation_error` field state; no mutation | LOG(warn, `publication.deletion_refused`, `recordTombstonePropagation`, `validation_error`, field `state`, subject wiki); AV-07 |
| PUB-UT-123 | Malformed: closePublicGatesForRestore missing restoreId | `validation_error` field restoreId; no closure/mutation | LOG(warn, `publication.state_refused`, `closePublicGatesForRestore`, `validation_error`, field `restoreId`, subject request); AV-10 |
| PUB-UT-124 | Invalid: RestoreAuthorization exact affectedWikiIds coverage mismatch | valid-shape `RestoreAuthorization` does not exactly cover requested affected wikis; `forbidden` subject restore.authority; no mutation | LOG(warn, `publication.state_refused`, `closePublicGatesForRestore`, `forbidden`, field `restoreAuthorization`, subject `restore.authority`); AV-07/AV-12 |
| PUB-UT-187 | Malformed: RestoreAuthorization missing/extra/wrong-type field | `validation_error` field restoreAuthorization; no closure/mutation | LOG(warn, `publication.state_refused`, `closePublicGatesForRestore`, `validation_error`, field `restoreAuthorization`, subject request); AV-10/AV-07 |
| PUB-UT-188 | Invalid: RestoreAuthorization wrong authorityKind | `authorityKind:'owner'` (valid shape) refuses `forbidden` subject restore.authority; no closure/mutation | LOG(warn, `publication.state_refused`, `closePublicGatesForRestore`, `forbidden`, field `restoreAuthorization`, subject `restore.authority`); AV-07/AV-12 |
| PUB-UT-190 | Invalid: RestoreAuthorization expired | valid-shape authorization with `expiresAt` before clock now refuses `forbidden` subject restore.authority; no closure/mutation | LOG(warn, `publication.state_refused`, `closePublicGatesForRestore`, `forbidden`, field `restoreAuthorization`, subject `restore.authority`); AV-07/AV-12 |
| PUB-UT-189 | Partial restore persistence failure | valid RestoreAuthorization covers w1,w2; w2 persistence injects failure; close returns ok directive complete false, closed [w1], pending [w2]; retry completes | LOG(error, `publication.state_refused`, `closePublicGatesForRestore`, `internal_error`, field `affectedWikiIds`, subject `wiki-w2`; corr/req redacted; no uncaught throw); AV-07/AV-12 |
| PUB-UT-125 | Invalid: releaseRestorePublicGate quarantine active | `quarantined`; closure stays closed; no mutation | LOG(warn, `publication.gate_refused`, `releaseRestorePublicGate`, `quarantined`, field `catalog`, subject wiki); AV-07 |
| PUB-UT-126 | Invalid: releaseRestorePublicGate unauthorized | `forbidden` field authority; no mutation | LOG(warn, `publication.gate_refused`, `releaseRestorePublicGate`, `forbidden`, field `authority`, subject wiki); AV-07 |
| PUB-UT-127 | Malformed: advertiseWiki missing advertiseVectors | `validation_error` field advertiseVectors; no mutation | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `validation_error`, field `advertiseVectors`, subject wiki); AV-10 |
| PUB-UT-128 | Malformed: advertiseWiki wrong type advertiseVectors | `validation_error` field advertiseVectors; no mutation | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `validation_error`, field `advertiseVectors`, subject wiki); AV-10 |
| PUB-UT-129 | Invalid: advertiseWiki private | `not_published`; zero Solomon/no mutation | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `not_published`, field `wikiId`, subject `wiki-private`); AV-08/AV-03 |
| PUB-UT-130 | Invalid: advertiseWiki deleting | `not_published`; zero Solomon/no mutation | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `not_published`, field `wikiId`, subject `wiki-deleting`); AV-08/AV-07 |
| PUB-UT-131 | Invalid: advertiseWiki client-encrypted | `encryption_lift_required`; zero Solomon/no mutation | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `encryption_lift_required`, field `encryptionLevel`, subject wiki); AV-08/AV-06 |
| PUB-UT-132 | Invalid: advertiseWiki unauthorized | `forbidden`; no mutation | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `forbidden`, field `authority`, subject wiki); AV-08 |
| PUB-UT-133 | Oversize: advertise body | `payload_too_large` field body; no Solomon/no mutation | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `payload_too_large`, field `body`, subject wiki); AV-10 |
| PUB-UT-134 | Invalid: withdrawWiki live published | `validation_error` field state; no Solomon | LOG(warn, `discovery.withdraw_refused`, `withdrawWiki`, `validation_error`, field `state`, subject wiki); AV-07/AV-08 |
| PUB-UT-135 | Invalid: withdrawWiki unauthorized | `forbidden` field authority; no mutation | LOG(warn, `discovery.withdraw_refused`, `withdrawWiki`, `forbidden`, field `authority`, subject wiki); AV-08 |
| PUB-UT-136 | Malformed: getDiscoveryRecord extra key | `validation_error` field extra; no mutation | LOG(warn, `discovery.read_refused`, `getDiscoveryRecord`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-137 | Invalid: getDiscoveryRecord invisible | `wiki_not_found`; no mutation | LOG(warn, `discovery.read_refused`, `getDiscoveryRecord`, `wiki_not_found`, field `wikiId`, subject wiki); AV-08 |
| PUB-UT-138 | Invalid: getDiscoveryRecord rate limited | `rate_limited`; no mutation | LOG(warn, `discovery.read_refused`, `getDiscoveryRecord`, `rate_limited`, field `rateLimit`, subject wiki); AV-10 |
| PUB-UT-139 | Fault: event_emit failure | `internal_error`; rollback no head/sequence/bindings/log change; retry ingests once | LOG(error, `publication.feed_refused`, `pullPublishedChanges`, `internal_error`, field `eventLog`, subject wiki); AV-10/AV-18 |
| PUB-UT-140 | Fault: delete_sweep failure | `internal_error` active step/operation; closure closed; retryable; retry completes pending | LOG(error, `publication.sweep_step_failed`, `runDeletionSweep`, `internal_error`, step `sweep`, subject wiki); AV-07 |
| PUB-UT-141 | Fault: backup unavailable after window | `backup_generations` failed `upstream_unavailable`, generations remain; retry purge done | LOG(error, `publication.sweep_step_failed`, `finalizeWikiDeletion`, `upstream_unavailable`, field `backup`, subject wiki); AV-07 |
| PUB-UT-142 | Fault: discovery advertise failure | `upstream_unavailable`; no record mutation; retry advertises once | LOG(error, `discovery.advertise_refused`, `advertiseWiki`, `upstream_unavailable`, field `discovery`, subject wiki); AV-08 |
| PUB-UT-143 | Fault: discovery withdraw failure | `upstream_unavailable`; remains withdraw_pending; retry withdrawn | LOG(error, `discovery.withdraw_refused`, `withdrawWiki`, `upstream_unavailable`, field `discovery`, subject wiki); AV-08/AV-07 |
| PUB-UT-144 | Partial sweep retry | catalog done, discovery failed, retry skips catalog, completes discovery | LOG(error, `publication.sweep_step_failed`, `runDeletionSweep`, `upstream_unavailable`, step `discovery_withdrawal`, subject wiki); AV-07/AV-08 |
| PUB-UT-145 | Race: concurrent publish requests | two request calls; fence one pending, second validation_error transition | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `transition`, subject wiki); AV-06 |
| PUB-UT-146 | Race: publish/delete delete-first | transition refuses validation_error field state; deletion commits | LOG(warn, `publication.transition_refused`, `transitionPublication`, `validation_error`, field `state`, subject wiki); AV-06/AV-07 |
| PUB-UT-147 | Race: publish/delete request-first before complete | deletion clears pending transition and commits deletion; never published | Success audit; AV-06/AV-07 |
| PUB-UT-148 | Race: advertise/delete delete-first | advertise not_published zero Solomon no record | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `not_published`, field `wikiId`, subject wiki); AV-08/AV-07 |
| PUB-UT-149 | Race: advertise/delete advertise-first | advertised then delete withdraw_pending then withdrawn; no orphan | Success audit; AV-08/AV-07 |
| PUB-UT-150 | Race: advertise conflict compensation | forced revision/deletion change after Solomon ad; compensation withdraw once, no ad record, not_published | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `not_published`, field `wikiId`, subject wiki); AV-08/AV-07 |
| PUB-UT-151 | Race: projection-vs-delete fence | projection saves then delete closes/catalog_delete removes rows; no reinsert | Success audit; AV-07 |
| PUB-UT-152 | Race: projection stale save compensation | forced deletion/revision change -> compensating deleteWikiCatalog; not_published; no projected save | LOG(warn, `publication.projection_refused`, `reprojectPublishedWiki`, `not_published`, field `revision`, subject wiki); AV-07 |
| PUB-UT-153 | Race: deletion between gate check and catalog query | precheck open r; deletion closes r+1; stale row; postcheck not_published discard | LOG(warn, `publication.gate_refused`, `checkPublicAvailability`, `not_published`, field `wikiId`, subject wiki); AV-07/AV-03 |
| PUB-UT-154 | Race: concurrent sweep idempotency | two sweeps serialize, steps once, stale attempt validation_error field attempt | Success audit; stale branch LOG(warn, `publication.deletion_refused`, `runDeletionSweep`, `validation_error`, field `attempt`, subject wiki); AV-07 |
| PUB-UT-155 | D-19 real-time outbox stream | event enqueued/released at t0; feed returns immediately with releasedAt t0; no delay; metadata only; EX-04 | Success; AV-18/AV-09 |
| PUB-UT-156 | D-19 batched notification delay | outbox t0; batches deliverAfter=t0+300; before empty after returned; feed unaffected | Success; AV-18/AV-09 |
| PUB-UT-157 | D-30 row cap breach prune | append beyond rows max fixture 2 -> rows <=2, oldest evicted; evicted cursor resync_required | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `resync_required`, field `cursor`, subject wiki); AV-10/AV-18 |
| PUB-UT-158 | D-30 byte cap breach prune | append beyond bytes max fixture -> bytes <= cap; oldest evicted; rebuild explicit | LOG(warn, `publication.feed_refused`, `pullPublishedChanges`, `resync_required`, field `cursor`, subject wiki); AV-10/AV-18 |
| PUB-UT-159 | D-30 resync rebuild after prune | resyncPublishedFeed fresh baseline replaces head/bindings/log; old cursor invalid/pruned; bounded | Success info feed_baseline_reset; AV-10/AV-18 |
| PUB-UT-160 | D-17 deletion retention window timing | request at t0 -> retentionWindowDays 30, earliestFinalizeAt t0+30d; clock t0+29d finalize forbidden subject deletion.retention_window no mutation; t0+30d finalize prune/finalize done complete | t0+29d LOG(warn, `publication.deletion_refused`, `finalizeWikiDeletion`, `forbidden`, subject `deletion.retention_window`); AV-07 |
| PUB-UT-161 | D-17 backup step before/after window | before window backup pending blocked retention zero prune; after window prune called once success done | Success audit (before no refusal); AV-07 |
| PUB-UT-162 | D-18 full brake lifecycle | request pending, confirm publishAfter+86400, cancel before delay succeeds; separate request/confirm/complete after delay publishes; complete early validation_error; cancel late publication_irreversible | exact refusal logs per UT-57/58; success audit; AV-06 |
| PUB-UT-163 | D-25 encryption_lift_required and lift flow | client-encrypted authority-bearing publish/feed/advertise refuse encryption_lift_required; authority-free public gate/availability/tombstone/citation collapse identically to not_published; after identity lift fixture to public, two-step publish succeeds | LOG per refusal canonical; then success audit; AV-06/AV-07/AV-01 |
| PUB-UT-164 | D-23 external indexing no count floor | private and client-encrypted not externally indexed; only published public-level rows; external aggregates no private contribution; publication surfaces no counts | Success/inspection; AV-04 |
| PUB-UT-165 | D-26 public gate/tombstone/CrossInstanceTransportPort alignment | authority-free public gate four paths; citation not substituted for vector_egress; tombstone/gate/availability active/deleted/private/unknown/client-encrypted no-oracle collapse to identical not_published; public feed/baseline side-effect-free | LOG per refusal canonical redacted; AV-03/AV-06/AV-07/AV-09 |
| PUB-UT-166 | D-27 restore closure all/partial/release | validated identity `RestoreAuthorization` (system_operator/active/unexpired/restoreId/exact affectedWikiIds) closes all affected complete true; partial complete false pending ids; coverage mismatch forbidden subject restore.authority no mutation; release quarantine active quarantined, reconciled published opens/private stays closed | LOG per refusal; success audit; AV-07/AV-12 |
| PUB-UT-167 | D-29 tombstone propagation/lazy audit completion | immediate sweep blocked tombstone_propagation+retention_window; record propagated -> fence done retain retention; lazy auditRef recorded_lazy -> fence done; finalize after window complete truthful blockers | LOG lazy missing auditRef validation_error; success audit; AV-07/AV-09 |
| PUB-UT-168 | Attack AV-01 redaction/never-log | refusals/faults with token/key/escrow/path/body fixtures | logs/results only canonical fields/redacted detail <= log_detail_bytes_max; no secret/path/body/stack | LOG assertions include redaction audit; AV-01 |
| PUB-UT-169 | Attack AV-03 no oracle | citation/availability/public gate/tombstone private vs unknown vs deleted; authority invisible | public identical not_published; authority wiki_not_found; client-encrypted identical not_published on public probes (no oracle); no content/counts | LOG per call canonical redacted; AV-03 |
| PUB-UT-170 | Attack AV-04 external indexing/no counts | inspect all publication surfaces, public projection, external aggregate probe | no private contribution/no count floor; publication surfaces no aggregate counts | Invalid probe LOG canonical redacted no count leak; AV-04 |
| PUB-UT-171 | Attack AV-06 publication brake/authority | unauthorized, repeated publish, pending duplicate confirm/cancel; client-encrypted refusal | forbidden/wiki_not_found; idempotent complete; validation_error transition/publishAfter; cancel late irreversible; encryption_lift_required | LOG per refusal; AV-06 |
| PUB-UT-172 | Attack AV-07 deletion/retention/restore | no unpublish; closure immediate; early finalize forbidden; residual catalog not served; restore partial fail-closed; concurrent sweep | refusals per rules; no mutation; no reinsert | LOG per refusal/step; AV-07 |
| PUB-UT-173 | Attack AV-08 discovery gating/races | private/pending/deleting/client-encrypted advertise; withdraw failure; advertise/delete races; private deletion zero calls | not_published/encryption_lift_required/upstream_unavailable; compensation; no false withdrawn | LOG per refusal/fault; AV-08 |
| PUB-UT-174 | Attack AV-09/EX-04 feed observation | real-time feed metadata only; private/unknown citation identical; tombstone consulted; notifications batched | metadata only; real-time timing accepted/disclosed; private not_published; no payload/counts | LOG per refusal; AV-09 |
| PUB-UT-175 | Attack AV-10 malformed/oversize/soak | missing/extra/wrong type/nested/oversize/out-of-range/malformed cursor/cap breach soak | exact canonical refusals; no mutation; no uncaught throw; bounded rows/bytes; rebuild works | LOG per input canonical refuted redacted field/subject/corr/req; AV-10 |
| PUB-UT-176 | Attack AV-17 MCP surface | publication ops with surface mcp insufficient authority; no external route | forbidden/not_published/encryption_lift_required propagated; no route/tool; D-24 service-api owned | LOG per refusal; AV-17 |
| PUB-UT-177 | Attack AV-18 timing/cadence | outbox realtime; notification delay 300; caller cadenceOverride rejected; deterministic clock | override validation_error cadenceOverride; realtime events; batched notifications distinct; no delay leak | LOG per refusal; AV-18 |

## 3. Integration-test review

Reviewed all `PUB-IT-01`–`PUB-IT-108` for happy, malformed/invalid, structured
error-log assertions, attack vectors and parity. All are **covered**; no
missing L2 case required.

| L2 case | Covered by |
| --- | --- |
| PUB-IT-01 | UT-03, UT-05, UT-06, UT-07, UT-09, UT-11 |
| PUB-IT-02 | UT-01 |
| PUB-IT-03 | UT-02 |
| PUB-IT-04 | UT-04 |
| PUB-IT-05 | UT-14, UT-15 |
| PUB-IT-06 | UT-16 |
| PUB-IT-07 | UT-08 |
| PUB-IT-08 | UT-09, UT-11 |
| PUB-IT-09 | UT-13 |
| PUB-IT-10 | UT-31 |
| PUB-IT-11 | UT-32 |
| PUB-IT-12 | UT-33 |
| PUB-IT-13 | UT-34 |
| PUB-IT-14 | UT-35 |
| PUB-IT-15 | UT-36 |
| PUB-IT-16 | UT-19, UT-22, UT-23 |
| PUB-IT-17 | UT-21 |
| PUB-IT-18 | UT-47 |
| PUB-IT-19 | UT-46 |
| PUB-IT-20 | UT-45 |
| PUB-IT-21 | UT-48 |
| PUB-IT-22 | UT-42 |
| PUB-IT-23 | UT-43 |
| PUB-IT-24 | UT-44 |
| PUB-IT-25 | UT-49 |
| PUB-IT-26 | UT-50 |
| PUB-IT-27 | UT-111 |
| PUB-IT-28 | UT-132 |
| PUB-IT-29 | UT-129 |
| PUB-IT-30 | UT-127 |
| PUB-IT-31 | UT-128 |
| PUB-IT-32 | UT-134 |
| PUB-IT-33 | UT-59 |
| PUB-IT-34 | UT-60 |
| PUB-IT-35 | UT-91 |
| PUB-IT-36 | UT-155, UT-156 |
| PUB-IT-37 | UT-98 |
| PUB-IT-38 | UT-99 |
| PUB-IT-39 | UT-88 |
| PUB-IT-40 | UT-89 |
| PUB-IT-41 | UT-90 |
| PUB-IT-42 | UT-51 |
| PUB-IT-43 | UT-101 |
| PUB-IT-44 | UT-133 |
| PUB-IT-45 | UT-80 |
| PUB-IT-46 | UT-86 |
| PUB-IT-47 | UT-181 |
| PUB-IT-48 | UT-81 |
| PUB-IT-49 | UT-83 |
| PUB-IT-50 | UT-68 |
| PUB-IT-51 | UT-130 |
| PUB-IT-52 | UT-136 |
| PUB-IT-53 | UT-62 |
| PUB-IT-54 | UT-146 |
| PUB-IT-55 | UT-147 |
| PUB-IT-56 | UT-148 |
| PUB-IT-57 | UT-149 |
| PUB-IT-58 | UT-150 |
| PUB-IT-59 | UT-151 |
| PUB-IT-60 | UT-152 |
| PUB-IT-61 | UT-153 |
| PUB-IT-62 | UT-178 |
| PUB-IT-63 | UT-179 |
| PUB-IT-64 | UT-77 |
| PUB-IT-65 | UT-78 |
| PUB-IT-66 | UT-10, UT-12, UT-180 |
| PUB-IT-67 | UT-22, UT-160, UT-161 |
| PUB-IT-68 | UT-141, UT-160 |
| PUB-IT-69 | UT-142 |
| PUB-IT-70 | UT-143 |
| PUB-IT-71 | UT-144 |
| PUB-IT-72 | UT-139 |
| PUB-IT-73 | UT-17, UT-100, UT-107 |
| PUB-IT-74 | UT-17, UT-159 |
| PUB-IT-75 | UT-140 |
| PUB-IT-76 | UT-114 |
| PUB-IT-77 | UT-154 |
| PUB-IT-78 | UT-155, UT-156 |
| PUB-IT-79 | UT-157, UT-158 |
| PUB-IT-80 | UT-03, UT-162 |
| PUB-IT-81 | UT-52, UT-53, UT-163 |
| PUB-IT-82 | UT-66, UT-74, UT-165 |
| PUB-IT-83 | UT-131, UT-163 |
| PUB-IT-84 | UT-163 |
| PUB-IT-85 | UT-162 |
| PUB-IT-86 | UT-25, UT-26, UT-167 |
| PUB-IT-87 | UT-158, UT-159 |
| PUB-IT-88 | UT-72, UT-164, UT-170 |
| PUB-IT-89 | UT-24 |
| PUB-IT-90 | UT-57, UT-162 |
| PUB-IT-91 | UT-58, UT-162 |
| PUB-IT-92 | UT-116, UT-160 |
| PUB-IT-93 | UT-27, UT-160, UT-161 |
| PUB-IT-94 | UT-07, UT-65, UT-67, UT-165 |
| PUB-IT-95 | UT-37, UT-70, UT-71, UT-165 |
| PUB-IT-96 | UT-28, UT-166 |
| PUB-IT-97 | UT-166, UT-189 |
| PUB-IT-98 | UT-124, UT-166, UT-188 |
| PUB-IT-99 | UT-125, UT-126, UT-166 |
| PUB-IT-100 | UT-26, UT-167 |
| PUB-IT-101 | UT-54 |
| PUB-IT-102 | UT-55 |
| PUB-IT-103 | UT-56 |
| PUB-IT-104 | UT-17, UT-159 |
| PUB-IT-105 | UT-18, UT-156 |
| PUB-IT-106 | UT-187 |
| PUB-IT-107 | UT-190 |
| PUB-IT-108 | UT-67 |

Registered additional exact unit cases referenced above:

| ID | Type / trigger | Expected outcome | Log assertion / AV |
| --- | --- | --- | --- |
| PUB-UT-178 | Failure: transition catalog pre-check `upstream_unavailable` | request refuses `upstream_unavailable` field catalog; no pending transition/no mutation | LOG(error, `publication.transition_refused`, `transitionPublication`, `upstream_unavailable`, field `catalog`, subject wiki); AV-06/AV-07 |
| PUB-UT-179 | Failure: transition catalog pre-check `quarantined` | request refuses `quarantined` field catalog; no pending transition/no mutation | LOG(warn, `publication.transition_refused`, `transitionPublication`, `quarantined`, field `catalog`, subject wiki); AV-07 |
| PUB-UT-180 | Pending/failed projection citation not citable | publish complete with projection failure returns ok record projection/factSheet pending; gateCitation/getPublicFactSheet `citable:false` state pending; no citation | Error log `publication.projection_deferred`, `transitionPublication`, `upstream_unavailable`, field `catalog`, subject wiki; AV-04/AV-07 |
| PUB-UT-181 | Malformed: correlationId oversize | `validation_error` field correlationId; no mutation | LOG(warn, `publication.state_refused`, `getPublicationState`, `validation_error`, field `correlationId`, subject wiki); AV-10 |
| PUB-UT-182 | Invalid: advertise rate limited | `rate_limited` field rateLimit; no Solomon/no mutation | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `rate_limited`, field `rateLimit`, subject wiki); AV-10 |
| PUB-UT-183 | Malformed: withdrawWiki extra key | `validation_error` field extra; no mutation | LOG(warn, `discovery.withdraw_refused`, `withdrawWiki`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-184 | Malformed: advertiseWiki extra key | `validation_error` field extra; no mutation | LOG(warn, `discovery.advertise_refused`, `advertiseWiki`, `validation_error`, field `extra`, subject wiki); AV-10 |
| PUB-UT-185 | Invalid: releaseRestorePublicGate invisible wiki | `wiki_not_found` field wikiId; no mutation | LOG(warn, `publication.gate_refused`, `releaseRestorePublicGate`, `wiki_not_found`, field `wikiId`, subject wiki); AV-07 |
| PUB-UT-186 | Malformed: pullNotificationBatches limit 101 | `validation_error` field limit; no mutation | LOG(warn, `publication.feed_refused`, `pullNotificationBatches`, `validation_error`, field `limit`, subject wiki); AV-10 |

Missing L2 cases: **none**; all `PUB-IT-01`–`PUB-IT-108` reviewed and covered.

<!-- END PUBLICATION L3 UNIT TESTS -->
