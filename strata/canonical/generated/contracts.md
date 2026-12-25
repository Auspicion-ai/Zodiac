# Canonical contracts (generated)

_Generated from `strata/canonical/contracts.json`; do not hand-edit._

- Product: **Zodiac** — licence AGPL-3.0-only
- Managed service: true; self-instantiated parity: true
- Gnosis seam: separate unmodified process; never a linked library
- Encryption levels: `client_no_escrow`, `client_escrow_wrapped`, `public`
- Publication states: `private`, `published`; one-way: true; exit: deletion
- Visibility tiers: `private_tables_rls`, `public_catalog`
- Tenancy: wiki; isolation: one database per tenant on shared cluster
- Backup substrate: rustic_core (restic format)
- Catalog: Postgres + pgvector
- Sync: GET /wikis/:id/export; feed: GET /changes?since=<cursor> SSE
- Discovery: Solomon peer discovery — peer discovery only; not backup and not graph interlinking

## Provider ports

- `IdentityPort` — owner `identity-tenancy` — authenticate principals, resolve tenant/wiki authority, authorize actions, issue/verify/revoke capability grants
- `KeyCustodyPort` — owner `identity-tenancy` — per-wiki data key lifecycle, escrow wrapping and second-factor recovery boundary
- `GnosisExportPort` — owner `gnosis-sync` — consume per-wiki export pages and the /changes cursor feed without assuming point-in-time reads
- `BackupRepositoryPort` — owner `backup` — write, verify, prune and restore restic-format snapshots with provenance
- `CatalogPort` — owner `catalog` — index derived items into private/public tiers, query public externally indexable rows and authorized private tenant rows, rebuild and quarantine; private wikis are not externally indexed
- `PublicationPort` — owner `publication` — read publication state, enforce one-way publication, emit per-published-wiki change events, perform deletion sweep
- `DiscoveryPort` — owner `publication` — advertise/withdraw Solomon peer entries gated by the publication flag
- `InterlinkPort` — owner `interlink` — create/resolve live links and copies between published wikis and deliver update triggers
- `ServiceSurfacePort` — owner `service-api` — external HTTP JSON API and any approved MCP surface with canonical auth, refusal and log envelopes
- `CrossInstanceTransportPort` — owner `interlink` — declared cross-instance transport/authority-fetch seam for published-wiki catalog and change access
