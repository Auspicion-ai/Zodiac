# L1 — Architectural decisions (`D-xx`)

Authority: rulings taken in the 2026-12-22 planning session
(`docs/design-notes-2026-12-22.md` §2) and the component studies summarised
there (§3). Where this file and a Gnosis contract disagree, the Gnosis
contract wins (`docs/gnosis-required-contract.md`).

Status values: `accepted` (binding until explicitly superseded), `pending`
(architect/user ruling required; no layer may choose an answer).
Machine-readable index: `strata/canonical/decisions.json`.

Each accepted decision records the ruling, its binding principles, the
consequences the design must carry, and the affected surfaces. Each pending
decision records the problem, the evidence, the options (recommended first),
the trade-offs and consequences, the affected components and the decision
needed to unblock implementation.

## Accepted decisions

### D-01 — Managed service is the product; self-instantiated parity
- **Ruling:** Managed service is the product; a self-instantiated deployment
  exposes every feature (AGPL). The managed tier sells operations, not
  capability.
- **Evidence:** `docs/design-notes-2026-12-22.md` §2 ruling 1; `README.md`
  licence/status section.
- **Binding principles:** every feature must work self-instantiated; no
  hosted-only capability; operations (hosting, storage, convenience, support)
  may be billed, capability may not.
- **Consequences:** the `deployment-licence` parity manifest and E2E parity
  class `P1-PARITY` must exercise both managed-shaped and self-instantiated
  deployments; no route or component may branch to a managed-only feature;
  managed defaults may differ operationally (e.g. reference S3) only when a
  self-instantiated equivalent exists.
- **Affected:** `deployment-licence`, `service-api`, `identity-tenancy`.

### D-02 — Three per-wiki encryption levels
- **Ruling:** Per wiki: `client_no_escrow` (irrecoverable on key loss; stated
  warning), `client_escrow_wrapped` (default; recoverable with owner second
  factor), `public` (unencrypted and indexed). Per-wiki key sharing is later.
- **Evidence:** `docs/design-notes-2026-12-22.md` §2 ruling 2; `EX-01`.
- **Binding principles:** encryption level is chosen per wiki and is explicit;
  the no-escrow hazard is disclosed as a warning, not treated as a defect; the
  server cannot decrypt client-encrypted levels; escrow recovery requires the
  owner's second factor; `public` is the only unencrypted/indexed level.
- **Consequences:** provisioning must carry explicit escrow-wrapped material
  for the default level (no hidden key source or false `escrowPresent: true`);
  backup cannot claim server-side decryption for client levels; catalog cannot
  index plaintext content it cannot decrypt; key hierarchy for backup remains
  ruled by `D-28`; client-encrypted indexing/publication ruled by `D-25`;
  key destruction/rotation timing is part of `D-17`.
- **Affected:** `identity-tenancy`, `backup`, `catalog`, `publication`.

### D-03 — Publication is one-way; references only between published wikis
- **Ruling:** References exist only between published wikis. A remote-internal
  reference is a live link emitting change events on either end's update.
  Local → remote is a copy or a live pull. Remote → local is unsupported.
  Public → private is unsupported; deletion is the only exit.
- **Evidence:** `docs/design-notes-2026-12-22.md` §2 ruling 3 and follow-ups A,
  C.
- **Binding principles:** publication is the single gate for references,
  searchability, discoverability, citability and vector egress; a published wiki
  cannot be hidden by unpublishing; a copy has no liveness channel while a live
  link does.
- **Consequences:** `published → private` must refuse canonical
  `publication_irreversible`; deletion sweeps catalog projections, discovery,
  interlinks and backup generations; remote → local requests refuse; cross-
  instance transport/target authority ruled by `D-26`; cross-tenant
  reference tombstones/sweep completion ruled by `D-29`; accepted hazard `EX-03`.
- **Affected:** `publication`, `interlink`, `catalog`, `service-api`.

### D-04 — No citation of private facts
- **Ruling:** A private/encrypted wiki is never citable; a published wiki has
  open fact sheets. This retires the earlier commitment-mode design.
