import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createSecureContext } from 'node:tls';
import type { Socket } from 'node:net';
import { createHash, X509Certificate } from 'node:crypto';
import {
  ServiceApiStartupError,
  type ServiceApi,
} from '../composition/create-service-api.ts';
import type {
  RefusalEnvelope,
  RequestIds,
  ServiceEnvelope,
  ServiceRefusalName,
} from '../ports/service-surface-port.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { resolveCorrelationId } from './adapter-common.ts';
import { RouteRegistry } from './route-registry.ts';
import { markCallerClassRateLimitChecked } from './rate-limit-proof.ts';
import {
  JSON_RPC_CODES,
  SERVER_IDS,
  buildJsonRpcErrorPayload,
  checkBoundaryRateLimit,
  freshIds,
  idsFromEnvelope,
  jsonRpcErrorCode,
  logServerAborted,
  logServerInternalError,
  logServerRateLimited,
  logServerRefusal,
  serverPreParseRefusal,
} from './transport-common.ts';
import { handleMcpJsonRpcBytes, type McpJsonRpcOutcome } from './mcp-json-rpc.ts';
import {
  PEER_CONTRACT_VERSION,
  PEER_CONTRACT_VERSION_HEADER,
  validateAllowUnauthenticatedPeer,
  validatePeerAuthPartial,
  type PeerAuthConfig,
  type PeerEnvelope,
} from './peer-transport.ts';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_MCP_PATH = '/mcp';
const DEFAULT_SHUTDOWN_GRACE_MS = 2000;
const RESERVED_HTTP_PREFIXES = ['/v1'] as const;

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/;

const PASS_THROUGH_HEADERS = [
  'authorization',
  'x-session-ref',
  'x-capability-token',
  'x-wiki-id',
  'content-type',
  'x-correlation-id',
  'correlation-id',
] as const;

export interface ServiceTlsOptions {
  /** PEM private key for the HTTPS listener. */
  readonly key: string | Buffer;
  /** PEM certificate chain for the HTTPS listener. */
  readonly cert: string | Buffer;
  /** Optional trusted CA bundle(s) for client certificate and chain validation. */
  readonly ca?: string | Buffer | readonly (string | Buffer)[];
  /** Request a client certificate (set true with rejectUnauthorized for mTLS). */
  readonly requestCert?: boolean;
  /** Reject clients whose certificate fails verification. */
  readonly rejectUnauthorized?: boolean;
  /** Minimum accepted TLS protocol version. */
  readonly minVersion?: 'TLSv1.2' | 'TLSv1.3';
  /** Optional passphrase for an encrypted private key (never logged). */
  readonly passphrase?: string;
}

interface NormalizedTlsConfig {
  readonly key: string | Buffer;
  readonly cert: string | Buffer;
  readonly ca?: string | Buffer | Array<string | Buffer>;
  readonly requestCert?: boolean;
  readonly rejectUnauthorized?: boolean;
  readonly minVersion?: 'TLSv1.2' | 'TLSv1.3';
  readonly passphrase?: string;
}

export interface ServiceHttpServerOptions {
  /** Bind host. Defaults to loopback `127.0.0.1`. */
  readonly host?: string;
  /** Bind port. Use `0` (default) for an ephemeral test port. */
  readonly port?: number;
  /** Path serving the MCP JSON-RPC 2.0 endpoint. Defaults to `/mcp`. */
  readonly mcpPath?: string;
  /**
   * Explicit Host header allowlist (with optional `:port`). Defaults to the
   * bound loopback address and localhost aliases at the actual port.
   */
  readonly allowedHosts?: readonly string[];
  /**
   * Additional trusted Origin values (`scheme://host[:port]`). Same-origin
   * (`http://<Host>`) is always allowed unless an Origin does not match.
   */
  readonly allowedOrigins?: readonly string[];
  /**
   * Explicit opt-in to bind plain HTTP on a non-loopback address. Defaults to
   * false; terminate TLS in a trusted reverse proxy for network deployments.
   */
  readonly allowInsecureNonLoopback?: boolean;
  /**
   * Optional TLS configuration. When present the server uses `node:https`
   * and may bind non-loopback addresses without `allowInsecureNonLoopback`.
   * Key, certificate, CA and passphrase material are never logged.
   */
  readonly tls?: ServiceTlsOptions;
  /** Bounded shutdown grace before remaining sockets are destroyed. */
  readonly shutdownGraceMs?: number;
  /** Optional shared-secret auth for inbound peer routes (overrides API config). */
  readonly peerAuthToken?: string;
  /** Peer auth header name; defaults to `authorization` (contract/adapter default). */
  readonly peerAuthHeader?: string;
  /** Optional peer auth scheme prefix (defaults to Bearer for authorization). */
  readonly peerAuthScheme?: string;
  /**
   * Explicit opt-in to serve unauthenticated peer routes when no peer auth
   * token is configured. Defaults to false (fail closed).
   */
  readonly allowUnauthenticatedPeer?: boolean;
}

export interface ServiceHttpServerHandle {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly mcpPath: string;
  readonly protocol: 'http' | 'https';
  readonly secure: boolean;
  readonly baseUrl: string;
  readonly url: string;
  close(): Promise<void>;
}

export interface ServiceHttpServerController {
  readonly server: Server;
  readonly mcpPath: string;
  readonly protocol: 'http' | 'https';
  readonly secure: boolean;
  start(): Promise<ServiceHttpServerHandle>;
  close(): Promise<void>;
}

interface RequestContext {
  readonly ids: RequestIds;
  readonly inboundCorrelation: string | undefined;
  readonly clientKey: string;
  readonly remoteAddress: string | undefined;
  readonly method: string;
  readonly rawUrl: string | undefined;
}

interface ServerRuntimeState {
  allowedHosts?: readonly string[];
  readonly allowedOrigins: readonly string[];
  readonly peerAuth?: PeerAuthConfig;
  readonly allowUnauthenticatedPeer?: boolean;
  readonly secure: boolean;
}

type TransportResponseFormat = 'http' | 'mcp';

type BodyReadResult =
  | { readonly kind: 'complete'; readonly bytes: Uint8Array; readonly declaredLength?: number }
  | { readonly kind: 'too_large'; readonly reason: 'declared' | 'stream'; readonly declaredLength?: number }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' };

type WriteOutcome = 'ok' | 'serialize_failed' | 'write_failed';

interface ParsedHost {
  readonly hostHeader: string;
  readonly hostname: string;
  readonly port?: string;
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (Array.isArray(value)) {
    const first = value[0];
    if (typeof first === 'string' && first.length > 0) return first;
  }
  return undefined;
}

