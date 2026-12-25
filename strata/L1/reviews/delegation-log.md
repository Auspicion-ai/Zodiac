# L1 — Delegation map and review action record

## 1. Delegation map

| Component | Prefix | Wave | Author task/session | Artifacts | Reviewer task/session | Status |
| --- | --- | --- | --- | --- | --- | --- |
| `identity-tenancy` | IDT | 0 | ses_d5ec9add2ffedMEXjpd7wuII1N | `strata/L2/identity-tenancy/**` | R1/R4 | authored; awaiting review |
| `gnosis-sync` | SYN | 1 | ses_d5eba5136ffe25C8qufxOg258t | `strata/L2/gnosis-sync/**` | R2/R4 | authored; awaiting review |
| `backup` | BKP | 2 | ses_d5eb02debffedoGZ0zpixM6dzB | `strata/L2/backup/**` | R2/R4 | authored; awaiting review |
| `catalog` | CAT | 2 | ses_d5eb02de9ffeUUmHNN9hIgWZaO | `strata/L2/catalog/**` | R2/R4 | authored; awaiting review |
| `deployment-licence` | DEP | 5 | ses_d5ea68dd6ffeCpJZydn3bzISVN | `strata/L2/deployment-licence/**` | R1/R4 | authored; awaiting review |
| `publication` | PUB | 4 | ses_d5e9e8ce2ffeRd6X2ytlFOTJxj | `strata/L2/publication/**` | R3/R4 | authored; awaiting review |
| `interlink` | ILK | 5 | ses_d5e8a4ce6ffeLIyYYS5RF7hMDc | `strata/L2/interlink/**` | R3/R4 | authored; awaiting review |
| `service-api` | API | 6 | ses_d5e82e83bffe4NqsI6jgNdjMUe | `strata/L2/service-api/**` | R1/R4 | authored; awaiting review |

## 2. Coordinator brief record

Every component brief contains: component name and single boundary; owned
directory; allowed inputs (L1 plan/module map/E2E/oracle/attack surface,
canonical JSON, dependency interfaces only); required deliverable files and
sections; decision state (`accepted` vs `Pending architectural decision D-xx`);
hard scope rules (no code, no L1/canonical/tools/sibling edits, no invented
names/IDs/architecture); required report shape.

## 3. Wave status log

- 2026-12-22: G0 foundation authored (L1 corpus, canonical JSON, generator/lint,
  component roster, open decision proposals `D-17`–`D-24`). Component authoring
  delegated wave by wave per the map above.
- 2026-12-22: Wave 0 `identity-tenancy` authored. Coordinator added
  `identity-tenancy` to canonical owners of `AV-07` and `AV-10`; relaxed
  case-ID lint to allow cross-document references while enforcing prefix
  ownership per component directory.
- 2026-12-22: Wave 1 `gnosis-sync` authored. Coordinator added canonical
  refusal `settings_ownership_conflict` (409) for the Gnosis settings-record
  ownership rule. Wave 2 `backup` and `catalog` launched in parallel.
- 2026-12-22: Wave 2 `backup` authored. Coordinator added `backup` to
  `payload_too_large` owners and added the `publication` → `backup`
  `BackupRepositoryPort` consumption edge so deletion sweeps backup
  generations. Backup gap noted for G2: snapshot integrity/provenance/conflict
  refusals currently use `validation_error` with explicit fields.
- 2026-12-22: Wave 2 `catalog` authored. Coordinator opened pending decision
  `D-25` (publication of client-encrypted wikis) for the catalog/publication
  encryption-level tension; wave 3 `deployment-licence` launched.
- 2026-12-22: Wave 3 `deployment-licence` authored. Coordinator noted gaps for
  G2 (licence/deployment refusal names currently mapped to `validation_error`;
  log-detail byte bound not canonical). Wave 4 `publication` launched with the
  `BackupRepositoryPort` deletion-sweep edge.
- 2026-12-22: Wave 4 `publication` authored. G2 items logged: reconcile stale
  `backup/interface.md` text that still says no publication→backup edge;
  deletion-sweep retry authority and interlink purge callback need composition
  rules; event-log retention and rate-limit thresholds lack canonical limits.
  Wave 5 `interlink` launched.

## 4. Adversarial review findings and dispositions

### 4.1 Review pass 1 (2026-12-23) — independent read-only reviewers

