# The contract Zodiac requires from Gnosis

This is Zodiac's side of the interface: what the engine **must provide**, what it
**guarantees** that this project relies on, and what this project **must not
assume**. It is the input to a Gnosis feature request wherever an item is not yet
landed.

Authority: Gnosis `docs/specs/engine-wire-contract.md`, `docs/specs/gnosis.md`, and
the two gate-1 proposals `wiki-export-review.md` and
`wiki-compilation-settings-review.md`. Where this document and a Gnosis contract
disagree, the Gnosis contract wins.

## 1. Status at a glance

| Capability | Status in Gnosis | Needed for |
| --- | --- | --- |
| `GET /changes` with cursor + retention floor + `resync_required` | **LANDED** | incremental sync from a local instance |
| No document→bytes compiler (the refusal) | **LANDED** as §14.12 | knowing that compilation is *not* the engine's |
| Per-wiki graph export (`GET /wikis/:id/export`) | **PROPOSED**, gate 1 closed, not implemented | backup, catalog rebuild, local pull |
| Per-wiki opaque settings record (3 routes) | **PROPOSED**, gate 1 approved, not implemented | consumer compile policy (e.g. Emerald) if it does not live here |
| Per-wiki import / restore | **NOT PROPOSED** — required next step | making a backup restorable |
| Per-document body cap | **NOT PRESENT** (Gnosis P-1 open) | a byte bound on an export page |

## 2. Must provide

### 2.1 The per-wiki export

`GET /wikis/:id/export?limit=<1..=100>&cursor=<opaque>` — GET-only, plain JSON,
no request body, no F2 envelope, appended **after row 44** as **row 45**.

```
200 { format:"provident-graph/1", format_version:1, wiki_id,
      wiki:{wiki_id,name}, watermark:"<decimal>", limit,
      cursor:"<watermark>:<ordinal>"|null, complete,
      counts:{documents,facts},
      ontology?:{version, registry_schema_version, counts:{…}},   // summary only
      items:[ {kind:"document", document:<the GET /documents/:id result member>},
              {kind:"fact",     fact:<the E1 FactView verbatim>} ] }
400 validation_error · 404 wiki_not_found · 502 engine_error · 503 persistence_unavailable · 401 unauthenticated
200 {retry:true, items:[], complete:false, cursor:<unchanged>}   // watermark retry exhausted
```

Obligations this project relies on:

1. **One snapshot per page.** The `watermark` is the **committed change head** read
   on the page's connection, before and after the content; it is reported only
   when both readings agree. A commit that changes a byte **the watermark claims**
   (items, `counts`) cannot land without moving it. The store-scoped `ontology`
   summary is **outside** that claim and may change while the watermark stands.
2. **Consistency across pages.** A changed watermark means **restart at ordinal 0
   and discard the earlier pages** — never append across watermarks. The engine
   does not splice; the consumer must not either.
3. **Provenance is in the artifact**: wiki, watermark, format version, per-item
   revision. Two exports of an unchanged wiki are byte-identical within one
   process lifetime.
4. **The facts are inline** (one artifact, one watermark), and **unknown item
   `kind`s must be tolerable** — the consumer ignores what it does not know, so
   the stream can grow.
5. **A malformed cursor is a `400`** on this route, deliberately diverging from
   the paged-read family's "uninterpretable ⇒ first page". A silent restart in a
   backup duplicates items; an error does not.

### 2.2 The change feed (incremental sync)

`GET /changes?since=<cursor>` — SSE, cursor-based, with a retention floor:
below the floor the answer is **`resync_required`**, never a silent gap. This is
the mechanism a local instance uses to notice that a published wiki changed, and
the reason Zodiac does not need a push channel into a NAT'd machine.

### 2.3 The settings record (if policy lives in Gnosis)

`POST|GET /wikis/:id/settings`, `POST /wikis/:id/settings/:setting_key/retire`.
Opaque per-wiki settings: the engine validates **structure only** (grammar, JSON
object, 8 KiB, version integer, 16 live keys) and **never interprets** them. An
edit by the same `schemaId` is an **atomic replace**; a different `schemaId` under
a live key is a **409** (ownership transfers by retire + declare). No `/changes`
row; the write's token is the record bookmark, **not** the feed cursor.

## 3. What Gnosis guarantees, and Zodiac relies on

1. **The graph is the single source of truth; every index is derived and
   rebuildable** (`gnosis.md` §4.2.7.2). Zodiac's catalog and backups are
   therefore **derived copies** — never authority, always rebuildable.
2. **One writer per durable store.** The export's watermark mechanism assumes the
   served surface is the only writer.
3. **Reads are side-effect free.** An export writes no `/changes` row, bumps no
   revision and advances no cursor.
4. **Authority is shell-side.** The engine records `caller`/`authorship` and
   enforces no policy; visibility, publication and sharing are **this service's**
   decisions, not the engine's.
5. **Vectors do not leave the instance** through any engine read.
6. **No compile route** (§14.12): the engine will not turn a document into text
   for any consumer schema.

## 4. Must **not** assume

- **No point-in-time read.** `GET /snapshot?revision=` is refused by design; a
  consumer can be "caught up to a watermark", never "consistent as of revision N".
- **No per-document size bound.** One document may be arbitrarily large; a page
  is bounded by item count only until Gnosis adds a write-side cap.
- **No per-wiki visibility in the engine.** A wiki is a graph partition; there is
  no ACL, no publication flag and no user concept to read.
- **No MCP surface.** Gnosis is a pure backend; any MCP tool is the shell's (or
  this service's), and D4 parity is evaluated at the shell.
- **No import.** Export does not imply a way back in; a portable copy is not a
  restore.

## 5. What Zodiac owes Gnosis

- **Consume the published wire contract only** — never link the engine as a
  library. The AGPL boundary and the architecture both depend on the process seam.
- **Treat every export as a derived copy**: never edit it in place, never treat it
  as the engine's state, always carry its watermark.
- **Do not expect compilation**; the consumer compiles (Emerald owns that, and it
  may use the settings record for its policy).
- **Honour the publication flag** in every discovery path, including Solomon's
  fan-out.
- **Report interface gaps as feature requests** with the consumer story stated —
  the export proposal is the template.

## 6. Open items on the Gnosis side that Zodiac waits on

| Item | Blocks | Notes |
| --- | --- | --- |
| **Import** (the counterpart of export) | a restorable per-wiki backup | needs its own contract: id allocation, revision preconditions, fact-key and annotation collisions, constraint validation, document **state** (publish/archive are transitions), fiat attestations arriving without their event chain |
| **Write-side per-document body cap** | a byte bound on an export page | refused as `validation_error`; no new code |
| **§14.14 appendix** | the export route's documentation | lands with the export unit; §14.13 is the settings unit's |
