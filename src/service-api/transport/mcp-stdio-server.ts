import { createHash } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import {
  ServiceApiStartupError,
  type ServiceApi,
} from '../composition/create-service-api.ts';
import type { RequestIds } from '../ports/service-surface-port.ts';
import { isPlainObject } from '../../shared/validation.ts';
import {
  JSON_RPC_CODES,
  buildJsonRpcErrorPayload,
  checkBoundaryRateLimit,
  freshIds,
  logServerInternalError,
  logServerRateLimited,
  serverPreParseRefusal,
} from './transport-common.ts';
import {
  handleMcpJsonRpcBytes,
  type McpJsonRpcContext,
  type McpJsonRpcOutcome,
} from './mcp-json-rpc.ts';

const DEFAULT_SHUTDOWN_GRACE_MS = 2000;
const MAX_STDIO_PENDING_LINES = 16;

export interface McpStdioServerOptions {
  /** Newline-delimited JSON-RPC input stream. Defaults to `process.stdin`. */
  readonly input?: Readable;
  /** Newline-delimited JSON-RPC output stream. Defaults to `process.stdout`. */
  readonly output?: Writable;
  /**
   * Optional caller-class key material for rate accounting. It is hashed and
   * never logged or echoed; defaults to a fixed stdio caller-class key.
   */
  readonly clientKey?: string;
  /**
   * Bounded grace period for EOF/close flush and in-flight requests before the
   * session stops deterministically. Defaults to 2000ms. Queued work that has
   * not started when the deadline expires, or when output is broken/closed,
   * is dropped. In-flight handlers may settle after close (their responses are
   * suppressed by the ended output).
   */
  readonly shutdownGraceMs?: number;
}

export interface McpStdioServerHandle {
  readonly protocol: 'mcp-stdio';
  readonly transport: 'stdio';
  readonly closed: boolean;
  start(): Promise<McpStdioServerHandle>;
  close(): Promise<void>;
}