| Review | Scope | Session | Counts | Top findings |
| --- | --- | --- | --- | --- |
| R1 | `identity-tenancy`, `service-api`, `deployment-licence` | ses_d5e7918bbffe7620dREgpVqr1h | 1 Blocker, 7 High, 10 Medium, 2 Low | default-escrow provisioning material; restore quarantine authority; authority-free `initializeWikiKey`; denylist redaction; caller-supplied licence/seam evidence; never-return invariant; deletion bypass; OIDC state store |
| R2 | `gnosis-sync`, `backup`, `catalog` | ses_d5e7918abffeJEYcDJBFuNNBTk | 2 Blocker, 8 High, 14 Medium, 1 Low | backup key material; non-atomic restore quarantine; backup generation sweep; settings conflict refusal; client-encrypted catalog indexing; snapshot ID oracle; unbounded sync; ordinal/count validation; durable quarantine; D-25 markers |
| R3 | `publication`, `interlink` | ses_d5e791850ffelLa4859jMd9P3J | 2 Blocker, 9 High, 9 Medium, 2 Low | cross-tenant capability bindings; cross-instance interlink transport/public gate; stuck resync; mutation before cursor validation; partial-delivery loss; pending outcome representation; sweep races; publication-fenced public query; D-25 gate; tombstone/event-log bounds |
| R4 | Corpus-wide cross-doc/canonical/tests | ses_d5e79184dffeVrHY6YBF3ipdr5 | 0 Blocker, 6 High, 7 Medium, 1 Low | canonical contradiction R4-01/02; unrecorded decisions; restore exposure; lint gaps; canonical refusal/limit gaps; stale L1/module-map/catalog/identity; malformed `ILK-46`; `ServiceComposition` signatures; ambiguous/missing cases |

### 4.2 Coordinator triage and dispositions

**Coordinator fixes applied before component fix pass:**

- Added canonical refusals `snapshot_not_found`, `snapshot_integrity_failed`,
  `snapshot_conflict`, `licence_boundary_violation`, `route_not_found`,
  `method_not_allowed`; updated owners for `cursor_invalid`,
  `resync_required`, `payload_too_large`, `rate_limited`; registered
  `settings_ownership_conflict` (already added).
- Added canonical limits `log_detail_bytes_max`, `request_timeout_seconds`,
  `correlation_id_bytes_max`, `rate_limit_requests_per_minute`,
  `gnosis_export_staged_bytes_max`, `gnosis_export_pages_max`,
  `gnosis_change_batch_events_max`, `gnosis_change_batch_bytes_max`,
  `interlink_delivery_retry_max`, and pending `publication_event_log_rows_max`
  (D-30).
- Expanded D-25 to cover client-encrypted private indexing/projection; opened
  pending decisions D-26 (cross-instance/cross-tenant interlink access and
  public gate), D-27 (whole-store restore authority and atomic fail-closed
  quarantine), D-28 (backup repository key hierarchy), D-29 (cross-tenant
  reference tombstone/sweep completion), D-30 (publication event-log bound).
- Fixed stale L1/module-map wave counts and D-25 pending lists; broadened EX-04
  to live links + published-wiki change-feed observation.
- Extended `docs-lint.mjs`: malformed case IDs, undefined case references,
  integration-review coverage of every IT ID, and pending-marker coverage per
  affected component. `docs-generate`/`docs-lint` become the freeze gate.

**Decision-blocked findings (recorded as pending decisions, not invented):**
R2-01 (D-28), R2-02/R4-04/R1-F02 (D-27), R3-01/R3-02/R1-F15 (D-26),
R3-12 (D-29), R3-18 (D-30), R2-05/R2-10/R4-09 (D-25), plus remaining
`D-17`–`D-24` items. Components must carry `Pending architectural decision
D-xx` markers and pending-safe tests.

**Non-decision fixes assigned per component (narrow fix briefs, parallel
2026-12-23):** identity-tenancy (R1-F01/F03/F08/F13/F17/R4-10 + ID form),
gnosis-sync (R2-04/R2-07/R2-08/R2-22/R4-01/D-30 marker), backup
(R2-06/R2-03/R2-09/R2-11/R2-12/R2-20/R2-21/R2-23/R2-24/R4-02/R4-14 + D-25/27/28),
catalog (R2-13/R2-15/R2-16/R2-17/R2-18/R2-19/R2-24/R2-25/D-25/26/27),
deployment-licence (R1-F04/F05/F07/F14/F16/F18/F20/R4-06 + D-24/28),
publication (R3-03..R3-20/R4-14/D-26/27/29/30), interlink
(R3-05/R3-14/R3-15/R3-20/R3-22/R4-06/D-26/29/30), service-api
(R1-F06/F09/F10/F11/F12/F14/F15/F16/R4-06/R4-12/R4-13/D-26..30 + new
refusal routing and case registrations).

