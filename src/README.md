# Zodiac source layout

Implementation of the frozen P1 design corpus in `strata/`.

- `src/shared/` — cross-component runtime utilities: canonical facts loader,
  `Outcome<T>`, deterministic clock/id seams, validation helpers and redacted
  structured logging.
- `src/<component>/` — one directory per L2 subdivision, matching its frozen
  module map (`ports/`, `authority/`, `storage/`, etc.). Components integrate
  only through the declared ports in `interface.md`; no sibling internals.
- `tests/<component>/` — component unit tests using the built-in Node test
  runner (`node --test`). Tests use deterministic clocks/ids and fixture
  stores; no external network or database is required for unit tests.

Language: TypeScript executed directly by Node 26 native type stripping
(erasable syntax only), type-checked with `tsc --noEmit`.

Commands:

```sh
npm test
npm run typecheck
npm run lint:design
```
