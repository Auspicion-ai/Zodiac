# L1 — Zodiac implementation plan (P1 design)

**Status:** P1 design corpus **frozen (G4 met 2026-12-23)**; all `D-01`–`D-30`
accepted and applied; `docs-generate` + `docs-lint` 0 errors.

## 1. Purpose and scope

Zodiac is the remote backup and publish host for Gnosis-backed applications
(Astrographer, Chronicler, and other Gnosis-backed wikis). It is a managed
service and a self-instantiable AGPL deployment. The managed tier sells
operations, not capability (canonical `D-01`).

P1 scope is fixed by the 2026-12-22 planning record:

- **backup** of Gnosis wikis through a portable, provenance-bearing artifact;
- **remote search** over published wikis with a leak-resistant visibility model;
- **cross-wiki interlinking** between published wikis, including live links and
  local-to-remote copy/pull;
- **publication and discovery** (one-way publication, deletion as the exit,
  Solomon peer discovery gated by publication);
- **service surface and deployment** for both managed and self-instantiated
  operation.

P3 (web crawl, data mining, pre-graph, vector embedding) remains deferred in
`docs/specs/zodiac.md`. P1 must not absorb P3 crawling or enrichment scope.

Non-goals for P1:

- graph interconnection through Solomon (Solomon is peer discovery only,
  canonical `D-14`);
- compiling documents to text inside Gnosis or Zodiac (the consumer compiles;
  Gnosis §14.12 refusal);
- hosted-only capability;
- shipping an identity provider;
- implementing Gnosis import (it is a required external next step, canonical
  `D-16`).

## 2. Binding constraints from the planning record

The accepted decisions are recorded in full in `strata/L1/decisions.md` and
indexed in `strata/canonical/decisions.json`. Binding principles that every L2
and L3 document must honour:

1. **Managed service + self-instantiated parity.** Every feature must work in a
   self-instantiated deployment; the managed tier sells operations, not
   capability (`D-01`).
2. **Per-wiki encryption levels.** `client_no_escrow`,
   `client_escrow_wrapped` (default), and `public` (unencrypted and indexed).
   No-escrow key loss is an explicit user hazard, not a bug (`D-02`).
3. **Publication is one-way.** References exist only between published wikis;
   public → private is unsupported; deletion is the only exit (`D-03`).
4. **No citation of private facts.** Private/encrypted wikis are never citable;
   published wikis expose open fact sheets (`D-04`).
5. **Gnosis export is the seam.** Per-wiki export pages carry a watermark,
   format version and per-item revision; unknown item kinds are ignored
   (`D-05`). The export route is proposed at gate 1 and not yet implemented;
   import is not yet proposed.
6. **Vectors leave only when published.** The compacted-embedding comparison is
   research-gated and absent (`D-06`, `D-20`).
7. **Licence boundary.** AGPL-3.0-only, separate unmodified Gnosis process,
   deterministic dependency-licence lint (`D-07`).
8. **Restore posture.** Restore quarantines affected wiki catalog rows until
   reconciled; a missing ACL row reads private (`D-08`).
9. **Derived copies.** Zodiac's catalog and backups are derived and
   rebuildable; Gnosis remains the single source of truth (`D-05`, Gnosis
   contract §3).
10. **Additive.** Remote unavailability defers backup and degrades query
    behaviour; it never breaks local core function (`D-15`).

## 3. P1 architecture (cross-cutting shape)

**Trust boundaries.** The Gnosis engine is an upstream process reached only
through its published HTTP wire contract; it is never linked as a library.
Clients are a shell, a local Gnosis instance, another published wiki, or a
Solomon peer. The publication flag and per-wiki ACL are Zodiac-owned authority
decisions; Gnosis records authorship but enforces no visibility policy.

**Tenancy and data durability.** A wiki is the tenancy unit; a tenant is served
by one database on a shared Postgres cluster with per-tenant data keys and
optional region (`D-11`, `D-12`). Deletion is provable by dropping the tenant
database after the retention/deletion sweep (ruled `D-17`: default 30-day
soft-delete window, then hard-delete and rotation).

**Backup.** Snapshots use restic-format repositories via embedded `rustic_core`
with content-defined chunking and client-side encryption by construction
(`D-09`). The artifact records wiki, watermark/revision, format version and
per-item revision so drift is detectable. A portable copy is not called a
restorable backup until Gnosis import exists; whole-store restore is the
interim path (`D-16`).

**Catalog and search.** Postgres + pgvector holds two tiers: private tables
under forced row-level security and `public_catalog` holding only listable
rows (`D-10`). Visibility rules are structural, not filters applied late. Private
wikis are not externally indexed (`D-23`), so no count floor is needed;
externally visible rows are only published `public`-level rows. Restored catalog
rows are quarantined until reconciled (`D-08`, `D-27`).

