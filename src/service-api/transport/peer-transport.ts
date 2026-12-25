import { createHash, timingSafeEqual } from 'node:crypto';
import type {
  CapabilityBindingScope,
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  FeedCursor,
  PublicPublicationGatePath,
  PublicationGateDecision,
  PublicationPort,
  PublishedChangeEvent,
} from '../../publication/ports/publication-port.ts';
import type {
  CatalogCursor,
  CatalogItemKind,
  CatalogPort,
  CatalogQuerySpec,
} from '../../catalog/ports/catalog-port.ts';
import type { CopyQuerySpec } from '../../interlink/ports/interlink-port.ts';
import type {
  CrossInstanceCatalogPage,
  CrossInstanceChangePage,
  RemoteAvailabilityDecision,
} from '../../interlink/ports/cross-instance-transport-port.ts';
import { isIsoDateString, isPlainObject, isSafeLogicalId } from '../../shared/validation.ts';
import type {
  IdGenerator,
  RequestIds,
  ServiceRefusalName,
} from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import {
  isServiceRefusalName,
  sanitizeLogicalName,
  type RefusalMapper,
} from '../errors/refusal-mapping.ts';
import { resolveCorrelationId } from './adapter-common.ts';

/**
 * Inbound cross-instance peer HTTP transport (D-26).
 *
 * Implements `src/interlink/transport/http-peer-contract.md` as an additive
 * transport surface owned by `service-api`. Peer routes are NOT user routes and
 * are NOT registered in the frozen `RouteRegistry` (78 HTTP routes / 49 MCP
 * tools remain unchanged). Every request is `POST application/json` under
 * `/v1/peer/published/{targetWikiId}/...` with a closed target-only JSON body
 * (never a caller `localWikiId`). Responses use the peer envelope
 * `{ ok: true, value }` or `{ ok: false, refusal, field?, subject? }` plus the
 * peer contract version header.
 *
 * All access is published public-only through declared dependency ports:
 * publication's authority-free public probes/feed/baseline/tombstone, catalog's
 * public query with `includeVectors: false`, and identity's cross-tenant target
 * authority/binding verification. No private or client-encrypted content is
 * served; authority-free publication probes collapse unknown/private/deleted/
 * client-encrypted records to `not_published`.
 */

export const PEER_CONTRACT_VERSION = 1 as const;
export const PEER_CONTRACT_VERSION_HEADER = 'x-zodiac-peer-contract-version';
export const PEER_AUTH_DEFAULT_HEADER = 'authorization';

const PEER_PREFIX = '/v1/peer/published/';
const MAX_PEER_JSON_DEPTH = 64;
const MAX_AUTH_TOKEN_BYTES = 4096;
const MAX_AUTH_SCHEME_BYTES = 64;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const JSON_MEDIA_TYPE_PATTERN = /^application\/json$/;
const RESERVED_AUTH_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'content-type',
  'accept',
  'cookie',
  'x-correlation-id',
  'correlation-id',
  'x-zodiac-peer-contract-version',
]);

const PEER_OPERATIONS = [
  'catalog-page',
  'changes',
  'gate',
  'authority',
  'availability',
  'baseline-reset',
] as const;
type PeerOperation = (typeof PEER_OPERATIONS)[number];

const PUBLIC_GATE_PATHS: readonly PublicPublicationGatePath[] = [
  'searchability',
  'reference',
  'citation',
  'vector_egress',
];

const BINDING_SCOPES: readonly CapabilityBindingScope[] = [
  'interlink.reference',
  'interlink.live_pull',
];

export interface PeerAuthConfig {
  readonly token?: string;
  readonly header?: string;
  readonly scheme?: string;
}

export interface PeerAuthPartialInput {
  readonly token?: unknown;
  readonly header?: unknown;
  readonly scheme?: unknown;
}

export type PeerAuthValidation =
  | { readonly ok: true; readonly value: PeerAuthConfig }
  | { readonly ok: false; readonly field: string };

export function validatePeerAuthPartial(input: PeerAuthPartialInput): PeerAuthValidation {
  const out: { token?: string; header?: string; scheme?: string } = {};
  if (input.token !== undefined) {
    if (
      typeof input.token !== 'string' ||
      input.token.length === 0 ||
      Buffer.byteLength(input.token, 'utf8') > MAX_AUTH_TOKEN_BYTES ||
      !/^[\x20-\x7e]+$/.test(input.token)
    ) {
      return { ok: false, field: 'peerAuthToken' };
    }
    out.token = input.token;
  }
  if (input.header !== undefined) {
    if (typeof input.header !== 'string' || !HEADER_NAME_PATTERN.test(input.header)) {
      return { ok: false, field: 'peerAuthHeader' };
    }
    const lower = input.header.toLowerCase();
    if (RESERVED_AUTH_HEADERS.has(lower)) {
      return { ok: false, field: 'peerAuthHeader' };
    }
    out.header = lower;
  }
  if (input.scheme !== undefined) {
    if (
      typeof input.scheme !== 'string' ||
      input.scheme.length > MAX_AUTH_SCHEME_BYTES ||
      !/^[\x20-\x7e]*$/.test(input.scheme)
    ) {
      return { ok: false, field: 'peerAuthScheme' };
    }
    out.scheme = input.scheme;
  }
  if (out.token === undefined && (out.header !== undefined || out.scheme !== undefined)) {
    // Peer auth options are all-or-nothing: a header/scheme without a token is
    // a misconfiguration that would otherwise silently disable auth.
    return { ok: false, field: 'peerAuthToken' };
  }
  return { ok: true, value: out };
}

export type AllowUnauthenticatedPeerValidation =
  | { readonly ok: true; readonly value: boolean }
  | { readonly ok: false; readonly field: string };

export function validateAllowUnauthenticatedPeer(
  value: unknown,
): AllowUnauthenticatedPeerValidation {
  if (value === undefined) return { ok: true, value: false };
  if (typeof value !== 'boolean') {
    return { ok: false, field: 'allowUnauthenticatedPeer' };
  }
  return { ok: true, value };
}

interface ResolvedPeerAuth {
  readonly token?: string;
  readonly header: string;
  readonly scheme: string;
}

function resolvePeerAuth(
  base: PeerAuthConfig | undefined,
  override: PeerAuthConfig | undefined,
): ResolvedPeerAuth {
  const token = override?.token ?? base?.token;
  const headerRaw = override?.header ?? base?.header;
  const header = (headerRaw ?? PEER_AUTH_DEFAULT_HEADER).toLowerCase();
  const explicitScheme = override?.scheme ?? base?.scheme;
  const scheme =
    explicitScheme !== undefined
      ? explicitScheme
      : header === 'authorization'
        ? 'Bearer'
        : '';
  return {
    ...(token !== undefined ? { token } : {}),
    header,
    scheme,
  };
}

