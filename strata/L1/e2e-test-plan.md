# L1 — End-to-end test plan (P1)

This plan defines the cross-component flows, parity classes and release gates.
Component-level cases are `<PREFIX>-IT-nn` (L2) and `<PREFIX>-UT-nn` (L3).
Global attack batteries are canonical `ATK-E2E-nn` in
`strata/canonical/registry.json`.

## 1. Environments and fixtures

- **Gnosis fixture engine** speaking the published wire contract with scripted
  export pages, watermark drift, retention-floor `resync_required`, and
  malformed/unavailable responses. It must never be linked as a library.
- **Backup fixture** using an in-process `rustic_core` repository and a stock
  `restic` CLI restore oracle for format compatibility.
- **Catalog fixture** on Postgres + pgvector with forced RLS; includes private
  and public-tier rows plus an external private-exclusion probe (no private
  contribution; `catalog_count_floor` not applicable).
- **Identity fixture** with at least two tenants, local accounts, per-device
  tokens, OIDC relying-party stub, capability links and revocation.
- **Publication/Solomon stub** that records advertisement and withdrawal calls.
- **Fault seam** driven by canonical `faultPoints`.
- **Clock/ID seams** deterministic so watermarks, cursors and event ordering
  are reproducible.

## 2. Acceptance thresholds (release gates)

1. Every flow below passes on both a managed-shaped deployment and a
   self-instantiated deployment (parity class P1-PARITY), unless marked an
   accepted exception in `oracle-and-exceptions.md`.
2. Every malformed/invalid input case asserts the canonical refusal, a
   structured host log (redacted, with correlation/request id), and no state
   mutation / no uncaught throw.
3. Licence lint passes with 0 non-open dependencies; Gnosis is launched as a
   separate process in the integration harness.
4. No Blocker/High finding open; canonical lint 0 errors.
5. A published wiki's visibility is exercised through every path: HTTP API,
   catalog private/public tiers, discovery advertisement, interlink, citation
   and vector egress.

## 3. Cross-component flows

### E2E-01 — Onboard and back up a wiki from a Gnosis export
1. Create tenant/wiki via identity; choose an encryption level (`D-02`).
2. Pull export pages from the Gnosis fixture with a cursor; on watermark
   change, discard earlier pages and restart at ordinal 0.
3. Build a provenance-bearing snapshot in the backup repository.
4. Verify the artifact with the stock `restic` oracle and inspect provenance.
- **Expected:** snapshot exists; stock restic can inspect/restore format;
  provenance carries wiki, watermark, format version and per-item revisions;
  export reads produce no Gnosis `/changes` row.
- **Attack battery:** `ATK-E2E-06` (provenance integrity), `ATK-E2E-08`
  (process seam).

### E2E-02 — Incremental sync and resync floor
1. Sync a catalog from an export; advance a published wiki via the change feed.
2. Force a cursor below the retention floor.
3. Force `resync_required`; verify the client discards incremental state and
   rebuilds from a full export rather than appending across a gap.
- **Expected:** no silent gap; canonical `resync_required`; no duplicate items;
  no catalog mutation on refusal.
- **Attack battery:** `ATK-E2E-06` (`AV-11`).

### E2E-03 — Publish a wiki and serve remote search
1. Start private; verify no `public_catalog` rows, no discovery advertisement,
   no public references or citations.
2. Publish through the two-step confirmation plus cancellation delay (`D-18`); verify
   public catalog projection, search and citations only for published wikis.
3. Verify private wikis are not externally indexed and external aggregates contain
   no private contribution (`D-23`); no count floor is required.
- **Expected:** private wiki is invisible on every public path;
  `not_published` on reference/citation attempts; external catalog excludes
  private wikis; client-encrypted wikis are backup-only (`D-25`).
- **Attack battery:** `ATK-E2E-02` (`AV-03`, `AV-04`), `ATK-E2E-03` (`AV-06`).

