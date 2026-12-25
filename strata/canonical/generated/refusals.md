# Canonical refusals (generated)

_Generated from `strata/canonical/refusals.json`; do not hand-edit._

| Name | Phase | HTTP | Summary | Owners |
| --- | --- | --- | --- | --- |
| `validation_error` | P1 | 400 | Malformed, missing, extra, wrong-type or out-of-bounds input; no state mutation. | identity-tenancy, gnosis-sync, backup, catalog, publication, interlink, service-api, deployment-licence |
| `unauthenticated` | P1 | 401 | Missing, expired or invalid principal credential or device token. | identity-tenancy, service-api |
| `forbidden` | P1 | 403 | Authenticated principal lacks the required authority, role or scope for the action on a visible resource. | identity-tenancy, backup, catalog, publication, interlink, service-api, deployment-licence |
| `licence_boundary_violation` | P1 | 409 | Deployment licence/process-seam check failed: non-open dependency, missing source offer/notice, or linked engine import instead of separate process. | deployment-licence, service-api |
| `wiki_not_found` | P1 | 404 | Wiki does not exist or is not visible to the caller; used instead of disclosing existence of another tenant's or private wiki. | identity-tenancy, gnosis-sync, backup, catalog, publication, interlink, service-api |
| `route_not_found` | P1 | 404 | External API route/operation is not registered; no state mutation. | service-api |
| `method_not_allowed` | P1 | 405 | HTTP method is not allowed for the registered route; no state mutation. | service-api |
| `snapshot_not_found` | P1 | 404 | Snapshot or restore id is unknown or not resolvable under the caller authority; nonexistent and foreign ids must be indistinguishable. | backup, service-api |
| `snapshot_integrity_failed` | P1 | 409 | Backup repository chunk, snapshot integrity, provenance or format-version check failed; restore is refused without activating data. | backup, service-api |
| `snapshot_conflict` | P1 | 409 | Concurrent repository write/restore/prune base mismatch or fencing conflict; no snapshot or state committed. | backup, service-api |
| `not_published` | P1 | 403 | Operation requires a published wiki; private wikis cannot be referenced, indexed publicly, discovered or cited. | publication, catalog, interlink, service-api |
| `encryption_lift_required` | P1 | 409 | Operation requires client encryption to be lifted; client-encrypted wikis are backup-only, not indexed, referenced, cited or published until encryption is lifted. | identity-tenancy, catalog, publication, interlink, service-api |
| `publication_irreversible` | P1 | 409 | Attempt to move a published wiki back to private; publication is one-way and deletion is the only exit. | publication, service-api |
| `capability_invalid` | P1 | 401 | Unknown, malformed, expired or tampered capability link token. | identity-tenancy, interlink, service-api |
| `capability_revoked` | P1 | 403 | Capability link token is valid but its server-side grant row is revoked or expired. | identity-tenancy, interlink, service-api |
| `key_unavailable` | P1 | 403 | Required per-wiki data key cannot be unwrapped or no escrow exists; e.g. client_no_escrow after passphrase loss. | identity-tenancy, backup, catalog, service-api |
| `escrow_factor_required` | P1 | 403 | Escrow-wrapped key recovery requires the owner's second factor, which is missing or invalid. | identity-tenancy, service-api |
| `quarantined` | P1 | 409 | Affected wiki catalog rows are quarantined after a restore until reconciliation completes. | backup, catalog, service-api |
| `resync_required` | P1 | 409 | Change-feed cursor is below the retention floor; caller must resync from a full export, never append across a gap. | gnosis-sync, catalog, interlink, service-api, publication |
| `cursor_invalid` | P1 | 400 | Opaque pagination cursor is malformed or does not belong to the requested resource; never silently restart a backup. | gnosis-sync, catalog, backup, service-api, publication, interlink |
| `upstream_unavailable` | P1 | 503 | A required upstream (Gnosis export/changes/import, backup repository or catalog) is unavailable; backup defers, never errors. | gnosis-sync, backup, catalog, publication, interlink, service-api |
| `rate_limited` | P1 | 429 | Caller exceeded a configured rate limit; no state mutation. | service-api, identity-tenancy, publication, gnosis-sync, backup, catalog, interlink, deployment-licence |
| `payload_too_large` | P1 | 413 | Request or record body exceeds the canonical byte bound; refused before mutation. | service-api, gnosis-sync, publication, catalog, backup, identity-tenancy, interlink, deployment-licence |
| `settings_ownership_conflict` | P1 | 409 | A different schemaId is written under a live per-wiki settings key; ownership transfers only by retire then declare, never overwrite. | gnosis-sync, service-api |
| `mcp_not_available` | P1 | 403 | Requested security-configuration or carve-out feature has no MCP form; D4 carve-out, not a defect. | service-api, identity-tenancy |
| `internal_error` | P1 | 500 | Unexpected internal failure; redacted client response, structured host log with correlation id, no uncaught throw. | identity-tenancy, gnosis-sync, backup, catalog, publication, interlink, service-api, deployment-licence |
| `TraceUnavailable` | P3 | 500 | P3 deferred: graph/hybrid query result produced without a retrieval trace. | service-api |
| `HopLimitExceeded` | P3 | 400 | P3 deferred: transitive traversal exceeded maxHops. | service-api |
| `CycleDetected` | P3 | 400 | P3 deferred: transitive traversal encountered a cycle. | service-api |
| `EnrichmentBudgetExceeded` | P3 | 409 | P3 deferred: ingestion-time enrichment exceeded its D2 cost budget. | service-api |
