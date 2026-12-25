import { getLimitNumber } from '../../shared/canonical.ts';
import type {
  ChangeStreamWireBody,
  ExportCursor,
  OperationContext,
  SyncOwnedRefusalName,
  SyncWireClient,
  WireResult,
} from '../ports/gnosis-export-port.ts';

export interface GnosisHttpClientOptions {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

const NON_200_REFUSAL_BODY_CAP = 4096;

// Permitted metadata maximums for settings wire envelopes. These are derived
// from the validator's grammar/id/bookmark bounds; bookmark JSON escaping is
// worst-case 2x plus surrounding quotes.
const MAX_WIKI_ID_JSON_BYTES = 256;
const MAX_SETTING_KEY_JSON_BYTES = 128;
const MAX_SCHEMA_ID_JSON_BYTES = 128;
const MAX_BOOKMARK_JSON_BYTES = 512 * 2 + 2;
const RECORD_SYNTAX_ALLOWANCE_BYTES = 256;
const VIEW_SYNTAX_ALLOWANCE_BYTES = 512;

function settingsRecordEnvelopeCap(): number {
  return (
    getLimitNumber('settings_record_bytes_max') +
    MAX_WIKI_ID_JSON_BYTES +
    MAX_SETTING_KEY_JSON_BYTES +
    MAX_SCHEMA_ID_JSON_BYTES +
    MAX_BOOKMARK_JSON_BYTES +
    RECORD_SYNTAX_ALLOWANCE_BYTES
  );
}

function settingsSingleResponseCap(): number {
  return settingsRecordEnvelopeCap();
}

function settingsViewResponseCap(): number {
  return (
    settingsRecordEnvelopeCap() * getLimitNumber('settings_live_keys_max') +
    MAX_WIKI_ID_JSON_BYTES +
    MAX_BOOKMARK_JSON_BYTES +
    VIEW_SYNTAX_ALLOWANCE_BYTES
  );
}

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function extractUpstreamRefusal(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const error = obj['error'];
      const refusal = obj['refusal'];
      if (typeof error === 'string') return error;
      if (typeof refusal === 'string') return refusal;
    }
  } catch {
    // Status mapping does not depend on a parseable upstream error body.
  }
  return undefined;
}

function wireRefusal<T>(
  refusal: SyncOwnedRefusalName,
  field: string | undefined,
  subject: string | undefined,
  detail?: Readonly<Record<string, string | number | boolean>>,
): WireResult<T> {
  return {
    kind: 'refusal',
    refusal,
    ...(field !== undefined ? { field } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}

function cancelResponseBody(response: Response): void {
  try {
    const result = response.body?.cancel();
    if (result !== undefined) void result.catch(() => {});
  } catch {
    // Best-effort cancellation.
  }
}

function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: AbortController,
): void {
  try {
    void reader.cancel().catch(() => {});
  } catch {
    // Best-effort cancellation.
  }
  try {
    controller.abort();
  } catch {
    // Best-effort abort.
  }
}

type ChunkRead =
  | { readonly kind: 'chunk'; readonly done: boolean; readonly value?: Uint8Array }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'failed' };

function readChunkOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ChunkRead> {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise<ChunkRead>((resolve) => {
    let settled = false;
    let onAbort: () => void = () => {};
    const finish = (result: ChunkRead): void => {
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

type FetchRead =
  | { readonly kind: 'response'; readonly response: Response }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'error'; readonly error: unknown };

function fetchWithAbort(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<FetchRead> {
  if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
  return new Promise<FetchRead>((resolve) => {
    let settled = false;
    let onAbort: () => void = () => {};
    const finish = (result: FetchRead): void => {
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
        (response) => finish({ kind: 'response', response }),
        (error: unknown) => finish({ kind: 'error', error }),
      );
    } catch (error) {
      finish({ kind: 'error', error });
    }
  });
}

type TextReadResult =
  | { readonly kind: 'ok'; readonly text: string }
  | { readonly kind: 'too_large'; readonly bytes: number }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'failed' };

async function readTextBounded(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<TextReadResult> {
  if (maxBytes < 0) return { kind: 'too_large', bytes: 0 };
  const body = response.body;
  if (!body) return { kind: 'ok', text: '' };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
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
      if (read.kind === 'failed') return { kind: 'failed' };
      if (read.done) break;
      const value = read.value;
      if (value === undefined || value.byteLength === 0) continue;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        cancelReader(reader, controller);
        return { kind: 'too_large', bytes };
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    if (controller.signal.aborted) {
      cancelReader(reader, controller);
      return { kind: 'aborted' };
    }
    parts.push(decoder.decode());
    return { kind: 'ok', text: parts.join('') };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors after cancellation.
    }
  }
}

async function readSseBounded(
  response: Response,
  controller: AbortController,
  eventsMax: number,
  bytesMax: number,
): Promise<WireResult<ChangeStreamWireBody>> {
  const contentType = (response.headers.get('content-type') ?? '').trim();
  if (!/^text\/event-stream(?:\s*;|$)/i.test(contentType)) {
    cancelResponseBody(response);
    return wireRefusal(
      'validation_error',
      'events',
      'changes',
      { stage: 'wire', cause: 'protocol' },
    );
  }
  const body = response.body;
  if (!body) {
    return { kind: 'ok', status: 200, body: { events: [], hasMore: false } };
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const events: unknown[] = [];
  let consumedBytes = 0;
  let buffer = '';
  let eventName = '';
  let dataLines: string[] = [];
  let hasFields = false;

  const resetBlock = (): void => {
    eventName = '';
    dataLines = [];
    hasFields = false;
  };

  const protocolError = (): WireResult<ChangeStreamWireBody> =>
    wireRefusal('validation_error', 'events', 'changes', {
      stage: 'wire',
      cause: 'protocol',
    });

  const timeoutResult = (): WireResult<ChangeStreamWireBody> => ({
    kind: 'unavailable',
    cause: 'timeout',
  });

  const dispatchBlock = (): WireResult<ChangeStreamWireBody> | null => {
    const currentEvent = eventName;
    const lines = dataLines;
    const hadFields = hasFields;
    resetBlock();
    if (!hadFields && currentEvent.length === 0 && lines.length === 0) return null;
    if (currentEvent.toLowerCase() === 'error') return protocolError();
    if (lines.length === 0) {
      if (currentEvent.length > 0) return protocolError();
      return null;
    }
    if (events.length + 1 > eventsMax) {
      return wireRefusal('payload_too_large', 'events', 'changes', {
        stage: 'stream',
        eventCount: events.length + 1,
      });
    }
    const data = lines.join('\n');
    try {
      events.push(JSON.parse(data) as unknown);
    } catch {
      events.push(data);
    }
    return null;
  };

  const handleLine = (line: string): WireResult<ChangeStreamWireBody> | null => {
    if (line.length === 0) return dispatchBlock();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    if (colon <= 0) return protocolError();
    const field = line.slice(0, colon);
    let value = line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      eventName = value;
      hasFields = true;
      return null;
    }
    if (field === 'data') {
      dataLines.push(value);
      hasFields = true;
      return null;
    }
    if (field === 'id' || field === 'retry') {
      hasFields = true;
      return null;
    }
    return protocolError();
  };

  const stopWith = (
    result: WireResult<ChangeStreamWireBody>,
  ): WireResult<ChangeStreamWireBody> => {
    cancelReader(reader, controller);
    return result;
  };

  try {
    for (;;) {
      if (controller.signal.aborted) return stopWith(timeoutResult());
      const read = await readChunkOrAbort(reader, controller.signal);
      if (read.kind === 'aborted') return stopWith(timeoutResult());
      if (read.kind === 'failed') return stopWith({ kind: 'unavailable', cause: 'protocol' });
      if (read.done) break;
      const value = read.value;
      if (value === undefined || value.byteLength === 0) continue;
      consumedBytes += value.byteLength;
      if (consumedBytes > bytesMax) {
        return stopWith(
          wireRefusal('payload_too_large', 'bytes', 'changes', {
            stage: 'stream',
            bytes: consumedBytes,
          }),
        );
      }
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        if (controller.signal.aborted) return stopWith(timeoutResult());
        const newline = buffer.indexOf('\n');
        if (newline === -1) break;
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        const refusal = handleLine(line);
        if (refusal !== null) return stopWith(refusal);
      }
    }
    if (controller.signal.aborted) return stopWith(timeoutResult());
    buffer += decoder.decode();
    if (buffer.length > 0) {
      let line = buffer;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const refusal = handleLine(line);
      if (refusal !== null) return stopWith(refusal);
    }
    const finalRefusal = dispatchBlock();
    if (finalRefusal !== null) return stopWith(finalRefusal);
    if (controller.signal.aborted) return stopWith(timeoutResult());
    return { kind: 'ok', status: 200, body: { events, hasMore: false } };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors after cancellation.
    }
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

/**
 * HTTP-only process seam to the separate unmodified Gnosis process. No engine
 * library, storage or filesystem access is used here. Redirects are never
 * followed; response bodies are bounded incrementally while streaming.
 */
export class GnosisHttpClient implements SyncWireClient {
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: GnosisHttpClientOptions) {
    let parsed: URL;
    try {
      parsed = new URL(options.baseUrl);
    } catch {
      throw new Error('gnosis baseUrl must be a valid http(s) URL');
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new Error('gnosis baseUrl must be a valid http(s) URL without credentials/query/hash');
    }
    this.#baseUrl = options.baseUrl.endsWith('/')
      ? options.baseUrl.slice(0, -1)
      : options.baseUrl;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs =
      options.timeoutMs ?? getLimitNumber('request_timeout_seconds') * 1000;
  }

  async requestExportPage(input: {
    ctx: OperationContext;
    wikiId: string;
    limit: number;
    cursor: ExportCursor | null;
    maxResponseBytes?: number;
  }): Promise<WireResult<unknown>> {
    const query = new URLSearchParams();
    query.set('limit', String(input.limit));
    if (input.cursor !== null) query.set('cursor', input.cursor);
    const maxBytes =
      input.maxResponseBytes ?? getLimitNumber('gnosis_export_staged_bytes_max');
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      return wireRefusal('payload_too_large', 'bytes', 'gnosis.export.page', {
        stage: 'stream',
        bytes: 0,
      });
    }
    return this.#withResponse<unknown>(
      `${this.#baseUrl}/wikis/${encodeURIComponent(input.wikiId)}/export?${query.toString()}`,
      { method: 'GET', headers: { accept: 'application/json' } },
      async (response, controller) => {
        const read = await readTextBounded(response, Math.floor(maxBytes), controller);
        if (read.kind === 'too_large') {
          return wireRefusal('payload_too_large', 'bytes', 'gnosis.export.page', {
            stage: 'stream',
            bytes: read.bytes,
          });
        }
        if (read.kind === 'aborted') return { kind: 'unavailable', cause: 'timeout' };
        if (read.kind === 'failed') return { kind: 'unavailable', cause: 'protocol' };
        return { kind: 'ok', status: 200, body: parseJsonOrText(read.text) };
      },
    );
  }

  async requestChangeStream(input: {
    ctx: OperationContext;
    wikiId: string;
    since: string | null;
  }): Promise<WireResult<ChangeStreamWireBody>> {
    const query = new URLSearchParams();
    if (input.since !== null) query.set('since', input.since);
    const suffix = query.toString();
    const path = suffix.length > 0 ? `/changes?${suffix}` : '/changes';
    return this.#withResponse<ChangeStreamWireBody>(
      `${this.#baseUrl}${path}`,
      { method: 'GET', headers: { accept: 'text/event-stream' } },
      (response, controller) =>
        readSseBounded(
          response,
          controller,
          getLimitNumber('gnosis_change_batch_events_max'),
          getLimitNumber('gnosis_change_batch_bytes_max'),
        ),
    );
  }

  async getSettings(input: {
    ctx: OperationContext;
    wikiId: string;
  }): Promise<WireResult<unknown>> {
    return this.#withResponse<unknown>(
      `${this.#baseUrl}/wikis/${encodeURIComponent(input.wikiId)}/settings`,
      { method: 'GET', headers: { accept: 'application/json' } },
      async (response, controller) => {
        const read = await readTextBounded(
          response,
          settingsViewResponseCap(),
          controller,
        );
        if (read.kind === 'too_large') {
          return wireRefusal('payload_too_large', 'bytes', 'settings.record', {
            stage: 'stream',
            bytes: read.bytes,
          });
        }
        if (read.kind === 'aborted') return { kind: 'unavailable', cause: 'timeout' };
        if (read.kind === 'failed') return { kind: 'unavailable', cause: 'protocol' };
        return { kind: 'ok', status: 200, body: parseJsonOrText(read.text) };
      },
    );
  }

  async postSetting(input: {
    ctx: OperationContext;
    wikiId: string;
    schemaId: string;
    version: number;
    settingKey: string;
    value: Readonly<Record<string, unknown>>;
  }): Promise<WireResult<unknown>> {
    return this.#withResponse<unknown>(
      `${this.#baseUrl}/wikis/${encodeURIComponent(input.wikiId)}/settings`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          setting_key: input.settingKey,
          schema_id: input.schemaId,
          version: input.version,
          value: input.value,
        }),
      },
      async (response, controller) => {
        const read = await readTextBounded(
          response,
          settingsSingleResponseCap(),
          controller,
        );
        if (read.kind === 'too_large') {
          return wireRefusal('payload_too_large', 'bytes', 'settings.record', {
            stage: 'stream',
            bytes: read.bytes,
          });
        }
        if (read.kind === 'aborted') return { kind: 'unavailable', cause: 'timeout' };
        if (read.kind === 'failed') return { kind: 'unavailable', cause: 'protocol' };
        return { kind: 'ok', status: 200, body: parseJsonOrText(read.text) };
      },
    );
  }

  async retireSetting(input: {
    ctx: OperationContext;
    wikiId: string;
    settingKey: string;
    schemaId: string;
  }): Promise<WireResult<unknown>> {
    return this.#withResponse<unknown>(
      `${this.#baseUrl}/wikis/${encodeURIComponent(input.wikiId)}/settings/${encodeURIComponent(input.settingKey)}/retire`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ schema_id: input.schemaId }),
      },
      async (response, controller) => {
        const read = await readTextBounded(
          response,
          settingsSingleResponseCap(),
          controller,
        );
        if (read.kind === 'too_large') {
          return wireRefusal('payload_too_large', 'bytes', 'settings.record', {
            stage: 'stream',
            bytes: read.bytes,
          });
        }
        if (read.kind === 'aborted') return { kind: 'unavailable', cause: 'timeout' };
        if (read.kind === 'failed') return { kind: 'unavailable', cause: 'protocol' };
        return { kind: 'ok', status: 200, body: parseJsonOrText(read.text) };
      },
    );
  }

  async #withResponse<T>(
    url: string,
    init: RequestInit,
    handler: (response: Response, controller: AbortController) => Promise<WireResult<T>>,
  ): Promise<WireResult<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let responseReceived = false;
    try {
      const fetchResult = await fetchWithAbort(
        this.#fetch,
        url,
        init,
        controller.signal,
      );
      if (fetchResult.kind === 'aborted') {
        return { kind: 'unavailable', cause: 'timeout' };
      }
      if (fetchResult.kind === 'error') {
        return {
          kind: 'unavailable',
          cause: isAbortError(fetchResult.error) ? 'timeout' : 'connection',
        };
      }
      const response = fetchResult.response;
      responseReceived = true;
      const status = response.status;
      if (status >= 300 && status < 400) {
        cancelResponseBody(response);
        return { kind: 'unavailable', cause: 'protocol' };
      }
      if (status !== 200) {
        let text: string | undefined;
        try {
          const read = await readTextBounded(
            response,
            NON_200_REFUSAL_BODY_CAP,
            controller,
          );
          if (read.kind === 'aborted') {
            return { kind: 'unavailable', cause: 'timeout' };
          }
          if (read.kind === 'ok') text = read.text;
        } catch {
          // Status remains authoritative when an error body cannot be read.
        }
        if (
          status === 400 ||
          status === 401 ||
          status === 404 ||
          status === 409 ||
          status === 502 ||
          status === 503
        ) {
          const upstreamRefusal =
            text !== undefined ? extractUpstreamRefusal(text) : undefined;
          return {
            kind: 'refused',
            status,
            ...(upstreamRefusal !== undefined ? { upstreamRefusal } : {}),
          };
        }
        return { kind: 'unavailable', cause: 'protocol' };
      }
      return await handler(response, controller);
    } catch (error) {
      if (isAbortError(error)) return { kind: 'unavailable', cause: 'timeout' };
      return {
        kind: 'unavailable',
        cause: responseReceived ? 'protocol' : 'connection',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
