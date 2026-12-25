import type {
  CapabilityBindingScope,
  OperationContext,
  ResolvedAuthority,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  PublicationGateDecision,
  PublicPublicationGatePath,
} from '../../publication/ports/publication-port.ts';
import type { CatalogCursor } from '../../catalog/ports/catalog-port.ts';
import { getLimitNumber } from '../../shared/canonical.ts';
import { isPlainObject } from '../../shared/validation.ts';
import type {
  CopyQuerySpec,
  Outcome,
  PublishedCursor,
  TargetEndAccess,
} from '../ports/interlink-port.ts';
import type {
  CrossInstanceCatalogPage,
  CrossInstanceChangePage,
  RemoteAvailabilityDecision,
} from '../ports/cross-instance-transport-port.ts';
import type { CrossInstanceTransportAdapter } from './cross-instance-transport.ts';
import { InterlinkLimitsAdapter } from '../bounds/limits-adapter.ts';
import {
  ok,
  refuse,
  sanitizeDependencyRefusal,
  type RefusalOutcome,
} from '../errors/refusal-mapping.ts';
import { validateCapabilityToken } from '../capabilities/token-validation.ts';
import { isPublicPublicationGatePath } from '../publication/publication-gate.ts';
import {
  safeGet,
  safePlainObject,
  validateAuthority,
  validateBindingScopeField,
  validateClosedInput,
  validateCopyQuery,
  validateCtxField,
  validateLimitField,
  validateSafeIdField,
  validateTargetAccessField,
  validationFailure,
  valid,
  type ValidationResult,
} from '../errors/input-validation.ts';

/**
 * HTTP JSON cross-instance transport adapter (D-26).
 *
 * IMPORTANT: This adapter speaks the standalone Zodiac cross-instance PEER
 * contract documented in `src/interlink/transport/http-peer-contract.md`.
 * It does NOT target `service-api`'s user-facing compose
 * `/v1/cross-instance/...` routes (those require a caller `localWikiId` body
 * field, register changes as GET, and lack availability/baseline routes).
 * A peer HTTP endpoint implementation in `service-api` (or a dedicated peer
 * gateway) is a cross-component release gate. `service-api` exposes the
 * JSON envelope shape below, but its user routes are not peer endpoints.
 *
 * Envelope shape:
 *
 *   success: { ok: true, value: <operation value>, ...metadata }
 *   refusal: { ok: false, refusal: <canonical refusal>, field?, subject?, ... }
 *
 * Peer endpoint mapping (all requests are `POST application/json` to
 * `<baseUrl><path>`, with `{targetWikiId}` percent-encoded in the path):
 *
 *   fetchPublishedCatalogPage
 *     POST /v1/peer/published/{targetWikiId}/catalog-page
 *     body { targetWikiId, query, limit, cursor? }
 *     value CrossInstanceCatalogPage
 *
 *   fetchPublishedChanges
 *     POST /v1/peer/published/{targetWikiId}/changes
 *     body {
 *       targetWikiId, since?, limit,
 *       targetAccess?, targetTenantId?, targetReference?, bindingScope?
 *     }
 *     value CrossInstanceChangePage
 *
 *   checkPublicGate
 *     POST /v1/peer/published/{targetWikiId}/gate
 *     body { targetWikiId, path }
 *     value PublicationGateDecision (authority-free paths only:
 *     searchability/reference/citation/vector_egress)
 *
 *   fetchTargetAuthority
 *     POST /v1/peer/published/{targetWikiId}/authority
 *     body {
 *       targetWikiId, targetTenantId, targetReference,
 *       capabilityToken, bindingScope
 *     }
 *     value ResolvedAuthority
 *     The capability token is sent only in the JSON body, never in the URL,
 *     logs, or error outcomes.
 *
 *   getRemoteAvailability
 *     POST /v1/peer/published/{targetWikiId}/availability
 *     body { targetWikiId, targetTenantId }
 *     value RemoteAvailabilityDecision
 *
 *   resetPublishedBaseline (optional adapter operation)
 *     POST /v1/peer/published/{targetWikiId}/baseline-reset
 *     body { targetWikiId } (public baseline read; target-only, ignores any
 *     core-provided targetAccess/targetTenantId/bindingScope/capability material)
 *     value { targetWikiId, headCursor, sequence }
 *
 * Every peer request carries:
 * - `x-zodiac-peer-contract-version: <peerContractVersion>` (default 1)
 * - the configured peer auth header (`x-zodiac-peer-token` recommended;
 *   `authorization` Bearer supported via `auth.header`/`auth.scheme`)
 * - `x-correlation-id` from the validated operation context.
 *
 * Peer protocol refusals `method_not_allowed` and `route_not_found` map to
 * canonical `upstream_unavailable` (the peer is unusable/misconfigured rather
 * than echoing an upstream body).
 *
 * Security / deployment policy:
 * - Inputs are closed-shape validated before any network call.
 * - Base URL and path overrides are validated against http(s), no credentials,
 *   query/hash, traversal, malformed/encoded dot or separator escapes, or
 *   protocol-relative paths.
 * - Plain `http://` is accepted only for loopback peers unless
 *   `allowInsecureNonLoopback: true` is explicitly set by trusted deployment
 *   configuration (TLS-terminated non-loopback peers should use `https://`).
 * - Base URL/peer destination comes only from trusted operator configuration;
 *   this adapter performs no discovery, redirect following, ambient cookie
 *   use, or user-controlled egress (no SSRF surface). Operators own egress
 *   allowlisting/network policy.
 * - Redirects are never followed (`redirect: 'manual'`); 3xx responses map to
 *   `upstream_unavailable`.
 * - Each request has an AbortController deadline combining the adapter timeout
 *   (default canonical `request_timeout_seconds`) with the core operation-wide
 *   remaining deadline/AbortSignal; abort/cancel applies to fetch and body
 *   reads, including late-resolved responses.
 * - Response bytes are capped incrementally in linear time (default canonical
 *   `interlink_copy_max_bytes`), UTF-8 decoding is fatal, JSON parsing is
 *   depth/size guarded, and malformed/unknown envelopes map safely.
 * - Authentication/token headers and capability tokens are never logged or
 *   included in returned refusal details; hostile echoes in remote `field`/
 *   `subject` are scrubbed. Structured refusal logging is owned by
 *   `CrossInstanceTransportPort` (redacted) above this adapter.
 */

export const HTTP_PEER_CONTRACT_VERSION = 1 as const;
export const HTTP_PEER_CONTRACT_VERSION_HEADER = 'x-zodiac-peer-contract-version';
export const HTTP_PEER_AUTH_HEADER = 'x-zodiac-peer-token';

export const HTTP_CROSS_INSTANCE_DEFAULT_PATHS = Object.freeze({
  catalogPage: '/v1/peer/published/{targetWikiId}/catalog-page',
  changes: '/v1/peer/published/{targetWikiId}/changes',
  publicGate: '/v1/peer/published/{targetWikiId}/gate',
  targetAuthority: '/v1/peer/published/{targetWikiId}/authority',
  remoteAvailability: '/v1/peer/published/{targetWikiId}/availability',
  resetBaseline: '/v1/peer/published/{targetWikiId}/baseline-reset',
});

export interface HttpCrossInstancePathOverrides {
  readonly catalogPage?: string;
  readonly changes?: string;
  readonly publicGate?: string;
  readonly targetAuthority?: string;
  readonly remoteAvailability?: string;
  readonly resetBaseline?: string;
}

interface ResolvedHttpPaths {
  readonly catalogPage: string;
  readonly changes: string;
  readonly publicGate: string;
  readonly targetAuthority: string;
  readonly remoteAvailability: string;
  readonly resetBaseline: string;
}