function constantTimeEquals(expected: string, provided: string): boolean {
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(provided, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export type PeerRefusalEnvelope = {
  readonly ok: false;
  readonly refusal: ServiceRefusalName;
  readonly field?: string;
  readonly subject?: string;
};

export type PeerEnvelope<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | PeerRefusalEnvelope;

type PeerHeaderMap = Readonly<Record<string, string | string[] | undefined>>;

export interface PeerRawRequest {
  readonly method: string;
  readonly pathname: string;
  readonly headers: PeerHeaderMap;
  readonly bytes: Uint8Array;
  readonly declaredLength?: number;
  readonly inboundCorrelationId?: string;
  readonly remoteAddress?: string;
  readonly clientKey?: string;
}

export interface PeerHandleResult {
  readonly status: number;
  readonly envelope: PeerEnvelope;
  readonly correlationId: string;
}

export interface PeerTransportDeps {
  readonly identity: Pick<
    IdentityPort,
    'verifyCrossTenantCapabilityBinding' | 'resolveCrossTenantTargetAuthority'
  >;
  readonly publication: Pick<
    PublicationPort,
    | 'checkPublicPublicationGate'
    | 'checkPublicAvailability'
    | 'pullPublicPublishedChanges'
    | 'getPublicationTombstone'
    | 'getPublicPublishedFeedBaseline'
  >;
  readonly catalog: Pick<CatalogPort, 'queryCatalogPublic'>;
  readonly limits: LimitsAdapter;
  readonly log: RedactedLogEmitter;
  readonly refusalMapper: RefusalMapper;
  readonly ids: IdGenerator;
  readonly peerAuth?: PeerAuthConfig;
  readonly allowUnauthenticatedPeer?: boolean;
}

type PeerValidation<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: ServiceRefusalName;
      readonly field?: string;
    };

function valid<T>(value: T): PeerValidation<T> {
  return { ok: true, value };
}

function invalid(
  field?: string,
  refusal: ServiceRefusalName = 'validation_error',
): { readonly ok: false; readonly refusal: ServiceRefusalName; readonly field?: string } {
  return {
    ok: false,
    refusal,
    ...(field !== undefined ? { field } : {}),
  };
}

function safePlainObject(value: unknown): Record<string, unknown> | undefined {
  try {
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function safeGet(obj: Record<string, unknown>, key: string): unknown {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeHas(obj: Record<string, unknown>, key: string): boolean {
  try {
    return Object.hasOwn(obj, key);
  } catch {
    return false;
  }
}

function safeKeys(obj: Record<string, unknown>): string[] | undefined {
  try {
    return Object.keys(obj);
  } catch {
    return undefined;
  }
}

function makeRefusal(
  refusal: ServiceRefusalName,
  field?: string,
  subject?: string,
): PeerRefusalEnvelope {
  const safeRefusal = isServiceRefusalName(refusal) ? refusal : 'internal_error';
  // Public no-oracle collapse: every `not_published` refusal has one identical
  // peer envelope shape with no field/subject (no existence/tenant oracle).
  if (safeRefusal === 'not_published') {
    return { ok: false, refusal: 'not_published' };
  }
  const safeField = sanitizeLogicalName(field);
  const safeSubject = sanitizeLogicalName(subject);
  return {
    ok: false,
    refusal: safeRefusal,
    ...(safeField !== undefined ? { field: safeField } : {}),
    ...(safeSubject !== undefined ? { subject: safeSubject } : {}),
  };
}

function refusalFromOutcome(outcome: {
  readonly refusal: unknown;
  readonly field?: unknown;
  readonly subject?: unknown;
}): PeerRefusalEnvelope {
  const refusal = isServiceRefusalName(outcome.refusal) ? outcome.refusal : 'internal_error';
  const field = typeof outcome.field === 'string' ? outcome.field : undefined;
  const subject = typeof outcome.subject === 'string' ? outcome.subject : undefined;
  return makeRefusal(refusal, field, subject);
}

type HeaderRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'value'; readonly value: string }
  | { readonly kind: 'multiple' };

function safeHeaders(value: unknown): PeerHeaderMap {
  if (typeof value !== 'object' || value === null) return {};
  try {
    if (!isPlainObject(value)) return {};
    const record = value as Record<string, unknown>;
    const out: Record<string, string | string[] | undefined> = {};
    for (const key of Object.keys(record)) {
      const raw = record[key];
      if (typeof raw === 'string') {
        out[key] = raw;
      } else if (Array.isArray(raw)) {
        out[key] = raw.filter((entry): entry is string => typeof entry === 'string');
      } else if (raw === undefined) {
        out[key] = undefined;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function readHeader(headers: PeerHeaderMap, name: string): HeaderRead {
  try {
    const lower = name.toLowerCase();
    const values: string[] = [];
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== lower) continue;
      const raw = headers[key];
      if (raw === undefined) continue;
      if (typeof raw === 'string') {
        values.push(raw);
      } else if (Array.isArray(raw)) {
        for (const entry of raw) {
          if (typeof entry === 'string') values.push(entry);
        }
      }
    }
    if (values.length === 0) return { kind: 'missing' };
    if (values.length > 1) return { kind: 'multiple' };
    return { kind: 'value', value: values[0] as string };
  } catch {
    return { kind: 'multiple' };
  }
}

function correlationFromHeaders(headers: PeerHeaderMap): string | undefined {
  const primary = readHeader(headers, 'x-correlation-id');
  if (primary.kind === 'value' && primary.value.length > 0) return primary.value;
  const fallback = readHeader(headers, 'correlation-id');
  if (fallback.kind === 'value' && fallback.value.length > 0) return fallback.value;
  return undefined;
}

function isJsonContentType(value: string): boolean {
  if (value.includes(',')) return false;
  const mediaType = value.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType !== undefined && JSON_MEDIA_TYPE_PATTERN.test(mediaType);
}

function jsonDepthWithin(root: unknown, maxDepth: number): boolean {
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
      for (const item of value) stack.push({ value: item, depth: frame.depth + 1 });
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

function validateClosedBody(
  raw: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
): PeerValidation<Record<string, unknown>> {
  const obj = safePlainObject(raw);
  if (!obj) return invalid('body');
  const keys = safeKeys(obj);
  if (!keys) return invalid('body');
  for (const required of requiredKeys) {
    if (!safeHas(obj, required)) return invalid(required);
  }
  const allowed = new Set(allowedKeys);
  for (const key of keys) {
    if (!allowed.has(key)) return invalid(key.length > 0 ? key : 'body');
  }
  return valid(obj);
}

function validateTargetWikiId(
  obj: Record<string, unknown>,
  pathTargetWikiId: string,
): PeerValidation<string> {
  const raw = safeGet(obj, 'targetWikiId');
  if (!isSafeLogicalId(raw, 128)) return invalid('targetWikiId');
  if (raw !== pathTargetWikiId) return invalid('targetWikiId');
  return valid(pathTargetWikiId);
}

function validateRequiredSafeId(
  obj: Record<string, unknown>,
  key: string,
): PeerValidation<string> {
  const raw = safeGet(obj, key);
  if (!isSafeLogicalId(raw, 128)) return invalid(key);
  return valid(raw);
}

function validateOptionalSafeId(
  obj: Record<string, unknown>,
  key: string,
): PeerValidation<string | undefined> {
  if (!safeHas(obj, key)) return valid(undefined);
  const raw = safeGet(obj, key);
  if (!isSafeLogicalId(raw, 128)) return invalid(key);
  return valid(raw);
}

function validateRequiredLimit(
  raw: unknown,
  max: number,
): PeerValidation<number> {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) {
    return invalid('limit');
  }
  return valid(raw);
}

function validateOptionalNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
): PeerValidation<string | undefined> {
  if (!safeHas(obj, key)) return valid(undefined);
  const raw = safeGet(obj, key);
  if (typeof raw !== 'string' || raw.length === 0) return invalid(key);
  return valid(raw);
}

function validateOptionalBindingScope(
  obj: Record<string, unknown>,
  key: string,
): PeerValidation<CapabilityBindingScope | undefined> {
  if (!safeHas(obj, key)) return valid(undefined);
  const raw = safeGet(obj, key);
  if (raw !== 'interlink.reference' && raw !== 'interlink.live_pull') {
    return invalid(key);
  }
  return valid(raw);
}

function validateCapabilityTokenValue(
  raw: unknown,
  limits: LimitsAdapter,
): PeerValidation<string> {
  if (typeof raw !== 'string') return invalid('capabilityToken');
  if (raw.length === 0 || /[\s\u0000-\u001f\u007f]/.test(raw)) {
    return invalid('capabilityToken', 'capability_invalid');
  }
  if (Buffer.byteLength(raw, 'utf8') > limits.capabilityTokenBytesMax()) {
    return invalid('capabilityToken', 'capability_invalid');
  }
  return valid(raw);
}

interface CapabilityAccess {
  readonly mode: 'capability';
  readonly capabilityToken: string;
}

function validateCapabilityTargetAccess(
  raw: unknown,
  limits: LimitsAdapter,
): PeerValidation<CapabilityAccess | undefined> {
  if (raw === undefined) return valid(undefined);
  const obj = safePlainObject(raw);
  if (!obj) return invalid('targetAccess');
  const mode = safeGet(obj, 'mode');
  // Authority-mode target access is never accepted on the inbound peer route.
  if (mode === 'authority') return invalid('targetAccess');
  if (mode !== 'capability') return invalid('targetAccess');
  const keys = safeKeys(obj);
  if (!keys) return invalid('targetAccess');
  for (const key of keys) {
    if (key !== 'mode' && key !== 'capabilityToken') return invalid('targetAccess');
  }
  if (!safeHas(obj, 'capabilityToken')) return invalid('targetAccess');
  const token = validateCapabilityTokenValue(safeGet(obj, 'capabilityToken'), limits);
  if (!token.ok) return token;
  return valid({ mode: 'capability', capabilityToken: token.value });
}

function validateCopyQuery(raw: unknown): PeerValidation<CopyQuerySpec> {
  const obj = safePlainObject(raw);
  if (!obj) return invalid('query');
  const keys = safeKeys(obj);
  if (!keys) return invalid('query');
  if (keys.includes('embedding')) return invalid('query.embedding');
  const allowed = new Set(['text', 'kinds', 'itemId']);
  for (const key of keys) {
    if (!allowed.has(key)) return invalid(`query.${key}`);
  }
  let text: string | undefined;
  let kinds: CatalogItemKind[] | undefined;
  let itemId: string | undefined;
  if (safeHas(obj, 'text')) {
    const value = safeGet(obj, 'text');
    if (value !== undefined) {
      if (typeof value !== 'string') return invalid('query.text');
      text = value;
    }
  }
  if (safeHas(obj, 'kinds')) {
    const value = safeGet(obj, 'kinds');
    if (value !== undefined) {
      if (!Array.isArray(value)) return invalid('query.kinds');
      const out: CatalogItemKind[] = [];
      for (const entry of value) {
        if (entry !== 'document' && entry !== 'fact') return invalid('query.kinds');
        out.push(entry);
      }
      kinds = out;
    }
  }
  if (safeHas(obj, 'itemId')) {
    const value = safeGet(obj, 'itemId');
    if (value !== undefined) {
      if (!isSafeLogicalId(value, 128)) return invalid('query.itemId');
      itemId = value;
    }
  }
  return valid({
    ...(text !== undefined ? { text } : {}),
    ...(kinds !== undefined ? { kinds } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
  });
}

type PeerRouteResolution =
  | {
      readonly ok: true;
      readonly targetWikiId: string;
      readonly operation: PeerOperation;
    }
  | {
      readonly ok: false;
      readonly refusal: 'route_not_found' | 'validation_error';
      readonly field?: string;
    };

function resolvePeerRoute(pathname: string): PeerRouteResolution {
  if (typeof pathname !== 'string') {
    return { ok: false, refusal: 'route_not_found', field: 'route' };
  }
  if (pathname.includes('?') || pathname.includes('#')) {
    return { ok: false, refusal: 'validation_error', field: 'query' };
  }
  if (!pathname.startsWith(PEER_PREFIX)) {
    return { ok: false, refusal: 'route_not_found', field: 'route' };
  }
  const rest = pathname.slice(PEER_PREFIX.length);
  const parts = rest.split('/');
  if (parts.length !== 2) return { ok: false, refusal: 'route_not_found', field: 'route' };
  const targetSegment = parts[0] as string;
  const operationSegment = parts[1] as string;
  if (
    operationSegment.length === 0 ||
    !(PEER_OPERATIONS as readonly string[]).includes(operationSegment)
  ) {
    return { ok: false, refusal: 'route_not_found', field: 'route' };
  }
  if (targetSegment.length === 0) return { ok: false, refusal: 'route_not_found', field: 'route' };
  let decoded: string;
  try {
    decoded = decodeURIComponent(targetSegment);
  } catch {
    return { ok: false, refusal: 'validation_error', field: 'targetWikiId' };
  }
  if (!isSafeLogicalId(decoded, 128)) {
    return { ok: false, refusal: 'validation_error', field: 'targetWikiId' };
  }
  return {
    ok: true,
    targetWikiId: decoded,
    operation: operationSegment as PeerOperation,
  };
}

function validAvailabilityDecision(
  raw: unknown,
  targetWikiId: string,
): { readonly publicationRevision: number } | undefined {
  const obj = safePlainObject(raw);
  if (!obj) return undefined;
  if (safeGet(obj, 'publiclyAvailable') !== true) return undefined;
  if (safeGet(obj, 'wikiId') !== targetWikiId) return undefined;
  const revision = safeGet(obj, 'publicationRevision');
  if (typeof revision !== 'number' || !Number.isFinite(revision)) return undefined;
  return { publicationRevision: revision };
}

function validGateDecision(
  raw: unknown,
  targetWikiId: string,
  path: PublicPublicationGatePath,
): PublicationGateDecision | undefined {
  const obj = safePlainObject(raw);
  if (!obj) return undefined;
  if (safeGet(obj, 'allowed') !== true) return undefined;
  if (safeGet(obj, 'wikiId') !== targetWikiId) return undefined;
  if (safeGet(obj, 'path') !== path) return undefined;
  const revision = safeGet(obj, 'publicationRevision');
  if (typeof revision !== 'number' || !Number.isFinite(revision)) return undefined;
  return {
    allowed: true,
    wikiId: targetWikiId,
    path,
    publicationRevision: revision,
  };
}

function sanitizeCatalogItem(raw: unknown): Record<string, unknown> | undefined {
  const obj = safePlainObject(raw);
  if (!obj) return undefined;
  const kind = safeGet(obj, 'kind');
  if (kind !== 'document' && kind !== 'fact') return undefined;
  const itemId = safeGet(obj, 'itemId');
  if (typeof itemId !== 'string' || itemId.length === 0 || itemId.length > 256) {
    return undefined;
  }
  const revision = safeGet(obj, 'revision');
  if (typeof revision !== 'string' || revision.length === 0 || revision.length > 256) {
    return undefined;
  }
  const watermark = safeGet(obj, 'watermark');
  if (typeof watermark !== 'string' || watermark.length === 0 || watermark.length > 256) {
    return undefined;
  }
  const payload = safePlainObject(safeGet(obj, 'payload'));
  if (!payload) return undefined;
  const embedding = safeGet(obj, 'embedding');
  if (embedding !== undefined) {
    if (
      !Array.isArray(embedding) ||
      !embedding.every((value) => typeof value === 'number' && Number.isFinite(value))
    ) {
      return undefined;
    }
  }
  // Reconstruct only the closed CatalogItemView fields; vectors and any extra
  // dependency-supplied properties are never echoed to a peer.
  return { kind, itemId, revision, watermark, payload };
}

function mapCatalogPage(
  raw: unknown,
  targetWikiId: string,
): CrossInstanceCatalogPage | undefined {
  const obj = safePlainObject(raw);
  if (!obj) return undefined;
  if (safeGet(obj, 'wikiId') !== targetWikiId) return undefined;
  if (safeGet(obj, 'tier') !== 'public') return undefined;
  const rawItems = safeGet(obj, 'items');
  if (!Array.isArray(rawItems)) return undefined;
  const items: Record<string, unknown>[] = [];
  for (const item of rawItems) {
    const clean = sanitizeCatalogItem(item);
    if (!clean) return undefined;
    items.push(clean);
  }
  const rawNext = safeGet(obj, 'nextCursor');
  let nextCursor: CatalogCursor | null = null;
  let hasMore = false;
  if (rawNext !== undefined && rawNext !== null) {
    if (typeof rawNext !== 'string' || rawNext.length === 0) return undefined;
    nextCursor = rawNext as CatalogCursor;
    hasMore = true;
  }
  return {
    targetWikiId,
    items: items as unknown as CrossInstanceCatalogPage['items'],
    nextCursor,
    hasMore,
  };
}

function sanitizeChangeEvent(
  raw: unknown,
  targetWikiId: string,
): Record<string, unknown> | undefined {
  const obj = safePlainObject(raw);
  if (!obj) return undefined;
  if (safeGet(obj, 'wikiId') !== targetWikiId) return undefined;
  const cursor = safeGet(obj, 'cursor');
  if (typeof cursor !== 'string' || cursor.length === 0) return undefined;
  const sequence = safeGet(obj, 'sequence');
  if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 0) {
    return undefined;
  }
  const kind = safeGet(obj, 'kind');
  if (typeof kind !== 'string' || kind.length === 0) return undefined;
  const enqueuedAt = safeGet(obj, 'enqueuedAt');
  if (typeof enqueuedAt !== 'string') return undefined;
  const releasedAt = safeGet(obj, 'releasedAt');
  if (typeof releasedAt !== 'string') return undefined;
  const revision = safeGet(obj, 'revision');
  if (revision !== undefined && typeof revision !== 'string') return undefined;
  return {
    wikiId: targetWikiId,
    cursor,
    sequence,
    kind,
    ...(revision !== undefined ? { revision } : {}),
    enqueuedAt,
    releasedAt,
  };
}

function mapChangePage(
  raw: unknown,
  targetWikiId: string,
): CrossInstanceChangePage | undefined {
  const obj = safePlainObject(raw);
  if (!obj) return undefined;
  if (safeGet(obj, 'wikiId') !== targetWikiId) return undefined;
  const rawEvents = safeGet(obj, 'events');
  if (!Array.isArray(rawEvents)) return undefined;
  const events: Record<string, unknown>[] = [];
  for (const event of rawEvents) {
    const clean = sanitizeChangeEvent(event, targetWikiId);
    if (!clean) return undefined;
    events.push(clean);
  }
  const hasMore = safeGet(obj, 'hasMore');
  if (typeof hasMore !== 'boolean') return undefined;
  const rawNext = safeGet(obj, 'nextCursor');
  let nextCursor: FeedCursor | null = null;
  if (rawNext !== undefined && rawNext !== null) {
    if (typeof rawNext !== 'string' || rawNext.length === 0) return undefined;
    nextCursor = rawNext as FeedCursor;
  }
  return {
    targetWikiId,
    events: events as unknown as readonly PublishedChangeEvent[],
    nextCursor: nextCursor as CrossInstanceChangePage['nextCursor'],
    hasMore,
  };
}

const AUTHORITY_ALLOWED_KEYS = new Set([
  'authorityRef',
  'principalId',
  'tenantId',
  'wikiId',
  'role',
  'encryptionLevel',
  'authMethod',
  'capabilityGrantId',
  'issuedAt',
  'expiresAt',
]);

const AUTHORITY_REQUIRED_KEYS = [
  'authorityRef',
  'principalId',
  'tenantId',
  'wikiId',
  'role',
  'encryptionLevel',
  'authMethod',
  'issuedAt',
  'expiresAt',
] as const;

function validateResolvedAuthority(raw: unknown): ResolvedAuthority | undefined {
  const obj = safePlainObject(raw);
  if (!obj) return undefined;
  const keys = safeKeys(obj);
  if (!keys) return undefined;
  for (const key of keys) {
    if (!AUTHORITY_ALLOWED_KEYS.has(key)) return undefined;
  }
  for (const key of AUTHORITY_REQUIRED_KEYS) {
    if (!safeHas(obj, key)) return undefined;
  }
  const authorityRef = safeGet(obj, 'authorityRef');
  const principalId = safeGet(obj, 'principalId');
  const tenantId = safeGet(obj, 'tenantId');
  const wikiId = safeGet(obj, 'wikiId');
  const role = safeGet(obj, 'role');
  const encryptionLevel = safeGet(obj, 'encryptionLevel');
  const authMethod = safeGet(obj, 'authMethod');
  const capabilityGrantId = safeGet(obj, 'capabilityGrantId');
  const issuedAt = safeGet(obj, 'issuedAt');
  const expiresAt = safeGet(obj, 'expiresAt');
  if (!isSafeLogicalId(authorityRef, 256)) return undefined;
  if (!isSafeLogicalId(principalId, 256)) return undefined;
  if (!isSafeLogicalId(tenantId, 256)) return undefined;
  if (!isSafeLogicalId(wikiId, 256)) return undefined;
  // Inbound peer authority is purpose-bound read-only viewer authority. The
  // authoritative encryptionLevel may be public or either client-encrypted
  // level; return it unchanged so interlink/publication gates enforce
  // encryption_lift_required where required.
  if (role !== 'viewer') return undefined;
  if (
    encryptionLevel !== 'public' &&
    encryptionLevel !== 'client_no_escrow' &&
    encryptionLevel !== 'client_escrow_wrapped'
  ) {
    return undefined;
  }
  if (authMethod !== 'device_token' && authMethod !== 'local_password' && authMethod !== 'oidc') {
    return undefined;
  }
  if (!isIsoDateString(issuedAt) || !isIsoDateString(expiresAt)) return undefined;
  if (Date.parse(expiresAt) <= Date.parse(issuedAt)) return undefined;
  if (capabilityGrantId !== undefined && !isSafeLogicalId(capabilityGrantId, 256)) {
    return undefined;
  }
  return {
    authorityRef,
    principalId,
    tenantId,
    wikiId,
    role,
    encryptionLevel,
    authMethod,
    ...(capabilityGrantId !== undefined ? { capabilityGrantId } : {}),
    issuedAt,
    expiresAt,
  };
}

interface ValidatedTombstone {
  readonly tenantId: string;
  readonly tombstoned: boolean;
  readonly tombstoneId?: string;
  readonly publicationRevision: number;
}

function validateTombstoneValue(
  raw: unknown,
  targetWikiId: string,
): ValidatedTombstone | undefined {
  const obj = safePlainObject(raw);
  if (!obj) return undefined;
  if (safeGet(obj, 'wikiId') !== targetWikiId) return undefined;
  const tenantId = safeGet(obj, 'tenantId');
  if (!isSafeLogicalId(tenantId, 256)) return undefined;
  const tombstoned = safeGet(obj, 'tombstoned');
  if (typeof tombstoned !== 'boolean') return undefined;
  const revision = safeGet(obj, 'publicationRevision');
  if (typeof revision !== 'number' || !Number.isFinite(revision)) return undefined;
  const tombstoneId = safeGet(obj, 'tombstoneId');
  if (tombstoneId !== undefined && (typeof tombstoneId !== 'string' || tombstoneId.length === 0)) {
    return undefined;
  }
  return {
    tenantId,
    tombstoned,
    ...(tombstoneId !== undefined ? { tombstoneId } : {}),
    publicationRevision: revision,
  };
}

function validateCapabilityBindingForTarget(
  raw: unknown,
  expected: {
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
  },
): PeerEnvelope | undefined {
  const obj = safePlainObject(raw);
  if (!obj) return makeRefusal('internal_error');
  const binding = safePlainObject(safeGet(obj, 'binding'));
  if (!binding) return makeRefusal('internal_error');
  const bindingTenant = safeGet(binding, 'targetTenantId');
  const bindingWiki = safeGet(binding, 'targetWikiId');
  const bindingReference = safeGet(binding, 'targetReference');
  const bindingScope = safeGet(binding, 'scope');
  if (
    bindingTenant !== expected.targetTenantId ||
    bindingWiki !== expected.targetWikiId ||
    bindingReference !== expected.targetReference ||
    bindingScope !== expected.scope
  ) {
    return makeRefusal('capability_invalid', 'targetAccess');
  }
  const state = safeGet(binding, 'state');
  if (state === 'revoked') return makeRefusal('capability_revoked', 'targetAccess');
  if (state !== 'active') return makeRefusal('internal_error');
  return undefined;
}

export class PeerTransportHandler {
  readonly #identity: PeerTransportDeps['identity'];
  readonly #publication: PeerTransportDeps['publication'];
  readonly #catalog: PeerTransportDeps['catalog'];
  readonly #limits: LimitsAdapter;
  readonly #log: RedactedLogEmitter;
  readonly #refusalMapper: RefusalMapper;
  readonly #ids: IdGenerator;
  readonly #peerAuth: PeerAuthConfig | undefined;
  readonly #allowUnauthenticatedPeer: boolean;

  constructor(deps: PeerTransportDeps) {
    this.#identity = deps.identity;
    this.#publication = deps.publication;
    this.#catalog = deps.catalog;
    this.#limits = deps.limits;
    this.#log = deps.log;
    this.#refusalMapper = deps.refusalMapper;
    this.#ids = deps.ids;
    this.#peerAuth = deps.peerAuth;
    this.#allowUnauthenticatedPeer = deps.allowUnauthenticatedPeer === true;
  }

  /**
   * Header-level peer preflight (route/method/version/content-type/auth) that
   * callers may run before reading the request body. Returns a refusal
   * envelope or undefined when headers are acceptable.
   */
  preflightHeaders(
    input: {
      readonly method: unknown;
      readonly pathname: unknown;
      readonly headers: unknown;
    },
    peerAuthOverride?: PeerAuthConfig,
    allowUnauthenticatedPeerOverride?: boolean,
  ): PeerRefusalEnvelope | undefined {
    let method = '';
    let pathname = '';
    let headers: PeerHeaderMap = {};
    try {
      method = typeof input.method === 'string' ? input.method.toUpperCase() : '';
      pathname = typeof input.pathname === 'string' ? input.pathname : '';
      headers = safeHeaders(input.headers);
    } catch {
      return makeRefusal('validation_error', 'body');
    }
    const checked = this.#checkHeaders(
      method,
      pathname,
      headers,
      peerAuthOverride,
      allowUnauthenticatedPeerOverride,
    );
    return checked.ok ? undefined : checked.envelope;
  }

  async handle(
    raw: PeerRawRequest,
    peerAuthOverride?: PeerAuthConfig,
    allowUnauthenticatedPeerOverride?: boolean,
  ): Promise<PeerHandleResult> {
    const requestId = this.#ids.requestId();
    let correlationId = this.#ids.correlationId();
    try {
      const headers = safeHeaders(raw?.headers);
      const inbound = correlationFromHeaders(headers);
      const inboundCorrelation =
        inbound ?? (typeof raw?.inboundCorrelationId === 'string' ? raw.inboundCorrelationId : undefined);
      correlationId = resolveCorrelationId(inboundCorrelation, this.#limits, this.#ids);
    } catch {
      correlationId = this.#ids.correlationId();
    }
    const ids: RequestIds = { requestId, correlationId };
    try {
      const outcome = await this.#dispatch(
        raw,
        ids,
        peerAuthOverride,
        allowUnauthenticatedPeerOverride,
      );
      if (!outcome.ok) this.#logRefusal(ids, outcome);
      return {
        status: outcome.ok ? 200 : this.#refusalMapper.httpStatus(outcome.refusal),
        envelope: outcome,
        correlationId,
      };
    } catch {
      const outcome = makeRefusal('internal_error');
      this.#logRefusal(ids, outcome);
      return {
        status: this.#refusalMapper.httpStatus('internal_error'),
        envelope: outcome,
        correlationId,
      };
    }
  }

  #checkHeaders(
    method: string,
    pathname: string,
    headers: PeerHeaderMap,
    peerAuthOverride: PeerAuthConfig | undefined,
    allowUnauthenticatedPeerOverride: boolean | undefined,
  ):
    | {
        readonly ok: true;
        readonly route: {
          readonly targetWikiId: string;
          readonly operation: PeerOperation;
        };
      }
    | { readonly ok: false; readonly envelope: PeerRefusalEnvelope } {
    const route = resolvePeerRoute(pathname);
    if (!route.ok) {
      return { ok: false, envelope: makeRefusal(route.refusal, route.field) };
    }
    if (method !== 'POST') {
      return { ok: false, envelope: makeRefusal('method_not_allowed', 'method') };
    }
    const version = readHeader(headers, PEER_CONTRACT_VERSION_HEADER);
    if (
      version.kind !== 'value' ||
      version.value.trim() !== String(PEER_CONTRACT_VERSION)
    ) {
      return {
        ok: false,
        envelope: makeRefusal('validation_error', PEER_CONTRACT_VERSION_HEADER),
      };
    }
    const contentType = readHeader(headers, 'content-type');
    if (contentType.kind !== 'value' || !isJsonContentType(contentType.value)) {
      return { ok: false, envelope: makeRefusal('validation_error', 'content-type') };
    }
    const auth = resolvePeerAuth(this.#peerAuth, peerAuthOverride);
    const allowUnauthenticated =
      allowUnauthenticatedPeerOverride ?? this.#allowUnauthenticatedPeer;
    if (auth.token !== undefined) {
      const provided = readHeader(headers, auth.header);
      const expected =
        auth.scheme.length > 0 ? `${auth.scheme} ${auth.token}` : auth.token;
      if (
        provided.kind !== 'value' ||
        !constantTimeEquals(expected, provided.value)
      ) {
        return {
          ok: false,
          envelope: makeRefusal('unauthenticated', undefined, 'peer.auth'),
        };
      }
    } else if (allowUnauthenticated !== true) {
      // Fail closed: no peer auth token configured and no explicit opt-in.
      return {
        ok: false,
        envelope: makeRefusal('unauthenticated', undefined, 'peer.auth'),
      };
    }
    return {
      ok: true,
      route: { targetWikiId: route.targetWikiId, operation: route.operation },
    };
  }

  #logRefusal(ids: RequestIds, outcome: PeerEnvelope): void {
    if (outcome.ok) return;
    try {
      const routeRefusal =
        outcome.refusal === 'route_not_found' || outcome.refusal === 'method_not_allowed';
      this.#log.refusal({
        level: outcome.refusal === 'internal_error' ? 'error' : 'warn',
        event:
          outcome.refusal === 'internal_error' ? 'request.internal_error' : 'request.refused',
        operation: routeRefusal ? 'route.resolve' : 'transport.preparse',
        refusal: outcome.refusal,
        ids,
        ...(outcome.field !== undefined ? { field: outcome.field } : {}),
        ...(outcome.subject !== undefined ? { subject: outcome.subject } : {}),
      });
    } catch {
      // Logging failures must never escape the transport boundary.
    }
  }

  async #dispatch(
    raw: PeerRawRequest,
    ids: RequestIds,
    peerAuthOverride: PeerAuthConfig | undefined,
    allowUnauthenticatedPeerOverride: boolean | undefined,
  ): Promise<PeerEnvelope> {
    let method = '';
    let pathname = '';
    let headers: PeerHeaderMap = {};
    try {
      method = typeof raw.method === 'string' ? raw.method.toUpperCase() : '';
      pathname = typeof raw.pathname === 'string' ? raw.pathname : '';
      headers = safeHeaders(raw.headers);
    } catch {
      return makeRefusal('validation_error', 'body');
    }

    const checked = this.#checkHeaders(
      method,
      pathname,
      headers,
      peerAuthOverride,
      allowUnauthenticatedPeerOverride,
    );
    if (!checked.ok) return checked.envelope;
    const route = checked.route;

    const bytes = raw.bytes;
    if (!(bytes instanceof Uint8Array)) return makeRefusal('validation_error', 'body');
    const maxBytes = this.#limits.bodyBytesMax();
    if (raw.declaredLength !== undefined) {
      if (
        typeof raw.declaredLength !== 'number' ||
        !Number.isInteger(raw.declaredLength) ||
        raw.declaredLength < 0
      ) {
        return makeRefusal('validation_error', 'body');
      }
    }
    if (
      bytes.byteLength > maxBytes ||
      (raw.declaredLength !== undefined && raw.declaredLength > maxBytes)
    ) {
      return makeRefusal('payload_too_large', 'body');
    }

    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return makeRefusal('validation_error', 'body');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return makeRefusal('validation_error', 'body');
    }
    if (!isPlainObject(parsed)) return makeRefusal('validation_error', 'body');
    if (!jsonDepthWithin(parsed, MAX_PEER_JSON_DEPTH)) {
      return makeRefusal('validation_error', 'body');
    }

    const ctx: OperationContext = {
      requestId: ids.requestId,
      correlationId: ids.correlationId,
      surface: 'http',
    };
    const body = parsed as Record<string, unknown>;
    switch (route.operation) {
      case 'catalog-page':
        return await this.#catalogPage(body, ctx, route.targetWikiId);
      case 'changes':
        return await this.#changes(body, ctx, route.targetWikiId);
      case 'gate':
        return await this.#gate(body, ctx, route.targetWikiId);
      case 'authority':
        return await this.#authority(body, ctx, route.targetWikiId);
      case 'availability':
        return await this.#availability(body, ctx, route.targetWikiId);
      case 'baseline-reset':
        return await this.#baselineReset(body, ctx, route.targetWikiId);
    }
  }

  async #preAvailability(
    ctx: OperationContext,
    targetWikiId: string,
  ): Promise<
    | { readonly ok: true; readonly publicationRevision: number }
    | { readonly ok: false; readonly envelope: PeerEnvelope }
  > {
    const outcome = await this.#publication.checkPublicAvailability({
      ctx,
      wikiId: targetWikiId,
    });
    if (!outcome.ok) {
      return {
        ok: false,
        envelope:
          outcome.refusal === 'not_published'
            ? makeRefusal('not_published')
            : refusalFromOutcome(outcome),
      };
    }
    const decision = validAvailabilityDecision(outcome.value, targetWikiId);
    if (!decision) {
      return { ok: false, envelope: makeRefusal('internal_error') };
    }
    return { ok: true, publicationRevision: decision.publicationRevision };
  }

  async #postAvailabilityUnchanged(
    ctx: OperationContext,
    targetWikiId: string,
    expectedRevision: number,
  ): Promise<boolean> {
    const outcome = await this.#publication.checkPublicAvailability({
      ctx,
      wikiId: targetWikiId,
    });
    if (!outcome.ok) return false;
    const decision = validAvailabilityDecision(outcome.value, targetWikiId);
    return decision !== undefined && decision.publicationRevision === expectedRevision;
  }

  async #catalogPage(
    body: Record<string, unknown>,
    ctx: OperationContext,
    targetWikiId: string,
  ): Promise<PeerEnvelope> {
    const closed = validateClosedBody(
      body,
      ['targetWikiId', 'query', 'limit', 'cursor'],
      ['targetWikiId', 'query', 'limit'],
    );
    if (!closed.ok) return makeRefusal(closed.refusal, closed.field);
    const target = validateTargetWikiId(closed.value, targetWikiId);
    if (!target.ok) return makeRefusal(target.refusal, target.field);
    const query = validateCopyQuery(safeGet(closed.value, 'query'));
    if (!query.ok) return makeRefusal(query.refusal, query.field);
    const limit = validateRequiredLimit(
      safeGet(closed.value, 'limit'),
      this.#limits.pageSizeMax(),
    );
    if (!limit.ok) return makeRefusal(limit.refusal, limit.field);
    const cursor = validateOptionalNonEmptyString(closed.value, 'cursor');
    if (!cursor.ok) return makeRefusal(cursor.refusal, cursor.field);

    const gate = await this.#publication.checkPublicPublicationGate({
      ctx,
      wikiId: targetWikiId,
      path: 'searchability',
    });
    if (!gate.ok) return refusalFromOutcome(gate);
    if (!validGateDecision(gate.value, targetWikiId, 'searchability')) {
      return makeRefusal('internal_error');
    }

    const before = await this.#preAvailability(ctx, targetWikiId);
    if (!before.ok) return before.envelope;

    const catalogQuery: CatalogQuerySpec = query.value;
    const result = await this.#catalog.queryCatalogPublic({
      ctx,
      wikiId: targetWikiId,
      query: catalogQuery,
      limit: limit.value,
      ...(cursor.value !== undefined ? { cursor: cursor.value as CatalogCursor } : {}),
      includeVectors: false,
    });
    if (!result.ok) return refusalFromOutcome(result);
    const page = mapCatalogPage(result.value, targetWikiId);
    if (!page) return makeRefusal('internal_error');

    // Post-query availability/revision recheck: any drift discards the page
    // (rows and vectors) with the uniform not_published no-oracle refusal.
    if (
      !(await this.#postAvailabilityUnchanged(
        ctx,
        targetWikiId,
        before.publicationRevision,
      ))
    ) {
      return makeRefusal('not_published');
    }
    return { ok: true, value: page };
  }

  async #changes(
    body: Record<string, unknown>,
    ctx: OperationContext,
    targetWikiId: string,
  ): Promise<PeerEnvelope> {
    const closed = validateClosedBody(
      body,
      [
        'targetWikiId',
        'limit',
        'since',
        'targetAccess',
        'targetTenantId',
        'targetReference',
        'bindingScope',
      ],
      ['targetWikiId', 'limit'],
    );
    if (!closed.ok) return makeRefusal(closed.refusal, closed.field);
    const target = validateTargetWikiId(closed.value, targetWikiId);
    if (!target.ok) return makeRefusal(target.refusal, target.field);
    const limit = validateRequiredLimit(
      safeGet(closed.value, 'limit'),
      this.#limits.pageSizeMax(),
    );
    if (!limit.ok) return makeRefusal(limit.refusal, limit.field);
    const since = validateOptionalNonEmptyString(closed.value, 'since');
    if (!since.ok) return makeRefusal(since.refusal, since.field);
    const targetAccess = validateCapabilityTargetAccess(
      safeGet(closed.value, 'targetAccess'),
      this.#limits,
    );
    if (!targetAccess.ok) return makeRefusal(targetAccess.refusal, targetAccess.field);
    const targetTenantId = validateOptionalSafeId(closed.value, 'targetTenantId');
    if (!targetTenantId.ok) return makeRefusal(targetTenantId.refusal, targetTenantId.field);
    const targetReference = validateOptionalSafeId(closed.value, 'targetReference');
    if (!targetReference.ok) return makeRefusal(targetReference.refusal, targetReference.field);
    const bindingScope = validateOptionalBindingScope(closed.value, 'bindingScope');
    if (!bindingScope.ok) return makeRefusal(bindingScope.refusal, bindingScope.field);

    if (targetAccess.value !== undefined) {
      if (targetTenantId.value === undefined) return makeRefusal('validation_error', 'targetTenantId');
      if (targetReference.value === undefined) return makeRefusal('validation_error', 'targetReference');
      if (bindingScope.value === undefined) return makeRefusal('validation_error', 'bindingScope');
      const verified = await this.#identity.verifyCrossTenantCapabilityBinding({
        ctx,
        token: targetAccess.value.capabilityToken,
        targetTenantId: targetTenantId.value,
        targetWikiId,
        targetReference: targetReference.value,
        scope: bindingScope.value,
      });
      if (!verified.ok) return refusalFromOutcome(verified);
      const mismatch = validateCapabilityBindingForTarget(verified.value, {
        targetTenantId: targetTenantId.value,
        targetWikiId,
        targetReference: targetReference.value,
        scope: bindingScope.value,
      });
      if (mismatch !== undefined) return mismatch;
    }

    const before = await this.#preAvailability(ctx, targetWikiId);
    if (!before.ok) return before.envelope;

    const outcome = await this.#publication.pullPublicPublishedChanges({
      ctx,
      wikiId: targetWikiId,
      ...(since.value !== undefined ? { since: since.value as FeedCursor } : {}),
      limit: limit.value,
    });
    if (!outcome.ok) return refusalFromOutcome(outcome);
    const page = mapChangePage(outcome.value, targetWikiId);
    if (!page) return makeRefusal('internal_error');

    // Discard the change page if availability or the publication revision
    // changed/deleted during the read (no stale or private events).
    if (
      !(await this.#postAvailabilityUnchanged(
        ctx,
        targetWikiId,
        before.publicationRevision,
      ))
    ) {
      return makeRefusal('not_published');
    }
    return { ok: true, value: page };
  }

  async #gate(
    body: Record<string, unknown>,
    ctx: OperationContext,
    targetWikiId: string,
  ): Promise<PeerEnvelope> {
    const closed = validateClosedBody(
      body,
      ['targetWikiId', 'path'],
      ['targetWikiId', 'path'],
    );
    if (!closed.ok) return makeRefusal(closed.refusal, closed.field);
    const target = validateTargetWikiId(closed.value, targetWikiId);
    if (!target.ok) return makeRefusal(target.refusal, target.field);
    const path = safeGet(closed.value, 'path');
    if (
      typeof path !== 'string' ||
      !(PUBLIC_GATE_PATHS as readonly string[]).includes(path)
    ) {
      return makeRefusal('validation_error', 'path');
    }
    const outcome = await this.#publication.checkPublicPublicationGate({
      ctx,
      wikiId: targetWikiId,
      path: path as PublicPublicationGatePath,
    });
    if (!outcome.ok) return refusalFromOutcome(outcome);
    const decision = validGateDecision(
      outcome.value,
      targetWikiId,
      path as PublicPublicationGatePath,
    );
    if (!decision) return makeRefusal('internal_error');
    return { ok: true, value: decision };
  }

  async #authority(
    body: Record<string, unknown>,
    ctx: OperationContext,
    targetWikiId: string,
  ): Promise<PeerEnvelope> {
    const closed = validateClosedBody(
      body,
      [
        'targetWikiId',
        'targetTenantId',
        'targetReference',
        'capabilityToken',
        'bindingScope',
      ],
      [
        'targetWikiId',
        'targetTenantId',
        'targetReference',
        'capabilityToken',
        'bindingScope',
      ],
    );
    if (!closed.ok) return makeRefusal(closed.refusal, closed.field);
    const target = validateTargetWikiId(closed.value, targetWikiId);
    if (!target.ok) return makeRefusal(target.refusal, target.field);
    const targetTenantId = validateRequiredSafeId(closed.value, 'targetTenantId');
    if (!targetTenantId.ok) return makeRefusal(targetTenantId.refusal, targetTenantId.field);
    const targetReference = validateRequiredSafeId(closed.value, 'targetReference');
    if (!targetReference.ok) return makeRefusal(targetReference.refusal, targetReference.field);
    const bindingScope = validateOptionalBindingScope(closed.value, 'bindingScope');
    if (!bindingScope.ok || bindingScope.value === undefined) {
      return makeRefusal('validation_error', 'bindingScope');
    }
    const token = validateCapabilityTokenValue(
      safeGet(closed.value, 'capabilityToken'),
      this.#limits,
    );
    if (!token.ok) return makeRefusal(token.refusal, token.field);

    const outcome = await this.#identity.resolveCrossTenantTargetAuthority({
      ctx,
      token: token.value,
      targetTenantId: targetTenantId.value,
      targetWikiId,
      targetReference: targetReference.value,
      scope: bindingScope.value,
    });
    if (!outcome.ok) return refusalFromOutcome(outcome);
    const authority = validateResolvedAuthority(outcome.value);
    if (
      !authority ||
      authority.wikiId !== targetWikiId ||
      authority.tenantId !== targetTenantId.value
    ) {
      return makeRefusal('internal_error');
    }
    return { ok: true, value: authority };
  }

  async #availability(
    body: Record<string, unknown>,
    ctx: OperationContext,
    targetWikiId: string,
  ): Promise<PeerEnvelope> {
    const closed = validateClosedBody(
      body,
      ['targetWikiId', 'targetTenantId'],
      ['targetWikiId', 'targetTenantId'],
    );
    if (!closed.ok) return makeRefusal(closed.refusal, closed.field);
    const target = validateTargetWikiId(closed.value, targetWikiId);
    if (!target.ok) return makeRefusal(target.refusal, target.field);
    const targetTenantId = validateRequiredSafeId(closed.value, 'targetTenantId');
    if (!targetTenantId.ok) return makeRefusal(targetTenantId.refusal, targetTenantId.field);

    const tombstoneOutcome = await this.#publication.getPublicationTombstone({
      ctx,
      wikiId: targetWikiId,
    });
    if (!tombstoneOutcome.ok) return refusalFromOutcome(tombstoneOutcome);
    const tombstone = validateTombstoneValue(tombstoneOutcome.value, targetWikiId);
    if (!tombstone) return makeRefusal('internal_error');
    if (tombstone.tenantId !== targetTenantId.value) {
      // Uniform no-oracle collapse: never disclose wiki existence or tenant.
      return makeRefusal('not_published');
    }

    if (tombstone.tombstoned) {
      // Tombstoned/deleted short-circuit: do not call the availability probe
      // for a tombstoned record; map the tombstone decision directly.
      const decision: RemoteAvailabilityDecision = {
        targetWikiId,
        targetTenantId: targetTenantId.value,
        publiclyAvailable: false,
        tombstoned: true,
        publicationRevision: tombstone.publicationRevision,
        ...(tombstone.tombstoneId !== undefined
          ? { tombstoneId: tombstone.tombstoneId }
          : {}),
      };
      return { ok: true, value: decision };
    }

    const availabilityOutcome = await this.#publication.checkPublicAvailability({
      ctx,
      wikiId: targetWikiId,
    });
    if (!availabilityOutcome.ok) return refusalFromOutcome(availabilityOutcome);
    const available = validAvailabilityDecision(availabilityOutcome.value, targetWikiId);
    if (!available) return makeRefusal('internal_error');
    if (available.publicationRevision !== tombstone.publicationRevision) {
      return makeRefusal('not_published');
    }
    const decision: RemoteAvailabilityDecision = {
      targetWikiId,
      targetTenantId: targetTenantId.value,
      publiclyAvailable: true,
      tombstoned: false,
      publicationRevision: available.publicationRevision,
    };
    return { ok: true, value: decision };
  }

  async #baselineReset(
    body: Record<string, unknown>,
    ctx: OperationContext,
    targetWikiId: string,
  ): Promise<PeerEnvelope> {
    // Contract (updated): baseline-reset is target-only. Reject any
    // targetAccess / targetTenantId / bindingScope / targetReference field
    // fail-closed until the contract carries binding verification material.
    const closed = validateClosedBody(
      body,
      ['targetWikiId'],
      ['targetWikiId'],
    );
    if (!closed.ok) return makeRefusal(closed.refusal, closed.field);
    const target = validateTargetWikiId(closed.value, targetWikiId);
    if (!target.ok) return makeRefusal(target.refusal, target.field);

    const before = await this.#preAvailability(ctx, targetWikiId);
    if (!before.ok) return before.envelope;

    const outcome = await this.#publication.getPublicPublishedFeedBaseline({
      ctx,
      wikiId: targetWikiId,
    });
    if (!outcome.ok) return refusalFromOutcome(outcome);
    const value = safePlainObject(outcome.value);
    if (!value) return makeRefusal('internal_error');
    if (safeGet(value, 'wikiId') !== targetWikiId) return makeRefusal('internal_error');
    const sequence = safeGet(value, 'sequence');
    if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 0) {
      return makeRefusal('internal_error');
    }
    const rawHead = safeGet(value, 'headCursor');
    let headCursor: FeedCursor | null = null;
    if (rawHead !== undefined && rawHead !== null) {
      if (typeof rawHead !== 'string') return makeRefusal('internal_error');
      headCursor = rawHead as FeedCursor;
    }

    if (
      !(await this.#postAvailabilityUnchanged(
        ctx,
        targetWikiId,
        before.publicationRevision,
      ))
    ) {
      return makeRefusal('not_published');
    }
    return {
      ok: true,
      value: {
        targetWikiId,
        headCursor,
        sequence,
      },
    };
  }
}