function inboundCorrelationHeader(req: IncomingMessage): string | undefined {
  return (
    headerString(req.headers['x-correlation-id']) ??
    headerString(req.headers['correlation-id'])
  );
}

function parseDeclaredLength(req: IncomingMessage): number | undefined {
  const raw = headerString(req.headers['content-length']);
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function requestHasBody(req: IncomingMessage): boolean {
  const rawLength = headerString(req.headers['content-length']);
  if (rawLength !== undefined) {
    const parsed = parseDeclaredLength(req);
    if (parsed === undefined || parsed > 0) return true;
  }
  const transferEncoding = headerString(req.headers['transfer-encoding']);
  if (transferEncoding !== undefined && transferEncoding.length > 0) return true;
  return false;
}

function hasJsonContentType(req: IncomingMessage): boolean {
  const raw = headerString(req.headers['content-type']);
  if (raw === undefined || raw.length === 0) return false;
  if (raw.includes(',')) return false;
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

function deriveClientKey(remoteAddress: string | undefined): string {
  const material =
    typeof remoteAddress === 'string' && remoteAddress.length > 0 ? remoteAddress : 'unknown';
  const digest = createHash('sha256')
    .update(`service-api-http:${material}`)
    .digest('hex');
  return `http-client-${digest.slice(0, 32)}`;
}

function createRequestContext(api: ServiceApi, req: IncomingMessage): RequestContext {
  const inboundCorrelation = inboundCorrelationHeader(req);
  const correlationId = resolveCorrelationId(inboundCorrelation, api.limits, SERVER_IDS);
  const remoteAddress = req.socket?.remoteAddress;
  let method = 'GET';
  try {
    method = (req.method ?? 'GET').toUpperCase();
  } catch {
    method = 'GET';
  }
  let rawUrl: string | undefined;
  try {
    rawUrl = typeof req.url === 'string' ? req.url : undefined;
  } catch {
    rawUrl = undefined;
  }
  return {
    ids: { requestId: SERVER_IDS.requestId(), correlationId },
    inboundCorrelation,
    clientKey: deriveClientKey(remoteAddress),
    remoteAddress,
    method,
    rawUrl,
  };
}

function rawPathLooksLikeMcp(rawUrl: string | undefined, mcpPath: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const queryIndex = rawUrl.indexOf('?');
  const path = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  return path === mcpPath;
}

function isPeerPathname(pathname: string): boolean {
  return pathname === '/v1/peer' || pathname.startsWith('/v1/peer/');
}

function rawPathLooksLikePeer(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== 'string') return false;
  const queryIndex = rawUrl.indexOf('?');
  const path = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
  return isPeerPathname(path);
}

function peerHeadersFromRequest(
  req: IncomingMessage,
): Record<string, string[] | undefined> {
  const out: Record<string, string[] | undefined> = {};
  try {
    const raw = req.rawHeaders;
    if (Array.isArray(raw)) {
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const name = raw[i];
        const value = raw[i + 1];
        if (typeof name !== 'string' || typeof value !== 'string') continue;
        const lower = name.toLowerCase();
        const existing = out[lower] ?? [];
        existing.push(value);
        out[lower] = existing;
      }
      return out;
    }
  } catch {
    // fall through to normalized headers
  }
  try {
    for (const key of Object.keys(req.headers)) {
      const value = req.headers[key];
      if (typeof value === 'string') out[key.toLowerCase()] = [value];
      else if (Array.isArray(value)) out[key.toLowerCase()] = value;
    }
  } catch {
    // ignore hostile headers
  }
  return out;
}

function safeRequestHeaders(req: IncomingMessage, pathname: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of PASS_THROUGH_HEADERS) {
    const value = headerString(req.headers[name]);
    if (value !== undefined) headers[name] = value;
  }
  // Ambient Cookie credentials are never forwarded by default. Browser cookie
  // auth is stripped; callers must present non-ambient auth headers.
  if (Object.hasOwn(req.headers, 'cookie')) {
    delete headers.cookie;
  }
  // Server-owned pseudo-headers are always set last so client headers cannot
  // spoof the HTTP method or route path passed to the pure adapter.
  headers.method = (req.method ?? 'GET').toUpperCase();
  headers.path = pathname;
  return headers;
}

function validateOriginFormTarget(rawUrl: string | undefined):
  | { readonly ok: true; readonly pathname: string; readonly rawTarget: string }
  | { readonly ok: false } {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 8192) {
    return { ok: false };
  }
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return { ok: false };
  if (/[\x00-\x1f\x7f\s\\#]/.test(rawUrl)) return { ok: false };
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, 'http://localhost');
  } catch {
    return { ok: false };
  }
  if (parsed.origin !== 'http://localhost') return { ok: false };
  if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return { ok: false };
  return { ok: true, pathname: parsed.pathname, rawTarget: rawUrl };
}

function parseHostHeader(value: unknown): ParsedHost | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length === 0 || value.length > 255) return undefined;
  if (/[\s,/\x00-\x1f\x7f@\\]/.test(value)) return undefined;
  const lower = value.toLowerCase();
  const match = /^(?:(\[[0-9a-f:.]+\])|([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?))(?::(\d{1,5}))?$/.exec(lower);
  if (!match) return undefined;
  const hostname = match[1] ?? match[2];
  if (hostname === undefined) return undefined;
  const port = match[3];
  if (port !== undefined) {
    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return undefined;
  }
  return {
    hostHeader: lower,
    hostname,
    ...(port !== undefined ? { port } : {}),
  };
}

function hostAllowed(parsed: ParsedHost, allowlist: readonly string[]): boolean {
  for (const entry of allowlist) {
    const allowed = parseHostHeader(entry);
    if (!allowed) continue;
    if (allowed.hostname !== parsed.hostname) continue;
    if (allowed.port !== undefined && allowed.port !== parsed.port) continue;
    return true;
  }
  return false;
}

function normalizeOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return undefined;
  if (/[\x00-\x1f\x7f\s]/.test(value)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return undefined;
  if (parsed.origin === 'null') return undefined;
  return parsed.origin.toLowerCase();
}

function originAllowed(
  req: IncomingMessage,
  hostHeader: string,
  allowedOrigins: readonly string[],
  secure: boolean,
): boolean {
  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) return true;
  if (Array.isArray(rawOrigin) && rawOrigin.length !== 1) return false;
  const normalized = normalizeOrigin(Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin);
  if (normalized === undefined) return false;
  if (normalized === `${secure ? 'https' : 'http'}://${hostHeader}`) return true;
  return allowedOrigins.includes(normalized);
}

function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function formatHostPort(host: string, port: number): string {
  const lower = host.toLowerCase();
  return `${formatHost(lower)}:${port}`;
}

