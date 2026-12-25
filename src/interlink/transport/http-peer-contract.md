# Zodiac cross-instance peer HTTP contract (v1)

**Status:** standalone interlink outbound peer transport contract (D-26).
**Owner:** `interlink` (`HttpCrossInstanceTransportAdapter`).
**Inbound peer gateway:** `service-api` implements the six peer routes under
`/v1/peer/published/{targetWikiId}/...` (separate from its user-facing
`/v1/cross-instance/...` compose routes, which require a caller `localWikiId`
and are not peer endpoints). Peer routes are additively documented in
`tests/service-api/COVERAGE.md`; TLS/mTLS/network allowlisting and live
cross-instance deployment tests remain release gates.

## Transport and security policy

- **Outbound only, published-only.** The adapter is called only by interlink's
  outbound transport for published public wikis; no inbound push/callback is
  defined and private/client-encrypted content must never be served.
- **Trusted configuration / no SSRF.** `baseUrl` comes only from trusted
  operator/deployment configuration (never a user-supplied wiki locator, query
  parameter, or catalog payload). The adapter performs no discovery, no
  redirect following (`redirect: 'manual'`), no ambient cookie use
  (`credentials: 'omit'`), and no user-controlled egress.
- **TLS / plain HTTP restriction.** `https://` is required for non-loopback
  peers. Plain `http://` to a non-loopback host is rejected unless the caller
  explicitly opts in with trusted configuration
  `allowInsecureNonLoopback: true` (for example a local trusted TLS-terminating
  proxy). Loopback `http://` peers (`localhost`, `127.0.0.0/8`, `::1`) are
  allowed for local deployment/tests.
- **Egress policy.** Operators own network allowlisting, peer identity, and
  TLS/mTLS certificate trust for the configured peer endpoint. The adapter
  does not bypass operator egress policy.
- **Bounded operation.** Every request is a `POST application/json` over a
  single peer base URL, with an AbortSignal deadline combining the adapter
  timeout (`request_timeout_seconds` maximum, default 30s) and the calling
  interlink core operation-wide remaining deadline. Aborted/timed-out
  requests abort fetch and cancel any response body, including late-resolved
  responses.

## Required request headers

All six operations send:

| Header | Value |
| --- | --- |
| `content-type` | `application/json` |
| `accept` | `application/json` |
| `x-zodiac-peer-contract-version` | `1` (or the validated configured `peerContractVersion`; only `1` is supported) |
| `x-correlation-id` | The operation context's validated `correlationId` (visible ASCII, bounded by `correlation_id_bytes_max`) |
| Peer auth header | Configured `auth` (`authorization: Bearer <token>` default, or e.g. `x-zodiac-peer-token: <token>` via `auth: { header: 'x-zodiac-peer-token', token }`). Token never logged. |

`pathOverrides` may supply deployment-specific path templates, but the default
peer namespace is:

```text
/v1/peer/published/{targetWikiId}/catalog-page
/v1/peer/published/{targetWikiId}/changes
/v1/peer/published/{targetWikiId}/gate
/v1/peer/published/{targetWikiId}/authority
/v1/peer/published/{targetWikiId}/availability
/v1/peer/published/{targetWikiId}/baseline-reset
```

`{targetWikiId}` is a validated logical id, percent-encoded in the path. Path
overrides are validated as safe absolute ASCII paths: malformed percent
escapes, percent-encoded dot segments (`%2e`, `%2e%2e`), encoded separators
(`%2f`, `%5c`), backslashes, control characters and non-ASCII characters are
rejected. Query/hash/credentials in the base URL are rejected.

## Request and response envelopes

Every request body is a closed target-only JSON object (never contains a
caller `localWikiId`). Every response is a JSON envelope:

```json
{ "ok": true, "value": { ... } }
```

or

```json
{ "ok": false, "refusal": "<canonical refusal name>", "field": "...", "subject": "..." }
```

The peer **should** send `x-zodiac-peer-contract-version: 1` on responses; a
present mismatched version is rejected as `internal_error`. The adapter never
echoes raw upstream bodies, paths, headers, or tokens in outcomes or logs.
Response bytes are bounded incrementally in linear time (default
`interlink_copy_max_bytes`, max same), decoded as strict UTF-8, depth-limited
JSON (64), and validated per operation (including target wiki/tenant matching).

## Operations

All paths are relative to the configured peer `baseUrl`.

### 1. `fetchPublishedCatalogPage`

`POST /v1/peer/published/{targetWikiId}/catalog-page`

Request body:

```json
{
  "targetWikiId": "wiki-B",
  "query": { "text": "note", "kinds": ["document"], "itemId": "item-1" },
  "limit": 50,
  "cursor": "opaque-catalog-cursor"
}
```

