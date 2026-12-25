# L3 — `identity-tenancy` attack surface

**Component:** `identity-tenancy` (prefix `IDT`, wave 0)
**Global references:** `strata/L1/attack-surface-analysis.md` (trust
boundaries, attacker profiles, ownership), `strata/canonical/registry.json`
(`AV-xx`, `ATK-E2E-nn`, component ownership) and `strata/L1/e2e-test-plan.md`.
This document maps local vectors to canonical global IDs and never invents a
global vector or battery ID. Case references use the exact hyphenated form
`IDT-UT-nn` / `IDT-IT-nn` defined in the owning catalogs.

## 1. Trust boundaries

| Boundary | Assets | Notes |
| --- | --- | --- |
| Client / `service-api` ↔ `IdentityPort` | passwords, device tokens, session refs, OIDC authorization-start state/nonce/browser binding, capability/binding tokens, second-factor proofs | All untrusted input; every operation (mutations and security-configuration reads/verifications) has no MCP form (`mcp_not_available`, `D-24`); HTTP JSON canonical; external adapters reject caller-supplied `internal`; rate limited; body bound `payload_too_large`. |
| Identity control plane ↔ tenant databases | tenant/wiki routing, ACL rows, within-wiki capability grant rows | Router derives tenant DB from resolved `tenantId`; cross-tenant/mismatched wiki is `wiki_not_found`; `getTenantRecord`/`getAclRow` are owner-only reads; `getKeyRecord` is metadata-only for visible roles; one DB per tenant (`D-12`, `D-21`). |
| Identity key store / escrow ↔ consumers | per-wiki key records, escrow wrapped blobs, repository key hierarchy, scoped capabilities, deletion state | `initializeWikiKey` requires owner/provisioning authority bound to tenant/wiki; `client_escrow_wrapped` requires client `escrowWrappedKey`; server cannot decrypt client levels; release requires owner role + active second factor; `public` uses explicit `public_managed`; `issueRepositoryKeyCapability` requires owner `key.repository` authority and `secondFactor` for `client_escrow_wrapped`; backup/service-api write/verify/prune callers carry owner authority and forward `secondFactor`, never bypass; scoped repository capability redeem is internal backup-only and never logs/envelopes raw keys (`D-28`). |
| Identity ↔ client-encrypted wiki boundary | encryption level, lift confirmations, client-owned vector indexing | `client_no_escrow`/`client_escrow_wrapped` are backup-only; public/index/reference/cite/vector actions refuse `encryption_lift_required` until owner-only irreversible `liftWikiEncryption` (`D-25`). |
| Identity ↔ OIDC provider | authorization-start state/nonce records, provider callback/assertions, OIDC link rows | Relying party only; no IdP shipped; state/nonce single-use, expiring, bound to browser binding and (for link) session/account; provider tokens never stored. |
| Identity ↔ provisioning adapter / shared cluster | tenant database locators, region, owner ACL, initial key | Opaque database IDs; one DB per tenant; failure compensated; optional region from `deployment-licence` validated deployment profile (`D-21`). |
| Identity ↔ restore/quarantine seam | operator restore authority, affected wiki set, ACL rows, quarantine state | Operator-kind session `authorizeSystemRestore` covers every affected wiki (`D-27`); local-owner, uncovered, expired or non-operator restore requests refuse `forbidden` with `subject: 'restore.authority'`; missing ACL private; quarantine authority-independent until reconcile; no cross-tenant DB transaction claim. |
| Identity ↔ publication/interlink | cross-tenant capability binding rows, publication gate | `D-26` bindings use exact target tenant/wiki/reference/scope and opaque hash tokens; publication owns authority-free published-wiki gate and `D-29` durable tombstone; identity never substitutes for them. |
| Identity ↔ structured logs / errors | audit and refusal records, correlation IDs | Redacted schema; detail <= `log_detail_bytes_max`; no secrets, tokens, state/nonce/binding, proofs, wrapped blobs, raw key material, host paths, request bodies or client stack traces. |

## 2. Attacker capabilities and preconditions