- **Evidence:** `docs/design-notes-2026-12-22.md` §2 ruling 4.
- **Binding principles:** citation/citability is publication-gated; private
  facts never leave through citation or fact sheets; the retired vocabulary is
  forbidden in design documents (enforced by lint).
- **Consequences:** citation gate must distinguish "published but fact sheet
  pending" from "citable" and must not allow citations before the open fact
  sheet is ready; publication of client-encrypted wikis ruled by `D-25`
  (backup-only until encryption lifted); public fact sheets are part of the
  public projection.
- **Affected:** `publication`, `catalog`, `interlink`.

### D-05 — Gnosis per-wiki export seam and provenance
- **Ruling:** Gnosis gains `GET /wikis/:id/export`; backup, catalog rebuild and
  local pull depend on it. Artifacts carry wiki, revision/watermark, format
  version and per-item revision; unknown item kinds are ignored.
- **Evidence:** `docs/design-notes-2026-12-22.md` §2 ruling 5;
  `docs/gnosis-required-contract.md` §2.1.
- **Binding principles:** one snapshot per page (watermark read before/after
  must agree); changed watermark restarts at ordinal 0 and discards earlier
  pages; malformed cursor is a `400`-class refusal, never a silent restart;
  export reads are side-effect free; unknown item kinds are tolerated; the
  engine is never linked as a library.
- **Consequences:** `gnosis-sync` enforces watermark and ordinal/count
  discipline; backup/catalog carry provenance and derived-copy posture; the
  export route is proposed at gate 1 but not implemented in Gnosis; per-document
  byte bound is not applicable (`D-22`: pagination handles large documents);
  import is not proposed (`D-16`).
- **Affected:** `gnosis-sync`, `backup`, `catalog`.

### D-06 — Vector egress only for published wikis
- **Ruling:** Vectors do not leave an instance unless the wiki is published.
  Compacted embeddings as a relevance signal remain absent under the research
  gate (`D-20`).
- **Evidence:** `docs/design-notes-2026-12-22.md` §2 ruling 6 and follow-up D;
  Gnosis contract §3.5.
- **Binding principles:** vector egress is publication-gated; private-tier
  vectors never leave; the embedding-comparison idea is not designed or
  shipped until `D-20` rules.
- **Consequences:** public query/copy/discovery paths must refuse private
  vectors; `EX-05` asserts absence; D-25 and D-26 govern whether/when
  client-encrypted content or cross-instance vectors are ever eligible.
- **Affected:** `catalog`, `publication`, `deployment-licence`.

### D-07 — AGPL boundary and deterministic licence lint
- **Ruling:** AGPL-3.0-only; `LICENSE`/`NOTICE`; written source offer; Gnosis is
  consumed as a separate unmodified process, never a linked library; a
  deterministic licence lint fails the build on a non-open dependency.
- **Evidence:** `docs/design-notes-2026-12-22.md` §2 ruling 7; licence/notices
  requirements in `strata/L1/implementation-plan.md`.
- **Binding principles:** licence census must be independently enumerated from
  real manifests/module graph and process launch evidence, not caller claims;
  process seam is separate unmodified process; deterministic lint is a build
  gate; failures are canonical `licence_boundary_violation`.
- **Consequences:** deployment-licence owns evidence-bound validated profile and
  licence lint; service-api must not accept caller census/launch claims;
  `EX-07` keeps P3 crawl/mine out of P1; `AV-14`/`AV-15` controls are
  testable.
- **Affected:** `deployment-licence`, `gnosis-sync`.

### D-08 — Restore posture
- **Ruling:** After any restore, affected wiki catalog rows are quarantined
  until reconciled; a missing ACL row reads private, never public.
- **Evidence:** `docs/design-notes-2026-12-22.md` §2 ruling 8.
- **Binding principles:** fail-closed on restore; quarantine is durable and
  survives restart; missing ACL never defaults public; restored data cannot be
  served publicly before reconciliation.
- **Consequences:** restore record + durable quarantine directive must be
  committed before restored data becomes visible; authority model and atomic
  cross-component posture are ruled by `D-27`; whole-store restore is interim
  (`D-16`, `EX-06`); tests cover crash/fault between restore and quarantine.