function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower === '::ffff:127.0.0.1' ||
    lower === '[::ffff:127.0.0.1]'
  ) {
    return true;
  }
  if (/^127(?:\.\d{1,3}){3}$/.test(lower)) {
    return lower
      .split('.')
      .slice(1)
      .every((part) => {
        const n = Number(part);
        return Number.isInteger(n) && n >= 0 && n <= 255;
      });
  }
  return false;
}

function defaultAllowedHosts(actualHost: string, actualPort: number): readonly string[] {
  const hosts = new Set<string>();
  hosts.add(formatHostPort(actualHost, actualPort));
  if (isLoopbackHost(actualHost)) {
    hosts.add(`localhost:${actualPort}`);
    hosts.add(`127.0.0.1:${actualPort}`);
    hosts.add(`[::1]:${actualPort}`);
  }
  return [...hosts];
}

function routePatternMatches(pattern: string, pathname: string): boolean {
  const patternParts = pattern.split('/').filter((part) => part.length > 0);
  const pathParts = pathname.split('/').filter((part) => part.length > 0);
  if (patternParts.length !== pathParts.length) return false;
  for (let i = 0; i < patternParts.length; i += 1) {
    const patternPart = patternParts[i] as string;
    const pathPart = pathParts[i] as string;
    if (patternPart.startsWith('{') && patternPart.endsWith('}')) continue;
    if (patternPart !== pathPart) return false;
  }
  return true;
}

function configError(field: string, subject?: string): ServiceApiStartupError {
  return new ServiceApiStartupError('validation_error', {
    field,
    ...(subject !== undefined ? { subject } : {}),
  });
}

function normalizeMcpPath(
  value: unknown,
  routeDefinitions: readonly { readonly httpRoute?: string }[],
): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw configError('mcpPath');
  }
  if (
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('?') ||
    value.includes('#') ||
    /[\s\\\x00-\x1f\x7f]/.test(value) ||
    !/^\/[A-Za-z0-9._~/-]*$/.test(value)
  ) {
    throw configError('mcpPath');
  }
  if (
    value.includes('/../') ||
    value.endsWith('/..') ||
    value.includes('/./') ||
    value.endsWith('/.')
  ) {
    throw configError('mcpPath');
  }
  for (const prefix of RESERVED_HTTP_PREFIXES) {
    if (value === prefix || value.startsWith(`${prefix}/`)) throw configError('mcpPath');
  }
  for (const def of routeDefinitions) {
    if (def.httpRoute !== undefined && routePatternMatches(def.httpRoute, value)) {
      throw configError('mcpPath');
    }
  }
  return value;
}

function normalizeAllowedHosts(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) throw configError('allowedHosts');
  const out: string[] = [];
  for (const entry of value) {
    const parsed = parseHostHeader(entry);
    if (!parsed) throw configError('allowedHosts');
    out.push(`${parsed.hostname}${parsed.port !== undefined ? `:${parsed.port}` : ''}`);
  }
  return out;
}

function normalizeAllowedOrigins(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw configError('allowedOrigins');
  const out: string[] = [];
  for (const entry of value) {
    const normalized = normalizeOrigin(entry);
    if (normalized === undefined) throw configError('allowedOrigins');
    out.push(normalized);
  }
  return out;
}

function normalizeShutdownGrace(value: unknown): number {
  if (value === undefined) return DEFAULT_SHUTDOWN_GRACE_MS;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    throw configError('shutdownGraceMs');
  }
  return value;
}

function isNonEmptyTlsInput(value: unknown): value is string | Buffer {
  if (typeof value === 'string') return value.trim().length > 0;
  return Buffer.isBuffer(value) && value.byteLength > 0;
}

function normalizeCaMaterial(value: string | Buffer): string | Buffer | undefined {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : value;
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (blocks !== null) {
    const remainder = text
      .replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '')
      .trim();
    if (remainder.length > 0) return undefined;
    for (const block of blocks) {
      try {
        new X509Certificate(block);
      } catch {
        return undefined;
      }
    }
    return value;
  }
  try {
    // Convert DER-encoded CA buffers/strings to PEM so Node's TLS context can
    // consume them (node's `ca` option expects PEM text or PEM buffers).
    return new X509Certificate(value).toString();
  } catch {
    return undefined;
  }
}

function normalizeTlsConfig(value: unknown): NormalizedTlsConfig | undefined {
  if (value === undefined) return undefined;
  try {
    if (!isPlainObject(value)) throw configError('tls');
    const record = value as Record<string, unknown>;
    const allowedKeys = [
      'key',
      'cert',
      'ca',
      'requestCert',
      'rejectUnauthorized',
      'minVersion',
      'passphrase',
    ];
    for (const key of Object.keys(record)) {
      if (!allowedKeys.includes(key)) throw configError('tls');
    }
    const key = record.key;
    if (!isNonEmptyTlsInput(key)) throw configError('tls.key');
    const cert = record.cert;
    if (!isNonEmptyTlsInput(cert)) throw configError('tls.cert');
    let ca: string | Buffer | Array<string | Buffer> | undefined;
    if (record.ca !== undefined) {
      if (Array.isArray(record.ca)) {
        if (record.ca.length === 0) throw configError('tls.ca');
        const entries: Array<string | Buffer> = [];
        for (const entry of record.ca) {
          if (!isNonEmptyTlsInput(entry)) throw configError('tls.ca');
          const normalized = normalizeCaMaterial(entry);
          if (normalized === undefined) throw configError('tls.ca');
          entries.push(normalized);
        }
        ca = entries;
      } else if (isNonEmptyTlsInput(record.ca)) {
        const normalized = normalizeCaMaterial(record.ca);
        if (normalized === undefined) throw configError('tls.ca');
        ca = normalized;
      } else {
        throw configError('tls.ca');
      }
    }
    let requestCert: boolean | undefined;
    if (record.requestCert !== undefined) {
      if (typeof record.requestCert !== 'boolean') throw configError('tls.requestCert');
      requestCert = record.requestCert;
    }
    let rejectUnauthorized: boolean | undefined;
    if (record.rejectUnauthorized !== undefined) {
      if (typeof record.rejectUnauthorized !== 'boolean') {
        throw configError('tls.rejectUnauthorized');
      }
      rejectUnauthorized = record.rejectUnauthorized;
    }
    if (rejectUnauthorized === true && requestCert !== true) {
      throw configError('tls.rejectUnauthorized');
    }
    let minVersion: 'TLSv1.2' | 'TLSv1.3' | undefined;
    if (record.minVersion !== undefined) {
      if (record.minVersion !== 'TLSv1.2' && record.minVersion !== 'TLSv1.3') {
        throw configError('tls.minVersion');
      }
      minVersion = record.minVersion;
    }
    let passphrase: string | undefined;
    if (record.passphrase !== undefined) {
      if (typeof record.passphrase !== 'string' || record.passphrase.length === 0) {
        throw configError('tls.passphrase');
      }
      passphrase = record.passphrase;
    }
    try {
      createSecureContext({
        key,
        cert,
        ...(ca !== undefined ? { ca } : {}),
        ...(passphrase !== undefined ? { passphrase } : {}),
        ...(minVersion !== undefined ? { minVersion } : {}),
      });
    } catch {
      throw configError('tls');
    }
    return {
      key,
      cert,
      ...(ca !== undefined ? { ca } : {}),
      ...(requestCert !== undefined ? { requestCert } : {}),
      ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
      ...(minVersion !== undefined ? { minVersion } : {}),
      ...(passphrase !== undefined ? { passphrase } : {}),
    };
  } catch (err) {
    if (err instanceof ServiceApiStartupError) throw err;
    throw configError('tls');
  }
}