- **Unauthenticated internet caller:** can attempt signup, password/OIDC/device
  authentication and malformed requests. Preconditions: reachable HTTP route
  (`D-24` rules HTTP JSON canonical / non-security MCP); no credentials.
- **Authenticated account with no/limited wiki role:** can attempt
  cross-tenant `resolveAuthority`/`authorizeAction`, owner-only reads
  (`getTenantRecord`, `getAclRow`), ACL/capability mutation, key
  initialization/release, encryption lift, cross-tenant binding issue/revoke.
  Preconditions: valid account and session/device token.
- **Revoked or stale capability/device holder:** holds a token previously
  valid; tries replay after revocation/expiry or after ACL change. Preconditions:
  formerly valid opaque token or session.
- **Capability-link forger / tamperer / cross-tenant presenter:** possesses or
  guesses token material, presents a token for another wiki/target, or fabricates
  a wildcard cross-tenant binding. Preconditions: network/API access.
- **Malicious OIDC callback sender / authorization-state attacker:** crafts
  state/nonce/code/assertion, replays consumed state, mismatches browser binding
  or link session/account, or submits expired state. Preconditions: provider
  route reachable.
- **Malformed-input attacker:** sends wrong shapes/types, extra/deep keys,
  oversize tokens/bodies/context ids/target references, or excessive request
  rates to trigger crash, mutation or resource exhaustion.
- **Tenant/DB confusion attacker:** supplies a foreign wiki/tenant ID or
  authority mismatch or cross-tenant binding target.
- **Client-encrypted wiki publisher/indexer:** owner/member attempts to publish,
  index, reference, cite or vector-egress a client-encrypted wiki before lift, or
  attempts unauthorized/irreversible lift confirmation bypass (`D-25`).
- **Restore-authority attacker / stale-quarantine explorer:** local owner or
  attacker attempts cross-tenant restore authority, partial affected-wiki sets,
  or public visibility during quarantine/missing ACL (`D-27`).
- **Backup key-material exfiltrator:** member/external caller attempts scoped
  repository capability redemption over HTTP/MCP, cross-wiki redemption,
  second-factor bypass or raw key leakage in logs/API envelopes (`D-28`).
- **Log/storage observer or compromised operator:** inspects logs, errors or
  stored records for secrets, tokens, OIDC state/nonce, key material, escrow
  blobs or raw host paths.
- **MCP caller:** tries any identity/key mutation, read or verification over
  the MCP surface; all are security configuration and fail closed
  `mcp_not_available` (`D-24`).

## 3. Local vector table

