# Canonical decisions index (generated)

_Generated from `strata/canonical/decisions.json`; do not hand-edit. Full records live in `strata/L1/decisions.md`._

| ID | Status | Phase | Title | Affected |
| --- | --- | --- | --- | --- |
| D-01 | accepted | P1 | Managed service is the product; self-instantiated deployment exposes every feature | deployment-licence, service-api, identity-tenancy |
| D-02 | accepted | P1 | Three per-wiki encryption levels; escrow-wrapped default; public unencrypted and indexed | identity-tenancy, backup, catalog, publication |
| D-03 | accepted | P1 | Publication is one-way; references only between published wikis; deletion is the only exit | publication, interlink, catalog, service-api |
| D-04 | accepted | P1 | No citation of private facts; published wikis have open fact sheets | publication, catalog, interlink |
| D-05 | accepted | P1 | Gnosis per-wiki export seam is required; artifacts carry provenance; unknown kinds ignored | gnosis-sync, backup, catalog |
| D-06 | accepted | P1 | Vectors leave an instance only for published wikis; embedding comparison stays speculative | catalog, publication, deployment-licence |
| D-07 | accepted | P1 | AGPL-3.0-only; separate unmodified Gnosis process; deterministic licence lint | deployment-licence, gnosis-sync |
| D-08 | accepted | P1 | Restore quarantines catalog rows; missing ACL reads private | backup, catalog, identity-tenancy |
| D-09 | accepted | P1 | Backup substrate is embedded rustic_core with restic-format repositories; Garage/SeaweedFS reference S3 | backup, deployment-licence |
| D-10 | accepted | P1 | Catalog is Postgres + pgvector with forced-RLS private tier and public_catalog tier | catalog, publication, deployment-licence |
| D-11 | accepted | P1 | Wiki is tenancy; stateful capability-grant links; local accounts, device tokens, OIDC relying party | identity-tenancy, interlink, service-api |
| D-12 | accepted | P1 | One database per tenant on a shared cluster; per-tenant data keys; optional region | identity-tenancy, deployment-licence, catalog |
| D-13 | accepted | P1 | Pull-based /changes cursor sync with resync_required; no inbound push channel | gnosis-sync, publication, interlink |
| D-14 | accepted | P1 | Solomon is a peer-discovery plane that must consult the publication flag | publication, deployment-licence |
| D-15 | accepted | P1 | Additive posture: remote unavailable defers backup, never errors | backup, gnosis-sync, service-api |
| D-16 | accepted | P1 | A portable copy is not a backup until import exists; Gnosis import is the required next step | backup, gnosis-sync, deployment-licence |
| D-17 | accepted | P1 | Retention window after deletion (soft-delete N days, then hard-delete and rotate) | publication, catalog, backup, deployment-licence |
| D-18 | accepted | P1 | Brake on publication (confirmation delay or two-step confirm) | publication, service-api |
| D-19 | accepted | P1 | Real-time change events via a database outbox stream; batch notifications | publication, interlink, service-api |
| D-20 | accepted | research | Whether compacted-embedding comparison is isolating enough; opt-in and rate-limited if it lands | catalog, deployment-licence |
| D-21 | accepted | P1 | Revisit per-tenant database versus per-tenant instance when region and blast radius both required | deployment-licence |
| D-22 | accepted | external | Gnosis pagination handles large documents; no write-side per-document body cap | gnosis-sync, backup, catalog |
| D-23 | accepted | P1 | Private wikis are not externally indexed; no count floor | catalog, publication, service-api |
| D-24 | accepted | P1 | P1 external HTTP/MCP surface enumeration and D4 carve-out application | service-api, identity-tenancy |
| D-25 | accepted | P1 | Client-encrypted wikis are backup-only; client owns vector indexing; publish only after encryption is lifted | publication, catalog, interlink, backup, service-api, identity-tenancy |
| D-26 | accepted | P1 | Cross-instance interlink transport, cross-tenant capability binding, authority-free public reference/vector-egress gate and cross-tenant tombstone seam | interlink, publication, service-api, identity-tenancy, catalog |
| D-27 | accepted | P1 | Whole-store restore authority and atomic fail-closed quarantine posture | backup, catalog, publication, identity-tenancy, service-api |
| D-28 | accepted | P1 | Backup repository encryption key hierarchy and key/escrow material seam | backup, identity-tenancy, deployment-licence, service-api |
| D-29 | accepted | P1 | Cross-tenant reference tombstone and deletion-sweep completion semantics | publication, interlink, service-api, identity-tenancy |
| D-30 | accepted | P1 | Publication event-log retention and size bound | publication, interlink, service-api, gnosis-sync |