function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<BodyReadResult> {
  const declaredLength = parseDeclaredLength(req);
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    try {
      req.pause();
    } catch {
      // ignore
    }
    req.on('error', () => {});
    req.on('aborted', () => {});
    return Promise.resolve({
      kind: 'too_large',
      reason: 'declared',
      declaredLength,
    });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const finish = (result: BodyReadResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (result.kind !== 'complete') chunks.length = 0;
      resolve(result);
    };
    const onData = (chunk: unknown): void => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        try {
          req.pause();
        } catch {
          // ignore
        }
        finish({
          kind: 'too_large',
          reason: 'stream',
          ...(declaredLength !== undefined ? { declaredLength } : {}),
        });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      finish({
        kind: 'complete',
        bytes: Uint8Array.from(Buffer.concat(chunks)),
        ...(declaredLength !== undefined ? { declaredLength } : {}),
      });
    };
    const onError = (): void => finish({ kind: 'aborted' });
    const onAborted = (): void => {
      try {
        req.pause();
      } catch {
        // ignore
      }
      finish({ kind: 'aborted' });
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          req.pause();
        } catch {
          // ignore
        }
        finish({ kind: 'timeout' });
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

function writeJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  options: { readonly closeConnection?: boolean } = {},
): WriteOutcome {
  try {
    if (res.writableEnded || res.destroyed || res.headersSent) return 'write_failed';
    let text: string | undefined;
    try {
      text = JSON.stringify(payload);
    } catch {
      return 'serialize_failed';
    }
    if (typeof text !== 'string') return 'serialize_failed';
    const buf = Buffer.from(text, 'utf8');
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('content-length', String(buf.byteLength));
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (options.closeConnection === true) {
      res.shouldKeepAlive = false;
      res.setHeader('connection', 'close');
    }
    res.end(buf);
    return 'ok';
  } catch {
    return 'write_failed';
  }
}

function writePeerJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  options: { readonly closeConnection?: boolean; readonly correlationId?: string } = {},
): WriteOutcome {
  try {
    if (res.writableEnded || res.destroyed || res.headersSent) return 'write_failed';
    let text: string | undefined;
    try {
      text = JSON.stringify(payload);
    } catch {
      return 'serialize_failed';
    }
    if (typeof text !== 'string') return 'serialize_failed';
    const buf = Buffer.from(text, 'utf8');
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('content-length', String(buf.byteLength));
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader(PEER_CONTRACT_VERSION_HEADER, String(PEER_CONTRACT_VERSION));
    if (options.correlationId !== undefined) {
      res.setHeader('x-correlation-id', options.correlationId);
    }
    if (options.closeConnection === true) {
      res.shouldKeepAlive = false;
      res.setHeader('connection', 'close');
    }
    res.end(buf);
    return 'ok';
  } catch {
    return 'write_failed';
  }
}

function peerEnvelopeFromRefusal(
  api: ServiceApi,
  ids: RequestIds,
  refusal: ServiceRefusalName,
  field?: string,
  subject?: string,
): { readonly status: number; readonly envelope: PeerEnvelope; readonly correlationId: string } {
  const mapped = api.refusalMapper.toPreParseRefusal(ids, refusal, field, subject);
  return {
    status: mapped.httpStatus,
    envelope: {
      ok: false,
      refusal: mapped.refusal,
      ...(mapped.field !== undefined ? { field: mapped.field } : {}),
      ...(mapped.subject !== undefined ? { subject: mapped.subject } : {}),
    },
    correlationId: mapped.correlationId,
  };
}

function logPeerPreParseRefusal(
  api: ServiceApi,
  ids: RequestIds,
  refusal: ServiceRefusalName,
  field?: string,
  subject?: string,
  operation: 'transport.preparse' | 'route.resolve' = 'transport.preparse',
): void {
  try {
    api.log.refusal({
      level: refusal === 'internal_error' ? 'error' : 'warn',
      event: refusal === 'internal_error' ? 'request.internal_error' : 'request.refused',
      operation,
      refusal,
      ids,
      ...(field !== undefined ? { field } : {}),
      ...(subject !== undefined ? { subject } : {}),
    });
  } catch {
    // Logging failures must never escape the transport boundary.
  }
}

function sendPeerEnvelope(
  res: ServerResponse,
  status: number,
  envelope: PeerEnvelope,
  correlationId: string,
  api: ServiceApi,
  fallbackIds: RequestIds,
  options: { readonly closeConnection?: boolean } = {},
): void {
  const outcome = writePeerJson(res, status, envelope, {
    correlationId,
    ...(options.closeConnection === true ? { closeConnection: true } : {}),
  });
  if (outcome === 'ok') return;
  logServerInternalError(api, fallbackIds, 'transport.preparse');
  if (!res.headersSent && !res.writableEnded && !res.destroyed) {
    const fallback = api.refusalMapper.toPreParseRefusal(fallbackIds, 'internal_error');
    const fb = writePeerJson(
      res,
      fallback.httpStatus,
      { ok: false, refusal: 'internal_error' } satisfies PeerEnvelope,
      { closeConnection: true, correlationId: fallback.correlationId },
    );
    if (fb !== 'ok') destroyResponse(res);
  } else {
    destroyResponse(res);
  }
}

function respondPeerPreParseRefusal(
  req: IncomingMessage,
  res: ServerResponse,
  api: ServiceApi,
  ctx: RequestContext,
  refusal: ServiceRefusalName,
  options: {
    readonly field?: string;
    readonly subject?: string;
    readonly operation?: 'transport.preparse' | 'route.resolve';
    readonly close?: boolean;
  } = {},
): void {
  const mapped = peerEnvelopeFromRefusal(
    api,
    ctx.ids,
    refusal,
    options.field,
    options.subject,
  );
  logPeerPreParseRefusal(
    api,
    ctx.ids,
    refusal,
    options.field,
    options.subject,
    options.operation ?? 'transport.preparse',
  );
  const close = options.close ?? requestHasBody(req);
  if (close) closeAfterResponse(req, res, api);
  sendPeerEnvelope(
    res,
    mapped.status,
    mapped.envelope,
    mapped.correlationId,
    api,
    ctx.ids,
    { ...(close ? { closeConnection: true } : {}) },
  );
}

