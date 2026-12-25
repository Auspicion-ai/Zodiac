# L1 — Module map and component roster

## 1. Subdivision map

| Component | Boundary (owns) | Depends on | Provides | Consumes | Prefix | Wave |
| --- | --- | --- | --- | --- | --- | --- |
| `identity-tenancy` | Tenancy, local accounts, device tokens, OIDC relying party, capability grants with server-side rows, per-wiki key custody/escrow boundary, tenant provisioning contract | — | `IdentityPort`, `KeyCustodyPort` | — | IDT | 0 |
| `gnosis-sync` | Export-page ingestion with watermark discipline, `/changes` cursor sync and `resync_required`, settings record consumption, unknown-kind tolerance, provenance-bearing snapshot artifacts/streams | `identity-tenancy` | `GnosisExportPort` | `IdentityPort` | SYN | 1 |
| `backup` | `rustic_core` restic-format repository, client-side encryption, CDC chunking, provenance-bearing snapshots, retention/deletion including backup generations, restore quarantine, import boundary | `identity-tenancy`, `gnosis-sync` | `BackupRepositoryPort` | `IdentityPort`, `KeyCustodyPort`, `GnosisExportPort` | BKP | 2 |
| `catalog` | Postgres + pgvector catalog, forced-RLS private tier, `public_catalog` tier, external exclusion of private wikis (no count floor), rebuild, watermark tracking, restore quarantine | `identity-tenancy`, `gnosis-sync` | `CatalogPort` | `IdentityPort`, `KeyCustodyPort`, `GnosisExportPort` | CAT | 2 |
| `deployment-licence` | Self-instantiable deployment parity, per-tenant database provisioning and region, key/escrow operations, AGPL source offer, deterministic licence census/lint, observability/log redaction baseline; type-only import of `PublicationDeletionGate` | `identity-tenancy`, `backup`, `catalog`, `publication` | — | `IdentityPort`, `KeyCustodyPort` (+ type-only `PublicationDeletionGate`) | DEP | 5 |
| `publication` | One-way publication state, searchability/discoverability/citability gate, per-published-wiki change feed, deletion sweep, Solomon discovery advertisement/withdrawal gated by publication | `identity-tenancy`, `catalog`, `gnosis-sync`, `backup` | `PublicationPort`, `DiscoveryPort` | `IdentityPort`, `KeyCustodyPort`, `CatalogPort`, `GnosisExportPort`, `BackupRepositoryPort` | PUB | 4 |
| `interlink` | References only between published wikis, live links with change-event triggers, local-to-remote copy and live pull, remote-to-local refusal, capability-link grants, existence/liveness leak disclosures | `identity-tenancy`, `publication`, `catalog` | `InterlinkPort`, `CrossInstanceTransportPort` | `IdentityPort`, `PublicationPort`, `CatalogPort` | ILK | 5 |
| `service-api` | External HTTP JSON API and any ruled MCP surface, auth/refusal/log envelope, D4 parity and security carve-out, composition root | all seven above | `ServiceSurfacePort` | `IdentityPort`, `KeyCustodyPort`, `GnosisExportPort`, `BackupRepositoryPort`, `CatalogPort`, `PublicationPort`, `DiscoveryPort`, `InterlinkPort` | API | 6 |

Owned paths are `strata/L2/<component>/` and its `L3/` during design. No
component may write outside its own directory; canonical/L1/tool edits belong to
the coordinator.

## 2. Dependency graph (acyclic)

```text
identity-tenancy
  ├── gnosis-sync
  │     ├── backup ─────────────┐
  │     └── catalog ──┬─────────┤
  │                    ├── publication
  │                    │     └── interlink
  │                    └────────┐
  └── deployment-licence ◄──────┘ (also consumes backup/catalog contracts)
all eight ──► service-api
```

Port-level edges are declared in canonical `strata/canonical/contracts.json`
(`providerPorts`). A component integrates with another only through the
declared port surface of that component's `interface.md`; importing or reading
sibling internals is a defect. A hidden back-edge or cycle is a defect and must
be resolved by L1 through a port/event seam or a changed dependency ruling.

