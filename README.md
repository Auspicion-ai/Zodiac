# Zodiac

Remote backup and publish host for Astrographer, Chronicler, and other
Gnosis-backed applications.

## Documents

- **`docs/design-notes-2026-12-22.md`** — the planning record: the eight rulings,
  the phase split, what the four component studies concluded, the shape of the
  service, and the open items.
- **`docs/gnosis-required-contract.md`** — Zodiac's side of the engine interface:
  what Gnosis must provide (per-wiki export, change feed, settings record), what
  it guarantees, what this project must **not** assume, and what Zodiac owes in
  return.
- **`docs/specs/zodiac.md`** — the original per-component contract for the
  crawl/mine RAG engine. It is now the **late-phase (P3)** record; its §0
  reconciles it with the P1 backend planned on 2026-12-22.

## Status

**P1 (backup, remote search, interlinking) is in design.** The Gnosis-side
seams it depends on are proposals at gate 1 (per-wiki export, per-wiki settings
record); neither is implemented, and **import — without which a backup cannot be
restored — is not yet proposed**.

## Licence

AGPL-3.0-only. Every feature must be available to a self-instantiated deployment;
the managed service sells operations, not capability.