export interface HttpCrossInstanceAuthConfig {
  /**
   * HTTP header name. Defaults to `authorization`.
   */
  readonly header?: string;
  /**
   * Opaque auth token value. Never logged.
   */
  readonly token: string;
  /**
   * Optional scheme prefix (for example `Bearer`). Defaults to `Bearer` for
   * the `authorization` header and no prefix for custom headers.
   */
  readonly scheme?: string;
}

export interface HttpCrossInstanceTransportOptions {
  /** Remote peer base URL, http(s), without credentials/query/hash. */
  readonly baseUrl: string;
  /** Override fetch implementation (tests or platform integration). */
  readonly fetchImpl?: typeof fetch;
  /** Request deadline in milliseconds; defaults to canonical request_timeout_seconds. */
  readonly timeoutMs?: number;
  /** Maximum response body bytes; defaults to canonical interlink_copy_max_bytes. */
  readonly maxResponseBytes?: number;
  /** Optional path templates relative to baseUrl; may include {targetWikiId}. */
  readonly pathOverrides?: HttpCrossInstancePathOverrides;
  /** Optional static auth/token header applied to every request (never logged). */
  readonly auth?: HttpCrossInstanceAuthConfig;
  /** Optional extra static headers applied to every request (never logged). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Peer HTTP contract version; only supported version 1 is accepted. */
  readonly peerContractVersion?: number;
  /**
   * Explicit trusted-config opt-in for plain `http://` to non-loopback peers.
   * Defaults to false; loopback plain http is always allowed for local peers.
   */
  readonly allowInsecureNonLoopback?: boolean;
}

const MAX_RESPONSE_JSON_DEPTH = 64;
const MAX_PATH_TEMPLATE_BYTES = 512;
const MAX_HEADER_VALUE_BYTES = 4096;
const MAX_LABEL_BYTES = 128;
const RESPONSE_BLOCK_BYTES = 64 * 1024;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SAFE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/;
const RESERVED_REQUEST_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'content-type',
  'accept',
  'x-correlation-id',
  'x-zodiac-peer-contract-version',
]);
const PATH_OVERRIDE_KEYS = new Set([
  'catalogPage',
  'changes',
  'publicGate',
  'targetAuthority',
  'remoteAvailability',
  'resetBaseline',
]);

const PATH_PLACEHOLDER = '{targetWikiId}';

interface CatalogAdapterInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly query: CopyQuerySpec;
  readonly limit: number;
  readonly cursor?: CatalogCursor;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

interface ChangeAdapterInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly since?: PublishedCursor;
  readonly limit: number;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly targetReference?: string;
  readonly bindingScope?: CapabilityBindingScope;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

interface GateAdapterInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly path: PublicPublicationGatePath;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

interface AvailabilityAdapterInput {
  readonly ctx: OperationContext;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

interface AuthorityAdapterInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly targetTenantId: string;
  readonly targetReference: string;
  readonly capabilityToken: string;
  readonly bindingScope: CapabilityBindingScope;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

interface BaselineAdapterInput {
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

interface ParsedEnvelope {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly refusal?: unknown;
  readonly field?: unknown;
  readonly subject?: unknown;
}

type FetchLike = typeof fetch;

type FetchResult =
  | { readonly kind: 'response'; readonly response: Response }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'error'; readonly error: unknown };

type RacedResult<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'error'; readonly error: unknown };

type BodyReadResult =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'malformed' };

type ChunkRead =
  | { readonly kind: 'chunk'; readonly done: boolean; readonly value?: Uint8Array }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'failed' };

function tryAbort(controller: AbortController): void {
  try {
    controller.abort();
  } catch {
    // Best-effort abort.
  }
}

function cancelResponseBody(response: Response): void {
  try {
    const body = response.body;
    if (body && typeof body.cancel === 'function') {
      const result = body.cancel();
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        void (result as Promise<unknown>).catch(() => {});
      }
    }
  } catch {
    // Best-effort cancellation.
  }
}

function discardResponse(response: Response, controller: AbortController): void {
  cancelResponseBody(response);
  tryAbort(controller);
}