- **Affected:** `backup`, `catalog`, `identity-tenancy`.

### D-09 — Backup substrate
- **Ruling:** Embed `rustic_core` (Apache-2.0/MIT), speaking restic repository
  format so stock `restic` can restore; client-side encryption by construction;
  content-defined chunking is mandatory because Gnosis rewrites a checkpoint per
  commit. Reference S3: Garage (AGPL) or SeaweedFS (Apache-2.0); managed S3 only
  as an option. Ruled out: Duplicacy, MinIO, LiteFS, bupstash, Ceph/Ozone, IPFS,
  database-as-backup family.
- **Evidence:** `docs/design-notes-2026-12-22.md` §3 backup substrate study.
- **Binding principles:** restic format compatibility is an oracle (stock
  `restic` CLI must inspect/restore); content-defined chunking; client-side
  encryption; provenance-bearing snapshots; no non-open or abandoned substrate.
- **Consequences:** backup must obtain usable encryption/decryption material
  without violating D-02 — ruled by `D-28`; physical prune/repack/rotation and
  retention timing ruled by `D-17`; distributed single-writer fencing and
  multi-repository sweep are design requirements; reference S3 leaves managed
  S3 optional.
- **Affected:** `backup`, `deployment-licence`.

### D-10 — Catalog store and visibility tiers
- **Ruling:** Postgres + pgvector; visibility as two tiers: private tables under
  forced RLS plus `public_catalog` containing only externally indexable listable
  rows. Private wikis are not externally indexed (ruled `D-23`; no count floor).
  Refused: CockroachDB, Meilisearch EE, Weaviate `wl/`, Elasticsearch x-pack.
- **Evidence:** `docs/design-notes-2026-12-22.md` §3 catalog & query study.
- **Binding principles:** leak becomes unrepresentable, not filtered late;
  private tier under forced RLS; public tier contains only listable rows;
  missing ACL reads private; catalog is derived and rebuildable, never
  authority.
- **Consequences:** public search needs publication-fenced closure/tombstone
  and external exclusion of private wikis (`D-23`; no count floor);
  client-encrypted backup-only indexing/projection (`D-25`); directory lifecycle and
  cross-wiki routing (`D-26`/`D-27`); deletion/public
  races closed inside catalog reads.
- **Affected:** `catalog`, `publication`, `deployment-licence`.

### D-11 — Identity and interlinking model
- **Ruling:** Wiki = tenancy. Sharing is a capability link backed by a
  server-side grant row (revocation must be provable; stateless JWTs are out as
  the decision). Do not ship an IdP: local account + per-device tokens, OIDC as
  a relying party. Live links leak existence and liveness; a copy has no
  liveness channel.
- **Evidence:** `docs/design-notes-2026-12-22.md` §3 identity & interlinking
  study.
- **Binding principles:** stateful revocable capability grants; no stateless
  JWT decision; no hosted IdP; per-device tokens; OIDC relying party with
  server-side single-use state/nonce; live-link leak disclosure; copy has no
  liveness channel.
- **Consequences:** cross-tenant target-end capability binding, cross-instance
  transport and public gate ruled by `D-26`; identity MCP carve-out and
  one-time credential return rules are explicit; `EX-04` covers live-link and
  published-wiki feed observation.
- **Affected:** `identity-tenancy`, `interlink`, `service-api`.

### D-12 — Tenancy and deployment shape
- **Ruling:** One database per tenant on a shared cluster, per-tenant data keys,
  optional region. It is the cheapest shape that makes deletion provable (drop
  a database). Revisit trigger in `D-21`.
- **Evidence:** `docs/design-notes-2026-12-22.md` §3 deployment & licence study,
  §4 shape of service.
- **Binding principles:** wiki is tenancy unit; per-tenant database and keys;
  optional region from a single validated deployment profile; deletion proof is
  dropping the tenant database after retention/sweep.
- **Consequences:** provisioning/region policy single-sourced from
  deployment-licence; cross-tenant restore authority/quarantine ruled by `D-27`;
  revisit per-tenant instance only under `D-21` trigger; deletion timing ruled by
  `D-17`.