| Local vector | Global vector | Attacker capability / preconditions | Impact | Mitigation / canonical refusal | Unit cases | Battery | Integration anchor / review |
| --- | --- | --- | --- | --- | --- | --- | --- |
| IDT-LV-01 Secret, key or token exfiltration via logs, errors or storage | `AV-01` | Log/storage observer; access to host logs, error responses or persisted records | Credential/key/escrow disclosure, account or data compromise | Hashed tokens/passwords/OIDC auth-start/binding state, wrapped-only escrow with required blob and authority, repository key hierarchy with scoped capability and no raw key logging/API envelopes, opaque DB IDs, redacted logs (`log_detail_bytes_max`) | IDT-UT-03, IDT-UT-07, IDT-UT-08, IDT-UT-11, IDT-UT-13, IDT-UT-18, IDT-UT-23, IDT-UT-31, IDT-UT-35, IDT-UT-36, IDT-UT-37, IDT-UT-40, IDT-UT-43, IDT-UT-56, IDT-UT-64, IDT-UT-67, IDT-UT-73, IDT-UT-74, IDT-UT-75, IDT-UT-78, IDT-UT-79, IDT-UT-80, IDT-UT-81, IDT-UT-82, IDT-UT-83, IDT-UT-84, IDT-UT-85, IDT-UT-86 | `ATK-E2E-01`, `ATK-E2E-08` | `IDT-IT-34`, `IDT-IT-38`, `IDT-IT-40`, `IDT-IT-43` — Covered |
| IDT-LV-02 Cross-tenant data access or tenant-database confusion | `AV-02` | Authenticated account/capability holder supplies foreign wiki/tenant ID, mismatched authority, or cross-tenant binding target | Cross-tenant data exposure or mutation in wrong tenant DB | Tenant routing from resolved `tenantId`; wiki/tenant match check; `wiki_not_found`; owner-only reads; owner/provisioning key authority; last-owner invariant; compensation; exact cross-tenant binding targets (`D-26`); restore authority only via operator (`D-27`) | IDT-UT-04, IDT-UT-05, IDT-UT-06, IDT-UT-41, IDT-UT-42, IDT-UT-44, IDT-UT-45, IDT-UT-46, IDT-UT-50, IDT-UT-51, IDT-UT-52, IDT-UT-53, IDT-UT-55, IDT-UT-63, IDT-UT-64, IDT-UT-65, IDT-UT-66, IDT-UT-67, IDT-UT-68, IDT-UT-69, IDT-UT-70, IDT-UT-71, IDT-UT-72, IDT-UT-76, IDT-UT-80, IDT-UT-83, IDT-UT-87 | `ATK-E2E-01` | `IDT-IT-23`, `IDT-IT-36`, `IDT-IT-39`, `IDT-IT-41`, `IDT-IT-42`, `IDT-IT-44` — Covered |
| IDT-LV-03 Capability-link replay, forgery or revocation bypass | `AV-05` | Revoked/stale grant holder, forger or cross-tenant token presenter with network access | Unauthorized wiki/target read/write after revocation or across tenants | Opaque hashed token, within-wiki and cross-tenant binding row state, `capability_invalid` unknown/malformed/tampered/wrong-target, `capability_revoked` revoked/expired, fail-closed `fault.identity.grant_lookup` (`internal_error`), rate-limited verify, no stateless JWT | IDT-UT-10, IDT-UT-49, IDT-UT-56, IDT-UT-57, IDT-UT-58, IDT-UT-59, IDT-UT-60, IDT-UT-61, IDT-UT-62, IDT-UT-63, IDT-UT-64, IDT-UT-65, IDT-UT-66 | `ATK-E2E-05` | `IDT-IT-10`, `IDT-IT-11`, `IDT-IT-12`, `IDT-IT-25`, `IDT-IT-27`, `IDT-IT-31`, `IDT-IT-42`, `IDT-IT-45` — Covered |
| IDT-LV-04 Device-token theft, replay or account/device-enrollment abuse | `AV-16` | Unauthenticated caller, stolen/revoked token holder, OIDC callback/state attacker | Account/session takeover or unauthorized enrollment | Opaque hashed per-device tokens bounded by `device_token_bytes_max`; immediate revocation (`unauthenticated`); OIDC authorization-start single-use expiring state/nonce bound to browser binding/link session plus assertion checks; rate limits; fail-closed token fault | IDT-UT-05, IDT-UT-10, IDT-UT-14, IDT-UT-16, IDT-UT-17, IDT-UT-19, IDT-UT-21, IDT-UT-22, IDT-UT-24, IDT-UT-25, IDT-UT-27, IDT-UT-28, IDT-UT-29, IDT-UT-30, IDT-UT-31, IDT-UT-32, IDT-UT-33, IDT-UT-34 | `ATK-E2E-01` | `IDT-IT-06`, `IDT-IT-20`, `IDT-IT-21`, `IDT-IT-22`, `IDT-IT-26`, `IDT-IT-32`, `IDT-IT-40`, `IDT-IT-45` — Covered |
| IDT-LV-05 Restore missing ACL defaults public or leaks private wiki | `AV-12` | Restore event leaves ACL row absent; attacker supplies partial/foreign affected-wiki set, expired authority or non-operator restore request, or probes private paths | Private wiki content/visibility leakage; ACL bypass; stale quarantine | Missing ACL row `wiki_not_found` / `defaultVisibility: private`; no synthetic ACL; restore never defaults public; operator-only `authorizeSystemRestore` covers every affected wiki; local-owner/uncovered/expired/non-operator refuse `forbidden` `subject: restore.authority`; quarantine authority-independent until reconcile (`D-27`) | IDT-UT-04, IDT-UT-06, IDT-UT-46, IDT-UT-55, IDT-UT-67, IDT-UT-68 | `ATK-E2E-06` | `IDT-IT-09`, `IDT-IT-37`, `IDT-IT-41` — Covered |
| IDT-LV-06 MCP security-carve-out bypass | `AV-17` | MCP caller attempts identity/key mutation or security-configuration read/verification; caller-supplied `internal` surface | Unauthorized security configuration/authority/key metadata access through MCP | Every `IdentityPort`/`KeyCustodyPort` operation returns `mcp_not_available` before lookup/mutation; external adapters derive http/mcp and reject caller `internal`; HTTP JSON canonical (`D-24`) | IDT-UT-01, IDT-UT-19, IDT-UT-76 | `ATK-E2E-09` | `IDT-IT-30`, `IDT-IT-39` — Covered |
| IDT-LV-07 Malformed, oversized or recursive input causes crash, mutation or exhaustion | `AV-10` | Malformed-input attacker sends wrong shape/type, missing/extra/deep/oversize keys/tokens/body/target reference/context or high request rate | Crash, unhandled rejection, state mutation, resource exhaustion | Deterministic validation order; `validation_error` shape/field bounds; `payload_too_large` body over bound; token/refusal rules; `rate_limited` every operation; log detail <= `log_detail_bytes_max`; limits `device_token_bytes_max`, `capability_token_bytes_max`, `json_request_body_bytes_max`, `correlation_id_bytes_max`, `request_timeout_seconds`, `rate_limit_requests_per_minute`; no mutation/throw | IDT-UT-02, IDT-UT-03, IDT-UT-04, IDT-UT-07, IDT-UT-10, IDT-UT-16, IDT-UT-19, IDT-UT-30, IDT-UT-32, IDT-UT-34, IDT-UT-39, IDT-UT-44, IDT-UT-57, IDT-UT-59, IDT-UT-63, IDT-UT-65, IDT-UT-66, IDT-UT-68, IDT-UT-75, IDT-UT-83, IDT-UT-85, IDT-UT-87 | `ATK-E2E-07` | `IDT-IT-19`, `IDT-IT-20`, `IDT-IT-33`, `IDT-IT-38`, `IDT-IT-45` — Covered |
| IDT-LV-08 Escrow/second-factor bypass, unauthorized key init, raw key leakage or release to non-owner | `AV-01`, `AV-02` | Member/direct caller tries key init without authority, key release/repository capability without owner `key.repository` role and `secondFactor` field, cross-wiki redeem, raw key extraction | Per-wiki key material exposure, unauthorized recovery or backup decryption | `initializeWikiKey` owner/provisioning authority, blob iff escrow level, no-escrow ack; release requires owner + active second factor; `issueRepositoryKeyCapability` requires owner `key.repository` authority and `secondFactor` for `client_escrow_wrapped`; backup/service-api write/verify/prune callers carry owner authority and forward `secondFactor`, never bypass; repository capability opaque handle + internal-only redeem; public explicit `public_managed`; no raw key logs/envelopes; no-escrow/public/destroyed `key_unavailable`; fault key_unwrap fail-closed; `D-28` hierarchy | IDT-UT-06, IDT-UT-73, IDT-UT-74, IDT-UT-75, IDT-UT-76, IDT-UT-77, IDT-UT-78, IDT-UT-79, IDT-UT-80, IDT-UT-81, IDT-UT-82, IDT-UT-83, IDT-UT-84, IDT-UT-85 | `ATK-E2E-01`, `ATK-E2E-08` | `IDT-IT-13`, `IDT-IT-14`, `IDT-IT-15`, `IDT-IT-16`, `IDT-IT-28`, `IDT-IT-35`, `IDT-IT-39`, `IDT-IT-43` — Covered |
| IDT-LV-09 Tenant deletion boundary leaves DB/key material or falsely claims tombstone completion | `AV-07` | Tenant owner/operator attempts finalization before window or key access after deletion; stale references after deletion; over-claim of global sweep completion | Residual tenant data/key material; privacy expectation violation | `D-17`: 30-day default/configurable soft-delete; pre-window finalize/destroy `forbidden` subject `deletion.retention_window` no mutation; after window DB drop/key destruction/capability invalidation; key access `key_unavailable`; `D-29`: publication owns durable tombstone/revalidation; identity local state only, never claims sweep completion | IDT-UT-69, IDT-UT-70, IDT-UT-71, IDT-UT-72 | `ATK-E2E-03` | `IDT-IT-17`, `IDT-IT-44` — Covered |
| IDT-LV-10 Client-encrypted wiki published, indexed, referenced, cited or vector-egressed before encryption lift, or unauthorized lift | `AV-03`, `AV-04`, `AV-06` | Owner/member attempts public/index/reference/cite/vector actions on client-encrypted wiki; non-owner/missing-confirmation lift attempt | Private/encrypted content exposure, unauthorized publication, client-owned vector index leak | `D-25`: `client_no_escrow`/`client_escrow_wrapped` backup-only; `authorizeAction`/consumers return `encryption_lift_required`; `liftWikiEncryption` requires owner (`wiki.lift_encryption`) + `confirmIrreversibleLift` + `acknowledgeLiftHazard`, converts to `public`/`public_managed`, clears escrow, invalidates client-level capabilities, irreversible; normal public rules only after lift | IDT-UT-48, IDT-UT-86, IDT-UT-87 | `ATK-E2E-02`, `ATK-E2E-03` | `IDT-IT-46` — Covered |