function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: AbortController,
): void {
  try {
    const result = reader.cancel();
    if (result && typeof (result as Promise<unknown>).catch === 'function') {
      void (result as Promise<unknown>).catch(() => {});
    }
  } catch {
    // Best-effort cancellation.
  }
  try {
    controller.abort();
  } catch {
    // Best-effort abort.
  }
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<RacedResult<T>> {
  if (signal.aborted) {
    // Attach a handler so a late rejection cannot become unhandled.
    void promise.then(
      () => undefined,
      () => undefined,
    );
    return Promise.resolve({ kind: 'aborted' });
  }
  return new Promise<RacedResult<T>>((resolve) => {
    let settled = false;
    let onAbort: () => void = () => {};
    const finish = (result: RacedResult<T>): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    onAbort = () => finish({ kind: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    promise.then(
      (value) => finish({ kind: 'value', value }),
      (error: unknown) => finish({ kind: 'error', error }),
    );
  });
}

function fetchWithAbort(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<FetchResult> {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  let request: Promise<Response>;
  try {
    request = Promise.resolve(fetchFn(url, { ...init, redirect: 'manual', signal }));
  } catch (error) {
    return Promise.resolve({ kind: 'error', error });
  }
  return new Promise<FetchResult>((resolve) => {
    let settled = false;
    let onAbort: () => void = () => {};
    const finish = (result: FetchResult): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve({ kind: 'aborted' });
      // A late response that resolves after abort/timeout must have its body
      // canceled instead of leaking a live stream.
      request.then(
        (response) => {
          cancelResponseBody(response);
        },
        () => {},
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    request.then(
      (response) => {
        if (settled) {
          cancelResponseBody(response);
          return;
        }
        finish({ kind: 'response', response });
      },
      (error: unknown) => {
        if (settled) return;
        finish({ kind: 'error', error });
      },
    );
  });
}

function readChunkOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ChunkRead> {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  let pending: Promise<{ readonly done: boolean; readonly value?: Uint8Array }>;
  try {
    pending = Promise.resolve(reader.read());
  } catch {
    return Promise.resolve({ kind: 'failed' });
  }
  return raceWithSignal(pending, signal).then(
    (result): ChunkRead => {
      if (result.kind === 'aborted') return { kind: 'aborted' };
      if (result.kind === 'error') return { kind: 'failed' };
      const value = result.value;
      if (value.done) return { kind: 'chunk', done: true };
      const chunk = value.value;
      if (!(chunk instanceof Uint8Array)) return { kind: 'failed' };
      return { kind: 'chunk', done: false, value: chunk };
    },
  );
}

async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<BodyReadResult> {
  let declaredLength: number | undefined;
  try {
    const raw = response.headers.get('content-length');
    if (typeof raw === 'string' && /^[0-9]+$/.test(raw)) {
      const parsed = Number(raw);
      if (Number.isSafeInteger(parsed)) declaredLength = parsed;
    }
  } catch {
    // Header access is best-effort; streaming bound still applies.
  }
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    cancelResponseBody(response);
    return { kind: 'too_large' };
  }

  let body: ReadableStream<Uint8Array> | null | undefined;
  try {
    body = response.body;
  } catch {
    return { kind: 'failed' };
  }
  if (!body) {
    // JSON responses always carry a body stream. Refusing non-stream
    // responses keeps the byte bound incremental instead of buffering an
    // unbounded text() result from a hostile custom fetch implementation.
    return { kind: 'malformed' };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    if (typeof body.getReader !== 'function') return { kind: 'malformed' };
    reader = body.getReader();
  } catch {
    return { kind: 'failed' };
  }

  // Fixed-size block accumulation: every byte is copied at most twice (once
  // into a block, once into the final contiguous buffer). Work is O(n) and the
  // number of retained block objects is bounded by maxBytes / RESPONSE_BLOCK_BYTES.
  const blocks: Buffer[] = [];
  let active: Buffer | undefined;
  let activeLength = 0;
  let stored = 0;
  const appendChunk = (chunk: Uint8Array): boolean => {
    if (chunk.byteLength === 0) return true;
    if (stored + chunk.byteLength > maxBytes) return false;
    let offset = 0;
    while (offset < chunk.byteLength) {
      if (!active) {
        const capacity = Math.min(RESPONSE_BLOCK_BYTES, maxBytes - stored);
        if (capacity <= 0) return false;
        active = Buffer.allocUnsafe(capacity);
        activeLength = 0;
      }
      const room = active.byteLength - activeLength;
      const take = Math.min(room, chunk.byteLength - offset);
      active.set(chunk.subarray(offset, offset + take), activeLength);
      activeLength += take;
      offset += take;
      stored += take;
      if (activeLength === active.byteLength) {
        blocks.push(active);
        active = undefined;
        activeLength = 0;
      }
    }
    return true;
  };
  try {
    for (;;) {
      if (controller.signal.aborted) {
        cancelReader(reader, controller);
        return { kind: 'aborted' };
      }
      const read = await readChunkOrAbort(reader, controller.signal);
      if (read.kind === 'aborted') {
        cancelReader(reader, controller);
        return { kind: 'aborted' };
      }
      if (read.kind === 'failed') {
        cancelReader(reader, controller);
        return { kind: 'failed' };
      }
      if (read.done) break;
      const value = read.value;
      if (value === undefined) continue;
      if (!appendChunk(value)) {
        cancelReader(reader, controller);
        return { kind: 'too_large' };
      }
    }
  } catch {
    cancelReader(reader, controller);
    return { kind: 'failed' };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Best-effort.
    }
  }

  try {
    const combined = Buffer.allocUnsafe(stored);
    let offset = 0;
    for (const block of blocks) {
      block.copy(combined, offset);
      offset += block.byteLength;
    }
    if (active && activeLength > 0) {
      active.copy(combined, offset, 0, activeLength);
      offset += activeLength;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(combined);
    return { kind: 'ok', text };
  } catch {
    return { kind: 'malformed' };
  }
}

function checkJsonDepth(root: unknown, maxDepth: number): boolean {
  interface Frame {
    readonly value: unknown;
    readonly depth: number;
  }
  const stack: Frame[] = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop() as Frame;
    if (frame.depth > maxDepth) return false;
    const value = frame.value;
    if (Array.isArray(value)) {
      for (const item of value) {
        stack.push({ value: item, depth: frame.depth + 1 });
      }
      continue;
    }
    if (typeof value === 'object' && value !== null) {
      let keys: string[];
      try {
        keys = Object.keys(value as Record<string, unknown>);
      } catch {
        return false;
      }
      for (const key of keys) {
        let child: unknown;
        try {
          child = (value as Record<string, unknown>)[key];
        } catch {
          return false;
        }
        stack.push({ value: child, depth: frame.depth + 1 });
      }
    }
  }
  return true;
}

function parseEnvelope(text: string): ParsedEnvelope | undefined {
  if (text.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!checkJsonDepth(parsed, MAX_RESPONSE_JSON_DEPTH)) return undefined;
  if (!isPlainObject(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const okValue = safeGet(record, 'ok');
  if (okValue !== true && okValue !== false) return undefined;
  if (okValue === true) {
    if (!Object.hasOwn(record, 'value')) return undefined;
    return { ok: true, value: safeGet(record, 'value') };
  }
  return {
    ok: false,
    refusal: safeGet(record, 'refusal'),
    field: safeGet(record, 'field'),
    subject: safeGet(record, 'subject'),
  };
}

function containsSecret(value: string, secrets: readonly string[]): boolean {
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    if (value === secret || value.includes(secret)) return true;
  }
  return false;
}

function safeLabel(value: unknown, secrets: readonly string[]): string | undefined {
  try {
    if (typeof value !== 'string' || value.length === 0) return undefined;
    if (Buffer.byteLength(value, 'utf8') > MAX_LABEL_BYTES) return undefined;
    if (!SAFE_LABEL_PATTERN.test(value)) return undefined;
    if (containsSecret(value, secrets)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function mapRemoteRefusal(
  envelope: ParsedEnvelope,
  secrets: readonly string[],
): RefusalOutcome {
  const raw = envelope.refusal;
  if (typeof raw !== 'string' || raw.length === 0) {
    return refuse('internal_error');
  }
  // Peer routing/method mismatch is an unusable/misconfigured upstream peer,
  // never an interlink input refusal; map canonically without echoing body.
  if (raw === 'method_not_allowed' || raw === 'route_not_found') {
    return refuse('upstream_unavailable');
  }
  const refusal = sanitizeDependencyRefusal(raw);
  const field = safeLabel(envelope.field, secrets);
  const subject = safeLabel(envelope.subject, secrets);
  return refuse(refusal, {
    ...(field !== undefined ? { field } : {}),
    ...(subject !== undefined ? { subject } : {}),
  });
}

function isOptionalPageCursor(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.length > 0)
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function allPlainObjects(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  for (const item of items) {
    if (!safePlainObject(item)) return false;
  }
  return true;
}

function validCatalogValue(
  value: Record<string, unknown>,
  targetWikiId: string,
): boolean {
  return (
    safeGet(value, 'targetWikiId') === targetWikiId &&
    allPlainObjects(safeGet(value, 'items')) &&
    typeof safeGet(value, 'hasMore') === 'boolean' &&
    isOptionalPageCursor(safeGet(value, 'nextCursor'))
  );
}

function validChangeValue(
  value: Record<string, unknown>,
  targetWikiId: string,
): boolean {
  return (
    safeGet(value, 'targetWikiId') === targetWikiId &&
    allPlainObjects(safeGet(value, 'events')) &&
    typeof safeGet(value, 'hasMore') === 'boolean' &&
    isOptionalPageCursor(safeGet(value, 'nextCursor'))
  );
}

function validGateValue(
  value: Record<string, unknown>,
  targetWikiId: string,
  path: PublicPublicationGatePath,
): boolean {
  return (
    safeGet(value, 'allowed') === true &&
    safeGet(value, 'wikiId') === targetWikiId &&
    safeGet(value, 'path') === path &&
    isFiniteNumber(safeGet(value, 'publicationRevision'))
  );
}

function validAvailabilityValue(
  value: Record<string, unknown>,
  targetWikiId: string,
  targetTenantId: string,
): boolean {
  const publiclyAvailable = safeGet(value, 'publiclyAvailable');
  const tombstoned = safeGet(value, 'tombstoned');
  const publicationRevision = safeGet(value, 'publicationRevision');
  const tombstoneId = safeGet(value, 'tombstoneId');
  return (
    safeGet(value, 'targetWikiId') === targetWikiId &&
    safeGet(value, 'targetTenantId') === targetTenantId &&
    typeof publiclyAvailable === 'boolean' &&
    typeof tombstoned === 'boolean' &&
    isFiniteNumber(publicationRevision) &&
    (tombstoneId === undefined || typeof tombstoneId === 'string')
  );
}

function validAuthorityValue(
  value: Record<string, unknown>,
  targetWikiId: string,
  targetTenantId: string,
): boolean {
  try {
    const authority = validateAuthority(value, 'authority');
    if (!authority.ok) return false;
    return (
      authority.value.wikiId === targetWikiId &&
      authority.value.tenantId === targetTenantId
    );
  } catch {
    return false;
  }
}

function validBaselineValue(
  value: Record<string, unknown>,
  targetWikiId: string,
): boolean {
  const headCursor = safeGet(value, 'headCursor');
  const sequence = safeGet(value, 'sequence');
  return (
    safeGet(value, 'targetWikiId') === targetWikiId &&
    typeof sequence === 'number' &&
    Number.isInteger(sequence) &&
    sequence >= 0 &&
    (headCursor === undefined ||
      headCursor === null ||
      typeof headCursor === 'string')
  );
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower === '::1' || lower === '[::1]') return true;
  if (lower === '::ffff:127.0.0.1' || lower === '[::ffff:127.0.0.1]') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(lower);
}

function normalizeBaseUrl(
  raw: unknown,
  allowInsecureNonLoopback: boolean,
): {
  readonly baseUrl: string;
  readonly origin: string;
  readonly pathPrefix: string;
} {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    throw new Error('http transport baseUrl must be a non-empty http(s) URL');
  }
  if (/[\x00-\x1f\x7f\s]/.test(raw)) {
    throw new Error('http transport baseUrl contains invalid characters');
  }
  if (raw.includes('?') || raw.includes('#')) {
    throw new Error('http transport baseUrl must not contain query or hash');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('http transport baseUrl must be a valid http(s) URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.origin === 'null'
  ) {
    throw new Error('http transport baseUrl must be http(s) without credentials/query/hash');
  }
  if (
    parsed.protocol === 'http:' &&
    !isLoopbackHostname(parsed.hostname) &&
    !allowInsecureNonLoopback
  ) {
    throw new Error(
      'http transport baseUrl plain http is allowed only for loopback peers unless allowInsecureNonLoopback is enabled',
    );
  }
  const baseUrl = raw.replace(/\/+$/, '');
  if (baseUrl.length === 0) {
    throw new Error('http transport baseUrl must include a host');
  }
  let normalized: URL;
  try {
    normalized = new URL(baseUrl);
  } catch {
    throw new Error('http transport baseUrl must be a valid http(s) URL');
  }
  const pathname = normalized.pathname === '' ? '/' : normalized.pathname;
  return {
    baseUrl,
    origin: normalized.origin,
    pathPrefix: pathname === '/' ? '' : pathname,
  };
}

const RAW_SEGMENT_ESCAPED_DOT_OR_SEPARATOR = /%(?:2e|2f|5c)/i;

function validateSafePath(path: string, field: string): void {
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('//') ||
    !/^[\x21-\x7e]+$/.test(path) ||
    /[\\?#]/.test(path)
  ) {
    throw new Error(`http transport ${field} must be a safe absolute ASCII path`);
  }
  for (const segment of path.split('/')) {
    if (segment.length === 0) continue;
    if (RAW_SEGMENT_ESCAPED_DOT_OR_SEPARATOR.test(segment)) {
      throw new Error(`http transport ${field} contains an encoded dot segment or separator`);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error(`http transport ${field} contains a malformed percent escape`);
    }
    if (
      RAW_SEGMENT_ESCAPED_DOT_OR_SEPARATOR.test(decoded) ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded === '.' ||
      decoded === '..'
    ) {
      throw new Error(`http transport ${field} contains an encoded dot segment or separator`);
    }
    if (!/^[\x20-\x7e]*$/.test(decoded)) {
      throw new Error(`http transport ${field} contains unsafe control or non-ASCII characters`);
    }
  }
}

function validatePathTemplate(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`http transport ${field} path override must be a non-empty string`);
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_PATH_TEMPLATE_BYTES) {
    throw new Error(`http transport ${field} path override is too long`);
  }
  validateSafePath(raw, `${field} path override`);
  const withoutPlaceholder = raw.split(PATH_PLACEHOLDER).join('');
  if (/[{}]/.test(withoutPlaceholder)) {
    throw new Error(`http transport ${field} path override has an unsupported placeholder`);
  }
  return raw;
}

function resolvePathTemplate(template: string, targetWikiId: string): string {
  return template
    .split(PATH_PLACEHOLDER)
    .join(encodeURIComponent(targetWikiId));
}

function validateHeaderPair(
  name: unknown,
  value: unknown,
): { readonly name: string; readonly value: string } {
  if (typeof name !== 'string' || !HEADER_NAME_PATTERN.test(name)) {
    throw new Error('http transport header name is invalid');
  }
  if (typeof value !== 'string') {
    throw new Error('http transport header value is invalid');
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_HEADER_VALUE_BYTES) {
    throw new Error('http transport header value is too large');
  }
  if (!/^[\x20-\x7e]*$/.test(value)) {
    throw new Error('http transport header value contains invalid characters');
  }
  const lower = name.toLowerCase();
  if (RESERVED_REQUEST_HEADERS.has(lower)) {
    throw new Error('http transport header is reserved');
  }
  return { name: lower, value };
}

function isAuthorizationStyleHeader(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === 'authorization' || lower === 'proxy-authorization') return true;
  return /(?:^|[-_])(?:auth|authorization|token|secret|key)(?:$|[-_])/.test(lower);
}

function addHeaderSecrets(secrets: string[], name: string, value: string): void {
  if (!isAuthorizationStyleHeader(name)) return;
  if (value.length > 0 && !secrets.includes(value)) secrets.push(value);
  const bearer = /^Bearer\s+(.+)$/i.exec(value);
  if (bearer && bearer[1] && !secrets.includes(bearer[1])) {
    secrets.push(bearer[1]);
  }
}

function buildStaticHeaders(options: HttpCrossInstanceTransportOptions): {
  readonly headers: Map<string, string>;
  readonly secrets: readonly string[];
} {
  const headers = new Map<string, string>();
  const secrets: string[] = [];
  if (options.headers !== undefined) {
    let keys: string[];
    try {
      if (!isPlainObject(options.headers)) {
        throw new Error('http transport headers must be an object');
      }
      keys = Object.keys(options.headers);
    } catch {
      throw new Error('http transport headers must be an object');
    }
    for (const key of keys) {
      let value: unknown;
      try {
        value = (options.headers as Record<string, unknown>)[key];
      } catch {
        throw new Error('http transport header value is invalid');
      }
      const pair = validateHeaderPair(key, value);
      headers.set(pair.name, pair.value);
      addHeaderSecrets(secrets, pair.name, pair.value);
    }
  }
  if (options.auth !== undefined) {
    let record: Record<string, unknown>;
    try {
      if (!isPlainObject(options.auth)) {
        throw new Error('http transport auth must be an object');
      }
      record = options.auth as Record<string, unknown>;
    } catch {
      throw new Error('http transport auth must be an object');
    }
    for (const key of Object.keys(record)) {
      if (key !== 'header' && key !== 'token' && key !== 'scheme') {
        throw new Error('http transport auth has an unsupported field');
      }
    }
    const headerRaw = safeGet(record, 'header');
    const headerName = headerRaw === undefined ? 'authorization' : headerRaw;
    if (typeof headerName !== 'string' || !HEADER_NAME_PATTERN.test(headerName)) {
      throw new Error('http transport auth header is invalid');
    }
    const token = safeGet(record, 'token');
    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      !/^[\x20-\x7e]+$/.test(token)
    ) {
      throw new Error('http transport auth token is invalid');
    }
    const schemeRaw = safeGet(record, 'scheme');
    const defaultScheme = headerName.toLowerCase() === 'authorization' ? 'Bearer' : '';
    const scheme = schemeRaw === undefined ? defaultScheme : schemeRaw;
    if (typeof scheme !== 'string' || !/^[\x20-\x7e]*$/.test(scheme)) {
      throw new Error('http transport auth scheme is invalid');
    }
    const value = scheme.length > 0 ? `${scheme} ${token}` : token;
    const pair = validateHeaderPair(headerName, value);
    headers.set(pair.name, pair.value);
    if (!secrets.includes(token)) secrets.push(token);
    if (!secrets.includes(value)) secrets.push(value);
    addHeaderSecrets(secrets, pair.name, pair.value);
  }
  return { headers, secrets };
}

function validateOptionalSafeId(
  value: unknown,
  field: string,
): ValidationResult<string | undefined> {
  if (value === undefined) return valid(undefined);
  return validateSafeIdField(value, field);
}

function validateTransportCtx(
  obj: Record<string, unknown>,
  limits: InterlinkLimitsAdapter,
): ValidationResult<OperationContext> {
  const ctx = validateCtxField(obj, limits.correlationIdBytesMax());
  if (!ctx.ok) return ctx;
  if (/[\x00-\x1f\x7f]/.test(ctx.value.requestId)) {
    return validationFailure('ctx.requestId');
  }
  if (!/^[\x20-\x7e]+$/.test(ctx.value.correlationId)) {
    return validationFailure('ctx.correlationId');
  }
  return ctx;
}

interface PreparedAdapterInput {
  readonly raw: unknown;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const candidate = value as {
      readonly aborted?: unknown;
      readonly addEventListener?: unknown;
      readonly removeEventListener?: unknown;
    };
    return (
      typeof candidate.aborted === 'boolean' &&
      typeof candidate.addEventListener === 'function' &&
      typeof candidate.removeEventListener === 'function'
    );
  } catch {
    return false;
  }
}

function prepareAdapterInput(raw: unknown): ValidationResult<PreparedAdapterInput> {
  const obj = safePlainObject(raw);
  if (!obj) return valid({ raw });
  const hasSignal = Object.hasOwn(obj, 'signal');
  const hasDeadline = Object.hasOwn(obj, 'deadlineMs');
  if (!hasSignal && !hasDeadline) return valid({ raw });
  let signal: AbortSignal | undefined;
  if (hasSignal) {
    const rawSignal = safeGet(obj, 'signal');
    if (rawSignal !== undefined) {
      if (!isAbortSignalLike(rawSignal)) return validationFailure('signal');
      signal = rawSignal;
    }
  }
  let deadlineMs: number | undefined;
  if (hasDeadline) {
    const rawDeadline = safeGet(obj, 'deadlineMs');
    if (rawDeadline !== undefined) {
      if (
        typeof rawDeadline !== 'number' ||
        !Number.isFinite(rawDeadline) ||
        rawDeadline <= 0
      ) {
        return validationFailure('deadlineMs');
      }
      deadlineMs = rawDeadline;
    }
  }
  const copy: Record<string, unknown> = {};
  try {
    for (const key of Object.keys(obj)) {
      if (key === 'signal' || key === 'deadlineMs') continue;
      copy[key] = safeGet(obj, key);
    }
  } catch {
    return validationFailure('body');
  }
  return valid({
    raw: copy,
    ...(signal !== undefined ? { signal } : {}),
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
  });
}

export class HttpCrossInstanceTransportAdapter implements CrossInstanceTransportAdapter {
  readonly #baseUrl: string;
  readonly #baseOrigin: string;
  readonly #basePathPrefix: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #paths: ResolvedHttpPaths;
  readonly #headers: ReadonlyMap<string, string>;
  readonly #secrets: readonly string[];
  readonly #limits: InterlinkLimitsAdapter;
  readonly #peerContractVersion: number;

  constructor(options: HttpCrossInstanceTransportOptions) {
    if (!isPlainObject(options)) {
      throw new Error('http transport options are required');
    }
    const allowInsecureRaw = safeGet(
      options as unknown as Record<string, unknown>,
      'allowInsecureNonLoopback',
    );
    if (allowInsecureRaw !== undefined && typeof allowInsecureRaw !== 'boolean') {
      throw new Error('http transport allowInsecureNonLoopback must be a boolean');
    }
    const base = normalizeBaseUrl(options.baseUrl, allowInsecureRaw === true);
    this.#baseUrl = base.baseUrl;
    this.#baseOrigin = base.origin;
    this.#basePathPrefix = base.pathPrefix;

    const fetchImpl = safeGet(options as unknown as Record<string, unknown>, 'fetchImpl');
    if (fetchImpl !== undefined && typeof fetchImpl !== 'function') {
      throw new Error('http transport fetchImpl must be a function');
    }
    this.#fetch = (fetchImpl === undefined ? fetch : fetchImpl) as FetchLike;

    const rawPeerVersion = safeGet(
      options as unknown as Record<string, unknown>,
      'peerContractVersion',
    );
    const peerContractVersion =
      rawPeerVersion === undefined ? HTTP_PEER_CONTRACT_VERSION : rawPeerVersion;
    if (
      typeof peerContractVersion !== 'number' ||
      !Number.isInteger(peerContractVersion) ||
      peerContractVersion !== HTTP_PEER_CONTRACT_VERSION
    ) {
      throw new Error('http transport peerContractVersion is unsupported');
    }
    this.#peerContractVersion = peerContractVersion;

    const defaultTimeoutMs = getLimitNumber('request_timeout_seconds') * 1000;
    const rawTimeoutMs = safeGet(options as unknown as Record<string, unknown>, 'timeoutMs');
    const timeoutMs = rawTimeoutMs === undefined ? defaultTimeoutMs : rawTimeoutMs;
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isFinite(timeoutMs) ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > defaultTimeoutMs
    ) {
      throw new Error(
        'http transport timeoutMs must be a positive integer within request_timeout_seconds',
      );
    }
    this.#timeoutMs = timeoutMs;

    const defaultMaxResponseBytes = getLimitNumber('interlink_copy_max_bytes');
    const rawMaxResponseBytes = safeGet(
      options as unknown as Record<string, unknown>,
      'maxResponseBytes',
    );
    const maxResponseBytes =
      rawMaxResponseBytes === undefined ? defaultMaxResponseBytes : rawMaxResponseBytes;
    if (
      typeof maxResponseBytes !== 'number' ||
      !Number.isSafeInteger(maxResponseBytes) ||
      maxResponseBytes <= 0 ||
      maxResponseBytes > defaultMaxResponseBytes
    ) {
      throw new Error(
        'http transport maxResponseBytes must be a positive integer within interlink_copy_max_bytes',
      );
    }
    this.#maxResponseBytes = maxResponseBytes;

    const paths: {
      catalogPage: string;
      changes: string;
      publicGate: string;
      targetAuthority: string;
      remoteAvailability: string;
      resetBaseline: string;
    } = {
      catalogPage: validatePathTemplate(
        HTTP_CROSS_INSTANCE_DEFAULT_PATHS.catalogPage,
        'catalogPage',
      ),
      changes: validatePathTemplate(
        HTTP_CROSS_INSTANCE_DEFAULT_PATHS.changes,
        'changes',
      ),
      publicGate: validatePathTemplate(
        HTTP_CROSS_INSTANCE_DEFAULT_PATHS.publicGate,
        'publicGate',
      ),
      targetAuthority: validatePathTemplate(
        HTTP_CROSS_INSTANCE_DEFAULT_PATHS.targetAuthority,
        'targetAuthority',
      ),
      remoteAvailability: validatePathTemplate(
        HTTP_CROSS_INSTANCE_DEFAULT_PATHS.remoteAvailability,
        'remoteAvailability',
      ),
      resetBaseline: validatePathTemplate(
        HTTP_CROSS_INSTANCE_DEFAULT_PATHS.resetBaseline,
        'resetBaseline',
      ),
    };
    if (options.pathOverrides !== undefined) {
      let overrideRecord: Record<string, unknown>;
      try {
        if (!isPlainObject(options.pathOverrides)) {
          throw new Error('http transport pathOverrides must be an object');
        }
        overrideRecord = options.pathOverrides as Record<string, unknown>;
      } catch {
        throw new Error('http transport pathOverrides must be an object');
      }
      for (const key of Object.keys(overrideRecord)) {
        if (!PATH_OVERRIDE_KEYS.has(key)) {
          throw new Error('http transport pathOverrides has an unknown path key');
        }
        const raw = safeGet(overrideRecord, key);
        if (raw === undefined) continue;
        const validated = validatePathTemplate(raw, key);
        if (key === 'catalogPage') paths.catalogPage = validated;
        else if (key === 'changes') paths.changes = validated;
        else if (key === 'publicGate') paths.publicGate = validated;
        else if (key === 'targetAuthority') paths.targetAuthority = validated;
        else if (key === 'remoteAvailability') paths.remoteAvailability = validated;
        else paths.resetBaseline = validated;
      }
    }
    this.#paths = paths;
    const staticHeaders = buildStaticHeaders(options);
    this.#headers = staticHeaders.headers;
    this.#secrets = staticHeaders.secrets;
    this.#limits = new InterlinkLimitsAdapter();
  }

  async fetchPublishedCatalogPage(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly query: CopyQuerySpec;
    readonly limit: number;
    readonly cursor?: CatalogCursor;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<CrossInstanceCatalogPage>> {
    try {
      const prepared = prepareAdapterInput(input as unknown);
      if (!prepared.ok) {
        return refuse(prepared.refusal, {
          ...(prepared.field !== undefined ? { field: prepared.field } : {}),
        });
      }
      const validation = this.#validateCatalogInput(prepared.value.raw);
      if (!validation.ok) {
        return refuse(validation.refusal, {
          ...(validation.field !== undefined ? { field: validation.field } : {}),
        });
      }
      const value = validation.value;
      return await this.#request<CrossInstanceCatalogPage>({
        ctx: value.ctx,
        targetWikiId: value.targetWikiId,
        pathTemplate: this.#paths.catalogPage,
        body: {
          targetWikiId: value.targetWikiId,
          query: value.query,
          limit: value.limit,
          ...(value.cursor !== undefined ? { cursor: value.cursor } : {}),
        },
        validateValue: (raw) => validCatalogValue(raw, value.targetWikiId),
        ...(prepared.value.signal !== undefined ? { signal: prepared.value.signal } : {}),
        ...(prepared.value.deadlineMs !== undefined
          ? { deadlineMs: prepared.value.deadlineMs }
          : {}),
      });
    } catch {
      return refuse('internal_error');
    }
  }

  async fetchPublishedChanges(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly since?: PublishedCursor;
    readonly limit: number;
    readonly targetAccess?: TargetEndAccess;
    readonly targetTenantId?: string;
    readonly targetReference?: string;
    readonly bindingScope?: CapabilityBindingScope;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<CrossInstanceChangePage>> {
    try {
      const prepared = prepareAdapterInput(input as unknown);
      if (!prepared.ok) {
        return refuse(prepared.refusal, {
          ...(prepared.field !== undefined ? { field: prepared.field } : {}),
        });
      }
      const validation = this.#validateChangeInput(prepared.value.raw);
      if (!validation.ok) {
        return refuse(validation.refusal, {
          ...(validation.field !== undefined ? { field: validation.field } : {}),
        });
      }
      const value = validation.value;
      if (value.targetAccess?.mode === 'capability') {
        const tokenCheck = validateCapabilityToken(
          value.targetAccess.capabilityToken,
          this.#limits,
        );
        if (!tokenCheck.ok) {
          return refuse(tokenCheck.refusal, {
            ...(tokenCheck.field !== undefined ? { field: tokenCheck.field } : {}),
          });
        }
        if (value.targetTenantId === undefined) {
          return refuse('validation_error', { field: 'targetTenantId' });
        }
        if (value.targetReference === undefined) {
          return refuse('validation_error', { field: 'targetReference' });
        }
        if (value.bindingScope === undefined) {
          return refuse('validation_error', { field: 'bindingScope' });
        }
      }
      return await this.#request<CrossInstanceChangePage>({
        ctx: value.ctx,
        targetWikiId: value.targetWikiId,
        pathTemplate: this.#paths.changes,
        body: {
          targetWikiId: value.targetWikiId,
          limit: value.limit,
          ...(value.since !== undefined ? { since: value.since } : {}),
          ...(value.targetAccess !== undefined ? { targetAccess: value.targetAccess } : {}),
          ...(value.targetTenantId !== undefined
            ? { targetTenantId: value.targetTenantId }
            : {}),
          ...(value.targetReference !== undefined
            ? { targetReference: value.targetReference }
            : {}),
          ...(value.bindingScope !== undefined ? { bindingScope: value.bindingScope } : {}),
        },
        validateValue: (raw) => validChangeValue(raw, value.targetWikiId),
        secrets:
          value.targetAccess?.mode === 'capability'
            ? [value.targetAccess.capabilityToken]
            : [],
        ...(prepared.value.signal !== undefined ? { signal: prepared.value.signal } : {}),
        ...(prepared.value.deadlineMs !== undefined
          ? { deadlineMs: prepared.value.deadlineMs }
          : {}),
      });
    } catch {
      return refuse('internal_error');
    }
  }

  async checkPublicGate(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly path: PublicPublicationGatePath;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<PublicationGateDecision>> {
    try {
      const prepared = prepareAdapterInput(input as unknown);
      if (!prepared.ok) {
        return refuse(prepared.refusal, {
          ...(prepared.field !== undefined ? { field: prepared.field } : {}),
        });
      }
      const validation = this.#validateGateInput(prepared.value.raw);
      if (!validation.ok) {
        return refuse(validation.refusal, {
          ...(validation.field !== undefined ? { field: validation.field } : {}),
        });
      }
      const value = validation.value;
      return await this.#request<PublicationGateDecision>({
        ctx: value.ctx,
        targetWikiId: value.targetWikiId,
        pathTemplate: this.#paths.publicGate,
        body: {
          targetWikiId: value.targetWikiId,
          path: value.path,
        },
        validateValue: (raw) => validGateValue(raw, value.targetWikiId, value.path),
        ...(prepared.value.signal !== undefined ? { signal: prepared.value.signal } : {}),
        ...(prepared.value.deadlineMs !== undefined
          ? { deadlineMs: prepared.value.deadlineMs }
          : {}),
      });
    } catch {
      return refuse('internal_error');
    }
  }

  async getRemoteAvailability(input: {
    readonly ctx: OperationContext;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<RemoteAvailabilityDecision>> {
    try {
      const prepared = prepareAdapterInput(input as unknown);
      if (!prepared.ok) {
        return refuse(prepared.refusal, {
          ...(prepared.field !== undefined ? { field: prepared.field } : {}),
        });
      }
      const validation = this.#validateAvailabilityInput(prepared.value.raw);
      if (!validation.ok) {
        return refuse(validation.refusal, {
          ...(validation.field !== undefined ? { field: validation.field } : {}),
        });
      }
      const value = validation.value;
      return await this.#request<RemoteAvailabilityDecision>({
        ctx: value.ctx,
        targetWikiId: value.targetWikiId,
        pathTemplate: this.#paths.remoteAvailability,
        body: {
          targetWikiId: value.targetWikiId,
          targetTenantId: value.targetTenantId,
        },
        validateValue: (raw) =>
          validAvailabilityValue(raw, value.targetWikiId, value.targetTenantId),
        ...(prepared.value.signal !== undefined ? { signal: prepared.value.signal } : {}),
        ...(prepared.value.deadlineMs !== undefined
          ? { deadlineMs: prepared.value.deadlineMs }
          : {}),
      });
    } catch {
      return refuse('internal_error');
    }
  }

  async fetchTargetAuthority(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly targetTenantId: string;
    readonly targetReference: string;
    readonly capabilityToken: string;
    readonly bindingScope: CapabilityBindingScope;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<ResolvedAuthority>> {
    try {
      const prepared = prepareAdapterInput(input as unknown);
      if (!prepared.ok) {
        return refuse(prepared.refusal, {
          ...(prepared.field !== undefined ? { field: prepared.field } : {}),
        });
      }
      const validation = this.#validateAuthorityInput(prepared.value.raw);
      if (!validation.ok) {
        return refuse(validation.refusal, {
          ...(validation.field !== undefined ? { field: validation.field } : {}),
        });
      }
      const value = validation.value;
      const tokenCheck = validateCapabilityToken(value.capabilityToken, this.#limits);
      if (!tokenCheck.ok) {
        return refuse(tokenCheck.refusal, {
          ...(tokenCheck.field !== undefined ? { field: tokenCheck.field } : {}),
        });
      }
      return await this.#request<ResolvedAuthority>({
        ctx: value.ctx,
        targetWikiId: value.targetWikiId,
        pathTemplate: this.#paths.targetAuthority,
        body: {
          targetWikiId: value.targetWikiId,
          targetTenantId: value.targetTenantId,
          targetReference: value.targetReference,
          capabilityToken: value.capabilityToken,
          bindingScope: value.bindingScope,
        },
        validateValue: (raw) =>
          validAuthorityValue(raw, value.targetWikiId, value.targetTenantId),
        secrets: [value.capabilityToken],
        ...(prepared.value.signal !== undefined ? { signal: prepared.value.signal } : {}),
        ...(prepared.value.deadlineMs !== undefined
          ? { deadlineMs: prepared.value.deadlineMs }
          : {}),
      });
    } catch {
      return refuse('internal_error');
    }
  }

  async resetPublishedBaseline(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly targetAccess?: TargetEndAccess;
    readonly targetTenantId?: string;
    readonly bindingScope?: CapabilityBindingScope;
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<
    Outcome<{
      readonly targetWikiId: string;
      readonly headCursor: PublishedCursor | null;
      readonly sequence: number;
    }>
  > {
    try {
      const prepared = prepareAdapterInput(input as unknown);
      if (!prepared.ok) {
        return refuse(prepared.refusal, {
          ...(prepared.field !== undefined ? { field: prepared.field } : {}),
        });
      }
      const validation = this.#validateBaselineInput(prepared.value.raw);
      if (!validation.ok) {
        return refuse(validation.refusal, {
          ...(validation.field !== undefined ? { field: validation.field } : {}),
        });
      }
      const value = validation.value;
      return await this.#request<{
        readonly targetWikiId: string;
        readonly headCursor: PublishedCursor | null;
        readonly sequence: number;
      }>({
        ctx: value.ctx,
        targetWikiId: value.targetWikiId,
        pathTemplate: this.#paths.resetBaseline,
        // Public baseline read: target-only body; core-provided targetAccess/
        // targetTenantId/bindingScope/capability material is ignored and never
        // sent to the peer.
        body: {
          targetWikiId: value.targetWikiId,
        },
        validateValue: (raw) => validBaselineValue(raw, value.targetWikiId),
        ...(prepared.value.signal !== undefined ? { signal: prepared.value.signal } : {}),
        ...(prepared.value.deadlineMs !== undefined
          ? { deadlineMs: prepared.value.deadlineMs }
          : {}),
      });
    } catch {
      return refuse('internal_error');
    }
  }

  #validateCatalogInput(raw: unknown): ValidationResult<CatalogAdapterInput> {
    const closed = validateClosedInput(
      raw,
      ['ctx', 'targetWikiId', 'query', 'limit', 'cursor'],
      ['ctx', 'targetWikiId', 'query', 'limit'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateTransportCtx(obj, this.#limits);
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const query = validateCopyQuery(safeGet(obj, 'query'));
    if (!query.ok) return query;
    const rawLimit = safeGet(obj, 'limit');
    if (rawLimit === undefined) return validationFailure('limit');
    const limit = validateLimitField(
      rawLimit,
      this.#limits.apiPageSizeDefault(),
      this.#limits.apiPageSizeMax(),
    );
    if (!limit.ok) return limit;
    let cursor: CatalogCursor | undefined;
    if (safeGet(obj, 'cursor') !== undefined) {
      const rawCursor = safeGet(obj, 'cursor');
      if (typeof rawCursor !== 'string' || rawCursor.length === 0) {
        return validationFailure('cursor');
      }
      cursor = rawCursor as CatalogCursor;
    }
    return valid({
      ctx: ctx.value,
      targetWikiId: targetWikiId.value,
      query: query.value,
      limit: limit.value,
      ...(cursor !== undefined ? { cursor } : {}),
    });
  }

  #validateChangeInput(raw: unknown): ValidationResult<ChangeAdapterInput> {
    const closed = validateClosedInput(
      raw,
      [
        'ctx',
        'targetWikiId',
        'since',
        'limit',
        'targetAccess',
        'targetTenantId',
        'targetReference',
        'bindingScope',
      ],
      ['ctx', 'targetWikiId', 'limit'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateTransportCtx(obj, this.#limits);
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const rawLimit = safeGet(obj, 'limit');
    if (rawLimit === undefined) return validationFailure('limit');
    const limit = validateLimitField(
      rawLimit,
      this.#limits.apiPageSizeDefault(),
      this.#limits.apiPageSizeMax(),
    );
    if (!limit.ok) return limit;
    let since: PublishedCursor | undefined;
    if (safeGet(obj, 'since') !== undefined) {
      const rawSince = safeGet(obj, 'since');
      if (typeof rawSince !== 'string' || rawSince.length === 0) {
        return validationFailure('since');
      }
      since = rawSince as PublishedCursor;
    }
    const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
    if (!targetAccess.ok) return targetAccess;
    const targetTenantId = validateOptionalSafeId(
      safeGet(obj, 'targetTenantId'),
      'targetTenantId',
    );
    if (!targetTenantId.ok) return targetTenantId;
    const targetReference = validateOptionalSafeId(
      safeGet(obj, 'targetReference'),
      'targetReference',
    );
    if (!targetReference.ok) return targetReference;
    const bindingScope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
    if (!bindingScope.ok) return bindingScope;
    return valid({
      ctx: ctx.value,
      targetWikiId: targetWikiId.value,
      limit: limit.value,
      ...(since !== undefined ? { since } : {}),
      ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
      ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
      ...(targetReference.value !== undefined ? { targetReference: targetReference.value } : {}),
      ...(bindingScope.value !== undefined ? { bindingScope: bindingScope.value } : {}),
    });
  }

  #validateGateInput(raw: unknown): ValidationResult<GateAdapterInput> {
    const closed = validateClosedInput(
      raw,
      ['ctx', 'targetWikiId', 'path'],
      ['ctx', 'targetWikiId', 'path'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateTransportCtx(obj, this.#limits);
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const path = safeGet(obj, 'path');
    if (!isPublicPublicationGatePath(path)) return validationFailure('path');
    return valid({ ctx: ctx.value, targetWikiId: targetWikiId.value, path });
  }

  #validateAvailabilityInput(raw: unknown): ValidationResult<AvailabilityAdapterInput> {
    const closed = validateClosedInput(
      raw,
      ['ctx', 'targetTenantId', 'targetWikiId'],
      ['ctx', 'targetTenantId', 'targetWikiId'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateTransportCtx(obj, this.#limits);
    if (!ctx.ok) return ctx;
    const targetTenantId = validateSafeIdField(
      safeGet(obj, 'targetTenantId'),
      'targetTenantId',
    );
    if (!targetTenantId.ok) return targetTenantId;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    return valid({
      ctx: ctx.value,
      targetTenantId: targetTenantId.value,
      targetWikiId: targetWikiId.value,
    });
  }

  #validateAuthorityInput(raw: unknown): ValidationResult<AuthorityAdapterInput> {
    const closed = validateClosedInput(
      raw,
      [
        'ctx',
        'targetWikiId',
        'targetTenantId',
        'targetReference',
        'capabilityToken',
        'bindingScope',
      ],
      [
        'ctx',
        'targetWikiId',
        'targetTenantId',
        'targetReference',
        'capabilityToken',
        'bindingScope',
      ],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateTransportCtx(obj, this.#limits);
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const targetTenantId = validateSafeIdField(
      safeGet(obj, 'targetTenantId'),
      'targetTenantId',
    );
    if (!targetTenantId.ok) return targetTenantId;
    const targetReference = validateSafeIdField(
      safeGet(obj, 'targetReference'),
      'targetReference',
    );
    if (!targetReference.ok) return targetReference;
    const scope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
    if (!scope.ok || scope.value === undefined) return validationFailure('bindingScope');
    const token = safeGet(obj, 'capabilityToken');
    if (typeof token !== 'string') return validationFailure('capabilityToken');
    return valid({
      ctx: ctx.value,
      targetWikiId: targetWikiId.value,
      targetTenantId: targetTenantId.value,
      targetReference: targetReference.value,
      capabilityToken: token,
      bindingScope: scope.value,
    });
  }

  #validateBaselineInput(raw: unknown): ValidationResult<BaselineAdapterInput> {
    const closed = validateClosedInput(
      raw,
      ['ctx', 'targetWikiId', 'targetAccess', 'targetTenantId', 'bindingScope'],
      ['ctx', 'targetWikiId'],
      this.#limits.jsonRequestBodyBytesMax(),
    );
    if (!closed.ok) return closed;
    const obj = closed.value;
    const ctx = validateTransportCtx(obj, this.#limits);
    if (!ctx.ok) return ctx;
    const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
    if (!targetAccess.ok) return targetAccess;
    const targetTenantId = validateOptionalSafeId(
      safeGet(obj, 'targetTenantId'),
      'targetTenantId',
    );
    if (!targetTenantId.ok) return targetTenantId;
    const bindingScope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
    if (!bindingScope.ok) return bindingScope;
    return valid({
      ctx: ctx.value,
      targetWikiId: targetWikiId.value,
      ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
      ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
      ...(bindingScope.value !== undefined ? { bindingScope: bindingScope.value } : {}),
    });
  }

  #resolveUrl(pathTemplate: string, targetWikiId: string): string {
    const path = resolvePathTemplate(pathTemplate, targetWikiId);
    validateSafePath(path, 'resolved transport path');
    const expectedPath = `${this.#basePathPrefix}${path}`;
    let url: URL;
    try {
      url = new URL(`${this.#baseOrigin}${expectedPath}`);
    } catch {
      throw new Error('resolved transport URL is invalid');
    }
    if (
      url.origin !== this.#baseOrigin ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.pathname !== expectedPath
    ) {
      throw new Error('resolved transport URL escaped the base URL');
    }
    return url.toString();
  }

  async #request<T>(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly pathTemplate: string;
    readonly body: Readonly<Record<string, unknown>>;
    readonly validateValue: (value: Record<string, unknown>) => boolean;
    readonly secrets?: readonly string[];
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
  }): Promise<Outcome<T>> {
    const externalSignal = input.signal;
    if (externalSignal?.aborted) return refuse('upstream_unavailable');

    let url: string;
    try {
      url = this.#resolveUrl(input.pathTemplate, input.targetWikiId);
    } catch {
      return refuse('internal_error');
    }

    let bodyText: string;
    try {
      bodyText = JSON.stringify(input.body);
    } catch {
      return refuse('internal_error');
    }
    if (typeof bodyText !== 'string') return refuse('internal_error');
    if (Buffer.byteLength(bodyText, 'utf8') > this.#limits.jsonRequestBodyBytesMax()) {
      return refuse('payload_too_large', { field: 'body' });
    }

    const headers: Record<string, string> = {};
    for (const [name, value] of this.#headers) headers[name] = value;
    headers['accept'] = 'application/json';
    headers['content-type'] = 'application/json';
    headers[HTTP_PEER_CONTRACT_VERSION_HEADER] = String(this.#peerContractVersion);
    if (input.ctx.correlationId.length > 0) {
      headers['x-correlation-id'] = input.ctx.correlationId;
    }

    const controller = new AbortController();
    const onExternalAbort = (): void => {
      tryAbort(controller);
    };
    if (externalSignal) {
      if (externalSignal.aborted) return refuse('upstream_unavailable');
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const effectiveTimeoutMs =
      input.deadlineMs !== undefined
        ? Math.min(this.#timeoutMs, Math.max(1, Math.floor(input.deadlineMs)))
        : this.#timeoutMs;
    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
      tryAbort(controller);
    }, effectiveTimeoutMs);

    try {
      const fetched = await fetchWithAbort(
        this.#fetch,
        url,
        {
          method: 'POST',
          headers,
          body: bodyText,
          redirect: 'manual',
          credentials: 'omit',
          signal: controller.signal,
        },
        controller.signal,
      );
      if (fetched.kind !== 'response') {
        tryAbort(controller);
        return refuse('upstream_unavailable');
      }
      const response = fetched.response;
      let responsePeerVersion: string | null | undefined;
      try {
        responsePeerVersion = response.headers.get(HTTP_PEER_CONTRACT_VERSION_HEADER);
      } catch {
        responsePeerVersion = undefined;
      }
      if (
        typeof responsePeerVersion === 'string' &&
        responsePeerVersion.trim().length > 0 &&
        responsePeerVersion.trim() !== String(this.#peerContractVersion)
      ) {
        discardResponse(response, controller);
        return refuse('internal_error');
      }
      let status: number;
      try {
        status = response.status;
      } catch {
        discardResponse(response, controller);
        return refuse('upstream_unavailable');
      }
      if (!Number.isFinite(status) || status < 100 || status > 599) {
        discardResponse(response, controller);
        return refuse('upstream_unavailable');
      }
      if (status >= 300 && status < 400) {
        discardResponse(response, controller);
        return refuse('upstream_unavailable');
      }
      const isSuccessStatus = status >= 200 && status < 300;

      const read = await readResponseTextBounded(
        response,
        this.#maxResponseBytes,
        controller,
      );
      if (read.kind === 'aborted') {
        discardResponse(response, controller);
        return refuse('upstream_unavailable');
      }
      if (read.kind === 'too_large') {
        discardResponse(response, controller);
        return refuse('payload_too_large');
      }
      if (read.kind === 'failed') {
        discardResponse(response, controller);
        return refuse('upstream_unavailable');
      }
      if (read.kind === 'malformed') {
        discardResponse(response, controller);
        return refuse(isSuccessStatus ? 'internal_error' : 'upstream_unavailable');
      }

      const envelope = parseEnvelope(read.text);
      if (envelope === undefined) {
        tryAbort(controller);
        return refuse(isSuccessStatus ? 'internal_error' : 'upstream_unavailable');
      }
      const secrets = [...this.#secrets, ...(input.secrets ?? [])];
      if (isSuccessStatus) {
        if (envelope.ok) {
          const value = safePlainObject(envelope.value);
          if (!value) {
            tryAbort(controller);
            return refuse('internal_error');
          }
          try {
            if (!input.validateValue(value)) {
              tryAbort(controller);
              return refuse('internal_error');
            }
          } catch {
            tryAbort(controller);
            return refuse('internal_error');
          }
          return ok(value as unknown as T);
        }
        return mapRemoteRefusal(envelope, secrets);
      }
      if (!envelope.ok) return mapRemoteRefusal(envelope, secrets);
      tryAbort(controller);
      return refuse('upstream_unavailable');
    } catch {
      tryAbort(controller);
      return refuse(timerFired ? 'upstream_unavailable' : 'internal_error');
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

export function createHttpCrossInstanceTransportAdapter(
  options: HttpCrossInstanceTransportOptions,
): HttpCrossInstanceTransportAdapter {
  return new HttpCrossInstanceTransportAdapter(options);
}