- **Affected:** `identity-tenancy`, `deployment-licence`, `catalog`.

### D-13 — Pull-based sync and change events
- **Ruling:** Reuse Gnosis `/changes` cursor idiom (retention floor,
  `resync_required`), per published wiki, monotonic, pull-based, so a NAT'd
  local machine needs no inbound reachability.
- **Evidence:** `docs/design-notes-2026-12-22.md` §4 shape of service;
  `docs/gnosis-required-contract.md` §2.2.
- **Binding principles:** cursor-based pull only; no required inbound push
  channel; below retention floor returns `resync_required`, never a silent
  gap; feed reads are side-effect free; event log is bounded (`D-30`);
  events are real-time outbox stream with batched notifications (`D-19`).
- **Consequences:** publication must support explicit baseline reset/recovery
  and validate caller cursors before mutation; delivery is idempotent and
  bounded; interlink consumes publication feed without a push channel;
  `EX-04` discloses liveness/cadence.
- **Affected:** `gnosis-sync`, `publication`, `interlink`.

### D-14 — Solomon is peer discovery only
- **Ruling:** Solomon is a peer-discovery plane, not backup and not graph
  interlink; it must consult the same publication flag or federated search is a
  bypass. A local instance that does not want vectors read simply does not
  advertise them.
- **Evidence:** `docs/design-notes-2026-12-22.md` §2 ruling/follow-ups, §4.
- **Binding principles:** discovery advertisement/withdrawal consults the
  publication flag; private/unpublished wikis are never advertised; deletion
  withdraws; local opt-out avoids advertising vectors; Solomon does not carry
  graph interlinking.
- **Consequences:** publication owns `DiscoveryPort`; advertise-vs-delete races
  are fenced/compensated; deletion of never-published wiki causes zero Solomon
  calls; event delivery/notifications ruled by `D-19`; discovery withdrawal evidence part of
  `D-17`.
- **Affected:** `publication`, `deployment-licence`.

### D-15 — Additive posture
- **Ruling:** Remote unavailability defers backup (never an error) and degrades
  query behaviour; Zodiac is never required for local core function.
- **Evidence:** `docs/design-notes-2026-12-22.md` §1; `docs/specs/zodiac.md` §0
  additive posture; `EX-02`.
- **Binding principles:** remote unavailability is not a local core failure;
  backup deferral is recorded, not thrown as user error; direct client calls to
  an unavailable service still return canonical `upstream_unavailable`.
- **Consequences:** scheduled/backup callers record deferral status; query
  degradation is shell/API behavior; `EX-02` is narrow to additive paths;
  retries are bounded/idempotent.
- **Affected:** `backup`, `gnosis-sync`, `service-api`.

### D-16 — Restore/import dependency boundary
- **Ruling:** A backup is not a backup until it restores. The artifact is a
  portable copy until an import path exists; Gnosis-side import is the required
  next step; until then whole-store restore is the only restore.
- **Evidence:** `docs/design-notes-2026-12-22.md` §5, §6 open item 6;
  `docs/gnosis-required-contract.md` §4, §6.
- **Binding principles:** do not advertise per-wiki restore before Gnosis
  import exists; artifact carries provenance and format version; whole-store
  restore is interim and quarantined (`D-08`); product wording stays honest.
- **Consequences:** `EX-06` limits restore tests to whole-store + quarantine;
  no per-wiki import design in P1; restore authority/quarantine posture ruled by
  `D-27`; import feature request is on Gnosis; pagination handles large
  documents (`D-22`).
- **Affected:** `backup`, `gnosis-sync`, `deployment-licence`.

## Accepted decisions from the 2026-12-23 rulings

All previously pending decisions `D-17`–`D-30` were ruled accepted on
2026-12-23. Components apply these rulings directly; no pending-decision markers
remain. The architect's custom rulings on `D-19`, `D-22`, `D-23`, and `D-25`
are recorded verbatim in substance below.