function sendAcceptedNoContent(res: ServerResponse): void {
  try {
    if (res.writableEnded || res.destroyed || res.headersSent) return;
    res.statusCode = 202;
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-length', '0');
    res.end();
  } catch {
    // ignore socket teardown races
  }
}

function destroyResponse(res: ServerResponse): void {
  try {
    if (!res.destroyed) res.destroy();
  } catch {
    // ignore
  }
}

function closeAfterResponse(req: IncomingMessage, res: ServerResponse, api: ServiceApi): void {
  const socket = req.socket;
  if (!socket) return;
  const maxDrain = api.limits.bodyBytesMax();
  let drained = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  res.once('close', () => {
    if (timer !== undefined) clearTimeout(timer);
  });
  res.once('finish', () => {
    try {
      if (!socket.destroyed) socket.end();
    } catch {
      // ignore
    }
  });
  timer = setTimeout(() => {
    try {
      if (!socket.destroyed) socket.destroy();
    } catch {
      // ignore
    }
  }, 1000);
  timer.unref?.();
  req.on('data', (chunk: unknown) => {
    const len = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk));
    drained += len;
    if (drained > maxDrain) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });
  req.on('error', () => {});
  req.on('aborted', () => {});
  try {
    req.resume();
  } catch {
    // ignore
  }
}

function envelopeStatus(envelope: ServiceEnvelope): number {
  if (envelope.ok) return 200;
  const status = (envelope as { readonly httpStatus?: unknown }).httpStatus;
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 599
    ? status
    : 500;
}

function sendHttpEnvelope(
  res: ServerResponse,
  envelope: ServiceEnvelope,
  api: ServiceApi,
  fallbackIds: RequestIds,
  options: { readonly closeConnection?: boolean } = {},
): void {
  const ids = idsFromEnvelope(envelope, fallbackIds);
  const status = envelopeStatus(envelope);
  const outcome = writeJson(res, status, envelope, options);
  if (outcome === 'ok') return;
  logServerInternalError(api, ids, 'transport.preparse');
  if (!res.headersSent && !res.writableEnded && !res.destroyed) {
    const fallback = api.refusalMapper.toPreParseRefusal(ids, 'internal_error');
    const fb = writeJson(res, fallback.httpStatus, fallback, { closeConnection: true });
    if (fb !== 'ok') destroyResponse(res);
  } else {
    destroyResponse(res);
  }
}

function sendMcpRefusal(
  res: ServerResponse,
  id: string | number | null,
  envelope: RefusalEnvelope,
  api: ServiceApi,
  code: number,
  options: { readonly closeConnection?: boolean } = {},
): void {
  const payload = buildJsonRpcErrorPayload(id, envelope, code);
  const outcome = writeJson(res, envelope.httpStatus, payload, options);
  if (outcome === 'ok') return;
  const ids = { requestId: envelope.requestId, correlationId: envelope.correlationId };
  logServerInternalError(api, ids, 'transport.preparse');
  if (!res.headersSent && !res.writableEnded && !res.destroyed) {
    const fallbackEnvelope = api.refusalMapper.toPreParseRefusal(ids, 'internal_error');
    const fallbackPayload = buildJsonRpcErrorPayload(
      id,
      fallbackEnvelope,
      JSON_RPC_CODES.internalError,
    );
    const fb = writeJson(res, fallbackEnvelope.httpStatus, fallbackPayload, {
      closeConnection: true,
    });
    if (fb !== 'ok') destroyResponse(res);
  } else {
    destroyResponse(res);
  }
}

function respondServerRefusal(
  req: IncomingMessage,
  res: ServerResponse,
  api: ServiceApi,
  ctx: RequestContext,
  format: TransportResponseFormat,
  refusal: ServiceRefusalName,
  options: {
    readonly field?: string;
    readonly subject?: string;
    readonly operation?: 'transport.preparse' | 'route.resolve';
    readonly mcpId?: string | number | null;
    readonly mcpCode?: number;
    readonly close?: boolean;
  } = {},
): void {
  const envelope = serverPreParseRefusal(
    api,
    ctx.ids,
    refusal,
    options.field,
    options.subject,
    options.operation ?? 'transport.preparse',
  );
  const close = options.close ?? requestHasBody(req);
  if (close) closeAfterResponse(req, res, api);
  if (format === 'mcp') {
    sendMcpRefusal(
      res,
      options.mcpId ?? null,
      envelope,
      api,
      options.mcpCode ?? jsonRpcErrorCode(refusal),
      { closeConnection: close },
    );
  } else {
    sendHttpEnvelope(res, envelope, api, ctx.ids, { closeConnection: close });
  }
}

function writeMcpOutcome(
  api: ServiceApi,
  res: ServerResponse,
  outcome: McpJsonRpcOutcome,
): void {
  if (outcome.kind === 'accepted') {
    sendAcceptedNoContent(res);
    return;
  }
  const outcomeWrite = writeJson(res, outcome.status, outcome.payload, {
    ...(outcome.closeConnection ? { closeConnection: true } : {}),
  });
  if (outcomeWrite === 'ok') return;
  if (!outcome.internalLogged) {
    logServerInternalError(api, outcome.ids, 'transport.preparse');
  }
  if (!res.headersSent && !res.writableEnded && !res.destroyed) {
    const fallbackEnvelope = api.refusalMapper.toPreParseRefusal(
      outcome.ids,
      'internal_error',
    );
    const fallbackPayload = buildJsonRpcErrorPayload(
      outcome.id,
      fallbackEnvelope,
      JSON_RPC_CODES.internalError,
    );
    const fb = writeJson(res, fallbackEnvelope.httpStatus, fallbackPayload, {
      closeConnection: true,
    });
    if (fb !== 'ok') destroyResponse(res);
  } else {
    destroyResponse(res);
  }
}

async function handleMcpJsonRpc(
  api: ServiceApi,
  res: ServerResponse,
  ctx: RequestContext,
  bodyBytes: Uint8Array,
): Promise<void> {
  const outcome = await handleMcpJsonRpcBytes(api, ctx, bodyBytes);
  writeMcpOutcome(api, res, outcome);
}

