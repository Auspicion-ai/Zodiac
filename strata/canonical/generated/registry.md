# Canonical registry (generated)

_Generated from `strata/canonical/registry.json`; do not hand-edit._

## Components

| Component | Prefix | Wave | Depends on | Provides | Consumes | Summary |
| --- | --- | --- | --- | --- | --- | --- |
| identity-tenancy | IDT | 0 | — | IdentityPort, KeyCustodyPort | — | Wiki-as-tenancy, local accounts and per-device tokens, OIDC relying party, capability grants backed by server-side rows, per-wiki data keys and escrow boundary, tenant provisioning contract. |
| gnosis-sync | SYN | 1 | identity-tenancy | GnosisExportPort | IdentityPort | Consume per-wiki export pages with watermark discipline, the /changes cursor feed with resync_required, and settings records; tolerate unknown item kinds; produce provenance-bearing snapshot artifacts/streams. |
| backup | BKP | 2 | identity-tenancy, gnosis-sync | BackupRepositoryPort | IdentityPort, KeyCustodyPort, GnosisExportPort | rustic_core restic-format repository, client-side encryption, content-defined chunking, provenance-bearing snapshots, retention/deletion including backup generations, restore/quarantine and the import dependency boundary. |
| catalog | CAT | 2 | identity-tenancy, gnosis-sync | CatalogPort | IdentityPort, KeyCustodyPort, GnosisExportPort | Postgres + pgvector catalog with forced-RLS private tier and public_catalog tier, external exclusion of private wikis and client-encrypted backup-only wikis, derived-index rebuild, watermark tracking and restore quarantine. Private wikis are not externally indexed; client-encrypted wikis are not indexed. |
| publication | PUB | 4 | identity-tenancy, catalog, gnosis-sync, backup | PublicationPort, DiscoveryPort | IdentityPort, KeyCustodyPort, CatalogPort, GnosisExportPort, BackupRepositoryPort | One-way publication state machine, searchability/discoverability/citability gate, per-published-wiki change-event feed, deletion sweep, Solomon discovery advertisement gated by publication. Real-time DB outbox event stream; batched notifications. |
| interlink | ILK | 5 | identity-tenancy, publication, catalog | InterlinkPort, CrossInstanceTransportPort | IdentityPort, PublicationPort, CatalogPort | References only between published wikis; live links with change-event triggers, local-to-remote copy and live-pull; remote-to-local unsupported; capability link grants; existence/liveness leak disclosures. |
| deployment-licence | DEP | 5 | identity-tenancy, backup, catalog, publication | — | IdentityPort, KeyCustodyPort | Self-instantiable deployment parity, per-tenant database provisioning and region posture, key/escrow operations, AGPL source offer and deterministic dependency-licence census/lint, observability/log redaction baseline. |
| service-api | API | 6 | identity-tenancy, gnosis-sync, backup, catalog, publication, interlink, deployment-licence | ServiceSurfacePort | IdentityPort, KeyCustodyPort, GnosisExportPort, BackupRepositoryPort, CatalogPort, PublicationPort, DiscoveryPort, InterlinkPort | External HTTP JSON API and any ruled MCP surface; authentication/refusal/log envelope; D4 parity and security-configuration carve-out; composition root for the service. |

## Global attack vectors

| ID | Title | Owners |
| --- | --- | --- |
| AV-01 | Secret, key or token exfiltration through logs, errors or storage | identity-tenancy, deployment-licence, service-api |
| AV-02 | Cross-tenant data access or tenant-database confusion | identity-tenancy, backup, catalog, service-api |
| AV-03 | Private-wiki existence or content oracle | publication, catalog, interlink, service-api |
| AV-04 | Aggregate count or search side-channel over private and public tiers | catalog, publication, service-api |
| AV-05 | Capability-link replay, forgery or revocation bypass | identity-tenancy, interlink, service-api |
| AV-06 | Unauthorized, accidental or repeated publication | publication, service-api |
| AV-07 | Public-to-private bypass or residual searchability after deletion | publication, catalog, backup, service-api, identity-tenancy |
| AV-08 | Solomon discovery bypass of the publication flag | publication, deployment-licence |
| AV-09 | Live-link existence and liveness leak | interlink, publication |
| AV-10 | Malformed, oversized or recursive input causes crash, mutation or resource exhaustion | service-api, gnosis-sync, catalog, backup, identity-tenancy |
| AV-11 | Watermark drift, page splice or malformed cursor corrupts backup or catalog | gnosis-sync, backup, catalog |
| AV-12 | Restore quarantine bypass or missing ACL defaulting public | backup, catalog, identity-tenancy |
| AV-13 | Backup repository tampering, provenance spoof or restore of wrong snapshot | backup, deployment-licence |
| AV-14 | Licence-boundary or process-seam violation (linked engine, non-open dependency) | deployment-licence |
| AV-15 | Gnosis wire-contract misuse or engine-process compromise | gnosis-sync, backup |
| AV-16 | Device-token theft, replay or account/device-enrollment abuse | identity-tenancy, service-api |
| AV-17 | MCP security-carve-out bypass or D4 parity violation | service-api, identity-tenancy |
| AV-18 | Event-feed cadence or liveness timing side-channel | publication, interlink, service-api |

## E2E attack batteries

| ID | Title | Vectors |
| --- | --- | --- |
| ATK-E2E-01 | Tenant isolation and authentication matrix | AV-01, AV-02, AV-16 |
| ATK-E2E-02 | Visibility, catalog tier and count-floor leak probe | AV-03, AV-04 |
| ATK-E2E-03 | Publication irreversibility and deletion sweep | AV-06, AV-07 |
| ATK-E2E-04 | Discovery gating and withdrawal through Solomon | AV-08 |
| ATK-E2E-05 | Capability revocation and live-link leak assessment | AV-05, AV-09 |
| ATK-E2E-06 | Backup integrity, provenance and restore quarantine | AV-11, AV-12, AV-13 |
| ATK-E2E-07 | Malformed and oversized input refusal, logging and no-mutation | AV-10 |
| ATK-E2E-08 | Secret redaction, licence boundary and process-seam audit | AV-01, AV-14, AV-15 |
| ATK-E2E-09 | MCP parity and security carve-out | AV-17 |
| ATK-E2E-10 | Event cadence and liveness timing observation | AV-18 |

## Fault points

- `fault.identity.token_verify`
- `fault.identity.grant_lookup`
- `fault.identity.key_unwrap`
- `fault.gnosis.export`
- `fault.gnosis.changes`
- `fault.gnosis.import`
- `fault.backup.repository_write`
- `fault.backup.repository_read`
- `fault.backup.restore`
- `fault.catalog.write`
- `fault.catalog.query`
- `fault.catalog.rebuild`
- `fault.publication.event_emit`
- `fault.publication.delete_sweep`
- `fault.discovery.advertise`
- `fault.interlink.delivery`
- `fault.deployment.licence_lint`
- `fault.interlink.transport`

## Retired tokens (count)

- 2 retired tokens are enforced by `docs-lint.mjs`; names are intentionally not reproduced in this generated view.