### D-17 — Retention window after deletion (accepted, 2026-12-23)
- **Ruling:** Recommended option: configurable soft-delete window with a
  documented default of 30 days, then hard-delete and key/repository rotation;
  the managed default is stated in product terms and self-instantiated
  deployments have the same capability. Canonical limit:
  `retention_window_days = 30`.
- **Consequences:** deletion sweep must keep a truthful soft-delete state for
  the window and then hard-delete/rotate across projections, indexes, caches,
  discovery advertisements, backup generations and keys; sweep completion and
  backup-generation purge follow the window; deletion proof remains dropping
  the tenant DB after the window.
- **Affected:** `publication`, `catalog`, `backup`, `deployment-licence`.

### D-18 — Brake on publication (accepted, 2026-12-23)
- **Ruling:** Recommended option: two-step confirmation plus a short
  cancellation delay, default 24 hours, configurable and documented
  (`publication_confirm_delay_seconds = 86400`).
- **Consequences:** publication has a pending-transition/cancellation state
  before `published`; the transition is irreversible after the delay; external
  API represents pending/blocked fail-closed; tests assert two-step confirm,
  cancellation within the delay, and no publication before completion.
- **Affected:** `publication`, `service-api`.

### D-19 — Change-event delivery and notification cadence (accepted, 2026-12-23)
- **Ruling (architect):** Push change events **real-time as an outbox stream on
  the database**; **batch notifications**.
- **Binding consequences:** publication writes change events to a transactional
  outbox and streams them in real time
  (`change_event_max_delay_seconds = 0`); notifications are batched
  (`notification_batch_delay_seconds = 300` default, configurable/documented).
  Real-time event delivery means published-wiki change timing remains an
  accepted, disclosed leak (`EX-04`); live links pull/stream from the outbox
  without a push channel into NAT'd local instances; event-log bounds from
  `D-30` apply. Batched notifications must not be confused with the real-time
  event stream.
- **Affected:** `publication`, `interlink`, `service-api`.

### D-20 — Embedding comparison isolation (accepted, 2026-12-23)
- **Ruling:** Recommended option: research gate before any design/ship; the
  compacted-embedding comparison remains absent (`EX-05`). If research ever
  lands, constrain to per-wiki opt-in and a rate-limited non-adaptive protocol.
- **Consequences:** no comparison oracle, API or design in P1; ordinary
  within-wiki stored-vector search remains distinct and bounded; tests assert
  absence only.
- **Affected:** `catalog`, `deployment-licence`.

### D-21 — Per-tenant DB versus per-tenant instance revisit (accepted, 2026-12-23)
- **Ruling:** Recommended option: keep one database per tenant on a shared
  cluster (`D-12`); revisit only if a tenant needs its own region and its own
  blast radius. Record the trigger and owner.
- **Consequences:** no per-tenant instance provisioning in P1 unless the
  trigger fires; deployment profile carries optional region/placement.
- **Affected:** `deployment-licence`.

### D-22 — Large documents: pagination (accepted, 2026-12-23)
- **Ruling (architect):** "This is why Gnosis proposed pagination." There is
  no write-side per-document body cap; Gnosis pagination handles arbitrarily
  large documents.
- **Consequences:** `gnosis_export_page_bytes_max` is not applicable
  (`not_applicable`), not a pending bound; keep the 1..=100 item page limit and
  bounded total sync staging (`gnosis_export_staged_bytes_max`,
  `gnosis_export_pages_max`) so pagination cannot cause unbounded resource
  growth; make no false per-page byte-bound promise; catalog separates inbound
  request envelope bounds from export-derived item payloads.
- **Affected:** `gnosis-sync`, `backup`, `catalog`.

### D-23 — Private wikis and external indexing (accepted, 2026-12-23)
- **Ruling (architect):** Private wikis are not indexed externally.
- **Consequences:** the external/public catalog contains only externally
  indexable published `public`-level rows; private wikis contribute nothing to
  external aggregates or queries, so no count floor is required
  (`catalog_count_floor` is `not_applicable`). Tenant-private indexing/search
  remains inside the authorized tenant boundary only and never feeds external
  projections or counts. No count-floor suppression/config/evaluator exists
  (`catalog_count_floor` not applicable); the public tier cannot query or count
  private matches.