### E2E-04 — Cross-wiki interlinking between published wikis
1. Create a live link and a copy from a published wiki to another published
   wiki; update either end; observe pull-based change events on the live link.
2. Attempt a reference from or to a private wiki and from remote to local.
- **Expected:** live link emits update triggers; copy has no liveness channel;
  private/remote-to-local attempts refused (`not_published` / unsupported, no
  mutation); capability grant row controls access and revocation is provable.
- **Attack battery:** `ATK-E2E-05` (`AV-05`, `AV-09`), `ATK-E2E-10` (`AV-18`).

### E2E-05 — Delete a published wiki and sweep projections
1. Publish, then delete; attempt to return to private (`publication_irreversible`).
2. Drive the deletion sweep across catalog projections, indexes, caches,
   Solomon advertisement, interlink resolution and backup generations.
3. Verify the provable deletion end state (tenant database drop after the
   ruled 30-day retention window `D-17`).
- **Expected:** no public path retains the wiki; withdrawal recorded; no
  residual search result or discoverable advertisement.
- **Attack battery:** `ATK-E2E-03` (`AV-07`), `ATK-E2E-04` (`AV-08`).

### E2E-06 — Restore and quarantine
1. Restore from a snapshot; simulate a missing ACL row on an affected wiki.
2. Query the wiki catalog and public paths before reconciliation; then
   reconcile and release quarantine.
- **Expected:** affected catalog rows quarantined (`quarantined`); missing ACL
  reads private; public path never exposes the rows; no mutation before
  reconciliation completes.
- **Attack battery:** `ATK-E2E-06` (`AV-12`, `AV-13`).

### E2E-07 — Encryption levels and key-loss posture
1. Exercise `client_no_escrow`, `client_escrow_wrapped` (default) and `public`.
2. For no-escrow, lose the passphrase; for escrow, recover with the owner's
   second factor; for public, verify indexing.
- **Expected:** no-escrow loss refuses key access (`key_unavailable`) and
  surfaces the documented user hazard; escrow requires second factor
  (`escrow_factor_required` when missing); public is unencrypted and indexed;
  vectors leave only for published wikis.
- **Attack battery:** `ATK-E2E-01` (`AV-01`), `ATK-E2E-02` (`AV-04`).

### E2E-08 — Remote unavailable and additive degradation
1. Make Gnosis export/changes and the backup repository unavailable.
2. Trigger a scheduled backup and a query from a local client.
- **Expected:** backup deferred, never an error; local core unaffected; direct
  query degrades per contract; canonical log records deferral without secrets.
- **Attack battery:** `ATK-E2E-07` (`AV-10`), `ATK-E2E-08` (`AV-01`).

### E2E-09 — Solomon discovery gating
1. Advertise a published wiki; query Solomon; verify result.
2. Attempt to advertise a private wiki or leave a deleted wiki advertised.
- **Expected:** only published wikis advertised; deletion withdraws; private
  never present; local opt-out keeps vectors unadvertised.
- **Attack battery:** `ATK-E2E-04` (`AV-08`).

### E2E-10 — Malformed/oversized input matrix across the API
1. Send missing/extra keys, wrong types, oversize bodies, malformed cursors,
   invalid pagination, invalid auth, revoked capability.
2. Assert canonical refusal, structured log fields, redaction, and unchanged
   state at each boundary.
- **Expected:** 0 uncaught throws / unhandled rejections; no state mutation;
  no secret or raw host path in client response or logs.
- **Attack battery:** `ATK-E2E-07` (`AV-10`), `ATK-E2E-01` (`AV-16`).

### E2E-11 — Self-instantiated parity and licence audit
1. Run all P1 features against a self-instantiated deployment.
2. Run the deterministic licence census/lint; inspect Gnosis process launch.
- **Expected:** every feature available; 0 non-open dependencies; no linked
  Gnosis import; source offer present.