async function handleHttpJsonRequest(
  api: ServiceApi,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  ctx: RequestContext,
  bytes: Uint8Array,
  declaredLength: number | undefined,
): Promise<void> {
  const headers = safeRequestHeaders(req, pathname);
  const raw = {
    bytes,
    ...(declaredLength !== undefined ? { declaredLength } : {}),
    ...(ctx.inboundCorrelation !== undefined
      ? { inboundCorrelationId: ctx.inboundCorrelation }
      : {}),
    headers,
    clientKey: ctx.clientKey,
    ...(ctx.remoteAddress !== undefined ? { remoteAddress: ctx.remoteAddress } : {}),
  };
  markCallerClassRateLimitChecked(raw);
  let envelope: ServiceEnvelope;
  try {
    envelope = await api.httpAdapter.handle(raw);
  } catch {
    logServerInternalError(api, ctx.ids, 'transport.preparse');
    envelope = api.refusalMapper.toPreParseRefusal(ctx.ids, 'internal_error');
  }
  sendHttpEnvelope(res, envelope, api, ctx.ids);
}

async function handlePeerIncomingRequest(
  api: ServiceApi,
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  pathname: string,
  peerAuthOverride: PeerAuthConfig | undefined,
  allowUnauthenticatedPeerOverride: boolean | undefined,
): Promise<void> {
  const peerHeaders = peerHeadersFromRequest(req);
  // Reject header-level failures (including missing/invalid peer auth) before
  // reading any request body bytes.
  const preflight = api.peerTransport.preflightHeaders(
    { method: ctx.method, pathname, headers: peerHeaders },
    peerAuthOverride,
    allowUnauthenticatedPeerOverride,
  );
  if (preflight !== undefined) {
    const routeRefusal =
      preflight.refusal === 'route_not_found' || preflight.refusal === 'method_not_allowed';
    logPeerPreParseRefusal(
      api,
      ctx.ids,
      preflight.refusal,
      preflight.field,
      preflight.subject,
      routeRefusal ? 'route.resolve' : 'transport.preparse',
    );
    const close = requestHasBody(req);
    if (close) closeAfterResponse(req, res, api);
    sendPeerEnvelope(
      res,
      api.refusalMapper.httpStatus(preflight.refusal),
      preflight,
      ctx.ids.correlationId,
      api,
      ctx.ids,
      { ...(close ? { closeConnection: true } : {}) },
    );
    return;
  }
  const body = await readBoundedBody(
    req,
    api.limits.bodyBytesMax(),
    api.limits.requestTimeoutMs(),
  );
  if (body.kind === 'aborted') {
    logServerAborted(api, ctx.ids);
    destroyResponse(res);
    return;
  }
  if (body.kind === 'timeout') {
    respondPeerPreParseRefusal(req, res, api, ctx, 'upstream_unavailable', {
      field: 'body',
      close: true,
    });
    return;
  }
  if (body.kind === 'too_large') {
    respondPeerPreParseRefusal(req, res, api, ctx, 'payload_too_large', {
      field: 'body',
      close: true,
    });
    return;
  }
  let result;
  try {
    result = await api.peerTransport.handle(
      {
        method: ctx.method,
        pathname,
        headers: peerHeaders,
        bytes: body.bytes,
        ...(body.declaredLength !== undefined ? { declaredLength: body.declaredLength } : {}),
        ...(ctx.inboundCorrelation !== undefined
          ? { inboundCorrelationId: ctx.inboundCorrelation }
          : {}),
        ...(ctx.remoteAddress !== undefined ? { remoteAddress: ctx.remoteAddress } : {}),
        clientKey: ctx.clientKey,
      },
      peerAuthOverride,
      allowUnauthenticatedPeerOverride,
    );
  } catch {
    logServerInternalError(api, ctx.ids, 'transport.preparse');
    sendPeerEnvelope(
      res,
      500,
      { ok: false, refusal: 'internal_error' },
      ctx.ids.correlationId,
      api,
      ctx.ids,
    );
    return;
  }
  const fallbackIds: RequestIds = {
    requestId: ctx.ids.requestId,
    correlationId: result.correlationId,
  };
  sendPeerEnvelope(
    res,
    result.status,
    result.envelope,
    result.correlationId,
    api,
    fallbackIds,
  );
}

