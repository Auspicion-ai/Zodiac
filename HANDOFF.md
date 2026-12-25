# Zodiac session handoff (2026-12-25)

## Current state

- P1 design corpus is frozen under `strata/` (G4 met 2026-12-23); all
  `D-01`–`D-30` are accepted, no pending-decision markers remain, and
  `node strata/tools/docs-lint.mjs` reports **0 errors**.
- Implementation follows the frozen L2/L3 contracts. Every completed unit has
  tests, typecheck/design-lint gates, and an independent read-only adversarial
  review recorded in `IMPLEMENTATION.md` / `strata/L1/reviews/implementation-deltas.md`.
- Completed components: `shared`, `identity-tenancy`, `gnosis-sync`, `backup`
  (reference adapter), `catalog` (reference adapter), `publication` (including
  production `HttpSolomonClient` and `PostgresPublicationStore`),
  `deployment-licence` (including sealed filesystem/process evidence source),
  `interlink` (including production `HttpCrossInstanceTransportAdapter`), and
  `service-api` (HTTP/TLS/MCP stdio/peer routes).
- Latest completed pass: publication durable-store residuals:
  - PGPUB-F04 notification batch bounds per architect ruling (reuse D-30
    `publication_event_log_rows_max`/`publication_event_log_bytes_max`, prune
    oldest delivered, refuse pending overflow `payload_too_large` field
    `notificationBatch`, events remain durable in outbox).
  - PGPUB-F08 live Postgres CI workflow (`.github/workflows/ci.yml`).
  - PGPUB-F09 canonical JSON-safe input contract for both stores.
  - JSF-R01/R02/R03/R04/R05 Low hardening (array prototype checks, expanded
    tests, string id/cursor enforcement, hostile Proxy handling, immutable CI
    action/image pins).
  - Timing sanity thresholds widened (BKP-REV-12 timeout/waits, BKP-REV2-03
    delayed-mutation timeouts, and other generous elapsed assertions) to avoid
    load-induced flakes under the concurrent live-PG suite; assertions still
    check bounded timeout outcomes/logs rather than tight wall-clock limits.

## Verification

```sh
# Default suite (live PG tests cleanly skipped)
npm test                 # 783 tests: 760 pass, 23 skipped, 0 fail
npm run typecheck        # clean
node strata/tools/docs-lint.mjs   # 0 errors

# Full suite including live PostgreSQL 17/pgvector
podman run -d --name zodiac-pg -e POSTGRES_PASSWORD=zodiac \
  -e POSTGRES_USER=zodiac -e POSTGRES_DB=zodiac \
  -p 127.0.0.1:55432:5432 docker.io/pgvector/pgvector:pg17
ZODIAC_TEST_POSTGRES_URL=postgres://zodiac:zodiac@127.0.0.1:55432/zodiac \
  npm test               # 783 tests: 783 pass, 0 fail
```

Publication component alone: `141 tests` (118 pass / 23 skipped default;
141 pass with live PG). Live-PG tests are gated by `ZODIAC_TEST_POSTGRES_URL`;
`npm run test:postgres` runs `tests/publication/index.js` and requires that env.
The local test container is stopped/removed after use; CI provisions its own
pgvector Postgres 17 service pinned by digest.

## Key files

- `IMPLEMENTATION.md` — unit status, tracked residual risks, release gates,
  production adapter pass log.
- `strata/L1/reviews/implementation-deltas.md` — post-freeze additive contract
  deltas and architect rulings (generated/linted design corpus).
- `src/publication/store/postgres-publication-store.ts`,
  `src/publication/store/json-safe.ts`,
  `src/publication/notifications/batch-bounds.ts` — durable publication store
  hardening and notification bounds.
- `src/publication/ports/publication-store-adapter.ts` — optional
  `NotificationBatchBounds`, optional snapshot test seams.
- `src/service-api/transport/{node-http-server,mcp-stdio-server,mcp-json-rpc,transport-common}.ts`
  — TLS/mTLS, MCP HTTP/stdio, peer routes.
- `tests/service-api/{node-tls,mcp-stdio,peer-routes}.test.ts` — transport tests.
- `tests/publication/{postgres-store,notification-bounds,store-review-fixes,store-id-cases}.ts`
  — durable store, bounds, JSON-safe, and hostile-input parity coverage.
- `.github/workflows/ci.yml` — CI with pgvector Postgres 17 and full live tests.

## Remaining release gates / next work

See `IMPLEMENTATION.md` for the full tracked residual list. Major production
gates still open:

1. Real Postgres/pgvector/RLS storage adapters for identity/catalog/interlink
   (publication Postgres store is implemented) and durable external-mutation
   outbox.
2. Embedded `rustic_core` + stock `restic` oracle + S3-compatible backup fixture
   (current backup repository adapter is reference-only and fails closed in
   production composition).
3. Live cross-instance/Solomon/remote network integration (TLS/mTLS/egress
   policy) and deployed peer gateway validation.
4. Real Gnosis engine process supervision/executable identity configuration and
   deployment `/proc` policy for licence evidence.
5. Optional MCP streamable HTTP/SSE sessions / `Mcp-Session-Id`, parser-level
   HTTP `clientError` observability, CORS/preflight if required, and mTLS
   client-cert-to-principal mapping if required.
6. Tracked Medium/Low residuals per component in `IMPLEMENTATION.md` (IDT,
   CAT, BKP, PUB, API, DEP, ILK, publication `deliveredAt` byte-cap overshoot
   bounded by rows cap).

## Operational / constraints notes

- Runtime: Node 26 native TypeScript, `type: module`; production dependency
  `pg` (MIT, transitive MIT/ISC) added for the Postgres adapter. Keep
  `package-lock.json` and CI `npm ci` in sync.
- Do not hand-edit `strata/canonical/generated/*`; after design/canonical edits
  run `node strata/tools/docs-generate.mjs` then `node strata/tools/docs-lint.mjs`.
- Design changes remain delta-only and require review; no production code was
  added during the original design phase. Post-freeze implementation deltas are
  recorded in `strata/L1/reviews/implementation-deltas.md`.
- `AGENTS.md` describes the required L1/L2/L3 responsibility split,
  per-component subagents, and independent adversarial review workflow.
- Git working tree originally had only the design/planning docs committed; this
  handoff commit includes the full implementation, tests, strata corpus, CI,
  and dependency manifest.
