# Zodiac design corpus (`strata/`)

This corpus is the design-phase record for Zodiac. It follows the suite's
L1/L2/L3 design process: L1 owns direction and cross-cutting decisions, each
L2 subdivision owns one interface boundary, and each L2's `L3/` owns
implementation design, unit cases and attack surface.

**Status:** P1 (backup, remote search, cross-wiki interlinking) design corpus is
**frozen (G4 met 2026-12-23)** after all `D-01`–`D-30` rulings were accepted and
applied; `docs-generate` + `docs-lint` are clean (0 errors). P3 (crawl/mine RAG
engine) remains deferred in `docs/specs/zodiac.md`. No production code is part
of this phase; implementation starts only after freeze with red→green→verify
and independent adversarial verification.

## Layout

- `strata/L1/` — project plan, decisions, module map, E2E plan, global attack
  surface, oracle/exceptions, review process, L3 authoring guide, review/delegation log.
- `strata/L2/<component>/` — one subdivision each:
  `interface.md`, `detailed-plan.md`, `integration-cases.md`, and `L3/`
  with `design.md`, `unit-tests.md`, `attack-surface.md`.
- `strata/canonical/` — single source of truth for product contracts,
  refusals, limits, decisions, component registry, global attack vectors,
  batteries, provider ports, fault points and retired tokens.
- `strata/canonical/generated/` — generated markdown views; never hand-edit.
- `strata/tools/` — deterministic generator and lint (`docs-generate.mjs`,
  `docs-lint.mjs`).

## Canonical facts

Shared enumerations and censuses live in `strata/canonical/*.json`; they are
rendered to `strata/canonical/generated/` and injected into L1/L2 documents as
a generated reference block. Do not copy the censuses into prose.

Run after any canonical or L1/L2 document edit:

```sh
node strata/tools/docs-generate.mjs
node strata/tools/docs-lint.mjs
```

The freeze gate requires the generator clean, lint exit 0 with zero errors, no
unexplained Blocker/High finding, and no stale pending-decision marker.

## Source documents

- `docs/design-notes-2026-12-22.md` — planning notes and rulings (not a frozen contract).
- `docs/gnosis-required-contract.md` — Zodiac's required Gnosis interface.
- `docs/specs/zodiac.md` — P3 deferred crawl/mine contract (§0 reconciliation).