- **Affected:** `catalog`, `publication`, `service-api`.

### D-24 — P1 external surface and MCP enumeration (accepted, 2026-12-23)
- **Ruling:** Recommended option: HTTP JSON API is the canonical backend
  surface; expose MCP tools for the ruled non-security P1 operations, with the
  security-configuration carve-out applied fail-closed.
- **Consequences:** service-api enumerates its P1 HTTP routes and non-security
  MCP operations/tools; identity/security-configuration operations refuse
  `mcp_not_available`; deployment/licence and operator checks stay
  build/operator-internal and unexposed; external adapters derive
  `http`/`mcp` surface and reject caller-supplied `internal`.
- **Affected:** `service-api`, `identity-tenancy`.

### D-25 — Client-encrypted wikis are backup-only (accepted, 2026-12-23)
- **Ruling (architect):** Client-encrypted wikis are **only backed up**; the
  client is responsible for its own vector indexing; and a client-encrypted
  wiki **cannot be published until the client encryption is lifted**.
- **Binding consequences:** for `client_no_escrow` and
  `client_escrow_wrapped`: backup/restore works normally; Zodiac does not index
  them privately or externally, does not store/compute vectors for them, and
  does not allow publication, references, citations, discovery or vector
  egress. Attempts return canonical `encryption_lift_required` (or a
  publish-path equivalent where the action is publication). Lifting encryption
  (converting to `public`/unencrypted) requires an explicit identity-owned
  operation with hazard/irreversibility confirmation; after lifting, normal
  `public`-level publication/catalog rules apply. Client owns vector indexing
  locally.
- **Affected:** `identity-tenancy`, `backup`, `catalog`, `publication`,
  `interlink`, `service-api`.

### D-26 — Cross-instance/cross-tenant interlink access and public gate (accepted, 2026-12-23)
- **Ruling:** Recommended option: define a declared cross-instance
  transport/authority-fetch provider port (`CrossInstanceTransportPort`,
  owned by `interlink`), an identity-owned capability grant-row binding
  lookup with explicit cross-tenant rules, an authority-free publication gate
  for published-wiki `searchability`/`reference`/`citation`/`vector_egress`,
  and a cross-tenant revalidation/tombstone seam; all operations scoped to
  published wikis.
- **Consequences:** interlink/publication/identity/service-api interfaces
  declare the new port/operations; target-end capability bindings are owned
  and resolved through identity with cross-tenant rules; public gates never
  substitute citation for `vector_egress`; published-only scope; ties to
  `D-29` tombstone propagation.
- **Affected:** `interlink`, `publication`, `service-api`, `identity-tenancy`,
  `catalog`.

### D-27 — Whole-store restore authority and atomic fail-closed quarantine (accepted, 2026-12-23)
- **Ruling:** Recommended option: require a system/operator restore authority
  covering every affected wiki; atomically close publication/catalog public
  gates and persist a durable quarantine directive with the restore record
  before restored data becomes visible; quarantine enforcement is
  authority-independent until reconciliation.
- **Consequences:** identity exposes the operator/system restore authority
  action; backup commits restore record + durable quarantine directive before
  activation; publication/catalog close public gates for every affected wiki
  before visibility; cross-tenant database transaction atomicity is not
  claimed (coordination uses durable directives/fail-closed gates); missing ACL
  still reads private; post-window finalization follows `D-17`.
- **Affected:** `backup`, `catalog`, `publication`, `identity-tenancy`,
  `service-api`.

### D-28 — Backup repository encryption key hierarchy (accepted, 2026-12-23)
- **Ruling:** Recommended option: per-wiki repository key hierarchy
  (deployment/repository master key plus per-wiki data key); client-side levels
  are generated/owned client-side; escrow-wrapped release requires the owner's
  second factor; backup receives a scoped encryption/decryption capability from
  `KeyCustodyPort` (never raw key logging); public-level key handling is
  explicit and documented.