function configError(field: string): ServiceApiStartupError {
  return new ServiceApiStartupError('validation_error', { field });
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

function deriveStdioClientKey(material: string | undefined): string {
  const source = typeof material === 'string' && material.length > 0 ? material : 'default';
  const digest = createHash('sha256').update(`service-api-stdio:${source}`).digest('hex');
  return `stdio-client-${digest.slice(0, 32)}`;
}

function isReadableLike(value: unknown): value is Readable {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as { on?: unknown; removeListener?: unknown; off?: unknown };
  return (
    typeof rec.on === 'function' &&
    (typeof rec.removeListener === 'function' || typeof rec.off === 'function')
  );
}

function isWritableLike(value: unknown): value is Writable {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as { write?: unknown; on?: unknown };
  return typeof rec.write === 'function' && typeof rec.on === 'function';
}

function makeJsonOutcome(
  status: number,
  payload: Record<string, unknown>,
  ids: RequestIds,
  id: string | number | null,
  internalLogged = false,
): McpJsonRpcOutcome {
  return {
    kind: 'json',
    status,
    payload,
    ids,
    id,
    closeConnection: false,
    internalLogged,
  };
}

function refusalLineOutcome(
  api: ServiceApi,
  ids: RequestIds,
  refusal: 'payload_too_large',
  field: string,
  mcpCode: number,
): McpJsonRpcOutcome {
  const envelope = serverPreParseRefusal(
    api,
    ids,
    refusal,
    field,
    undefined,
    'transport.preparse',
  );
  return makeJsonOutcome(
    envelope.httpStatus,
    buildJsonRpcErrorPayload(null, envelope, mcpCode),
    ids,
    null,
  );
}

function rateLimitLineOutcome(api: ServiceApi, ids: RequestIds): McpJsonRpcOutcome {
  logServerRateLimited(api, ids);
  const envelope = api.refusalMapper.toPreParseRefusal(ids, 'rate_limited');
  return makeJsonOutcome(
    envelope.httpStatus,
    buildJsonRpcErrorPayload(null, envelope, JSON_RPC_CODES.rateLimited),
    ids,
    null,
  );
}

function internalLineOutcome(api: ServiceApi, ids: RequestIds): McpJsonRpcOutcome {
  logServerInternalError(api, ids, 'transport.preparse');
  const envelope = api.refusalMapper.toPreParseRefusal(ids, 'internal_error');
  return makeJsonOutcome(
    envelope.httpStatus,
    buildJsonRpcErrorPayload(null, envelope, JSON_RPC_CODES.internalError),
    ids,
    null,
    true,
  );
}

export function createMcpStdioServer(
  api: ServiceApi,
  options: McpStdioServerOptions = {},
): McpStdioServerHandle {
  if (!isPlainObject(options)) throw configError('options');
  if (options.input !== undefined && !isReadableLike(options.input)) {
    throw configError('input');
  }
  if (options.output !== undefined && !isWritableLike(options.output)) {
    throw configError('output');
  }
  if (options.clientKey !== undefined && typeof options.clientKey !== 'string') {
    throw configError('clientKey');
  }
  const shutdownGraceMs = normalizeShutdownGrace(options.shutdownGraceMs);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const maxLineBytes = api.limits.bodyBytesMax();
  const clientKey = deriveStdioClientKey(options.clientKey);

  let accepting = true;
  let stopping = false;
  let inputFinished = false;
  let inputListenersDetached = false;
  let outputLifecycleDetached = false;
  let flushExpired = false;
  let dropQueued = false;
  let abortSignaled = false;
  let resolveAbort: (() => void) | undefined;
  const abortPromise = new Promise<void>((resolve) => {
    resolveAbort = resolve;
  });
  let closed = false;
  let outputEnded = false;
  let outputBroken = false;
  let outputPaused = false;
  let lineParts: Buffer[] = [];
  let lineBytes = 0;
  let discarding = false;
  let deferredBuffer: Buffer | undefined;
  let deferredOffset = 0;
  let pendingTasks = 0;
  let chain: Promise<void> = Promise.resolve();
  let finalizePromise: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;
  const drainWaiters = new Set<() => void>();

  const resolveDrainWaiters = (): void => {
    if (drainWaiters.size === 0) return;
    const waiters = [...drainWaiters];
    drainWaiters.clear();
    for (const waiter of waiters) {
      try {
        waiter();
      } catch {
        // never throw from teardown
      }
    }
  };

  const clearDeferred = (): void => {
    deferredBuffer = undefined;
    deferredOffset = 0;
  };

  const hasDeferred = (): boolean =>
    deferredBuffer !== undefined && deferredOffset < deferredBuffer.length;

  const appendDeferred = (buf: Buffer): void => {
    if (!hasDeferred()) {
      deferredBuffer = buf;
      deferredOffset = 0;
      return;
    }
    const remaining = (deferredBuffer as Buffer).subarray(deferredOffset);
    deferredBuffer = Buffer.concat([remaining, buf]);
    deferredOffset = 0;
  };

  const pauseInput = (): void => {
    try {
      const rec = input as unknown as { pause?: () => void };
      if (typeof rec.pause === 'function') rec.pause();
    } catch {
      // ignore hostile/broken streams
    }
  };

  const resumeInput = (): void => {
    if (!accepting || stopping || outputPaused) return;
    if (hasDeferred()) return;
    if (pendingTasks >= MAX_STDIO_PENDING_LINES) return;
    try {
      const rec = input as unknown as { resume?: () => void };
      if (typeof rec.resume === 'function') rec.resume();
    } catch {
      // ignore hostile/broken streams
    }
  };

  const signalAbort = (): void => {
    if (abortSignaled) return;
    abortSignaled = true;
    dropQueued = true;
    flushExpired = true;
    clearDeferred();
    discarding = false;
    lineParts = [];
    lineBytes = 0;
    resolveDrainWaiters();
    try {
      resolveAbort?.();
    } catch {
      // ignore abort settlement races
    }
  };

  const endOutput = (): void => {
    if (outputEnded) return;
    outputEnded = true;
    outputPaused = false;
    resolveDrainWaiters();
    try {
      const rec = output as unknown as { end?: (callback?: () => void) => void };
      if (typeof rec.end === 'function') {
        try {
          rec.end(() => {});
        } catch {
          // ignore synchronous end failures
        }
      }
    } catch {
      // ignore output teardown races
    }
  };

  const resetLine = (): void => {
    lineParts = [];
    lineBytes = 0;
  };

  const serializePayload = (payload: unknown): string | undefined => {
    try {
      const text = JSON.stringify(payload);
      return typeof text === 'string' ? text : undefined;
    } catch {
      return undefined;
    }
  };

  const writeText = async (text: string): Promise<void> => {
    if (outputEnded || outputBroken) return;
    let result: boolean | undefined;
    try {
      result = output.write(`${text}\n`, (err?: Error | null) => {
        if (err) {
          outputBroken = true;
          outputPaused = false;
          resolveDrainWaiters();
        }
      });
    } catch {
      outputBroken = true;
      outputPaused = false;
      resolveDrainWaiters();
      return;
    }
    if (result === false) {
      outputPaused = true;
      pauseInput();
      if (outputEnded || outputBroken) return;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          drainWaiters.delete(finish);
          resolve();
        };
        drainWaiters.add(finish);
        if (outputEnded || outputBroken) finish();
      });
    }
  };

  const emitOutcome = async (outcome: McpJsonRpcOutcome): Promise<void> => {
    if (outcome.kind === 'accepted') return;
    if (outputEnded) return;
    let text = serializePayload(outcome.payload);
    if (text === undefined) {
      if (!outcome.internalLogged) {
        logServerInternalError(api, outcome.ids, 'transport.preparse');
      }
      const fallback = api.refusalMapper.toPreParseRefusal(outcome.ids, 'internal_error');
      const fallbackPayload = buildJsonRpcErrorPayload(
        outcome.id,
        fallback,
        JSON_RPC_CODES.internalError,
      );
      text = serializePayload(fallbackPayload);
    }
    if (text !== undefined) await writeText(text);
  };

  const progressInput = (): void => {
    if (flushExpired) return;
    while (
      hasDeferred() &&
      pendingTasks < MAX_STDIO_PENDING_LINES &&
      !outputPaused &&
      !outputEnded &&
      !outputBroken
    ) {
      const buf = deferredBuffer as Buffer;
      const startAt = deferredOffset;
      const result = consumeInput(buf, startAt);
      if (result !== undefined) {
        deferredBuffer = result.buffer;
        deferredOffset = result.offset;
        break;
      }
      deferredBuffer = undefined;
      deferredOffset = 0;
    }
    if (!outputBroken && !outputEnded) resumeInput();
  };

  const shouldDropTask = (): boolean =>
    dropQueued || flushExpired || outputBroken || outputEnded;

  const enqueue = (task: () => Promise<void> | void): void => {
    pendingTasks += 1;
    if (pendingTasks >= MAX_STDIO_PENDING_LINES) pauseInput();
    const run = async (): Promise<void> => {
      try {
        if (shouldDropTask()) return;
        await task();
      } catch {
        try {
          if (!shouldDropTask()) {
            const ids = freshIds();
            await emitOutcome(internalLineOutcome(api, ids));
          }
        } catch {
          // never leak transport failures as unhandled rejections
        }
      } finally {
        pendingTasks = Math.max(0, pendingTasks - 1);
        if (!flushExpired) progressInput();
      }
    };
    chain = chain.then(run).catch(() => {});
  };

  const processLine = async (bytes: Buffer): Promise<void> => {
    let line = bytes;
    if (line.length > 0 && line[line.length - 1] === 0x0d) {
      line = line.subarray(0, line.length - 1);
    }
    if (line.length === 0) return;
    try {
      if (line.toString('utf8').trim().length === 0) return;
    } catch {
      // fall through to parse failure
    }
    const ids = freshIds();
    const rate = checkBoundaryRateLimit(api, clientKey, 'mcp');
    if (!rate.ok) {
      await emitOutcome(rateLimitLineOutcome(api, ids));
      return;
    }
    const ctx: McpJsonRpcContext = {
      ids,
      inboundCorrelation: undefined,
      clientKey,
      remoteAddress: undefined,
    };
    let outcome: McpJsonRpcOutcome;
    try {
      outcome = await handleMcpJsonRpcBytes(api, ctx, Uint8Array.from(line));
    } catch {
      outcome = internalLineOutcome(api, ids);
    }
    await emitOutcome(outcome);
  };

  const enqueueLine = (bytes: Buffer): void => {
    enqueue(() => processLine(bytes));
  };

  const enqueueOversize = (): void => {
    enqueue(async () => {
      const ids = freshIds();
      const rate = checkBoundaryRateLimit(api, clientKey, 'mcp');
      if (!rate.ok) {
        await emitOutcome(rateLimitLineOutcome(api, ids));
        return;
      }
      await emitOutcome(
        refusalLineOutcome(
          api,
          ids,
          'payload_too_large',
          'body',
          JSON_RPC_CODES.payloadTooLarge,
        ),
      );
    });
  };

  const consumeInput = (
    buf: Buffer,
    startAt: number,
  ): { readonly buffer: Buffer; readonly offset: number } | undefined => {
    let start = startAt;
    while (start < buf.length) {
      if (!discarding && pendingTasks >= MAX_STDIO_PENDING_LINES) {
        pauseInput();
        return { buffer: buf, offset: start };
      }
      if (discarding) {
        const nl = buf.indexOf(0x0a, start);
        if (nl === -1) return undefined;
        discarding = false;
        resetLine();
        start = nl + 1;
        continue;
      }
      const nl = buf.indexOf(0x0a, start);
      if (nl === -1) {
        const rest = buf.subarray(start);
        if (lineBytes + rest.length > maxLineBytes) {
          resetLine();
          discarding = true;
          enqueueOversize();
          return undefined;
        }
        lineParts.push(Buffer.from(rest));
        lineBytes += rest.length;
        return undefined;
      }
      const segment = buf.subarray(start, nl);
      start = nl + 1;
      if (lineBytes + segment.length > maxLineBytes) {
        resetLine();
        enqueueOversize();
        continue;
      }
      lineParts.push(Buffer.from(segment));
      lineBytes += segment.length;
      const full =
        lineParts.length === 1 ? (lineParts[0] as Buffer) : Buffer.concat(lineParts, lineBytes);
      resetLine();
      enqueueLine(full);
    }
    return undefined;
  };

  const onData = (chunk: unknown): void => {
    if (!accepting) return;
    let buf: Buffer;
    try {
      if (Buffer.isBuffer(chunk)) buf = chunk;
      else if (typeof chunk === 'string') buf = Buffer.from(chunk, 'utf8');
      else if (chunk instanceof Uint8Array) buf = Buffer.from(chunk);
      else buf = Buffer.from(String(chunk), 'utf8');
    } catch {
      return;
    }
    if (hasDeferred()) {
      appendDeferred(buf);
      return;
    }
    const result = consumeInput(buf, 0);
    if (result !== undefined) {
      deferredBuffer = result.buffer;
      deferredOffset = result.offset;
    }
  };

  const flushPartialLine = (): void => {
    if (discarding) {
      discarding = false;
      resetLine();
      return;
    }
    if (lineBytes > 0) {
      const full = Buffer.concat(lineParts, lineBytes);
      resetLine();
      enqueueLine(full);
    }
  };

  const detachInputListeners = (): void => {
    if (inputListenersDetached) return;
    inputListenersDetached = true;
    for (const [event, listener] of [
      ['data', onData],
      ['end', onEnd],
      ['close', onClose],
    ] as const) {
      try {
        const rec = input as unknown as {
          removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
          off?: (event: string, listener: (...args: unknown[]) => void) => void;
        };
        const fn = listener as unknown as (...args: unknown[]) => void;
        if (typeof rec.removeListener === 'function') rec.removeListener(event, fn);
        else if (typeof rec.off === 'function') rec.off(event, fn);
      } catch {
        // ignore listener teardown races
      }
    }
    // Deliberately keep the permanent input 'error' guard attached.
  };

  const detachOutputLifecycleListeners = (): void => {
    if (outputLifecycleDetached) return;
    outputLifecycleDetached = true;
    for (const [event, listener] of [
      ['drain', onOutputDrain],
      ['close', onOutputClose],
    ] as const) {
      try {
        const rec = output as unknown as {
          removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
          off?: (event: string, listener: (...args: unknown[]) => void) => void;
        };
        const fn = listener as unknown as (...args: unknown[]) => void;
        if (typeof rec.removeListener === 'function') rec.removeListener(event, fn);
        else if (typeof rec.off === 'function') rec.off(event, fn);
      } catch {
        // ignore listener teardown races
      }
    }
    // Deliberately keep the permanent output 'error' guard attached.
  };

  const finalize = (flush: boolean): Promise<void> => {
    if (finalizePromise) return finalizePromise;
    stopping = true;
    accepting = false;
    pauseInput();
    detachInputListeners();
    if (!flush) {
      discarding = false;
      resetLine();
      clearDeferred();
    }
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      graceTimer = setTimeout(() => {
        signalAbort();
        closed = true;
        endOutput();
        resolveDrainWaiters();
        resolve();
      }, shutdownGraceMs);
    });
    const drainInput = async (): Promise<void> => {
      let flushed = !flush;
      while (!flushExpired) {
        progressInput();
        const current = chain;
        await current.catch(() => {});
        if (flushExpired) break;
        if (current !== chain) continue;
        if (hasDeferred()) {
          progressInput();
          if (current !== chain) continue;
          if (hasDeferred()) {
            if (pendingTasks === 0 && !outputPaused) clearDeferred();
            else continue;
          }
        }
        if (!flushed) {
          flushed = true;
          flushPartialLine();
          continue;
        }
        if (pendingTasks === 0) break;
      }
    };
    const settle = (): void => {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      flushExpired = true;
      dropQueued = true;
      clearDeferred();
      closed = true;
      endOutput();
      resolveDrainWaiters();
      detachOutputLifecycleListeners();
    };
    finalizePromise = Promise.race([drainInput(), deadline, abortPromise])
      .then(settle)
      .catch(settle);
    return finalizePromise;
  };

  function onInputError(): void {
    // Permanent no-throw guard for the lifetime of the session (including
    // after teardown). A mid-session input error aborts queued work; late
    // errors after EOF/close are absorbed.
    if (closed) return;
    if (inputFinished) return;
    inputFinished = true;
    signalAbort();
    if (!stopping) {
      void finalize(false).catch(() => {});
    }
  }

  function onOutputError(): void {
    // Permanent no-throw guard for the lifetime of the session (including
    // broken pipes after EOF/close). Never remove this listener.
    outputBroken = true;
    outputPaused = false;
    resolveDrainWaiters();
    if (closed) return;
    signalAbort();
    void finalize(false).catch(() => {});
  }

  function onOutputDrain(): void {
    outputPaused = false;
    resolveDrainWaiters();
    if (!flushExpired) progressInput();
  }

  function onOutputClose(): void {
    outputPaused = false;
    outputBroken = true;
    resolveDrainWaiters();
    if (closed) return;
    signalAbort();
    void finalize(false).catch(() => {});
  }

  function onEnd(): void {
    if (inputFinished) return;
    inputFinished = true;
    void finalize(true).catch(() => {});
  }

  function onClose(): void {
    if (inputFinished) return;
    inputFinished = true;
    void finalize(true).catch(() => {});
  }

  // Permanent error guards are attached once and never removed, even after
  // teardown, so late input/output errors (e.g. EPIPE) can never become
  // uncaught exceptions.
  try {
    input.on('error', onInputError);
    output.on('error', onOutputError);
    output.on('drain', onOutputDrain);
    output.on('close', onOutputClose);
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onClose);
  } catch (err) {
    if (err instanceof ServiceApiStartupError) throw err;
    throw configError('input');
  }

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = finalize(true);
    return closePromise;
  };

  const handle: McpStdioServerHandle = {
    protocol: 'mcp-stdio',
    transport: 'stdio',
    get closed(): boolean {
      return closed;
    },
    start(): Promise<McpStdioServerHandle> {
      return Promise.resolve(handle);
    },
    close,
  };
  return handle;
}

export function startMcpStdioServer(
  api: ServiceApi,
  options: McpStdioServerOptions = {},
): Promise<McpStdioServerHandle> {
  return createMcpStdioServer(api, options).start();
}
