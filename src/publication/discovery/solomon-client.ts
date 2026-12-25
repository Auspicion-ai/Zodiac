import { getLimitNumber } from '../../shared/canonical.ts';
import {
  isPlainObject,
  isPositiveInt,
  isSafeLogicalId,
} from '../../shared/validation.ts';
import type {
  OperationContext,
  Outcome,
} from '../ports/publication-port.ts';
import type { PublicationRefusalName } from '../ports/publication-port.ts';
import {
  okOutcome,
  refuseOutcome,
  sanitizeFieldToken,
} from '../errors/refusal-mapping.ts';

export const SOLOMON_HTTP_KIND = 'solomon_http' as const;
export const DEFAULT_SOLOMON_ADVERTISE_PATH = '/discovery/advertise';
export const DEFAULT_SOLOMON_WITHDRAW_PATH = '/discovery/withdraw';

const SOLOMON_ID_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/;
const SOLOMON_SURFACES = new Set(['http', 'mcp', 'internal']);
const AUTH_HEADER_NAME = /^[A-Za-z0-9-]+$/;
const AUTH_SCHEME = /^[A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*$/;
// RFC 6750 b64token-compatible bearer token characters: ASCII only, no
// whitespace, separators, C0/C1/DEL controls or non-ASCII bytes.
const AUTH_TOKEN_CHARSET = /^[A-Za-z0-9._~+/=-]+$/;
const CONTROL_OR_WHITESPACE = /[\s\u0000-\u001F\u007F-\u009F]/;
const VISIBLE_ASCII = /^[\x21-\x7E]*$/;
const SOLOMON_PATH_CHARS = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;
const RESERVED_AUTH_HEADER_NAMES = new Set([
  'content-type',
  'accept',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
  'keep-alive',
  'expect',
  'forwarded',
  'via',
  'origin',
  'referer',
  'cookie',
  'set-cookie',
  'www-authenticate',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'user-agent',
  'range',
  'content-encoding',
  'content-language',
  'content-location',
  'content-range',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
  'if-range',
]);
const PRODUCTION_SOLOMON_CLIENTS = new WeakSet<object>();
const MAX_SOLOMON_PATH_BYTES = 1024;
const MAX_FACT_SHEET_REF_BYTES = 256;
const SOLOMON_CONTEXT_KEYS = ['requestId', 'correlationId', 'surface'] as const;
const ADVERTISE_KEYS = [
  'ctx',
  'wikiId',
  'publicationRevision',
  'advertiseVectors',
  'factSheetRef',
] as const;
const WITHDRAW_KEYS = ['ctx', 'wikiId'] as const;

export interface HttpSolomonClientOptions {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly advertisePath?: string;
  readonly withdrawPath?: string;
  readonly authToken?: string;
  readonly authHeaderName?: string;
  readonly authScheme?: string;
}

function safeRead(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function validateDecodedPathSegment(segment: string): void {
  if (segment === '' || segment === '.' || segment === '..') {
    throw new Error('Solomon path must not contain empty or dot path segments');
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new Error('Solomon path contains malformed percent-encoding');
  }
  if (
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    !VISIBLE_ASCII.test(decoded)
  ) {
    throw new Error(
      'Solomon path must not contain dot segments, encoded separators, controls, or non-ASCII characters',
    );
  }
}

function validateSolomonPath(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > MAX_SOLOMON_PATH_BYTES ||
    !value.startsWith('/') ||
    value.includes('//') ||
    CONTROL_OR_WHITESPACE.test(value) ||
    !SOLOMON_PATH_CHARS.test(value) ||
    /%(?![0-9A-Fa-f]{2})/.test(value) ||
    /%2e/i.test(value)
  ) {
    throw new Error(
      'Solomon path override must be a bounded absolute path without query/fragment/control/encoded-dot characters',
    );
  }
  for (const segment of value.split('/').slice(1)) {
    validateDecodedPathSegment(segment);
  }
  return value;
}

function parseSolomonBaseUrl(rawValue: unknown): URL {
  if (typeof rawValue !== 'string' || rawValue.length === 0) {
    throw new Error('Solomon baseUrl must be a valid http(s) URL');
  }
  if (CONTROL_OR_WHITESPACE.test(rawValue)) {
    throw new Error('Solomon baseUrl must not contain whitespace or control characters');
  }
  if (
    rawValue.includes('?') ||
    rawValue.includes('#') ||
    rawValue.includes('\\') ||
    /%2e/i.test(rawValue)
  ) {
    throw new Error(
      'Solomon baseUrl must not contain query, fragment, backslash, or encoded-dot characters',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawValue);
  } catch {
    throw new Error('Solomon baseUrl must be a valid http(s) URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname.length === 0 ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.pathname.includes('//') ||
    /%2e/i.test(parsed.pathname)
  ) {
    throw new Error(
      'Solomon baseUrl must be a valid http(s) URL without credentials/query/hash or ambiguous path segments',
    );
  }
  if (parsed.pathname !== '/') {
    const baseSegments = parsed.pathname
      .split('/')
      .filter((segment, index) => !(index === 0 && segment === ''));
    for (let index = 0; index < baseSegments.length; index += 1) {
      const segment = baseSegments[index] ?? '';
      if (segment === '' && index === baseSegments.length - 1) continue;
      if (segment === '') {
        throw new Error('Solomon baseUrl must not contain empty path segments');
      }
      validateDecodedPathSegment(segment);
    }
  }
  return parsed;
}

function normalizedBasePath(parsed: URL): string {
  if (parsed.pathname === '' || parsed.pathname === '/') return '';
  return parsed.pathname.endsWith('/')
    ? parsed.pathname.slice(0, -1)
    : parsed.pathname;
}

function buildSolomonUrl(parsedBase: URL, basePath: string, endpointPath: string): string {
  const url = new URL(parsedBase.origin);
  url.pathname = `${basePath}${endpointPath}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function validateAuthHeaderName(value: unknown): string {
  if (value === undefined) return 'authorization';
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 64 ||
    !AUTH_HEADER_NAME.test(value) ||
    RESERVED_AUTH_HEADER_NAMES.has(value.toLowerCase())
  ) {
    throw new Error('Solomon authHeaderName must be a non-reserved HTTP header name');
  }
  return value;
}

function validateAuthScheme(value: unknown): string {
  if (value === undefined) return 'Bearer';
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || !AUTH_SCHEME.test(value)) {
    throw new Error('Solomon authScheme must be a valid HTTP auth scheme token');
  }
  return value;
}

function validateAuthToken(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const maxBytes = getLimitNumber('capability_token_bytes_max');
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > maxBytes ||
    !AUTH_TOKEN_CHARSET.test(value)
  ) {
    throw new Error(
      'Solomon authToken must be a bounded non-empty ASCII bearer-token charset value',
    );
  }
  return value;
}

type SolomonInputFailure = {
  readonly ok: false;
  readonly field: string;
  readonly subject?: string;
};

type SolomonValidation<T> =
  | { readonly ok: true; readonly value: T }
  | SolomonInputFailure;

interface ValidatedAdvertiseInput {
  readonly wikiId: string;
  readonly publicationRevision: number;
  readonly advertiseVectors: boolean;
  readonly factSheetRef?: string;
}

interface ValidatedWithdrawInput {
  readonly wikiId: string;
}

function safeSubjectFromRaw(raw: unknown): string | undefined {
  const wikiId = safeRead(raw, 'wikiId');
  return isSafeLogicalId(wikiId, 128) ? wikiId : undefined;
}

function failure(field: string, subject?: string): SolomonInputFailure {
  return {
    ok: false,
    field: sanitizeFieldToken(field),
    ...(subject !== undefined ? { subject } : {}),
  };
}

function validateSolomonContext(value: unknown): SolomonInputFailure | { readonly ok: true } {
  try {
    if (!isPlainObject(value)) return failure('ctx');
    for (const key of Object.keys(value)) {
      if (!(SOLOMON_CONTEXT_KEYS as readonly string[]).includes(key)) {
        return failure('ctx');
      }
    }
    const maxBytes = getLimitNumber('correlation_id_bytes_max');
    for (const key of ['requestId', 'correlationId'] as const) {
      const id = safeRead(value, key);
      if (
        typeof id !== 'string' ||
        id.length === 0 ||
        Buffer.byteLength(id, 'utf8') > maxBytes ||
        !SOLOMON_ID_TOKEN.test(id)
      ) {
        return failure(key);
      }
    }
    const surface = safeRead(value, 'surface');
    if (typeof surface !== 'string' || !SOLOMON_SURFACES.has(surface)) {
      return failure('surface');
    }
    return { ok: true };
  } catch {
    return failure('ctx');
  }
}

function validateClosedInput(
  raw: unknown,
  allowed: readonly string[],
  required: readonly string[],
): SolomonInputFailure | { readonly ok: true; readonly obj: Record<string, unknown>; readonly subject?: string } {
  try {
    if (!isPlainObject(raw)) return failure('input');
    const subject = safeSubjectFromRaw(raw);
    const ctxResult = validateSolomonContext(safeRead(raw, 'ctx'));
    if (!ctxResult.ok) {
      return failure(ctxResult.field, subject);
    }
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) {
        return failure(key, subject);
      }
    }
    for (const key of required) {
      if (!Object.hasOwn(raw, key) || safeRead(raw, key) === undefined) {
        return failure(key, subject);
      }
    }
    return {
      ok: true,
      obj: raw,
      ...(subject !== undefined ? { subject } : {}),
    };
  } catch {
    return failure('input');
  }
}

function validateAdvertiseInput(raw: unknown): SolomonValidation<ValidatedAdvertiseInput> {
  const base = validateClosedInput(raw, ADVERTISE_KEYS, [
    'ctx',
    'wikiId',
    'publicationRevision',
    'advertiseVectors',
  ]);
  if (!base.ok) return base;
  const subject = base.subject;
  const wikiId = safeRead(base.obj, 'wikiId');
  if (!isSafeLogicalId(wikiId, 128)) return failure('wikiId', subject);
  const publicationRevision = safeRead(base.obj, 'publicationRevision');
  if (!isPositiveInt(publicationRevision)) {
    return failure('publicationRevision', subject);
  }
  const advertiseVectors = safeRead(base.obj, 'advertiseVectors');
  if (typeof advertiseVectors !== 'boolean') {
    return failure('advertiseVectors', subject);
  }
  const factSheetRef = safeRead(base.obj, 'factSheetRef');
  if (factSheetRef !== undefined && !isSafeLogicalId(factSheetRef, MAX_FACT_SHEET_REF_BYTES)) {
    return failure('factSheetRef', subject);
  }
  return {
    ok: true,
    value: {
      wikiId,
      publicationRevision,
      advertiseVectors,
      ...(factSheetRef !== undefined ? { factSheetRef } : {}),
    },
  };
}

function validateWithdrawInput(raw: unknown): SolomonValidation<ValidatedWithdrawInput> {
  const base = validateClosedInput(raw, WITHDRAW_KEYS, ['ctx', 'wikiId']);
  if (!base.ok) return base;
  const subject = base.subject;
  const wikiId = safeRead(base.obj, 'wikiId');
  if (!isSafeLogicalId(wikiId, 128)) return failure('wikiId', subject);
  return { ok: true, value: { wikiId } };
}

function cancelResponseBody(response: Response): void {
  try {
    const body = response.body;
    if (body !== null && body !== undefined) {
      const result = body.cancel();
      if (result !== undefined) void result.catch(() => {});
    }
  } catch {
    // Best-effort cancellation.
  }
}

function abortController(controller: AbortController): void {
  try {
    controller.abort();
  } catch {
    // Best-effort abort.
  }
}

function discardResponse(response: Response, controller: AbortController): void {
  cancelResponseBody(response);
  abortController(controller);
}

function stopReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: AbortController,
): void {
  try {
    void reader.cancel().catch(() => {});
  } catch {
    // Best-effort cancellation.
  }
  abortController(controller);
}

type SolomonChunkRead =
  | { readonly kind: 'chunk'; readonly done: boolean; readonly value?: Uint8Array }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'failed' };

function readChunkOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<SolomonChunkRead> {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise<SolomonChunkRead>((resolve) => {
    let settled = false;
    let onAbort: () => void = () => {};
    const finish = (result: SolomonChunkRead): void => {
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
    try {
      reader.read().then(
        (result) => {
          finish(
            result.done
              ? { kind: 'chunk', done: true }
              : {
                  kind: 'chunk',
                  done: false,
                  ...(result.value !== undefined ? { value: result.value } : {}),
                },
          );
        },
        () => finish({ kind: 'failed' }),
      );
    } catch {
      finish({ kind: 'failed' });
    }
  });
}

type SolomonFetchRead =
  | { readonly kind: 'response'; readonly response: Response }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'error'; readonly error: unknown };

function fetchWithAbort(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<SolomonFetchRead> {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise<SolomonFetchRead>((resolve) => {
    let settled = false;
    let onAbort: () => void = () => {};
    const finish = (result: SolomonFetchRead): void => {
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
    try {
      fetchFn(url, { ...init, redirect: 'manual', signal }).then(
        (response) => {
          if (settled) {
            cancelResponseBody(response);
            return;
          }
          finish({ kind: 'response', response });
        },
        (error: unknown) => finish({ kind: 'error', error }),
      );
    } catch (error) {
      finish({ kind: 'error', error });
    }
  });
}

type SolomonTextRead =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'failed' };

async function readTextBounded(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<SolomonTextRead> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    const contentLength = response.headers?.get('content-length');
    if (contentLength !== null && contentLength !== undefined) {
      const length = Number(contentLength);
      if (Number.isFinite(length) && length > maxBytes) {
        discardResponse(response, controller);
        return { kind: 'too_large' };
      }
    }
    const body = response.body;
    if (body === null || body === undefined) {
      return { kind: 'ok', text: '' };
    }
    reader = body.getReader();
  } catch {
    discardResponse(response, controller);
    return { kind: 'failed' };
  }
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      if (controller.signal.aborted) {
        stopReader(reader, controller);
        return { kind: 'aborted' };
      }
      const read = await readChunkOrAbort(reader, controller.signal);
      if (read.kind === 'aborted') {
        stopReader(reader, controller);
        return { kind: 'aborted' };
      }
      if (read.kind === 'failed') {
        stopReader(reader, controller);
        return { kind: 'failed' };
      }
      if (read.done) break;
      const value = read.value;
      if (value === undefined || value.byteLength === 0) continue;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        stopReader(reader, controller);
        return { kind: 'too_large' };
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    if (controller.signal.aborted) {
      stopReader(reader, controller);
      return { kind: 'aborted' };
    }
    parts.push(decoder.decode());
    return { kind: 'ok', text: parts.join('') };
  } catch {
    stopReader(reader, controller);
    return { kind: 'failed' };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors after cancellation.
    }
  }
}

export interface SolomonAdvertiseInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
  readonly publicationRevision: number;
  readonly advertiseVectors: boolean;
  readonly factSheetRef?: string;
}

export interface SolomonWithdrawInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
}

export interface SolomonClient {
  readonly kind?: string;
  advertise(input: SolomonAdvertiseInput): Promise<Outcome<void>>;
  withdraw(input: SolomonWithdrawInput): Promise<Outcome<void>>;
}

export interface SolomonAdvertisement {
  readonly wikiId: string;
  readonly publicationRevision: number;
  readonly advertiseVectors: boolean;
  readonly factSheetRef?: string;
}

export class HttpSolomonClient implements SolomonClient {
  readonly kind = SOLOMON_HTTP_KIND;
  readonly #advertiseUrl: string;
  readonly #withdrawUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #authHeaderName: string;
  readonly #authHeaderValue: string | undefined;

  constructor(options: HttpSolomonClientOptions) {
    // baseUrl/authToken are trusted operator configuration, never derived from
    // untrusted request/wiki input. This adapter validates syntax and
    // normalizes URLs but is not an SSRF/DNS-rebinding control; deployment must
    // supply a trusted endpoint and enforce network egress policy.
    const parsedBase = parseSolomonBaseUrl(options.baseUrl);
    const basePath = normalizedBasePath(parsedBase);
    const advertisePath = validateSolomonPath(
      options.advertisePath,
      DEFAULT_SOLOMON_ADVERTISE_PATH,
    );
    const withdrawPath = validateSolomonPath(
      options.withdrawPath,
      DEFAULT_SOLOMON_WITHDRAW_PATH,
    );
    const canonicalTimeoutMs = getLimitNumber('request_timeout_seconds') * 1000;
    const timeoutMs = options.timeoutMs ?? canonicalTimeoutMs;
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > canonicalTimeoutMs
    ) {
      throw new Error(
        'Solomon timeoutMs must be a positive integer within request_timeout_seconds',
      );
    }
    const canonicalResponseMax = getLimitNumber('json_request_body_bytes_max');
    const maxResponseBytes = options.maxResponseBytes ?? canonicalResponseMax;
    if (
      typeof maxResponseBytes !== 'number' ||
      !Number.isInteger(maxResponseBytes) ||
      maxResponseBytes <= 0 ||
      maxResponseBytes > canonicalResponseMax
    ) {
      throw new Error(
        'Solomon maxResponseBytes must be a positive integer within json_request_body_bytes_max',
      );
    }
    const authHeaderName = validateAuthHeaderName(options.authHeaderName);
    const authScheme = validateAuthScheme(options.authScheme);
    const authToken = validateAuthToken(options.authToken);
    let fetchImpl: typeof fetch;
    if (options.fetchImpl === undefined) {
      fetchImpl = fetch;
    } else {
      if (typeof options.fetchImpl !== 'function') {
        throw new Error('Solomon fetchImpl must be a callable fetch function');
      }
      fetchImpl = options.fetchImpl;
    }
    if (typeof fetchImpl !== 'function') {
      throw new Error('Solomon fetchImpl must be a callable fetch function');
    }
    this.#advertiseUrl = buildSolomonUrl(parsedBase, basePath, advertisePath);
    this.#withdrawUrl = buildSolomonUrl(parsedBase, basePath, withdrawPath);
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
    this.#maxResponseBytes = maxResponseBytes;
    this.#authHeaderName = authHeaderName;
    this.#authHeaderValue = authToken !== undefined ? `${authScheme} ${authToken}` : undefined;
    if (new.target === HttpSolomonClient) {
      PRODUCTION_SOLOMON_CLIENTS.add(this);
      Object.freeze(this);
    }
  }

  async advertise(input: SolomonAdvertiseInput): Promise<Outcome<void>> {
    try {
      const validated = validateAdvertiseInput(input);
      if (!validated.ok) {
        return refuseOutcome('validation_error', {
          field: validated.field,
          ...(validated.subject !== undefined ? { subject: validated.subject } : {}),
        });
      }
      const value = validated.value;
      const payload: Record<string, unknown> = {
        wikiId: value.wikiId,
        publicationRevision: value.publicationRevision,
        advertiseVectors: value.advertiseVectors,
        ...(value.factSheetRef !== undefined ? { factSheetRef: value.factSheetRef } : {}),
      };
      return await this.#post(this.#advertiseUrl, payload, value.wikiId);
    } catch {
      return refuseOutcome('validation_error', { field: 'input' });
    }
  }

  async withdraw(input: SolomonWithdrawInput): Promise<Outcome<void>> {
    try {
      const validated = validateWithdrawInput(input);
      if (!validated.ok) {
        return refuseOutcome('validation_error', {
          field: validated.field,
          ...(validated.subject !== undefined ? { subject: validated.subject } : {}),
        });
      }
      return await this.#post(this.#withdrawUrl, { wikiId: validated.value.wikiId }, validated.value.wikiId);
    } catch {
      return refuseOutcome('validation_error', { field: 'input' });
    }
  }

  async #post(
    url: string,
    payload: Readonly<Record<string, unknown>>,
    wikiId: string,
  ): Promise<Outcome<void>> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        // Best-effort timeout abort.
      }
    }, this.#timeoutMs);
    try {
      let body: string;
      try {
        body = JSON.stringify(payload);
      } catch {
        return refuseOutcome('validation_error', { field: 'input' });
      }
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json',
      };
      if (this.#authHeaderValue !== undefined) {
        headers[this.#authHeaderName] = this.#authHeaderValue;
      }
      const fetched = await fetchWithAbort(
        this.#fetch,
        url,
        { method: 'POST', headers, body, redirect: 'manual' },
        controller.signal,
      );
      if (fetched.kind !== 'response') {
        return refuseOutcome('upstream_unavailable', {
          field: 'discovery',
          subject: wikiId,
        });
      }
      const response = fetched.response;
      let status: unknown;
      try {
        status = response.status;
      } catch {
        return refuseOutcome('upstream_unavailable', {
          field: 'discovery',
          subject: wikiId,
        });
      }
      if (typeof status !== 'number' || !Number.isInteger(status)) {
        discardResponse(response, controller);
        return refuseOutcome('upstream_unavailable', {
          field: 'discovery',
          subject: wikiId,
        });
      }
      if (status >= 300 && status < 400) {
        discardResponse(response, controller);
        return refuseOutcome('upstream_unavailable', {
          field: 'discovery',
          subject: wikiId,
        });
      }
      if (status < 200 || status >= 300) {
        discardResponse(response, controller);
        return refuseOutcome('upstream_unavailable', {
          field: 'discovery',
          subject: wikiId,
        });
      }
      if (status === 204 || status === 205) {
        cancelResponseBody(response);
        return okOutcome(undefined);
      }
      const read = await readTextBounded(response, this.#maxResponseBytes, controller);
      if (read.kind === 'too_large') {
        return refuseOutcome('payload_too_large', {
          field: 'response',
          subject: wikiId,
        });
      }
      if (read.kind !== 'ok') {
        return refuseOutcome('upstream_unavailable', {
          field: 'discovery',
          subject: wikiId,
        });
      }
      if (read.text.length > 0) {
        try {
          JSON.parse(read.text);
        } catch {
          abortController(controller);
          return refuseOutcome('upstream_unavailable', {
            field: 'response',
            subject: wikiId,
          });
        }
      }
      return okOutcome(undefined);
    } catch {
      return refuseOutcome('upstream_unavailable', {
        field: 'discovery',
        subject: wikiId,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Internal validator: true only for exact (non-subclass) HttpSolomonClient instances. */
export function isProductionSolomonClient(
  value: unknown,
): value is HttpSolomonClient {
  return (
    value instanceof HttpSolomonClient &&
    PRODUCTION_SOLOMON_CLIENTS.has(value)
  );
}

export function createHttpSolomonClient(
  options: HttpSolomonClientOptions,
): HttpSolomonClient {
  return new HttpSolomonClient(options);
}

export class InMemorySolomonClient implements SolomonClient {
  readonly kind = 'in_memory_reference' as const;
  readonly calls: Array<{
    readonly method: 'advertise' | 'withdraw';
    readonly wikiId: string;
    readonly publicationRevision?: number;
    readonly advertiseVectors?: boolean;
  }> = [];
  readonly #ads = new Map<string, SolomonAdvertisement>();
  failMode: PublicationRefusalName | null = null;
  failWithdrawOnly = false;
  failAdvertiseOnly = false;
  afterAdvertise: ((input: SolomonAdvertiseInput) => void | Promise<void>) | undefined;
  afterWithdraw: ((input: SolomonWithdrawInput) => void | Promise<void>) | undefined;

  async advertise(input: SolomonAdvertiseInput): Promise<Outcome<void>> {
    this.calls.push({
      method: 'advertise',
      wikiId: input.wikiId,
      publicationRevision: input.publicationRevision,
      advertiseVectors: input.advertiseVectors,
    });
    if (this.failMode !== null && (this.failWithdrawOnly ? false : true)) {
      return refuseOutcome(this.failMode, { field: 'discovery', subject: input.wikiId });
    }
    if (this.failAdvertiseOnly) {
      return refuseOutcome('upstream_unavailable', {
        field: 'discovery',
        subject: input.wikiId,
      });
    }
    this.#ads.set(input.wikiId, {
      wikiId: input.wikiId,
      publicationRevision: input.publicationRevision,
      advertiseVectors: input.advertiseVectors,
      ...(input.factSheetRef !== undefined ? { factSheetRef: input.factSheetRef } : {}),
    });
    try {
      await this.afterAdvertise?.(input);
    } catch {
      // A test race hook must never escape as an unhandled rejection.
    }
    return okOutcome(undefined);
  }

  async withdraw(input: SolomonWithdrawInput): Promise<Outcome<void>> {
    this.calls.push({ method: 'withdraw', wikiId: input.wikiId });
    if (this.failMode !== null) {
      return refuseOutcome(this.failMode, { field: 'discovery', subject: input.wikiId });
    }
    if (this.failWithdrawOnly) {
      return refuseOutcome('upstream_unavailable', {
        field: 'discovery',
        subject: input.wikiId,
      });
    }
    this.#ads.delete(input.wikiId);
    try {
      await this.afterWithdraw?.(input);
    } catch {
      // A test race hook must never escape as an unhandled rejection.
    }
    return okOutcome(undefined);
  }

  advertised(wikiId: string): SolomonAdvertisement | undefined {
    return this.#ads.get(wikiId);
  }

  advertiseCalls(wikiId?: string): number {
    return this.calls.filter(
      (call) => call.method === 'advertise' && (wikiId === undefined || call.wikiId === wikiId),
    ).length;
  }

  withdrawCalls(wikiId?: string): number {
    return this.calls.filter(
      (call) => call.method === 'withdraw' && (wikiId === undefined || call.wikiId === wikiId),
    ).length;
  }
}