## 4. Control assertions and negative tests

- **Happy-path control assertion:** IDT-UT-11, IDT-UT-13, IDT-UT-15, IDT-UT-18,
  IDT-UT-20, IDT-UT-23, IDT-UT-27, IDT-UT-29, IDT-UT-31, IDT-UT-33, IDT-UT-35,
  IDT-UT-36, IDT-UT-38, IDT-UT-43, IDT-UT-45, IDT-UT-47, IDT-UT-50, IDT-UT-52,
  IDT-UT-54, IDT-UT-56, IDT-UT-58, IDT-UT-62, IDT-UT-64, IDT-UT-67, IDT-UT-69,
  IDT-UT-70, IDT-UT-72, IDT-UT-73, IDT-UT-74, IDT-UT-78, IDT-UT-79, IDT-UT-82,
  IDT-UT-84, IDT-UT-86 (with IDT-IT-01, IDT-IT-02, IDT-IT-04, IDT-IT-06,
  IDT-IT-07, IDT-IT-08, IDT-IT-10, IDT-IT-13, IDT-IT-41, IDT-IT-42, IDT-IT-43,
  IDT-IT-46) must succeed with stated values and success audit logs. A suite
  that refuses every request cannot pass.
- **Malformed negative assertion:** representative cases across every port
  (IDT-UT-02–10, IDT-UT-12, IDT-UT-14, IDT-UT-16, IDT-UT-17, IDT-UT-19,
  IDT-UT-21, IDT-UT-22, IDT-UT-24, IDT-UT-25, IDT-UT-28, IDT-UT-30, IDT-UT-32,
  IDT-UT-34, IDT-UT-37, IDT-UT-39, IDT-UT-41, IDT-UT-42, IDT-UT-44, IDT-UT-46,
  IDT-UT-48, IDT-UT-49, IDT-UT-51, IDT-UT-53, IDT-UT-55, IDT-UT-57, IDT-UT-59,
  IDT-UT-60, IDT-UT-61, IDT-UT-63, IDT-UT-65, IDT-UT-66, IDT-UT-68, IDT-UT-71,
  IDT-UT-75, IDT-UT-76, IDT-UT-77, IDT-UT-80, IDT-UT-81, IDT-UT-83, IDT-UT-85,
  IDT-UT-87) must return canonical refusal, leave stores unchanged, and not
  throw or produce an unhandled rejection.
