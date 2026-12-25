# Solomon HTTP JSON contract (`HttpSolomonClient`)

`HttpSolomonClient` (exported as `createHttpSolomonClient(options)` from
`src/publication/index.ts`) implements the publication `SolomonClient` port as
a bounded outbound HTTP adapter. `kind` is `'solomon_http'`; production
composition requires this explicitly recognized production kind (the in-memory
reference adapter and unknown/unmarked adapters are rejected).

Also exported from `src/publication/index.ts`: `HttpSolomonClient`,
`createHttpSolomonClient`, `HttpSolomonClientOptions`, `SolomonClient`,
`SolomonAdvertiseInput`, `SolomonWithdrawInput`, `SolomonAdvertisement`,
`SOLOMON_HTTP_KIND`, `DEFAULT_SOLOMON_ADVERTISE_PATH`,
`DEFAULT_SOLOMON_WITHDRAW_PATH`.

## Configuration

- `baseUrl`: required `http:` or `https:` URL without username/password, query,
  fragment, whitespace/control characters, backslash, or ambiguous `//` path
  segments. Explicit `?`/`#` are rejected even when empty. Requests are built
  from the parsed/normalized URL origin and pathname (including an optional
  base path prefix), never raw string concatenation. Invalid configuration
  throws a generic constructor error with no raw URL/token echoed.
- `timeoutMs`: optional positive integer, default canonical
  `request_timeout_seconds * 1000`; may only tighten the canonical timeout.
- `maxResponseBytes`: optional positive integer, default canonical
  `json_request_body_bytes_max`; may only tighten the canonical bound.
- `fetchImpl`: optional callable `fetch`-compatible implementation
  (validated at construction; default Node built-in `fetch`).
- `advertisePath` / `withdrawPath`: optional absolute paths without query,
  fragment, malformed percent escapes, percent-encoded dot segments, encoded
  separators, empty/dot path segments, whitespace, C0/C1/DEL controls, or
  non-ASCII characters. Defaults: `/discovery/advertise`,
  `/discovery/withdraw`.
- `authToken`: optional bearer-style token in RFC 6750 b64token-compatible
  ASCII characters only (`A-Za-z0-9._~+/=-`), bounded by canonical
  `capability_token_bytes_max`; whitespace, separators, C0/C1/DEL controls and
  non-ASCII are rejected. When set, sent in `authHeaderName` (default
  `authorization`) as `${authScheme} ${authToken}` (`authScheme` default
  `Bearer`). `authHeaderName` must be a valid HTTP header name and must not be a
  reserved/hop-by-hop/core header (`content-type`, `accept`, `host`,
  `content-length`, `transfer-encoding`, `connection`, `upgrade`, `te`,
  `trailer`, `proxy-authorization`, `proxy-authenticate`, `keep-alive`,
  `expect`, `forwarded`, `via`, `origin`, `referer`, `cookie`, `set-cookie`,
  `www-authenticate`, forwarded/real-IP headers, `user-agent`, range/conditional
  headers, etc., matched case-insensitively; `authorization` itself and custom
  names such as `x-solomon-token` are allowed). The token is never logged,
  returned in an outcome, or included in an error.

## Trust and network policy (no SSRF claim)

`baseUrl` and `authToken` are trusted operator configuration, never derived
from untrusted request/wiki input. The adapter validates syntax and normalizes
URLs but does **not** implement SSRF protection, DNS-rebinding protection,
private-address blocking, or destination allowlisting. Production deployments
must supply a trusted endpoint, preferably HTTPS (plain HTTP loopback is
allowed for local tests/setups), and enforce egress/network allowlist and TLS
policy at the deployment boundary.

## Requests

Both operations use `POST` with `content-type: application/json` and
`accept: application/json`, `redirect: 'manual'`, an `AbortController`
timeout, and no automatic retries. `ctx` request/correlation ids are validated
but are not placed in the request body or logged by this adapter.

### Advertise

`POST {baseUrl}{advertisePath}`

```json
{
  "wikiId": "wiki-123",
  "publicationRevision": 2,
  "advertiseVectors": false,
  "factSheetRef": "fact-sheet-wiki-123"
}
```

`factSheetRef` is omitted when not supplied. Callers must pass a published
public-level wiki state through the `DiscoveryPort` gates; the adapter still
validates the closed input shape before any network call (`wikiId` safe logical
id, `publicationRevision` positive integer, `advertiseVectors` boolean,
`factSheetRef` safe logical id when present, bounded `ctx` shape).

### Withdraw

`POST {baseUrl}{withdrawPath}`

```json
{ "wikiId": "wiki-123" }
```

## Responses

- Any `2xx` status (including idempotent `200`/`204`) is success. A non-empty
  success body must be bounded valid JSON (content is not trusted or returned);
  an empty body or `204`/`205` is accepted. A whitespace-only `2xx` body is
  non-empty and malformed JSON, so it is refused.
- `3xx` redirects are never followed (`redirect: 'manual'`) and map to
  `upstream_unavailable`, field `discovery`.
- Any non-2xx status, network failure, or timeout maps to
  `upstream_unavailable`, field `discovery`; response bodies/status text are
  never copied into outcomes or logs.
- A response body exceeding `maxResponseBytes` (including via `content-length`
  precheck or incremental streaming) is cancelled/aborted and maps to
  `payload_too_large`, field `response`.
- A malformed non-empty `2xx` JSON body maps to `upstream_unavailable`, field
  `response`.
- Every failed-read path cancels the reader/body and aborts the request
  controller; success/discard paths never leave a body stream unconsumed.
- Invalid input maps to `validation_error` with the exact safe field token and
  performs no network call. Outcomes contain only canonical refusal
  names/field/subject tokens; no raw URL, path, token, request/response body,
  or exception message is leaked. The adapter emits no logs of its own.