## 3. Integration rules

- **Wiki is tenancy.** Tenant context and wiki identity are established only
  through `IdentityPort`; sibling components receive resolved authority, not
  raw session or request data.
- **Publication is the single gate.** Catalog listability, discovery
  advertisement, interlinking, citation and vector egress all consume
  `PublicationPort` (or the same publication flag); no component may maintain a
  second publication truth.
- **Derived copies only.** Backup and catalog consume export artifacts and
  never write to or claim authority over Gnosis state.
- **No side channels by omission.** Missing ACL reads private; visibility is
  structural in the two catalog tiers; private wikis are not externally indexed
  and contribute nothing to external counts (`D-23`; no count floor).
- **Pull-only sync.** No component may require inbound reachability to a local
  instance; `/changes` cursor and export pages are the only sync inputs.
- **Security configuration has no MCP form.** Any MCP surface consumes the D4
  carve-out in `service-api`; security configuration is GUI/shell-side.

## 4. Delegation map

Per-component authoring is delegated one component per independent subagent.
The live delegation record (task/session, artifacts, wave, reviewer) is kept in
`strata/L1/reviews/delegation-log.md`.

| Component | Authoring owner | Output artifacts | Wave | Adversarial reviewer |
| --- | --- | --- | --- | --- |
| `identity-tenancy` | per-component subagent (IDT) | `strata/L2/identity-tenancy/**` + `L3/**` | 0 | independent read-only reviewer |
| `gnosis-sync` | per-component subagent (SYN) | `strata/L2/gnosis-sync/**` + `L3/**` | 1 | independent read-only reviewer |
| `backup` | per-component subagent (BKP) | `strata/L2/backup/**` + `L3/**` | 2 | independent read-only reviewer |
| `catalog` | per-component subagent (CAT) | `strata/L2/catalog/**` + `L3/**` | 2 | independent read-only reviewer |
| `deployment-licence` | per-component subagent (DEP) | `strata/L2/deployment-licence/**` + `L3/**` | 5 | independent read-only reviewer |
| `publication` | per-component subagent (PUB) | `strata/L2/publication/**` + `L3/**` | 4 | independent read-only reviewer |
| `interlink` | per-component subagent (ILK) | `strata/L2/interlink/**` + `L3/**` | 5 | independent read-only reviewer |
| `service-api` | per-component subagent (API) | `strata/L2/service-api/**` + `L3/**` | 6 | independent read-only reviewer |

## 5. ID prefixes

Case identifiers are `<PREFIX>-IT-nn` (L2 integration cases) and
`<PREFIX>-UT-nn` (L3 unit cases), where `<PREFIX>` is the component prefix in
the table above. Cross-component flows use `E2E-nn`; attack batteries use
`ATK-E2E-nn`; global vectors use `AV-nn`. No component may invent another
component's or a global ID.

<!-- BEGIN GENERATED canonical-reference -->
_Generated by `strata/tools/docs-generate.mjs` from `strata/canonical/*.json`. Do not hand-edit._

- **Product:** Zodiac — AGPL-3.0-only; managed service with self-instantiated parity.
- **Phases:** P1 (in-design) — Backup + remote search + cross-wiki interlinking for Gnosis-backed wikis; P3 (deferred).
- **Phases / components (8):** `identity-tenancy` (IDT, wave 0); `gnosis-sync` (SYN, wave 1); `backup` (BKP, wave 2); `catalog` (CAT, wave 2); `publication` (PUB, wave 4); `interlink` (ILK, wave 5); `deployment-licence` (DEP, wave 5); `service-api` (API, wave 6).
- **Pending decisions:** none.
- **Canonical censuses:** 30 refusals; 28 limits (pending keys: none).
- **Global attack vectors:** AV-01–AV-18 (18); **batteries:** ATK-E2E-01–ATK-E2E-10 (10).
- **Retired tokens:** 2 (names are not reproduced here; enforced by `docs-lint.mjs`).
<!-- END GENERATED canonical-reference -->