- **Error-log verification:** every refusal emits one structured record with
  `level`, `subsystem`, `event`, `operation`, canonical `refusal`,
  `correlationId`/`requestId`, `subject`/`field`, and redacted `detail` bounded
  by `log_detail_bytes_max`; restore-authority refusals carry
  `subject: 'restore.authority'`. IDT-UT-08, IDT-UT-03, IDT-UT-43, IDT-UT-67,
  IDT-UT-68, IDT-UT-78, IDT-UT-82, IDT-UT-84, IDT-UT-86 and IDT-IT-34 verify
  schema and absence of secret/state/token/proof/blob/raw-key/locator canaries.
- **No-mutation / no-throw:** IDT-UT-09 snapshots stores around all invalid
  cases; every refusal path is asserted inert.
- **Rate-limit control:** IDT-UT-10 and IDT-IT-45 assert `rate_limited` with no
  mutation across every operation including reads/verifications/revocations and
  new operations.
- **D-25 control:** IDT-UT-48, IDT-UT-86, IDT-UT-87 and IDT-IT-46 assert
  `encryption_lift_required` before lift, confirmation/authority gates, and
  normal public rules only after irreversible lift.

## 5. Accepted exceptions and accepted rulings

- **Accepted exception `EX-01`** (`strata/L1/oracle-and-exceptions.md` §2):
  `client_no_escrow` passphrase loss is irrecoverable (`D-02`). Surface: wikis
  explicitly created at `client_no_escrow`; owner `identity-tenancy` enforces
  explicit level + hazard acknowledgement at provisioning and key init and
  returns `key_unavailable` on recovery; `service-api` discloses the warning.
  Recheck trigger: any proposal to add escrow/recovery/key sharing for this
  level. Narrow match rule: only tests asserting warning/refusal state for that
  level may cite `EX-01` (IDT-UT-36, IDT-UT-37, IDT-UT-75, IDT-UT-80; IDT-IT-02,
  IDT-IT-03, IDT-IT-15).