- **Attack battery:** `ATK-E2E-08` (`AV-14`, `AV-15`).

### E2E-12 — MCP parity and security carve-out (`D-24`)
1. Enumerate non-security operations; verify each has the ruled GUI/API/MCP
   parity form.
2. Attempt security configuration (crawler/keys/credentials/policy) over MCP.
- **Expected:** HTTP JSON API is canonical; ruled non-security P1 operations
  are reachable over MCP; security configuration refuses `mcp_not_available`;
  no security configuration mutation; operator/deployment checks stay internal.
- **Attack battery:** `ATK-E2E-09` (`AV-17`).

### E2E-13 — Cross-instance interlink, target capability and public gate (`D-26`)
1. Open a live link/copy from a local instance to a published remote wiki via
   `CrossInstanceTransportPort` and pull updates; verify target-end capability
   binding lookup through identity and authority-free
   `reference`/`vector_egress` gates.
- **Expected:** published-only scope; no private content/liveness leak; target
  capability resolved through identity-owned grant rows; public gate never
  substitutes citation for vector egress; cross-tenant tombstone propagation
  (`D-29`) truthful.

### E2E-14 — Whole-store restore authority, fail-closed gates and quarantine (`D-27`)
1. Restore a snapshot affecting multiple tenants/a published wiki under
   system/operator restore authority; inject a crash/fault between restore and
   quarantine; attempt public search.
- **Expected:** public gates close and durable quarantine directives persist
   before restored data is visible; no restored/stale public row visible before
   reconciliation; missing ACL reads private; unauthorized restore refused
   `forbidden` (`subject: 'restore.authority'`) with no mutation; no cross-tenant
   transaction atomicity claim.

### E2E-15 — Backup encryption key hierarchy across levels (`D-28`)
1. Write, verify and restore a repository artifact at each encryption level via
   the scoped key-material capability; exercise escrow second-factor recovery
   and no-escrow key loss; run the stock `restic` oracle.
- **Expected:** per-wiki repository key hierarchy; client-encrypted wikis are
   backup-only (`D-25`); stock restic restores with the defined key source; no
   raw key is logged.

### E2E-16 — Client-encrypted backup-only and encryption lift (`D-25`)
1. Provision/backup a client-encrypted wiki; attempt catalog indexing, vector
   egress, reference and publication; then lift encryption under explicit
   confirmation and publish through `D-18`.
- **Expected:** before lifting only backup/restore works; indexing/reference/
   publication refuse `encryption_lift_required`; client owns local vector
   indexing; after lifting to public, normal public-level rules apply.

### E2E-17 — Publication outbox stream and batched notifications (`D-19`)
1. Publish a wiki, emit a change event, observe the real-time database outbox
   stream and the batched notification delivery.
- **Expected:** event stream is real-time (`change_event_max_delay_seconds = 0`);
   notifications are batched (`notification_batch_delay_seconds = 300` default);
   event log obeys `D-30` bounds; live-link/feed liveness is disclosed (`EX-04`).

## 4. Soak and long-run checks

- Repeated incremental sync cycles over many watermark changes and retention
  floor crossings; no duplicate catalog rows, no leaked cursors or pages.
- Backup generations accumulate and are pruned per the ruled 30-day retention
  policy (`D-17`); restore oracle still passes.
- Publication deletion sweep is idempotent and leaves no discoverable entry
  after the retention window.
- Capability revocation across many devices/grants converges; no stale access.

## 5. Parity classes

| Class | Meaning |
| --- | --- |
| `P1-PARITY` | Must behave identically in managed and self-instantiated deployments (operation cost/telemetry may differ, not capability). |
| `P1-MANAGED-OPS` | Managed operational default (e.g. hosted S3/region) may differ, but self-instantiated equivalent must exist. |
| `P1-EXTERNAL` | Blocked on an external Gnosis seam (e.g. import not yet proposed); test is written against the contract with an explicit external note. |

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
