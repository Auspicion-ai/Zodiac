# L1 — Oracle strategy and exception register

## 1. Oracle/baseline strategy

Where a deterministic comparison is possible, the design and later
implementation must compare against an independent oracle rather than only
self-consistency.

| Surface | Oracle | Match rule |
| --- | --- | --- |
| Backup repository format | Stock `restic` CLI inspecting/restoring a repository written by `rustic_core` | Repository is restorable by stock restic; snapshot provenance fields match exported wiki/watermark/format version; unknown item kinds ignored. |
| Gnosis export consumption | Scripted fixture of `GET /wikis/:id/export` pages per `docs/gnosis-required-contract.md` §2.1 | Page snapshot watermark agreement; drift causes discard/restart at ordinal 0; malformed cursor is `validation_error`; unknown kinds tolerated; no `/changes` row from reads. |
| Change feed | Scripted `/changes?since=` fixture with retention floor | Monotonic cursor; below floor yields `resync_required`; never a silent gap. |
| Catalog visibility | Postgres + pgvector with forced RLS and separate `public_catalog` baseline | Private-tier rows never appear in external/public queries; missing ACL reads private; public catalog contains only externally indexable published `public`-level rows; private wikis are never externally indexed and no count floor is required (`D-23`). |
| Publication gate | Independent probe across every discovery/search/citation/interlink/vector-egress path | A private wiki appears on none; a published wiki appears only where allowed; deletion withdraws everywhere. |
| Licence boundary | Deterministic dependency/licence census + process-launch check | 0 non-open dependencies; Gnosis is a separate process, never a linked import. |
| Refusal/log contract | Canonical refusal names and log schema from `strata/canonical/` | Every malformed input produces the canonical refusal, structured redacted log with correlation id, and no mutation/uncaught throw. |

## 2. Accepted exceptions and user hazards

Each exception has a narrow surface, an owner, a reason, and a recheck trigger.
No broad wildcard may mask a whole surface.

### EX-01 — No-escrow key loss is irrecoverable
- **Surface:** wikis explicitly created at encryption level
  `client_no_escrow` (`D-02`).
- **Accepted hazard:** losing the passphrase makes the wiki unrecoverable by
  Zodiac or the operator; shown as a warning, not a defect.
- **Owner:** `identity-tenancy` (warning/enforcement of level); `service-api`
  (surface disclosure).
- **Recheck trigger:** any proposal to add escrow, key recovery, or key sharing
  for this level.
- **Narrow match rule:** only tests asserting warning/refusal state for that
  level may cite this exception.

### EX-02 — Remote unavailability degrades rather than errors for additive paths
- **Surface:** backup scheduling and shell-mediated query paths (`D-15`).
- **Accepted hazard:** a backup may be deferred while remote is unavailable;
  local core function is unaffected. The deferral is recorded, not thrown as a
  user error.
- **Owner:** `backup`, `gnosis-sync`, `service-api`.
- **Recheck trigger:** any change to availability expectations or backup
  guarantee wording.
- **Narrow match rule:** applies only to the additive path; direct client calls
  to an unavailable service still return `upstream_unavailable`.

### EX-03 — Publication deletion is irreversible and publication has no undo
- **Surface:** published wiki with no supported published → private transition
  (`D-03`).
- **Accepted hazard:** a published wiki cannot be hidden by unpublishing;
  deletion (after retention sweep) is the only exit. Publication uses the ruled
  two-step confirmation plus cancellation delay (`D-18`).
- **Owner:** `publication`, `service-api`.
- **Recheck trigger:** any request for a hide/unpublish path.
- **Narrow match rule:** only tests for `publication_irreversible` and deletion
  sweep.

### EX-04 — Live links and published-wiki change feeds leak existence and liveness
- **Surface:** live links between published wikis and the published-wiki change
  feed consumed by a peer (`D-11`, `D-03`).
- **Accepted hazard:** a live link or observed published-wiki feed leaks that a
  published wiki exists and updates; a copy has no liveness channel. Discovery
  and interlink must disclose this. Events are a real-time database outbox
  stream and notifications are batched (`D-19`); the real-time feed timing is an
  accepted, disclosed hazard.
- **Owner:** `interlink`, `publication`.
- **Recheck trigger:** any change to reference model or event-delivery model.
- **Narrow match rule:** only live-link consumption and published-wiki change
  feed observation between published peers; never private wikis or unrelated
  publication surfaces.

### EX-05 — Embedding comparison remains speculative, not available
- **Surface:** compacted-embedding comparison (`D-06`, `D-20`).
- **Accepted hazard:** none active because the feature is not designed or
  shipped; no comparison oracle may be added before research ruling.
- **Owner:** `catalog`, `deployment-licence`.
- **Recheck trigger:** any proposal to add a comparison feature (research gate).
- **Narrow match rule:** feature must remain absent; tests assert absence, not
  behaviour.

### EX-06 — Whole-store restore is the only restore until Gnosis import lands
- **Surface:** restore path (`D-16`, Gnosis contract §6).
- **Accepted hazard:** per-wiki restore/import is not available; a portable
  copy is not advertised as a restorable per-wiki backup. Restored catalog rows
  are quarantined (`D-08`).
- **Owner:** `backup`, `gnosis-sync`.
- **Recheck trigger:** Gnosis import proposal lands or import route is
  implemented.
- **Narrow match rule:** restore flows may assert whole-store restore and
  quarantine only; no per-wiki import behavior may be assumed.

### EX-07 — P3 crawl/mine features are out of P1
- **Surface:** `docs/specs/zodiac.md` P3 scope (crawl tools, RAG enrichment,
  traversal/reply contract).
- **Accepted hazard:** not present in P1; P1 tests must not assume crawler or
  vector-embedding endpoints. P3 refusals remain phase-tagged in canonical
  refusals.
- **Owner:** L1 coordinator; `service-api` for surface absence.
- **Recheck trigger:** P3 phase activation.
- **Narrow match rule:** P3 deferred items only; not a license to omit P1
  backup/catalog/publication behavior.

## 3. Open items that are not exceptions

All decisions `D-17`–`D-30` were ruled accepted on 2026-12-23 (see
`strata/L1/decisions.md`). They are design rules, not exceptions; accepted
exceptions remain the narrow `EX-01`–`EX-07` entries above. Any new open choice
must be recorded as a pending `D-xx` and marked in affected designs.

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