- **No other accepted exception** applies to this component. `D-08` (missing ACL
  reads private) and `D-02` (encryption levels) are accepted decisions, not
  exceptions.
- **Accepted rulings applied (2026-12-23):** `D-17` retention 30-day default/
  configurable and pre-window `forbidden` subject `deletion.retention_window`
  (IDT-IT-17; IDT-UT-69–72); `D-21` one DB per tenant accepted (IDT-IT-05;
  IDT-UT-40); `D-24` HTTP JSON canonical + non-security MCP, identity fail-closed
  `mcp_not_available`, reject caller `internal` (IDT-IT-30; IDT-UT-01); `D-25`
  client-encrypted backup-only + `encryption_lift_required` + irreversible
  `liftWikiEncryption` (IDT-IT-46; IDT-UT-48, IDT-UT-86, IDT-UT-87); `D-26`
  cross-tenant capability bindings (IDT-IT-42; IDT-UT-64–66); `D-27` system/
  operator restore authority covering every affected wiki + fail-closed
  quarantine, local-owner/uncovered/expired/non-operator `forbidden`
  `subject: 'restore.authority'` (IDT-IT-09, IDT-IT-37, IDT-IT-41; IDT-UT-67,
  IDT-UT-68); `D-28` per-wiki repository key hierarchy + scoped capability +
  owner `key.repository`/`secondFactor` gate and explicit public handling
  (IDT-IT-01, IDT-IT-13, IDT-IT-39, IDT-IT-43; IDT-UT-73–75, IDT-UT-82–85);
  `D-29` publication-owned tombstone/sweep completion, identity local deletion
  state only (IDT-IT-17, IDT-IT-44; IDT-UT-69–72).

## 6. Cross-references

- Global trust boundaries and attacker profiles:
  `strata/L1/attack-surface-analysis.md` §§1–2.
- Global vector catalogue, batteries and ownership:
  `strata/canonical/registry.json` (`attackVectors`, `e2eBatteries`).
- Canonical refusals, limits, decisions and fault points:
  `strata/canonical/refusals.json`, `limits.json`, `decisions.json`,
  `contracts.json`.
- E2E flows and parity classes: `strata/L1/e2e-test-plan.md` (§3 flows E2E-01,
  E2E-04, E2E-06, E2E-07, E2E-10; §5 parity classes).
- Component cases: `strata/L2/identity-tenancy/integration-cases.md` and
  `strata/L2/identity-tenancy/L3/unit-tests.md` §4 integration-test review.