async function handleIncomingRequest(
  api: ServiceApi,
  req: IncomingMessage,
  res: ServerResponse,
  runtime: ServerRuntimeState,
  mcpPath: string,
  ctx: RequestContext,
): Promise<void> {
  res.on('error', () => {});
  const surfaceGuess = rawPathLooksLikeMcp(ctx.rawUrl, mcpPath) ? 'mcp' : 'http';
  const rateOutcome = checkBoundaryRateLimit(api, ctx.clientKey, surfaceGuess);
  if (!rateOutcome.ok) {
    logServerRateLimited(api, ctx.ids);
    const close = requestHasBody(req);
    const isMcpPost = surfaceGuess === 'mcp' && ctx.method === 'POST';
    const isPeerRate = rawPathLooksLikePeer(ctx.rawUrl);
    const envelope = api.refusalMapper.toPreParseRefusal(ctx.ids, 'rate_limited');
    if (close) closeAfterResponse(req, res, api);
    if (isMcpPost) {
      sendMcpRefusal(res, null, envelope, api, JSON_RPC_CODES.rateLimited, {
        closeConnection: close,
      });
    } else if (isPeerRate) {
      const mapped = peerEnvelopeFromRefusal(api, ctx.ids, 'rate_limited');
      sendPeerEnvelope(
        res,
        mapped.status,
        mapped.envelope,
        mapped.correlationId,
        api,
        ctx.ids,
        { ...(close ? { closeConnection: true } : {}) },
      );
    } else {
      sendHttpEnvelope(res, envelope, api, ctx.ids, { closeConnection: close });
    }
    return;
  }

  const target = validateOriginFormTarget(ctx.rawUrl);
  if (!target.ok) {
    if (rawPathLooksLikePeer(ctx.rawUrl)) {
      respondPeerPreParseRefusal(req, res, api, ctx, 'validation_error', {
        field: 'route',
        operation: 'transport.preparse',
        close: requestHasBody(req),
      });
      return;
    }
    respondServerRefusal(req, res, api, ctx, 'http', 'validation_error', {
      field: 'route',
      operation: 'transport.preparse',
      close: requestHasBody(req),
    });
    return;
  }
  const pathname = target.pathname;
  const isMcp = pathname === mcpPath;
  const isPeer = isPeerPathname(pathname);
  const method = ctx.method;
  const isMcpPost = isMcp && method === 'POST';
  const format: TransportResponseFormat = isMcpPost ? 'mcp' : 'http';

  const host = parseHostHeader(req.headers.host);
  if (!host || !hostAllowed(host, runtime.allowedHosts ?? [])) {
    if (isPeer) {
      respondPeerPreParseRefusal(req, res, api, ctx, 'validation_error', {
        field: 'host',
        operation: 'transport.preparse',
        close: requestHasBody(req),
      });
      return;
    }
    respondServerRefusal(req, res, api, ctx, format, 'validation_error', {
      field: 'host',
      operation: 'transport.preparse',
      mcpCode: JSON_RPC_CODES.invalidRequest,
      close: requestHasBody(req),
    });
    return;
  }
  if (!originAllowed(req, host.hostHeader, runtime.allowedOrigins, runtime.secure)) {
    if (isPeer) {
      respondPeerPreParseRefusal(req, res, api, ctx, 'forbidden', {
        subject: 'origin',
        operation: 'transport.preparse',
        close: requestHasBody(req),
      });
      return;
    }
    respondServerRefusal(req, res, api, ctx, format, 'forbidden', {
      subject: 'origin',
      operation: 'transport.preparse',
      mcpCode: JSON_RPC_CODES.serverError,
      close: requestHasBody(req),
    });
    return;
  }
  if (isPeer) {
    if (target.rawTarget.includes('?')) {
      respondPeerPreParseRefusal(req, res, api, ctx, 'validation_error', {
        field: 'query',
        operation: 'transport.preparse',
        close: requestHasBody(req),
      });
      return;
    }
    if (/(?:%2e|%2f|%5c)/i.test(target.rawTarget)) {
      respondPeerPreParseRefusal(req, res, api, ctx, 'validation_error', {
        field: 'targetWikiId',
        operation: 'transport.preparse',
        close: requestHasBody(req),
      });
      return;
    }
    await handlePeerIncomingRequest(
      api,
      req,
      res,
      ctx,
      pathname,
      runtime.peerAuth,
      runtime.allowUnauthenticatedPeer,
    );
    return;
  }
  if (isMcp && method !== 'POST') {
    respondServerRefusal(req, res, api, ctx, 'http', 'method_not_allowed', {
      field: 'method',
      operation: 'route.resolve',
      close: requestHasBody(req),
    });
    return;
  }
  const requireJsonContentType = isMcpPost || (!isMcp && requestHasBody(req));
  if (requireJsonContentType && !hasJsonContentType(req)) {
    respondServerRefusal(req, res, api, ctx, format, 'validation_error', {
      field: 'content-type',
      operation: 'transport.preparse',
      mcpCode: JSON_RPC_CODES.invalidRequest,
      close: requestHasBody(req),
    });
    return;
  }

  const body = await readBoundedBody(
    req,
    api.limits.bodyBytesMax(),
    api.limits.requestTimeoutMs(),
  );
  if (body.kind === 'aborted') {
    logServerAborted(api, ctx.ids);
    destroyResponse(res);
    return;
  }
  if (body.kind === 'timeout') {
    respondServerRefusal(req, res, api, ctx, format, 'upstream_unavailable', {
      field: 'body',
      operation: 'transport.preparse',
      mcpCode: JSON_RPC_CODES.serverError,
      close: true,
    });
    return;
  }
  if (body.kind === 'too_large') {
    respondServerRefusal(req, res, api, ctx, format, 'payload_too_large', {
      field: 'body',
      operation: 'transport.preparse',
      mcpCode: JSON_RPC_CODES.payloadTooLarge,
      close: true,
    });
    return;
  }
  if (isMcp) {
    await handleMcpJsonRpc(api, res, ctx, body.bytes);
    return;
  }
  await handleHttpJsonRequest(api, req, res, pathname, ctx, body.bytes, body.declaredLength);
}