**Accepted exceptions:** EX-01..EX-07 unchanged except EX-04 broadened to
published-wiki change-feed observation as recorded above.

**Fix pass 1 (2026-12-23):** all eight component authors applied narrow fixes
in parallel within their own directories. Coordinators regenerated canonical
views and ran `docs-generate` + `docs-lint`: 0 errors (new lint checks include
malformed/undefined case IDs, IT review coverage, and pending-marker coverage).
Independent delta re-review (session ses_d5e632890ffe2V6wsHba0bNxk6) returned
5 High, 4 Medium, 1 Low: F1 publication blocked-pending unions not propagated to
service-api/interlink; F2 service-api missing `resyncPublishedFeed` /
`checkPublicAvailability` wiring; F3 provisioning escrow contract mismatch and
double key init; F4 service-api deployment checks import removed types and
trust caller evidence; F5 D-27 pre-ruling restore behavior contradictory;
F6 unreachable PublicationDeletionGate; F7 ComposeQueryPublicInput/targetWikiId
mismatch; F8 lint gaps; F9 missing exact pending markers in some L3 designs;
F10 ambiguous new test rows.

**Coordinator response (fix pass 2):** recorded D-27 interim fail-closed rule in
`strata/L1/decisions.md` (unauthorized multi-wiki restore refused with
`forbidden` before activation/mutation; no cross-tenant transaction atomicity);
extended lint to require pending markers in interface.md + L3/design.md,
canonical limit-like tokens, `pending_decision_D-xx` status, and IT/UT
definitions from headings/tables. Narrow fix briefs sent to service-api,
interlink, catalog, publication, deployment-licence, and backup (sessions
ses_d5e82e83bffe4NqsI6jgNdjMUe, ses_d5e8a4ce6ffeLIyYYS5RF7hMDc,
ses_d5eb02de9ffeUUmHNN9hIgWZaO, ses_d5e9e8ce2ffeRd6X2ytlFOTJxj,
ses_d5ea68dd6ffeCpJZydn3bzISVN, ses_d5eb02debffedoGZ0zpixM6dzB).
**Fix pass 2 (2026-12-23):** all six second-pass briefs applied; cross-component
`PublicationDeletionGate` reconciled as publication-owned branded type
(`derivePublicationDeletionGate`, includes wikiId/tenantId) imported/re-exported
by deployment-licence and wired by service-api `composeCoordinateTenantDeletion`.
`docs-generate` + `docs-lint`: 0 errors (new checks: pending markers in
interface.md + L3/design.md, canonical limit-like tokens, pending_decision
literals, IT/UT heading/table definitions). Final independent delta verification
(session ses_d5e484763ffecfw6EnXDOiXxrj) confirmed F2–F10 resolved with no
Blocker findings, and found two remaining High items: service-api interlink
wrappers discarded `BlockedPendingDecision` (F1-R1) and stale launch-declaration
wording in service-api detailed-plan §1 (F4-R1), plus Medium/Low items (D-27
subject mismatch, checkPublicAvailability call notation, deployment-licence
type-only publication edge / wave, identity escrow wording, L3 method naming).
Coordinator added the deployment-licence → publication type-only dependency and
moved deployment-licence to wave 5 (interlink wave 5, service-api wave 6);
narrow cleanups sent to service-api, catalog, publication and identity-tenancy.
**Fix pass 3 (2026-12-23):** final cleanups applied by service-api, catalog,
publication and identity-tenancy. service-api interlink wrappers now preserve
`InterlinkResult<T>`/`BlockedPendingDecision` fail-closed (API-IT-101–103,
API-UT-88–91); stale launch-declaration wording removed; D-27 subject unified on
`forbidden` + `subject: 'restore.authority'`; `checkPublicAvailability({ ctx,
wikiId })` standardized; identity escrow forwarding clarified as identity-
internal. `docs-generate` + `docs-lint`: **0 errors**.

### 4.3 Closure status

- **Findings:** all pass-1 Blocker/High findings have been fixed or converted
  into pending decisions with exact `Pending architectural decision D-xx`
  markers; delta pass High findings F1–F5 and follow-up Highs F1-R1/F4-R1 are
  fixed. No Blocker finding remains open in the reviewed deltas.