`query` is a closed non-embedding `CopyQuerySpec` (`text`/`kinds`/`itemId`);
`limit` is within `[1, api_page_size_max]`; cursor is optional opaque non-empty
string. Response value is `CrossInstanceCatalogPage`
(`targetWikiId`, public-only `items`, `nextCursor`, `hasMore`).

### 2. `fetchPublishedChanges`

`POST /v1/peer/published/{targetWikiId}/changes`

Request body:

```json
{
  "targetWikiId": "wiki-B",
  "limit": 50,
  "since": "opaque-published-cursor",
  "targetAccess": { "mode": "capability", "capabilityToken": "opaque-token" },
  "targetTenantId": "tenant-B",
  "targetReference": "reference-0001",
  "bindingScope": "interlink.live_pull"
}
```

Optional fields are omitted when absent. Capability `targetAccess` requires
`targetTenantId`, `targetReference` and `bindingScope`; capability tokens are
rejected if they contain whitespace/control characters or exceed
`capability_token_bytes_max`. Response value is `CrossInstanceChangePage`
(`targetWikiId`, `events`, `nextCursor`, `hasMore`).

### 3. `checkPublicGate`

`POST /v1/peer/published/{targetWikiId}/gate`

Request body:

```json
{ "targetWikiId": "wiki-B", "path": "reference" }
```

`path` is restricted to authority-free public publication gate paths:
`searchability`, `reference`, `citation`, `vector_egress`. Discoverability and
citability are rejected before network; citation is never accepted for
`vector_egress`. Response value is `PublicationGateDecision`
(`allowed: true`, `wikiId`, `path`, `publicationRevision`).

### 4. `fetchTargetAuthority`

`POST /v1/peer/published/{targetWikiId}/authority`

Request body:

```json
{
  "targetWikiId": "wiki-B",
  "targetTenantId": "tenant-B",
  "targetReference": "reference-0001",
  "capabilityToken": "opaque-token",
  "bindingScope": "interlink.reference"
}
```

All five fields are required and forwarded exactly. `capabilityToken` is sent
only in the JSON body, never in URL/query/logs/outcomes. Response value is
`ResolvedAuthority` with matching `wikiId` and `tenantId`.

### 5. `getRemoteAvailability`

`POST /v1/peer/published/{targetWikiId}/availability`

Request body:

```json
{ "targetWikiId": "wiki-B", "targetTenantId": "tenant-B" }
```

Response value is `RemoteAvailabilityDecision`
(`targetWikiId`, `targetTenantId`, `publiclyAvailable`, `tombstoned`,
`publicationRevision`, optional `tombstoneId`), matching the requested target.

### 6. `resetPublishedBaseline` (optional adapter operation)

`POST /v1/peer/published/{targetWikiId}/baseline-reset`

Request body (target-only public baseline read):

```json
{ "targetWikiId": "wiki-B" }
```

The request is target-only. Core-provided `targetAccess`/`targetTenantId`/
`bindingScope`/capability material is ignored and never sent to the peer
(public baseline read; avoids an unverified capability contract gap). Response
value:

```json
{ "targetWikiId": "wiki-B", "headCursor": null, "sequence": 0 }
```

## Refusal mapping

- Canonical interlink/dependency refusal names returned by the peer are
  propagated to `Outcome` unchanged (with safe `field`/`subject` labels only;
  labels matching configured auth/capability secrets are scrubbed).
- Peer protocol/routing refusals `method_not_allowed` and `route_not_found`
  map to canonical `upstream_unavailable` (unusable/misconfigured peer).
- Unknown or malformed refusal envelopes, malformed JSON/UTF-8, over-depth or
  malformed success values map to `internal_error`.
- Network failures, timeouts, redirects (3xx), non-2xx responses without a
  valid refusal envelope, and non-stream/oversized/read failures map to
  `upstream_unavailable` or `payload_too_large` per canonical bounds.
- Closed-shape input validation always runs before any network call and never
  mutates state.

## Inbound peer gateway

`service-api` implements the inbound peer routes for this contract under
`/v1/peer/published/{targetWikiId}/...` as an additive transport surface
(separate from the 78 user HTTP routes / 49 MCP tools), with optional
constant-time peer auth (`peerAuthToken`/`peerAuthHeader`/`peerAuthScheme`;
fail-closed unless explicit `allowUnauthenticatedPeer`), public no-oracle
normalization, availability/revision fences, closed catalog/authority shapes,
and target-only baseline-reset. Live cross-instance deployment, TLS/mTLS, and
network allowlisting remain deployment release gates.
