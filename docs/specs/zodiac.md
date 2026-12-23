# Zodiac — Per-Component Behavior Contract

- **Status:** DRAFT — per-component contract, 2026-08-31; **reconciled 2026-12-22** against the backup/remote-search backend planned that day (see §0). The crawl/mine RAG engine this document describes is now a **late-phase** proposal.
- **Tool lifecycle:** PLANNED (see `docs/architecture-overview.md` §4.3, `docs/integration-matrix.md` §3.1).
- **Companion docs:** `docs/architecture-overview.md` (component registry §4, layering §5, cross-cutting principles §6, integration summary §7, open questions §8); `docs/integration-matrix.md` (directed edges §3.2, interconnection design §4, MCP-GUI parity §5, flow examples §6, open questions §7); `docs/decisions.md` (ACTIVE decisions, esp. D2-CLARIFICATION, MANAGED-SERVICE-PHASING, D4, D4-CARVEOUT-SCOPE); `docs/pending.md` (open question #2).
- **Format:** compile-horizon-review (status / what the proposal asks / feasibility verdict / behavior contract / integration contract / fail-states / gaps + costs-benefits). This is a documentation deliverable only — no code, no tests.

---

## 0. Reconciliation — 2026-12-22 (this draft vs the backend planned today)

**Why this section exists.** The "remote" this contract describes has since
acquired a second responsibility — backing up Gnosis wikis and answering remote
search over them — and the crawl/mine RAG engine (this document's original
subject) has moved to a **late phase**. The draft predates both. This section
is the reconciliation; the body below is unchanged and is now the **P3** record.

**Phase split (in force for planning):**

| Phase | Scope | Contract owner |
| --- | --- | --- |
| **P1** | **Backup + remote search + cross-wiki interlinking for Gnosis wikis** | the sibling project's own L1 corpus (not created yet); the decisions taken 2026-12-22 are the source |
| **P3** | **Web crawl / data mining / pre-graph + vector-embed** — this document's §4.1, §4.2, the §4.3 query-reply and the §4.5 crawl tools | this contract, **deferred** |

**Decisions from the P1 planning that this draft must now honour:**

- **D2 and backup.** A backup that lives beside the original is not a backup, so
  **remote is constitutive of backup**, not an exception to "if it can be local,
  it should be local". Keep D2-CLARIFICATION for remote **search** and for
  crawling; do not use it to justify backup.
- **Managed service + self-instantiable.** Consistent with
  MANAGED-SERVICE-PHASING, with one addition: every feature must be available to
  a **self-instantiated** deployment (AGPL), so the managed tier sells
  operations, not capability.
- **Three encryption levels, per wiki:** client-side with no escrow
  (*irrecoverable* on key loss), escrow-wrapped (recoverable with the owner's
  second factor), and **public = unencrypted and indexed**. The draft has no
  encryption model at all.
- **Publication is one-way, and references exist only between published wikis.**
  Public → private is **unsupported**. Any "searchable" statement in the draft
  (including §5.2) must be gated by the publication flag.
- **Solomon is peer discovery** — not backup, not graph interlinking — and it
  must consult the same publication flag. The §5.2 edge survives, gated.
- **Vectors do not leave an instance** unless the wiki is published; the
  compacted-embedding comparison is **speculative** pending a security review
  (unknown whether enough fuzzing keeps it useful and undecipherable).
- **Gnosis has no MCP surface** (pure backend). Any MCP surface belongs to the
  shell or to this service; D4 parity is evaluated at the shell. The §4.5 MCP
  pins therefore move with the phase.
- **The artifact is a per-wiki graph export** (a proposed
  `GET /wikis/:id/export`; import is its required follow-up). This contradicts
  §7.3's "Zodiac's reply … is not a Provident graph push **for the P1 backup
  phase**"; §7.3 remains true for the P3 query-reply.

**Fail-states.** §6's crawler, embedding and traversal states belong to **P3**.
P1 needs its own: remote unavailable ⇒ **backup deferred, never an error**;
restore unavailable until import lands; export watermark drift ⇒ discard and
restart; discovery gated by publication.

**What remains valid for both phases:** the **additive** posture (never required
for core local function), the managed-service placement, D3 interconnection,
and the D4 carve-out principle (security configuration has no MCP form).

**Status after this reconciliation:** the P1 contract is **not this document** —
it lives with the sibling project once its corpus exists. Everything below
describes **P3** unless and until it is restated.

---

## 1. Status

**DRAFT — per-component contract, 2026-08-31.**

Zodiac is a **PLANNED** tool. This contract pins the behavior Zodiac's own repo
must honor once it is built. It is derived from the top-level architecture
(`docs/architecture-overview.md`), the directed integration edges
(`docs/integration-matrix.md` §3.2), and the ACTIVE decisions
(`docs/decisions.md`). One item that would finalize this contract remains OPEN
and is flagged inline (§4.5, §7): the exact MCP surface (`docs/pending.md` #2).
The D4 security-configuration carve-out scope (`docs/pending.md` #10) is
RESOLVED (decision D4-CARVEOUT-SCOPE). Until the MCP surface resolves, the
provisional MCP pins in this contract govern and are marked **PROVISIONAL**.

---

## 2. What the proposal asks

**Purpose.** Zodiac is a **backend/remote companion to Astrographer** — a
**graphical RAG engine integrated with web crawlers** that replies to queries
from Astrographer with **pre-graphed and vector-embedded data**
(`docs/architecture-overview.md` §4.3). It supplies the **non-local
information** (dependency packages, current web data) that a purely local
Astrographer cannot (`docs/architecture-overview.md` §7). It is a
**substantive data-producing service (a remote RAG engine), not a pure
connector** (`docs/architecture-overview.md` §5.3).

**Scope.**
- Crawl the web for non-local information (dependency packages, current web
  data) and **pre-graph** + **vector-embed** the crawled data into a queryable
  RAG store.
- Reply to queries from Astrographer with the pre-graphed, vector-embedded
  data (edge #1, mechanism `MCP` / `AUGUR`).
- Participate in Solomon cross-instance search (edge #7, mechanism `SOLOMON`).
- Operate as a **remote/backend** service. Per MANAGED-SERVICE-PHASING, Zodiac
  is a **Phase-1 managed-service component** (remote/backend)
  (`docs/decisions.md`). Per D2-CLARIFICATION, remote-only features are
  acceptable here because the design case requires them for maximal utility —
  Zodiac's entire value is supplying data that cannot be local
  (`docs/decisions.md`).

**Design goals.**
- **Remote RAG (D2-CLARIFICATION).** Zodiac is remote/backend by design. Its
  value is the non-local data a purely local Astrographer cannot obtain. This
  is the design case that justifies remote-only features under
  D2-CLARIFICATION (`docs/decisions.md`). Zodiac is **additive**: it is never
  required for Astrographer's core local function (D2, `docs/architecture-overview.md` §5.3).
- **Interconnection (D3).** Zodiac both gains (receives queries, is
  cross-instance searchable) and provides (non-local RAG data) utility when
  combined with other tools (`docs/decisions.md` D3).
- **MCP-GUI parity (D4).** every non-security design feature is reachable
  through both the GUI and optionally exposable MCP endpoints; security
  configuration (crawler auth) is GUI-only (`docs/decisions.md` D4,
  `docs/integration-matrix.md` §5).
- **Managed-service Phase-1.** Zodiac is a Phase-1 managed-service component
  (remote/backend) per MANAGED-SERVICE-PHASING (`docs/decisions.md`). The
  managed service is the "pay for maximum utility" option for users who do not
  want to self-host the full stack (`docs/integration-matrix.md` §4.1).

**What this contract does NOT cover.** Zodiac's own source, tests, or
implementation. Astrographer's query-side behavior is owned by Astrographer's
contract; this contract pins Zodiac's reply-side contract. The Solomon peer
network's internal design is owned by the Solomon contract
(`docs/specs/solomon.md`); this contract pins Zodiac's searchable-side
contract.

---

## 3. Feasibility verdict

**Verdict: FEASIBLE — PLANNED, with one OPEN item that must resolve before the
contract is final.**

Zodiac is architecturally well-scoped and consistent with the ACTIVE decisions.
The remote RAG model is justified by D2-CLARIFICATION: Zodiac's entire value is
supplying non-local data (dependency packages, current web data) that a purely
local Astrographer cannot obtain, so remote-only features are acceptable here
(`docs/decisions.md`). The managed-service placement is pinned by
MANAGED-SERVICE-PHASING: Zodiac is a Phase-1 remote/backend managed-service
component (`docs/decisions.md`). The interconnection edges are all PLANNED and
their mechanisms are already pinned in the matrix (`docs/integration-matrix.md`
§3.2): query-reply (#1, `MCP`/`AUGUR`) and Solomon cross-instance search (#7,
`SOLOMON`).

**Feasibility risks / conditions:**
1. **MCP surface is OPEN** (`docs/pending.md` #2). D4 requires parity, but the
   exact MCP tool set is not enumerated. This contract enumerates a
   **PROVISIONAL** MCP surface (§4.5) to be reconciled when #2 resolves.
2. **D4 carve-out scope is RESOLVED** (decision D4-CARVEOUT-SCOPE). The precise
   set of "security configuration features" blocked from MCP is the minimum set
   (Firmament auth, Augur broker creds, TLS/secret management) + per-tool
   additions. This contract pins the minimum set for Zodiac (§4.5) per the
   matrix §5 minimum (crawler auth config).
3. **The RAG engine is a substantive build.** Zodiac is a graphical RAG engine
   (pre-graphing + vector-embedding) plus web crawlers — a data-producing
   service, not a thin connector (`docs/architecture-overview.md` §5.3). The
   pre-graphing and vector-embedding pipeline (§4.2) is the dominant
   implementation risk; it is feasible but must be pinned before a TestWriter
   can derive embedding-failure states (§6).
4. **Remote availability is a first-class concern.** Because Zodiac is remote,
   its availability (and the availability of the crawlers it depends on) is a
   contract-level concern, not an edge case. The fail-states in §6 (crawler
   blocked, remote unavailable, vector-embedding failure) are first-class
   contract states.

**Conclusion.** Zodiac is feasible as specified. The one OPEN item (MCP surface)
is a documentation/contract-resolution task, not an architectural blocker; the
PROVISIONAL MCP pins in this contract keep the TestWriter unblocked. The RAG
pipeline and remote-availability semantics are the substantive design work and
are pinned here (§4.2, §6).

---

## 4. Behavior contract

This is the concrete contract a TestWriter can derive states and fail-states
from. Section numbering is referenced throughout the rest of this document.

### 4.1 The web-crawler model

Zodiac integrates **web crawlers** that fetch non-local information (dependency
packages, current web data) (`docs/architecture-overview.md` §4.3). A **crawl**
is a unit of web-fetching work that produces raw source material for the RAG
pipeline (§4.2).

**Crawl identity.** Each crawl has a stable **crawl id** (a string, unique
within a Zodiac instance) and a **target** (the URL or package identifier being
crawled). The crawl id is the idempotency key for crawl operations (§4.1.2).

**Crawl states.** A crawl is in exactly one of:
- **PENDING** — queued, not yet started.
- **RUNNING** — fetching is in progress.
- **SUCCEEDED** — fetching completed; raw material was produced and handed to
  the RAG pipeline (§4.2).
- **FAILED** — fetching failed (see §6, FS-1 crawler blocked, FS-2 remote
  unavailable).
- **CANCELLED** — aborted before completion; no raw material produced.

**Crawl metadata.** Each crawl carries: crawl id, target, source type
(`dependency` | `web`), trigger (`manual` | `scheduled` | `query-driven`),
started-at, finished-at, current state, and a result summary (item count,
embedding count) when SUCCEEDED.

**Crawl authorization.** Crawler authentication/authorization configuration is a
**security-configuration feature** and is **GUI-only** (D4 carve-out,
`docs/integration-matrix.md` §5). It is NOT exposed through MCP (§4.5, §6.7).

#### 4.1.1 Crawl trigger

- **Manual:** a user triggers a crawl through the GUI or MCP (§4.5).
- **Scheduled:** a crawl runs on a configured schedule (a security/ops
  configuration concern; schedule configuration is GUI-only).
- **Query-driven:** a query that finds no pre-graphed data for its target may
  trigger a crawl to fetch it (see §4.3.2, FS-3).

#### 4.1.2 Crawl idempotency

A crawl is **idempotent per crawl id**: re-triggering the same crawl id while a
crawl for that id is PENDING or RUNNING is a no-op that returns the existing
crawl without starting a second fetch. A crawl id that already SUCCEEDED may
be re-triggered to **refresh** the data (a new fetch replaces the stored
pre-graphed/embedded data for that target, §4.2). A FAILED or CANCELLED crawl
id may be re-triggered to retry.

### 4.2 The RAG engine (pre-graphing + vector-embedding)

Zodiac is a **graphical RAG engine** that **pre-graphs** and **vector-embeds**
crawled data so it can reply to queries with pre-graphed, vector-embedded data
(`docs/architecture-overview.md` §4.3). The pipeline runs on SUCCEEDED crawl
raw material.

**Pre-graphing.** The raw material is parsed into a **graph** (nodes and
edges) representing the crawled information — e.g. a dependency package's
metadata, its dependencies, and their relationships. Edges are **typed** by
relationship type (e.g. `depends_on`, `dev_depends_on`); the graph is a
**directed graph** over which deterministic transitive traversal is defined
(§4.3.1). The graph is the "pre-graphed" form that makes the data queryable as
a graph.

**Vector-embedding.** The raw material (and/or the graph nodes) is embedded
into a **vector store** for similarity search. Each embedded item carries a
stable **embedding id** and a reference to its source crawl id.

**RAG store states.** The RAG store for a target is in exactly one of:
- **EMPTY** — no pre-graphed/embedded data for the target (query returns no
  results, §4.3.2, FS-3).
- **READY** — pre-graphed and vector-embedded data is available for the target.
- **STALE** — the data is present but older than the configured freshness
  threshold (a query may still return it, flagged as stale, §4.3.2).
- **REFRESHING** — a refresh crawl is in progress; the previous data remains
  queryable until the refresh completes.

**Embedding failure.** If vector-embedding fails for a SUCCEEDED crawl's raw
material, the crawl is marked FAILED and the RAG store for that target is not
updated (see §6, FS-4 vector-embedding failure).

#### 4.2.1 Parent-child retrievers (crawl → raw-material → embedded-chunks)

The RAG pipeline has a **three-level parent-child hierarchy**: a **crawl**
(parent) → its **raw material** (intermediate) → the **embedded chunks**
(children). Each embedded item (child) carries a pointer to its parent
raw-material/document and to its source crawl id (§4.2). This is the
parent-child retriever pattern (`parent-child-retrievers` report): retrieve at
the child (embedded-chunk) granularity for precision, and return the parent
graph/document for context.

**Parent expansion.** `expand: 'parent'` (§4.3.1) returns the parent
graph/document for a matched embedded item. The returned parent carries the
`stale` flag of the child (§4.3.2, §6.11): a child retrieved from a STALE RAG
store expands to a parent marked `stale: true`, so the generator does not trust
stale content.

#### 4.2.2 Graph enrichments (entity resolution/dedup, D2 cost budget)

An **ingestion-time** pass that **merges duplicate entities across crawled
sources** (e.g. the same package referenced under different names or versions)
so the pre-graph does not fragment a single concept across many nodes. This is
scoped to **entity resolution/dedup** only (the highest-value enrichment for
Zodiac's graph-construction surface, per the `graph-enrichments` report).

**D2 cost budget.** The enrichment pass runs on a **local LLM** with a **D2
cost budget** — a bounded token/latency allowance per enrichment pass. If the
budget is exceeded, the pass fails with `EnrichmentBudgetExceeded` (§6.15) and
the pre-graph is left un-enriched (the crawl's raw material is still queryable
in its un-enriched form).

**Distinct from D4 GraphER query-time reranking (PARKED).** This enrichment
pass is **explicitly distinct** from D4 GraphER-style **query-time reranking**
(graph-based enrichment + reranking at query time). Query-time reranking is
**PARKED** — it is NOT part of this contract. Only the ingestion-time entity
resolution/dedup pass is pinned here.

### 4.3 The query-reply surface (to Astrographer)

Zodiac replies to queries from Astrographer with pre-graphed, vector-embedded
data (edge #1, mechanism `MCP` / `AUGUR`) (`docs/integration-matrix.md` §3.2
#1). This is Zodiac's primary outbound surface.

#### 4.3.1 Query shape

A query carries: `query` (string), `target` (optional, the specific dependency
package or web target), `mode` (`graph` | `vector` | `hybrid`), `limit`
(optional, result cap), `timeout` (optional, response deadline), `traversal`
(optional, `'none'` | `'transitive'`, default `'none'`), `relationshipTypes`
(optional, array of relationship-type strings, e.g. `['depends_on']`),
`maxHops` (optional, positive integer hop cap), `expand` (optional, `'none'` |
`'parent'`, default `'none'`).

**Transitive traversal (`traversal: 'transitive'`).** When set, the query
returns the **deterministic transitive closure** over the pre-graphed
dependency graph (§4.2) along the specified `relationshipTypes` (default: all
relationship types), up to `maxHops` hops. This is a **deterministic local
walk** over the pre-graphed graph — it is **NOT LLM-generated** and requires no
graph database or query language (D2). It returns the reachable subgraph from
the matched target(s). Fail-states: `HopLimitExceeded` (§6.13) when `maxHops`
is exceeded; `CycleDetected` (§6.14) when a cycle is encountered during the
walk.

**Parent expansion (`expand: 'parent'`).** When set, each matched embedded item
is expanded to its parent graph/document (§4.2.1), carrying the `stale` flag.

#### 4.3.2 Query result

- **Graph mode:** returns the pre-graphed subgraph for the target (nodes and
  edges). When `traversal: 'transitive'` (§4.3.1), returns the reachable
  subgraph along the specified `relationshipTypes` up to `maxHops`.
- **Vector mode:** returns the top-`limit` vector-embedded items by similarity
  to the query.
- **Hybrid mode:** returns a merged result combining graph and vector matches
  via **RRF-style rank fusion** — the pinned merge rule (§4.3.2.1).

**Result shape:** `results` (array of `{ type: "graph" | "vector", itemId,
snippet, sourceCrawlId, stale: boolean, citations, trace }`), `query` (echo of
the input query), `target` (echo of the input target, if any).

- **`citations`** — the **grounding set**: `[{ itemId, sourceCrawlId }]`. The
  set of items the result is grounded on.
- **`trace`** — the **retrieval path**:
  - **graph/hybrid mode:** `[{ from: itemId, to: itemId, edge: <relationship
    type>, sourceCrawlId }]` — the edges walked to reach the result.
  - **vector mode:** `{ mode: 'vector', sourceCrawlId }`.

#### 4.3.2.1 Hybrid merge — RRF-style rank fusion (pinned)

The hybrid merge combines graph and vector matches by **Reciprocal Rank Fusion
(RRF)**. Each candidate item `d` receives a score

    RRF(d) = Σ_{r ∈ R} 1 / (k + rank_r(d))

where `R` is the set of ranked lists (the graph list and the vector list),
`rank_r(d)` is the 1-based rank of item `d` in list `r`, and `k` is a fixed
constant (default `k = 60`). The final result set is the top-`limit` items by
descending RRF score; ties are broken deterministically by `itemId` ascending.
This is the **exact merge rule** — a TestWriter can derive the merged ordering
from the two input lists.

#### 4.3.2.2 Trace availability

Every **graph/hybrid** result MUST carry a `trace`. A graph/hybrid result
without a `trace` is a fail-state (`TraceUnavailable`, §6.12). Vector results
carry the vector-mode trace object `{ mode: 'vector', sourceCrawlId }`.

**Empty result set.** A query with no matching pre-graphed/embedded data
returns an empty `results` array. This is a **valid state, not an error** (see
§6, FS-3). If the query is query-driven (§4.1.1), an empty result may trigger a
crawl to fetch the target; the reply then reports the crawl as pending rather
than returning an empty set.

**Stale data.** A query that returns data from a STALE RAG store (§4.2) marks
each returned item `stale: true`. Stale results are a valid state, not an
error.

#### 4.3.3 Augur reply event (`zodiac.query.reply`)

When the reply to an Astrographer query travels over Augur (edge #1, mechanism
`AUGUR`), Zodiac publishes a **`zodiac.query.reply`** event. **Provisional
shape:** payload `{ query, target?, results: [{ type: "graph"|"vector", itemId,
snippet, sourceCrawlId, stale, citations, trace }], correlationId }` —
`query`/`target` echo the input query, `results` is the query result set
(§4.3.2) including the `citations` and `trace` fields, and `correlationId`
links the reply to the originating query. Astrographer subscribes to this event
(§5.8 of the Astrographer contract). The exact event schema is owned by the
Augur contract (FLAG F2, §7.1).

### 4.4 Remote/backend deployment (D2-CLARIFICATION)

Zodiac is a **remote/backend** service in Layer 3 (the interconnection layer)
(`docs/architecture-overview.md` §5.3). It is a **substantive data-producing
service (a remote RAG engine), not a pure connector** — its contract is that of
a remote application, not a transport (`docs/architecture-overview.md` §5.3).

**Remote-only justification (D2-CLARIFICATION).** "If it can be local, it
should be local" does not preclude optional remote/cloud/as-a-service features;
remote-only features are acceptable when the design case requires them for
maximal utility (`docs/decisions.md`). Zodiac's entire value is supplying
non-local data (dependency packages, current web data) that a purely local
Astrographer cannot obtain — so Zodiac is remote/backend by design, and this is
the design case that justifies remote-only features.

**Additive (D2).** Zodiac is **additive**: it is never required for
Astrographer's core local function. A local Astrographer works standalone and
gains utility when connected to Zodiac (`docs/architecture-overview.md` §5.3).
Zodiac's unavailability must not break Astrographer's core local function (see
§6, FS-2 remote unavailable).

**Managed-service Phase-1.** Per MANAGED-SERVICE-PHASING, Zodiac is a
**Phase-1 managed-service component** (remote/backend) (`docs/decisions.md`).
The managed service is the "pay for maximum utility" option for users who do
not want to self-host the full stack (`docs/integration-matrix.md` §4.1).

### 4.5 MCP surface (D4)

D4 requires MCP-GUI parity for every non-security feature. The exact MCP surface
is OPEN (`docs/pending.md` #2). **PROVISIONAL MCP surface** (to be reconciled
when #2 resolves):

| MCP tool | Signature (provisional) | Maps to | Carve-out |
| --- | --- | --- | --- |
| `zodiac_query` | `(query: string, target?: string, mode?: "graph"\|"vector"\|"hybrid", limit?: number, timeout?: number, traversal?: "none"\|"transitive", relationshipTypes?: string[], maxHops?: number, expand?: "none"\|"parent") → QueryResult` | Query-reply (§4.3) | — |
| `zodiac_crawl` | `(target: string, source_type: "dependency"\|"web", trigger?: "manual"\|"query-driven") → Crawl` | Crawl trigger (§4.1.1) | — |
| `zodiac_crawl_status` | `(crawl_id: string) → Crawl` | Crawl status (§4.1) | — |
| `zodiac_rag_status` | `(target: string) → RagStoreStatus` | RAG store status (§4.2) | — |
| `zodiac_enrich` (PROVISIONAL) | `(target: string) → EnrichmentResult` | Graph enrichment (§4.2.2) | — |

**PROVISIONAL extension (MCP-SURFACE-DEFERRED).** The `zodiac_query` params
`traversal`, `relationshipTypes`, `maxHops`, and `expand`, and the optional
`zodiac_enrich` tool, are **PROVISIONAL** per decision MCP-SURFACE-DEFERRED
(`docs/decisions.md`). They are reconciled when `docs/pending.md` #2 resolves.

**Security-configuration carve-out (RESOLVED — decision D4-CARVEOUT-SCOPE).**
The following are **GUI-only** and have **no MCP tool**: crawler authentication/authorization
configuration, crawler credentials, and schedule configuration. This is the
minimum carve-out set for Zodiac per `docs/integration-matrix.md` §5 (crawler
auth config) + per-tool additions.

**Parity rule.** Every non-security feature in §4.1–§4.4 has a GUI form and an
MCP form. A feature reachable through only one surface is a D4 violation and a
review finding (`docs/integration-matrix.md` §5).

---

## 5. Integration contract

Each of Zodiac's directed edges from `docs/integration-matrix.md` §3.2, with
mechanism and value. Direction is as recorded in the matrix.

### 5.1 #1 — Zodiac → Astrographer (data, `MCP` / `AUGUR`, PLANNED)

**Mechanism.** Zodiac answers Astrographer queries with pre-graphed,
vector-embedded data crawled from the web (dependency packages, non-local
information) (`docs/integration-matrix.md` §3.2 #1). The reply travels over the
MCP surface (`MCP`) or as an event on Augur (`AUGUR`). Zodiac's reply-side
contract is §4.3 (the query-reply surface).

**Value.** Enriches Astrographer's RAG with external, current data that a
purely local Astrographer cannot obtain (`docs/integration-matrix.md` §3.2 #1;
`docs/architecture-overview.md` §7). This is the flagship Zodiac flow
(`docs/integration-matrix.md` §6.1: Zodiac crawls a dependency package,
pre-graphs + vector-embeds it, and replies to an Astrographer query).

**Parity.** Query builder, crawl triggers, and result review on the GUI; query
and crawl MCP tools on the MCP surface. **Carve-out:** crawler auth config is
GUI-only (`docs/integration-matrix.md` §5, §4.5).

### 5.2 #7 — Solomon ↔ Zodiac (search, `SOLOMON`, PLANNED)

**Mechanism.** Solomon links and searches across Zodiac instances
(`docs/integration-matrix.md` §3.2 #7). A Zodiac instance linked to a Solomon
peer is searchable via `solomon_search` with `instanceTypes` including
`zodiac` (`docs/specs/solomon.md` §5.1). Peer auth starts with a suite-internal
identity + intranet-only/single-instance mode (SOLOMON-TRUST-PHASING,
`docs/decisions.md`).

**Value.** Cross-instance access to Zodiac's web-crawled, pre-graphed,
vector-embedded data — Zodiac's data becomes part of a searchable whole across
instances (`docs/integration-matrix.md` §4.2 Solomon). Zodiac's own query-reply
contract (edge #1) is unchanged; Solomon is an additional cross-instance search
surface (`docs/specs/solomon.md` §5.1).

**Parity.** Peer-network/search UI on the GUI; search MCP tool on the MCP
surface. **Carve-out:** peer auth is GUI-only (`docs/integration-matrix.md`
§5).

### 5.3 Edge summary

| Edge | Direction | Mechanism | Zodiac's side | Carve-out |
| --- | --- | --- | --- | --- |
| #1 | Zodiac→Astrographer | `MCP`/`AUGUR` | §4.3 query-reply | crawler auth GUI-only |
| #7 | Solomon↔Zodiac | `SOLOMON` | searchable via `solomon_search` | peer auth GUI-only |

**Augur surface (limited).** Zodiac does not enumerate a per-tool Augur
fan-out (publish/subscribe set) like the local apps (Astral, Emerald) do. Its
only Augur surface is the `zodiac.query.reply` event it publishes to answer an
Astrographer query over the `AUGUR` mechanism (edge #1, §4.3.3); it subscribes
to no suite events. The exact event schema is owned by the Augur contract
(FLAG F2, §7.1).

---

## 6. Fail-states

Every documented fail-state, with the condition and the resulting behavior. A
TestWriter can derive a test per row.

### 6.1 Crawler blocked
**Condition:** a web crawler is blocked from fetching its target (e.g. robots
denial, HTTP 403/429, network-level block) (§4.1).
**Result:** the crawl transitions to FAILED; no raw material is produced; the
RAG store for the target is not updated. `zodiac_crawl_status` reports FAILED.

### 6.2 Remote unavailable
**Condition:** Zodiac (the remote RAG service) is unreachable from Astrographer,
or the crawlers Zodiac depends on are unreachable (§4.4).
**Result:** a query from Astrographer **degrades to local-only results** — it
returns Astrographer's local results, not an error (see the Astrographer
contract §5.7). A **direct Zodiac client** (not Astrographer's query path) fails
with a remote-unavailable error. Astrographer's core local function is
unaffected (Zodiac is additive, D2). A crawl whose fetch depends on an
unreachable remote transitions to FAILED.

### 6.3 Query with no results
**Condition:** a query has no matching pre-graphed/vector-embedded data (RAG
store EMPTY) (§4.3.2).
**Result:** the query returns an empty `results` array. This is a **valid state,
not an error**; `zodiac_query` does NOT throw. If the query is query-driven
(§4.1.1), it may trigger a crawl and report the crawl as pending instead of
returning an empty set.

### 6.4 Vector-embedding failure
**Condition:** vector-embedding fails for a SUCCEEDED crawl's raw material
(§4.2).
**Result:** the crawl is marked FAILED; the RAG store for the target is not
updated; the pre-graph (if produced) is not made queryable without its
embeddings. `zodiac_crawl_status` reports FAILED.

### 6.5 Empty/whitespace query
**Condition:** `zodiac_query` called with an empty or whitespace-only `query`
(§4.5).
**Result:** `zodiac_query` throws.

### 6.6 Invalid mode
**Condition:** `zodiac_query` called with a `mode` outside
`graph`/`vector`/`hybrid` (§4.5).
**Result:** `zodiac_query` throws.

### 6.7 MCP access to security configuration
**Condition:** an MCP call attempts to reach a security-configuration feature
(crawler auth/authorization config, crawler credentials, schedule config)
(§4.5).
**Result:** the MCP tool does not exist / is not exposed; the call fails with a
"not available via MCP" error. This is the D4 carve-out, not a defect.

### 6.8 Invalid limit/timeout
**Condition:** `zodiac_query` called with `limit` ≤ 0 or `timeout` ≤ 0 (§4.5).
**Result:** `zodiac_query` throws.

### 6.9 Unknown crawl id
**Condition:** `zodiac_crawl_status` called with a `crawl_id` that does not
exist (§4.5).
**Result:** the tool throws.

### 6.10 Invalid crawl target
**Condition:** `zodiac_crawl` called with an empty/whitespace `target` or an
invalid `source_type` (§4.5).
**Result:** `zodiac_crawl` throws.

### 6.11 Stale data returned
**Condition:** a query returns data from a STALE RAG store (§4.2).
**Result:** the returned items are marked `stale: true`. This is a **valid
state, not an error**; `zodiac_query` does NOT throw.

### 6.12 TraceUnavailable
**Condition:** a graph/hybrid query result is produced without a `trace`
(§4.3.2.2).
**Result:** the query fails with `TraceUnavailable`; `zodiac_query` throws. A
graph/hybrid result without a trace is a contract violation, not a valid state.

### 6.13 HopLimitExceeded
**Condition:** a `traversal: 'transitive'` query (§4.3.1) exceeds `maxHops`
during the deterministic walk.
**Result:** the query fails with `HopLimitExceeded`; `zodiac_query` throws. The
reachable subgraph is not returned.

### 6.14 CycleDetected
**Condition:** a `traversal: 'transitive'` query (§4.3.1) encounters a cycle in
the pre-graphed dependency graph during the walk.
**Result:** the query fails with `CycleDetected`; `zodiac_query` throws. The
walk does not loop indefinitely.

### 6.15 EnrichmentBudgetExceeded
**Condition:** the ingestion-time graph-enrichment pass (§4.2.2) exceeds its D2
cost budget (bounded token/latency).
**Result:** the enrichment pass fails with `EnrichmentBudgetExceeded`; the
pre-graph is left un-enriched (the crawl's raw material remains queryable in
its un-enriched form). `zodiac_enrich` (if exposed) reports the failure.

### 6.16 Invalid traversal/expand/relationshipTypes/maxHops (extended ValidationError)
**Condition:** `zodiac_query` called with a `traversal` outside
`'none'`/`'transitive'`, an `expand` outside `'none'`/`'parent'`, a
`relationshipTypes` entry that is not a non-empty string, or a `maxHops` that
is not a positive integer (§4.5).
**Result:** `zodiac_query` throws (extended `ValidationError`).

---

## 7. Gaps + costs-benefits

The two OPEN top-level questions that block finalization of this contract, and
the cost/benefit of resolving each.

### 7.1 MCP surface (`docs/pending.md` #2)
**Gap.** The exact MCP tool set per tool is not enumerated. This contract pins a
PROVISIONAL MCP surface (§4.5) for D4 parity.
**Cost of resolving.** Enumerating the final MCP tool set and signatures across
all tools; reconciling the provisional names in §4.5.
**Benefit.** Makes D4 parity verifiable; lets a TestWriter derive the MCP
fail-states (§6.5–§6.10) and the parity rule (§4.5) against a stable surface.

### 7.2 D4 security-configuration carve-out scope — RESOLVED (decision
D4-CARVEOUT-SCOPE)
**Status.** The precise set of "security configuration features" blocked from MCP
is the minimum set (Firmament auth, Augur broker creds, TLS/secret management) +
per-tool additions. This contract pins the minimum set for Zodiac
(crawler auth/authorization config, crawler credentials, schedule config)
(§4.5). This resolves `docs/pending.md` #10.
**Remaining work.** Confirm the Zodiac-specific set is consistent with the
matrix §5 minimum.
**Benefit.** Removes ambiguity about which features are legitimately GUI-only
(§6.7); prevents false D4-violation findings; finalizes the crawler
configuration boundary (§4.1).

### 7.3 Other deferred items (not blocking this contract)
- **Enterprise-broker mapping** — **RESOLVED** (decision BROKER-MAPPING:
  topic-per-channel mapping, Augur is the translation boundary). It is owned by
  the Augur contract; it affects edge #1's `AUGUR` mechanism only when the Augur
  contract exists, and does not block Zodiac's core RAG contract.
- **Graph-push format** — **RESOLVED** (decision GRAPH-PUSH-FORMAT). It is
  owned by the Astrographer/Astral/Emerald contracts; Zodiac's reply to
  Astrographer is pre-graphed/vector-embedded data, not a Provident graph push,
  so it does not affect Zodiac's core contract.

### 7.4 Query-driven graph traversal (GAP-8) — RESOLVED
**Status.** The research note's GAP-8
(`docs/research/graph-rag-when-vectors-arent-enough-research-notes.md` §5) —
"Zodiac `mode: graph` is a static subgraph dump, not dynamic graph query
generation" — is **RESOLVED** by this change. §4.3.1 adds `traversal:
'transitive'` (deterministic transitive closure over the pre-graphed dependency
graph, NOT LLM-generated), `relationshipTypes`, and `maxHops`; §4.3.2 returns
the reachable subgraph. The parent-child retrievers (§4.2.1) and graph
enrichments (§4.2.2) are also pinned here.
**Remaining work.** None for the traversal itself. The D4 GraphER query-time
reranking remains PARKED (§4.2.2).

---

## 8. Cross-reference index

- Component registry: `docs/architecture-overview.md` §4.3 (Zodiac), §4.2 (Astrographer, Solomon).
- Layering: `docs/architecture-overview.md` §5.3 (Zodiac in Layer 3, a remote/backend service, not a pure connector).
- Cross-cutting principles: `docs/architecture-overview.md` §6 (D1–D4).
- Integration summary: `docs/architecture-overview.md` §7 (Zodiac → Astrographer, Solomon cross-instance search).
- Open questions: `docs/architecture-overview.md` §8; `docs/integration-matrix.md` §7; `docs/pending.md` #2.
- Directed edges: `docs/integration-matrix.md` §3.2 #1/#7.
- Interconnection design: `docs/integration-matrix.md` §4.2 (Zodiac — remote RAG companion).
- MCP-GUI parity + carve-out: `docs/integration-matrix.md` §5.
- Flow examples: `docs/integration-matrix.md` §6.1 (dependency-package wiki flow).
- Decisions: `docs/decisions.md` D2-CLARIFICATION, MANAGED-SERVICE-PHASING, D4, SOLOMON-TRUST-PHASING, D4-CARVEOUT-SCOPE.
- Sibling contract: `docs/specs/solomon.md` §5.1 (edge #7 Solomon↔Zodiac).