- **Consequences:** identity/KeyCustodyPort expose the scoped key-material
  capability and escrow/lift lifecycle; backup writes/verifies/restores
  client-side-encrypted restic repositories via that capability without
  claiming server decryption of client content; stock `restic` oracle works
  with the defined key source; rotation/loss ties to `D-17`; no raw keys in
  logs/API envelopes.
- **Affected:** `backup`, `identity-tenancy`, `deployment-licence`,
  `service-api`.

### D-29 — Cross-tenant reference tombstone and deletion-sweep completion (accepted, 2026-12-23)
- **Ruling:** Recommended option: publication-owned durable deletion tombstone
  consulted by every interlink resolve/list/pull plus a bounded
  revalidation/tombstone propagation seam; sweep completion requires gate
  closure, local fence and tombstone propagation (or explicitly recorded
  lazy-revalidation audit state).
- **Consequences:** publication exports tombstone/revalidation state and reports
  truthful `tombstonePropagation`/`completionBlockedBy`; interlink checks the
  tombstone on every access and exposes bounded revalidation; service-api
  composes cleanup; cross-tenant transactions are not assumed; ties to `D-17`
  and `D-27`.
- **Affected:** `publication`, `interlink`, `service-api`, `identity-tenancy`.

### D-30 — Publication event-log retention and size bound (accepted, 2026-12-23)
- **Ruling:** Recommended option: canonical per-wiki event-log row/byte cap
  with pruning/compaction and explicit resync/rebuild when a pruned cursor is
  requested. Baseline defaults: `publication_event_log_rows_max = 10000`,
  `publication_event_log_bytes_max = 67108864` (64 MiB), configurable.
- **Consequences:** publication outbox/event log is bounded, pruned/compacted
  with documented resync/rebuild path; pull results bounded; interlink
  delivery and cadence interact with `D-19`; soak/`AV-10` tests cover breach and
  rebuild; no unbounded store.
- **Affected:** `publication`, `interlink`, `service-api`, `gnosis-sync`.

## Decision dependency map

- **Deletion & retention chain:** `D-08` (restore posture) + `D-17`
  (retention) + `D-27` (restore authority/quarantine) + `D-29` (cross-tenant
  tombstone) + `D-14`/`D-03` (discovery/publication withdrawal) + `D-09`
  (backup generations/rotation).
- **Encryption & indexing chain:** `D-02` (levels) + `D-25` (client-encrypted
  indexing/publication) + `D-28` (backup key hierarchy) + `D-06` (vector
  egress) + `D-20` (embedding comparison research).
- **Publication & feed chain:** `D-03`/`D-04` (one-way/public facts) + `D-13`
  (pull feed) + `D-18` (brake) + `D-19` (cadence) + `D-30` (event-log bound).
- **Interlink/discovery chain:** `D-11` (identity/capability) + `D-14`
  (Solomon discovery) + `D-26` (cross-instance/cross-tenant access + public
  gate) + `D-29` (tombstone cleanup).
- **Surface/deployment chain:** `D-01` (parity) + `D-07` (licence lint) +
  `D-12`/`D-21` (tenancy shape) + `D-24` (external/MCP surface).

## How decisions are ruled and changed

1. A decision is recorded in `strata/canonical/decisions.json` and this file
   with status `accepted` (or `pending` if open) and its ruling/binding
   principles/date.
2. For a new ruling or change, the coordinator sends a narrow fix brief to each
   affected component owner: apply the ruling only, add/adjust
   integration/unit/attack cases, and add/remove pending markers as status
   requires.
3. The coordinator runs `node strata/tools/docs-generate.mjs` and
   `node strata/tools/docs-lint.mjs` (must exit 0 with 0 errors) and updates the
   delegation/action log.
4. An independent read-only reviewer performs a delta review of the changed
   files and the lint output. Repeat until no Blocker/High remains.
5. Freeze (G4) is declared when canonical/lint are clean, no Blocker/High
   finding remains, and any pending rulings are explicitly deferred with an
   owner and recheck trigger.

## Supersession and reopen rule

An accepted decision is not reopened by a finding unless the finding shows a
direct contradiction or new evidence; escalate as a decision conflict instead.
Superseded decisions stay in this file marked explicitly superseded, never
silently edited away.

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