**Publication and discovery.** Publication is private → published only.
Searchability, discoverability, citability and vector egress all consult the
same publication flag. Solomon advertises a published wiki and must withdraw it
on deletion (`D-03`, `D-06`, `D-14`). Publication uses a two-step confirmation
plus cancellation delay (`D-18`); change events use a real-time database outbox
stream with batched notifications (`D-19`).

**Deletion sweep.** Publication drives deletion across catalog projections, discovery advertisement, interlinks and backup generations; the retention window is ruled by `D-17` (default 30 days, then hard-delete and rotation).

**Sync and interlinking.** Local instances pull changes via Gnosis
`GET /changes` with a cursor and retention floor; below the floor the answer is
`resync_required`, never a silent gap (`D-13`). No inbound push channel is
required. Live links between published wikis are pull-based and emit change
events; a copy has no liveness channel. Remote → local is unsupported.

**Identity.** Wiki = tenancy. Local accounts plus per-device tokens and OIDC as
a relying party; no shipped IdP. Capability links are backed by server-side
grant rows so revocation is provable; stateless JWTs are not the decision
(`D-11`).

## 4. Component roster and dependency waves

The roster is published in `strata/L1/module-map.md` and canonical
`strata/canonical/registry.json`. Waves are ordered by the acyclic dependency
graph:

| Wave | Components |
| --- | --- |
| 0 | `identity-tenancy` |
| 1 | `gnosis-sync` |
| 2 | `backup`, `catalog` |
| 4 | `publication` |
| 5 | `deployment-licence`, `interlink` |
| 6 | `service-api` |

Downstream component authors may read only their dependencies' declared
interfaces once published, never sibling internals.

## 5. Design-phase construction order and gates

1. **G0 — L1 and canonical foundation.** This corpus, canonical JSON, generator
   and lint, component roster and delegation map.
2. **G1 — Per-component L2/L3 authoring.** One independent subagent per
   component, one wave at a time. Each component produces its three L2
   documents and three L3 documents in its own directory.
3. **G2 — Cross-component integration.** Coordinator reconciles declared ports,
   dependency direction, shared schemas, canonical names and open decision
   markers; escalates unresolved choices as `D-xx`.
4. **G3 — Independent adversarial review.** Read-only reviewers per component
   and cross-document; findings triaged into non-decision fixes, decision
   blockers, accepted exceptions or stale docs. Fixes applied narrowly.
5. **G4 — Canonical freeze.** `docs-generate` clean, `docs-lint` exit 0 with 0
   errors, no unexplained Blocker/High, no stale pending marker. From here,
   reviews are delta-only.
6. **G5 — Implementation (later).** Only after freeze; red → green → verify with
   independent adversarial verification per unit.

## 6. Open decisions and external blockers

All decisions `D-01`–`D-30` are accepted (the 2026-12-23 rulings are recorded in
`strata/L1/decisions.md` and `strata/canonical/decisions.json`). Highlights:
`D-17` default 30-day retention window; `D-18` two-step publication plus 24h
cancellation delay; `D-19` real-time database outbox event stream with batched
notifications; `D-22` Gnosis pagination handles large documents with no
write-side cap; `D-23` private wikis are not externally indexed (no count
floor); `D-24` HTTP JSON API plus non-security MCP with security carve-out;
`D-25` client-encrypted wikis are backup-only, client-owned vector indexing and
not publishable until encryption is lifted; `D-26` cross-instance/cross-tenant
interlink transport/public gate; `D-27` system/operator restore authority with
atomic fail-closed quarantine; `D-28` per-wiki backup key hierarchy; `D-29`
publication-owned tombstone/sweep completion; `D-30` bounded publication event
log. No pending decision markers remain; component fixes apply these rulings.

External blockers from `docs/gnosis-required-contract.md` §6:

- Gnosis per-wiki export is proposed at gate 1 but not implemented;
- per-wiki settings record is proposed at gate 1 but not implemented;
- Gnosis import is not proposed, so per-wiki restore is not yet available;
- no write-side per-document body cap exists; ruled `D-22`: Gnosis pagination
  handles large documents and no per-page byte bound is promised (total staging
  bounds still apply).

## 7. Risks to track

- Restore is whole-store only until Gnosis import lands; the product claim must
  stay honest (`D-16`).
- Live links leak existence and liveness by construction; disclosure and
  narrow exception handling belong to the interlink and publication designs.
- Aggregate counts and event cadence are side channels even when row-level
  visibility is correct; real-time event delivery (D-19) is disclosed and private
  wikis are excluded from external indexing (D-23).
- Licence drift (a linked import or non-open dependency) fails the product
  boundary; the deterministic licence lint is the control (`D-07`).
- The canonical corpus must stay the single source; hand-copied tables drift.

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
