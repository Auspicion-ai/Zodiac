# Zodiac — design notes, 2026-12-22

These are the notes from the planning session that reconciled this project with the
backend now intended. They are **planning notes, not a frozen contract**: the
contract for each component belongs in `docs/specs/` once authored, and the
canonical facts (limits, refusals, licences) belong in a `canonical/` corpus with
a generator + lint, per the suite's rule that canonical facts have one source.

## 1. What this project is, in phases

| Phase | Scope | Status |
| --- | --- | --- |
| **P1** | **Backup + remote search + cross-wiki interlinking** for Gnosis-backed wikis (Astrographer, Chronicler, …) | this document; **in design** |
| **P3** | Web crawl / data mining / pre-graph + vector-embed — the original proposal, now late-phase | `docs/specs/zodiac.md` (unchanged body) |

The original proposal (`docs/specs/zodiac.md`) is preserved as the P3 record. Its
§0 reconciliation says what moved.

## 2. The rulings taken (2026-12-22)

| # | Ruling |
| --- | --- |
| 1 | **Managed service is the product**; a self-instantiated deployment must expose every feature (AGPL). The managed tier sells operations, not capability. |
| 2 | **Three encryption levels, per wiki**: client-side with **no escrow** (*irrecoverable* if the passphrase is lost — stated as a warning, not a bug); **escrow-wrapped** (recoverable with the owner's second factor) as the default; **public = unencrypted and indexed**. Per-wiki sharing of keys is a later feature. |
| 3 | **References exist only between published wikis.** A remote-internal reference is a **live link** and emits **change events** on either end's update. Local → remote is a copy, or a pull that keeps it live. **Remote → local is not supported.** |
| 4 | **No citation of private facts.** A private/encrypted wiki is never citable; a published wiki has **open fact sheets**. (This retired the earlier "commitment mode" design.) |
| 5 | **Gnosis gains a per-wiki export seam** (proposed `GET /wikis/:id/export`). Per-wiki backup, catalog rebuild and local pull all depend on it. |
| 6 | **Vectors do not leave an instance** unless the wiki is published. The "compacted embeddings as a relevance signal" idea is **speculative pending a security review** — whether enough fuzzing keeps it useful *and* undecipherable is unknown. |
| 7 | **AGPL-3.0-only**, `LICENSE`/`NOTICE`, a written source offer, and the engine consumed as a **separate process** — never a linked library. A deterministic licence lint must fail the build on a non-open dependency. |
| 8 | **Restore posture**: after any restore, the affected wiki's catalog rows are **quarantined** until reconciled, and a missing ACL row reads **private**, never public. |

Follow-ups decided in the same pass:

- **A** — references only between published wikis; **published wikis emit change events** that may be watched for update triggers.
- **C** — **public → private is unsupported** for exactly that reason. Publication is one-way; **deletion** is the only exit.
- **D** — the embedding-comparison idea stays speculative; it is a research question, not a decision.

## 3. What the four component studies concluded

| Component | Conclusion |
| --- | --- |
| Backup substrate | Embed **`rustic_core`** (Apache-2.0/MIT) — it speaks the **restic repository format**, so a stock `restic` can restore our data. Client-side encryption by construction; content-defined chunking (mandatory: the Gnosis store rewrites a checkpoint per commit). Reference S3: **Garage** (AGPL, no open-core) or **SeaweedFS** (Apache-2.0); managed S3 only as an option. Ruled out: Duplicacy (non-OSI, per-seat), MinIO (frozen community + proprietary future), LiteFS (unmaintained), bupstash (abandoned), Ceph/Ozone (weight), IPFS (distribution, not durability), the whole database-as-backup family. |
| Catalog & query | **Postgres + pgvector**, with visibility as **two tiers**: private tables under forced RLS, plus a `public_catalog` containing only listable rows — a leak becomes *unrepresentable*, not filtered. Watch the **aggregate leak** (`total: 3` discloses that three others match): needs a count floor. Refused: CockroachDB (key-gated), Meilisearch EE (BUSL), Weaviate `wl/` (proprietary), Elasticsearch x-pack (ELv2). |
| Identity & interlinking | **Wiki = tenancy**; sharing = a **capability link backed by a server-side grant row** (revocation must be provable, so stateless JWTs are out as the decision). **Do not ship an IdP**: local account + per-device tokens, OIDC as a relying party. Live links leak *existence* and *liveness*; a copy has no liveness channel. |
| Deployment & licence | The plan is permitted: sibling is AGPL, runs Gnosis as a **separate unmodified process**, cloud is optional. §13 fires on **modification** of a networked deployment. The risk is **drift** — one linked import or one non-open crate — so the licence census + lint is the control. |

## 4. Shape of the service

- **Tenancy**: one **database per tenant** on a shared cluster, per-tenant data keys, optional region. It is the cheapest shape that makes deletion *provable* (drop a database) rather than a promise.
- **Publication is one-way** and is the switch for searchability, discoverability and citability. Deletion is the only exit; retention is a window, still **open** (see §6).
- **Change events**: reuse the cursor idiom Gnosis already defines (`/changes` with a retention floor and `resync_required`) — per published wiki, monotonic, pull-based, so a NAT'd local machine needs no inbound reachability.
- **Discovery**: **Solomon is a peer-discovery plane**, not a backup and not an interlink. It must consult the same publication flag; otherwise federated search is a bypass. A local instance that does not want its vectors read simply does not advertise them.

## 5. What this project owes its consumers

- **A backup is not a backup until it restores.** The artifact is a **portable copy** until an import path exists; the Gnosis-side import unit is the required next step, and until it lands whole-store restore remains the only restore.
- **The artifact must carry provenance**: wiki, revision/watermark, format version, and enough to detect drift.
- **The client must ignore unknown item kinds**, so the stream can grow (e.g. ontology instances) without a breaking change.
- **Cost is stated, not implied**: an export re-reads the wiki head per page, and a page is bounded by item count today — the byte bound needs a write-side per-document cap that does not yet exist.

## 6. Open items

| # | Item | Why it is open |
| --- | --- | --- |
| 1 | **Retention window after deletion** (soft-delete N days, then hard-delete and rotate) | "Deleted" must mean *gone from projections, indexes, caches, federation advertisements and backup generations*. The window length is a product promise, not an implementation detail. |
| 2 | **A brake on publication** (confirmation delay or two-step confirm) | Publication is irreversible; today a mistaken publish has no undo short of deletion. Cheap now, impossible to add meaningfully later. |
| 3 | **Event cadence disclosure** | A published wiki's change feed reveals *when* you edit. Batch or delay, or state it. |
| 4 | **Whether the embedding comparison is isolating enough** | A comparison signal is a membership oracle; fuzzing may or may not survive inversion. Research first; two constraints if it ever lands: per-wiki opt-in, and a rate-limited non-adaptive protocol. |
| 5 | **Per-tenant DB versus per-tenant instance** | Chosen: DB per tenant; an instance per tenant is the strongest isolation and the highest cost floor. Revisit if a tenant needs its own region *and* its own blast radius. |
| 6 | **The write-side per-document body cap in Gnosis** | Until it exists, a single large document is a single large response (Gnosis P-1 is open). |

## 7. Not in scope

- Graph **interconnection** through Solomon — it will not carry it; the interlink feature is this service's.
- Compiling documents to text in Gnosis — **refused** (`engine-wire-contract.md` §14.12); compilation stays with the consumer (Emerald), which can use the per-wiki settings record for its policy.
- A hosted-only feature set — every feature must work self-instantiated.

## 8. Sources

- The planning session's four component studies (backup substrate, catalog/query, identity/visibility, deployment/licence), summarised in §3.
- Gnosis: `docs/specs/engine-wire-contract.md` §14.12 (the refusal), the export proposal (`wiki-export-review.md`), the settings proposal (`wiki-compilation-settings-review.md`), `docs/specs/gnosis.md` §4.2.7.2 (derived, never authoritative), §4.9 (soft requirements).
- `docs/gnosis-required-contract.md` in this repository — the interface obligations this project depends on.
