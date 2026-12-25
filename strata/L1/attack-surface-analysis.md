# L1 — Global attack-surface analysis (P1)

The canonical global vector catalogue (`AV-01`–`AV-18`), E2E batteries
(`ATK-E2E-01`–`ATK-E2E-10`) and component ownership are single-sourced in
`strata/canonical/registry.json`. This document records the trust boundaries,
attacker profiles and cross-component threat model; component attack surfaces
must map local vectors to the canonical global IDs and never invent new ones.

## 1. Trust boundaries and assets

| Boundary | Assets | Notes |
| --- | --- | --- |
| Client/shell ↔ Zodiac HTTP API | session/device tokens, capability links, tenant data | All requests pass identity authority; errors and logs are structured and redacted. |
| Zodiac ↔ Gnosis engine | wiki graph exports, change feed, settings record | Separate unmodified process, HTTP wire contract only; no library link; export reads side-effect free. |
| Tenant DB ↔ shared cluster | per-tenant data keys, private tables, `public_catalog`, catalog rows | Forced RLS private tier; public tier contains only listable rows; delete proves by dropping tenant DB. |
| Backup store ↔ object storage | restic repositories, snapshot provenance, escrow-wrapped keys | Client-side encryption; stock restic compatibility; provenance detects wrong/mixed snapshot. |
| Published wiki ↔ other instances/public | publication flag, open fact sheets, vectors, change events | Publication is the single gate for search, discovery, citation, interlink and vector egress. |
| Zodiac ↔ Solomon discovery | advertisement records, wiki metadata | Solomon is discovery only; must consult publication flag and withdraw on deletion. |
| Deployment boundary | source offer, dependencies, process launch | AGPL boundary and licence lint prevent non-open or linked-engine drift. |

## 2. Attacker profiles

- **Unauthenticated internet caller** — probes existence, auth, malformed input
  and rate limits.
- **Malicious or mistaken tenant member** — attempts cross-tenant access,
  privilege escalation, capability replay, unauthorized publication/deletion.
- **Revoked or stale capability holder** — attempts continued access after grant
  revocation/expiry.
- **Malicious published-wiki peer** — probes live-link liveness, existence
  oracles, change cadence; tries to reference private wikis.
- **Compromised storage/backup operator** — tampers with snapshots, swaps
  provenance, probes keys or ciphertext.
- **Network/timing observer** — observes change feed cadence, response timing,
  count differences.
- **Supply-chain/deployment attacker** — introduces non-open dependency or
  links the engine to break the AGPL seam.
- **Malformed-input attacker** — sends oversized, recursive, wrong-shape,
  stale-cursor or unknown-kind payloads to cause crash/leak/corruption.

## 3. Global vectors and component ownership (analysis)

Ownership is canonical in `registry.json`. Key cross-cutting threats:

- **AV-01, AV-16, AV-17 (`identity-tenancy`, `service-api`)** — credential/key
  leakage, token theft/replay, MCP carve-out bypass. All logs must redact
  secrets, tokens, cookies, capability material, raw host paths and bodies;
  capability revocation is server-side row state, never stateless JWT trust.
- **AV-02, AV-03, AV-04, AV-06, AV-07, AV-08 (`identity-tenancy`, `catalog`,
  `publication`)** — cross-tenant access, private existence/content oracles,
  aggregate counts, accidental publication, residual public-to-private or
  deleted data, discovery bypass. Visibility is structural in the two catalog
  tiers and publication is the single gate; missing ACL reads private; external
  exclusion of private wikis and deletion sweep are mandatory.
- **AV-05, AV-09, AV-18 (`identity-tenancy`, `interlink`, `publication`)** —
  capability replay/revocation bypass, live-link existence/liveness leaks,
  cadence timing side channels. A copy has no liveness channel; live links
  disclose their leak; event delivery is a real-time DB outbox stream with batched
  notifications (`D-19`).
- **AV-10, AV-11, AV-15 (`gnosis-sync`, `backup`, `catalog`, `service-api`)** —
  malformed/oversized input, watermark drift/page splice/malformed cursor,
  wire-contract misuse. Export consumption is page-snapshot disciplined; drift
  restarts at ordinal 0; malformed cursor is refusal; unknown item kinds ignored.
- **AV-12, AV-13 (`backup`, `catalog`, `identity-tenancy`,`deployment-licence`)** —
  restore quarantine bypass, missing ACL defaulting public, repository
  tampering/provenance spoof. Restore quarantines affected wiki rows; provenance
  carries wiki/watermark/format/per-item revision; stock restic is oracle.
- **AV-14 (`deployment-licence`)** — licence/process-seam drift. Deterministic
  licence lint and process-launch check are the controls; self-instantiated
  parity prevents hosted-only shortcuts.
- **AV-15 (`gnosis-sync`, `backup`)** — engine-process compromise/wire misuse.
  Separate process, published wire contract only, no library link.

## 4. E2E attack batteries

Batteries are canonical in `registry.json`. Each L3 `attack-surface.md` must
name the relevant `ATK-E2E-nn` battery for every local vector and cross-reference
this document. Every negative case requires: canonical refusal, structured
redacted log assertion, no state mutation, no uncaught throw/unhandled rejection.
Every battery includes a happy-path/control assertion so a test that refuses
everything cannot pass.

## 5. Mapping to component ownership

The canonical registry lists owners per vector. Component authors must:

1. enumerate trust boundaries, assets, attacker capabilities and preconditions
   in `L3/attack-surface.md`;
2. map every local vector to global `AV-xx` and `ATK-E2E-xx`;
3. name any accepted exception exactly (see `oracle-and-exceptions.md`);
4. report any gap in the global catalogue to the coordinator rather than
   inventing an ID.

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