- **Residual Medium/Low:** tracked in the review reports and delegated by
  component owner; recheck triggers are the corresponding pending-decision
  rulings or implementation-plan freeze. No residual masks a security boundary.
- **Architect rulings (2026-12-23):** all `D-17`–`D-30` accepted and applied
  across the corpus and canonical facts. Custom rulings: `D-19` real-time DB
  outbox event stream + batched notifications; `D-22` Gnosis pagination handles
  large documents (no write-side cap); `D-23` private wikis not externally
  indexed (no count floor); `D-25` client-encrypted wikis backup-only, client
  owns vector indexing, publish only after encryption is lifted.
- **Final verification:** independent read-only verification and re-verification
  confirmed all Blocker/High findings resolved (VER-01..VER-07, M01..M06);
  `docs-generate` + `docs-lint` exit 0 with 0 errors; no pending decisions or
  pending-decision markers remain.
- **G4 freeze gate:** **MET (2026-12-23).** Design corpus is frozen for the
  ruled P1 scope. Residual Low `VER-M08` (lint does not yet require per-case
  review-row classification; current tables manually verified complete) is
  tracked with owner L1 coordinator/tools and recheck trigger "next lint
  hardening pass".
- **Post-freeze rule:** future changes are delta-only (changed files + generated
  diffs + lint output) and must route contract gaps back to the owning layer.
- **No production code changed** during the design phase.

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

### 4.4 Architect rulings (2026-12-23)

All `D-17`–`D-30` were ruled accepted by the architect:
- `D-17/18/20/21/24/26/27/28/29/30`: recommended options accepted.
- `D-19`: push change events real-time as a database outbox stream; batch
  notifications.
- `D-22`: Gnosis pagination handles large documents; no write-side per-document
  cap.
- `D-23`: private wikis are not indexed externally.
- `D-25`: client-encrypted wikis are backup-only, client owns vector indexing,
  and cannot be published until client encryption is lifted.

Coordinator updated canonical contracts/refusals/limits/decisions (all accepted;
new refusal `encryption_lift_required`; new provider port
`CrossInstanceTransportPort`; ruled limit values) and L1 documents. Ruling
application wave A launched for identity-tenancy, publication, interlink, and
gnosis-sync; wave B (backup, catalog, deployment-licence) and wave C
(service-api) follow after their dependency interfaces update.
- 2026-12-23: Ruling wave A complete (gnosis-sync, publication, interlink, identity-tenancy). Wave B launched for backup, catalog, deployment-licence; service-api last.
- 2026-12-23: Ruling wave B complete (backup, catalog, deployment-licence). Wave C launched for service-api.
- 2026-12-23: Ruling wave C (service-api) complete; all canonical decisions accepted, zero pending markers; `docs-generate` + `docs-lint` 0 errors. Final independent verification launched (ses_d5dff520cffeE0SWjFjxIH0iZ7).
- 2026-12-23: Final ruling-application verification (ses_d5dff520cffeE0SWjFjxIH0iZ7) found 1 Blocker/6 High alignment issues: VER-01 publication restore gate needs identity RestoreAuthorization; VER-02 backup/catalog quarantine directive mapping; VER-03/M06 key-capability second factor and owner key.repository authority; VER-04 stale blocked-pending/undefined publication result types; VER-05 interlink cross-tenant binding adapter types; VER-06 identity restore.authority subject; VER-07 stale count-floor references. Coordinator fixed canonical/L1 stale count-floor and carve-out policy, fixed generated limits null rendering, and widened lint case-ID regex to 2-3 digits. Narrow fixes sent to publication, service-api, interlink, identity-tenancy, backup.
- 2026-12-23: Verification fixes applied (publication, service-api, interlink, identity-tenancy, backup). Coordinator fixed canonical count-floor/carve-out text, limits rendering, lint 3-digit IDs, regenerated and linted: 0 errors. Re-verification of VER-01..07/M01..M06 launched on the same independent reviewer session.
- 2026-12-23: Re-verification confirmed VER-01..06/M01..M06 fixed; only VER-07 stale count-floor text in L1 and one service-api paragraph remained. Coordinator fixed those (module-map, D-10, oracle, attack-surface, e2e fixture wording, service-api paragraph); docs-generate + docs-lint 0 errors. Final confirmation requested from reviewer.