export function createServiceHttpServer(
  api: ServiceApi,
  options: ServiceHttpServerOptions = {},
): ServiceHttpServerController {
  const host = options.host ?? DEFAULT_HOST;
  if (typeof host !== 'string' || host.trim().length === 0) throw configError('host');
  const tlsConfig = normalizeTlsConfig(options.tls);
  const secure = tlsConfig !== undefined;
  if (!isLoopbackHost(host) && !secure && options.allowInsecureNonLoopback !== true) {
    throw configError('host', 'transport.insecure_bind');
  }
  const port = options.port ?? 0;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw configError('port');
  }
  const routeDefinitions = new RouteRegistry().definitions();
  const mcpPath = normalizeMcpPath(options.mcpPath ?? DEFAULT_MCP_PATH, routeDefinitions);
  const allowedHosts = normalizeAllowedHosts(options.allowedHosts);
  const allowedOrigins = normalizeAllowedOrigins(options.allowedOrigins);
  const shutdownGraceMs = normalizeShutdownGrace(options.shutdownGraceMs);
  const peerAuthCheck = validatePeerAuthPartial({
    ...(options.peerAuthToken !== undefined ? { token: options.peerAuthToken } : {}),
    ...(options.peerAuthHeader !== undefined ? { header: options.peerAuthHeader } : {}),
    ...(options.peerAuthScheme !== undefined ? { scheme: options.peerAuthScheme } : {}),
  });
  if (!peerAuthCheck.ok) throw configError(peerAuthCheck.field);
  const peerAuthConfig = peerAuthCheck.value;
  const allowUnauthenticatedCheck = validateAllowUnauthenticatedPeer(
    options.allowUnauthenticatedPeer,
  );
  if (!allowUnauthenticatedCheck.ok) {
    throw configError(allowUnauthenticatedCheck.field);
  }
  const runtime: ServerRuntimeState = {
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
    allowedOrigins,
    ...(Object.keys(peerAuthConfig).length > 0 ? { peerAuth: peerAuthConfig } : {}),
    ...(options.allowUnauthenticatedPeer !== undefined
      ? { allowUnauthenticatedPeer: allowUnauthenticatedCheck.value }
      : {}),
    secure,
  };
  const timeoutMs = api.limits.requestTimeoutMs();
  const requestListener = (req: IncomingMessage, res: ServerResponse): void => {
    let ctx: RequestContext;
    try {
      ctx = createRequestContext(api, req);
    } catch {
      ctx = {
        ids: freshIds(),
        inboundCorrelation: undefined,
        clientKey: deriveClientKey(undefined),
        remoteAddress: undefined,
        method: 'GET',
        rawUrl: undefined,
      };
    }
    void handleIncomingRequest(api, req, res, runtime, mcpPath, ctx).catch(() => {
      try {
        if (res.headersSent || res.writableEnded || res.destroyed) {
          destroyResponse(res);
          return;
        }
        logServerInternalError(api, ctx.ids, 'transport.preparse');
        const fallback = api.refusalMapper.toPreParseRefusal(ctx.ids, 'internal_error');
        const isMcpPost =
          rawPathLooksLikeMcp(ctx.rawUrl, mcpPath) && ctx.method === 'POST';
        const isPeerFailure = rawPathLooksLikePeer(ctx.rawUrl);
        const outcome =
          isMcpPost
            ? writeJson(
                res,
                fallback.httpStatus,
                buildJsonRpcErrorPayload(null, fallback, JSON_RPC_CODES.internalError),
                { closeConnection: true },
              )
            : isPeerFailure
              ? writePeerJson(
                  res,
                  fallback.httpStatus,
                  { ok: false, refusal: 'internal_error' } satisfies PeerEnvelope,
                  { closeConnection: true, correlationId: fallback.correlationId },
                )
              : writeJson(res, fallback.httpStatus, fallback, { closeConnection: true });
        if (outcome !== 'ok') destroyResponse(res);
      } catch {
        destroyResponse(res);
      }
    });
  };
  let server: Server;
  if (tlsConfig !== undefined) {
    try {
      const httpsServer = createHttpsServer(
        {
          key: tlsConfig.key,
          cert: tlsConfig.cert,
          ...(tlsConfig.ca !== undefined ? { ca: tlsConfig.ca } : {}),
          ...(tlsConfig.requestCert !== undefined
            ? { requestCert: tlsConfig.requestCert }
            : {}),
          ...(tlsConfig.rejectUnauthorized !== undefined
            ? { rejectUnauthorized: tlsConfig.rejectUnauthorized }
            : {}),
          ...(tlsConfig.minVersion !== undefined
            ? { minVersion: tlsConfig.minVersion }
            : {}),
          ...(tlsConfig.passphrase !== undefined
            ? { passphrase: tlsConfig.passphrase }
            : {}),
        },
        requestListener,
      );
      server = httpsServer as unknown as Server;
      const tlsEvents = httpsServer as unknown as {
        on(event: string, listener: (...args: unknown[]) => void): void;
      };
      tlsEvents.on('tlsClientError', (_err, socket) => {
        try {
          (socket as { destroy?: () => void } | undefined)?.destroy?.();
        } catch {
          // ignore handshake teardown races
        }
      });
    } catch {
      throw configError('tls');
    }
  } else {
    server = createHttpServer(requestListener);
  }
  server.headersTimeout = timeoutMs;
  server.requestTimeout = timeoutMs;
  server.timeout = timeoutMs;
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });
  server.on('clientError', (_err, socket) => {
    try {
      if (socket.writable) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      }
    } catch {
      // ignore malformed socket
    }
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  });
  // Absorb late server-level errors so they never become uncaught throwables;
  // listen errors are observed separately by start().
  server.on('error', () => {});

  type LifecycleState = 'idle' | 'starting' | 'running' | 'closing' | 'closed';
  let state: LifecycleState = 'idle';
  let startPromise: Promise<ServiceHttpServerHandle> | undefined;
  let handle: ServiceHttpServerHandle | undefined;
  let closePromise: Promise<void> | undefined;
  let shutdownPromise: Promise<void> | undefined;
  let abortStart: ((err: Error) => void) | undefined;
  let listenSettledPromise: Promise<void> | undefined;

  const closedError = (): Error => new Error('service-api HTTP server is closed');

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = new Promise((resolve) => {
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        state = 'closed';
        resolve();
      };
      if (!server.listening) {
        finish();
        return;
      }
      graceTimer = setTimeout(() => {
        try {
          server.closeAllConnections?.();
        } catch {
          // ignore
        }
        for (const socket of sockets) {
          try {
            socket.destroy();
          } catch {
            // ignore
          }
        }
        finish();
      }, shutdownGraceMs);
      try {
        server.close(() => finish());
        server.closeIdleConnections?.();
      } catch {
        finish();
      }
    });
    return shutdownPromise;
  };

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    if (state === 'closed') {
      closePromise = Promise.resolve();
      return closePromise;
    }
    if (state === 'idle') {
      state = 'closed';
      closePromise = Promise.resolve();
      return closePromise;
    }
    const wasStarting = state === 'starting';
    state = 'closing';
    closePromise = (async () => {
      if (wasStarting) {
        try {
          abortStart?.(closedError());
        } catch {
          // ignore
        }
        const listenWait = listenSettledPromise;
        if (listenWait) {
          try {
            await listenWait;
          } catch {
            // listen failed; nothing to close
          }
        }
      }
      await shutdown();
    })();
    return closePromise;
  };

  const start = (): Promise<ServiceHttpServerHandle> => {
    if (state === 'running' && handle) return Promise.resolve(handle);
    if (state === 'starting' && startPromise) return startPromise;
    if (state === 'closing' || state === 'closed') return Promise.reject(closedError());
    state = 'starting';
    const abort = new Promise<never>((_resolve, reject) => {
      abortStart = reject;
    });
    const p = (async (): Promise<ServiceHttpServerHandle> => {
      try {
        await Promise.race([Promise.resolve(api as unknown), abort]);
        if (state !== 'starting') throw closedError();
        const listenPromise = new Promise<void>((resolve, reject) => {
          const cleanup = (): void => {
            server.off('listening', onListening);
            server.off('error', onError);
          };
          const onError = (err: Error): void => {
            cleanup();
            reject(err);
          };
          const onListening = (): void => {
            cleanup();
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          try {
            server.listen(port, host);
          } catch (err) {
            cleanup();
            reject(err instanceof Error ? err : new Error('listen failed'));
          }
        });
        listenSettledPromise = listenPromise;
        await Promise.race([listenPromise, abort]);
        if (state !== 'starting') throw closedError();
        const address = server.address();
        if (address === null || typeof address === 'string') {
          throw new Error('service-api HTTP server has no TCP address');
        }
        const actualHost = address.address;
        const actualPort = address.port;
        if (runtime.allowedHosts === undefined) {
          runtime.allowedHosts = defaultAllowedHosts(actualHost, actualPort);
        }
        const protocol = secure ? 'https' : 'http';
        const baseUrl = `${protocol}://${formatHost(actualHost)}:${actualPort}`;
        handle = {
          server,
          host: actualHost,
          port: actualPort,
          mcpPath,
          protocol,
          secure,
          baseUrl,
          url: baseUrl,
          close,
        };
        state = 'running';
        abortStart = undefined;
        return handle;
      } catch (err) {
        if (state === 'starting') {
          state = 'idle';
          startPromise = undefined;
          abortStart = undefined;
          listenSettledPromise = undefined;
        }
        throw err;
      }
    })();
    startPromise = p;
    return p;
  };

  return { server, mcpPath, protocol: secure ? 'https' : 'http', secure, start, close };
}

export function startServiceHttpServer(
  api: ServiceApi,
  options: ServiceHttpServerOptions = {},
): Promise<ServiceHttpServerHandle> {
  return createServiceHttpServer(api, options).start();
}
