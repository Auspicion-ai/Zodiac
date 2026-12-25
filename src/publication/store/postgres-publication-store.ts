import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import type {
  DeletionSweepStatus,
  DiscoveryAdvertisementRecord,
  FeedBaseline,
  FeedCursor,
  NotificationBatch,
  Outcome,
  PublicationRecord,
  PublishedChangeEvent,
  RestoreGateClosureDirective,
} from '../ports/publication-port.ts';
import type {
  AppendOutboxInput,
  AppendOutboxResult,
  BeginDeletionInput,
  CloseWikiForRestoreInput,
  CursorBinding,
  NotificationBatchBounds,
  PublicationStoreAdapter,
  PublicationStoreFaultContext,
  PublicationStoreFaultHook,
  PublicationStoreFaultPoint,
  PublicationStoreFaultResult,
  ReplaceFeedBaselineInput,
  ReplaceFeedBaselineResult,
  SaveSweepStepInput,
  StoredFeedState,
  StoredOutboxEvent,
} from '../ports/publication-store-adapter.ts';
import { okOutcome, refuseOutcome, sanitizeRefusal } from '../errors/refusal-mapping.ts';
import { defaultPublicationRecord } from '../one-way-publication/record.ts';
import { normalizeFeedBindings } from '../outbox/cursor-bindings.ts';
import {
  planNotificationBatchSave,
  resolveNotificationBatchBounds,
} from '../notifications/batch-bounds.ts';
import { getLimitNumber } from '../../shared/canonical.ts';
import {
  checkStoreKeyPaths,
  isJsonSafeStoreKey,
  jsonSafeRefusal,
  readOwnDataPath,
  storeFieldRefusal,
  validateJsonSafeObject,
  type StoreKeyPathCheck,
} from './json-safe.ts';

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_IDENTIFIER_BYTES = 63;
const DEFAULT_SCHEMA = 'public';
const DEFAULT_TABLE_PREFIX = 'publication';

const TABLE_SUFFIXES = {
  records: '_records',
  feeds: '_feeds',
  notifications: '_notifications',
  discoveries: '_discoveries',
  restoreDirectives: '_restore_directives',
  restoreMarkers: '_restore_markers',
} as const;

type TableKey = keyof typeof TABLE_SUFFIXES;

export interface PostgresPublicationStoreOptions {
  /**
   * Caller-owned pool; when supplied the store never ends it on close().
   * The caller owns pool lifecycle and must attach its own idle-client
   * `'error'` listener; the store attaches one only to a pool it creates from
   * connectionString.
   */
  readonly pool?: Pool;
  /**
   * Used to create a store-owned pool when `pool` is not supplied. The store
   * attaches a no-secret `'error'` listener so idle-client errors cannot crash
   * the process, and ends the pool on close().
   */
  readonly connectionString?: string;
  readonly schema?: string;
  readonly tablePrefix?: string;
  /** Create the configured schema when missing (default true). */
  readonly createSchema?: boolean;
  /**
   * Bounded per-transaction `SET LOCAL lock_timeout` in milliseconds. Defaults
   * to canonical `request_timeout_seconds` and may only tighten that bound.
   */
  readonly lockTimeoutMs?: number;
  /**
   * Bounded per-transaction `SET LOCAL statement_timeout` in milliseconds.
   * Defaults to canonical `request_timeout_seconds` and may only tighten it.
   */
  readonly statementTimeoutMs?: number;
}

const PRODUCTION_POSTGRES_STORES = new WeakSet<object>();

/** Internal validator: true only for exact (non-subclass) PostgresPublicationStore instances. */
export function isProductionPublicationStore(
  value: unknown,
): value is PostgresPublicationStore {
  return (
    value instanceof PostgresPublicationStore &&
    PRODUCTION_POSTGRES_STORES.has(value)
  );
}

/**
 * Attach the no-secret owned-pool error listener. Exported as a narrow seam so
 * tests can verify idle-client errors are handled without a live server crash.
 */
export function attachOwnedPoolErrorListener(pool: Pick<Pool, 'on'>): void {
  pool.on('error', () => {
    // Deliberately silent: idle-client errors can include host/DSN details.
  });
}

function validateIdentifier(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    !IDENTIFIER_PATTERN.test(value) ||
    Buffer.byteLength(value, 'utf8') > MAX_IDENTIFIER_BYTES
  ) {
    throw new Error(
      `${label} must be a valid PostgreSQL identifier (1-63 bytes, letters/digits/underscore, not starting with a digit)`,
    );
  }
  return value;
}

function validateTimeoutOption(
  value: unknown,
  fallback: number,
  label: string,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > max
  ) {
    throw new Error(
      `${label} must be a positive integer within canonical request_timeout_seconds`,
    );
  }
  return value;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function parseJson<T>(value: unknown): T {
  if (typeof value === 'string') return JSON.parse(value) as T;
  return value as T;
}

function defaultFeed(): StoredFeedState {
  return { headCursor: null, sequence: 0, events: [], cursorBindings: [] };
}

function eventBytes(events: readonly StoredOutboxEvent[]): number {
  return Buffer.byteLength(JSON.stringify(events), 'utf8');
}

const WIKI_ID_CHECK: StoreKeyPathCheck = { path: ['wikiId'], field: 'wikiId' };
const RESTORE_ID_CHECK: StoreKeyPathCheck = {
  path: ['restoreId'],
  field: 'restoreId',
};
const BATCH_ID_CHECK: StoreKeyPathCheck = {
  path: ['batchId'],
  field: 'batchId',
};

function validateBatchIdentity(
  batch: unknown,
): Outcome<never> | undefined {
  if (batch === null || typeof batch !== 'object' || Array.isArray(batch)) {
    return storeFieldRefusal('batch');
  }
  const value = batch as Record<string, unknown>;
  if (!isJsonSafeStoreKey(value.wikiId)) return storeFieldRefusal('batch');
  if (!Array.isArray(value.events)) return storeFieldRefusal('batch');
  for (const event of value.events) {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      return storeFieldRefusal('batch');
    }
    if (!isJsonSafeStoreKey((event as Record<string, unknown>).cursor)) {
      return storeFieldRefusal('batch');
    }
  }
  if (!isJsonSafeStoreKey(value.nextCursor)) return storeFieldRefusal('batch');
  return undefined;
}

function validateNotificationEvents(
  events: unknown,
): Outcome<never> | undefined {
  if (!Array.isArray(events)) return storeFieldRefusal('batch');
  for (const event of events) {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
      return storeFieldRefusal('batch');
    }
    if (!isJsonSafeStoreKey((event as Record<string, unknown>).cursor)) {
      return storeFieldRefusal('batch');
    }
  }
  return undefined;
}

function precheckBatchIds(input: unknown): Outcome<never> | undefined {
  const read = readOwnDataPath(input, ['batchIds']);
  if (!read.readable || !read.present) return undefined;
  try {
    if (!Array.isArray(read.value)) return storeFieldRefusal('batchIds');
    const list = read.value as unknown[];
    // Proxy get traps may throw on `length`; catch and fail closed with the
    // canonical field token rather than letting a raw error escape.
    const length = Reflect.get(list, 'length') as unknown;
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0
    ) {
      return storeFieldRefusal('batchIds');
    }
    for (let index = 0; index < length; index += 1) {
      const item = readOwnDataPath(list, [String(index)]);
      if (!item.readable || !item.present) return undefined;
      if (!isJsonSafeStoreKey(item.value)) return storeFieldRefusal('batchIds');
    }
    return undefined;
  } catch {
    return storeFieldRefusal('batchIds');
  }
}

function bindingsMap(bindings: readonly CursorBinding[]): Map<string, CursorBinding> {
  const map = new Map<string, CursorBinding>();
  for (const binding of bindings) map.set(binding.cursor, binding);
  return map;
}

function applyFeedBounds(input: {
  readonly wikiId: string;
  readonly headCursor: FeedCursor;
  readonly events: StoredOutboxEvent[];
  readonly bindings: Map<string, CursorBinding>;
  readonly rowsMax: number;
  readonly bytesMax: number;
}): {
  readonly events: StoredOutboxEvent[];
  readonly prunedCursors: FeedCursor[];
  readonly maxPrunedSequence: number;
} {
  const events = [...input.events];
  const prunedCursors: FeedCursor[] = [];
  let maxPrunedSequence = 0;
  while (
    events.length > 0 &&
    (events.length > input.rowsMax || eventBytes(events) > input.bytesMax)
  ) {
    const oldest = events.shift();
    if (!oldest) break;
    prunedCursors.push(oldest.cursor);
    maxPrunedSequence = Math.max(maxPrunedSequence, oldest.sequence);
    if (oldest.cursor !== input.headCursor) {
      const existing = input.bindings.get(oldest.cursor);
      if (existing) {
        input.bindings.set(oldest.cursor, { ...existing, retained: false });
      }
    }
  }
  return { events, prunedCursors, maxPrunedSequence };
}

function makeEvent(input: {
  readonly wikiId: string;
  readonly cursor: FeedCursor;
  readonly sequence: number;
  readonly kind: string;
  readonly revision?: string;
  readonly now: string;
  readonly releaseDelaySeconds: number;
}): StoredOutboxEvent {
  const releasedAt = new Date(
    Date.parse(input.now) + input.releaseDelaySeconds * 1000,
  ).toISOString();
  return {
    wikiId: input.wikiId,
    cursor: input.cursor,
    sequence: input.sequence,
    kind: input.kind,
    ...(input.revision !== undefined ? { revision: input.revision } : {}),
    enqueuedAt: input.now,
    releasedAt,
  };
}

function toPublishedChangeEvent(event: StoredOutboxEvent): PublishedChangeEvent {
  return {
    wikiId: event.wikiId,
    cursor: event.cursor,
    sequence: event.sequence,
    kind: event.kind,
    ...(event.revision !== undefined ? { revision: event.revision } : {}),
    enqueuedAt: event.enqueuedAt,
    releasedAt: event.releasedAt,
  };
}

function feedFromRow(row: Record<string, unknown>): StoredFeedState {
  const headCursor =
    row.head_cursor === null || row.head_cursor === undefined
      ? null
      : String(row.head_cursor);
  return {
    headCursor: headCursor as FeedCursor | null,
    sequence: Number(row.sequence),
    events: parseJson<StoredOutboxEvent[]>(row.events),
    cursorBindings: parseJson<CursorBinding[]>(row.cursor_bindings),
  };
}

export class PostgresPublicationStore implements PublicationStoreAdapter {
  readonly kind = 'postgres' as const;
  readonly #pool: Pool;
  readonly #ownsPool: boolean;
  readonly #schema: string;
  readonly #tablePrefix: string;
  readonly #tables: Readonly<Record<TableKey, string>>;
  readonly #createSchema: boolean;
  readonly #lockNamespace: string;
  readonly #lockTimeoutMs: number;
  readonly #statementTimeoutMs: number;
  readonly #hooks = new Map<PublicationStoreFaultPoint, PublicationStoreFaultHook>();
  #schemaReady: Promise<void> | undefined;
  #closed = false;

  constructor(options: PostgresPublicationStoreOptions) {
    if (options === null || typeof options !== 'object') {
      throw new Error('PostgresPublicationStore options are required');
    }
    const schema = validateIdentifier(
      options.schema ?? DEFAULT_SCHEMA,
      'publication store schema',
    );
    const tablePrefix = validateIdentifier(
      options.tablePrefix ?? DEFAULT_TABLE_PREFIX,
      'publication store table prefix',
    );
    const tables = {} as Record<TableKey, string>;
    for (const key of Object.keys(TABLE_SUFFIXES) as TableKey[]) {
      const name = `${tablePrefix}${TABLE_SUFFIXES[key]}`;
      validateIdentifier(name, `publication store table ${key}`);
      tables[key] = name;
    }
    const canonicalTimeoutMs = getLimitNumber('request_timeout_seconds') * 1000;
    const lockTimeoutMs = validateTimeoutOption(
      options.lockTimeoutMs,
      canonicalTimeoutMs,
      'publication store lockTimeoutMs',
      canonicalTimeoutMs,
    );
    const statementTimeoutMs = validateTimeoutOption(
      options.statementTimeoutMs,
      canonicalTimeoutMs,
      'publication store statementTimeoutMs',
      canonicalTimeoutMs,
    );
    if (options.pool !== undefined) {
      if (
        options.pool === null ||
        typeof options.pool !== 'object' ||
        typeof options.pool.connect !== 'function' ||
        typeof options.pool.query !== 'function'
      ) {
        throw new Error('publication store pool must be a pg.Pool-compatible object');
      }
      this.#pool = options.pool;
      this.#ownsPool = false;
    } else if (options.connectionString !== undefined) {
      if (
        typeof options.connectionString !== 'string' ||
        options.connectionString.length === 0
      ) {
        throw new Error('publication store connectionString must be a non-empty string');
      }
      const ownedPool = new Pool({ connectionString: options.connectionString });
      attachOwnedPoolErrorListener(ownedPool);
      this.#pool = ownedPool;
      this.#ownsPool = true;
    } else {
      throw new Error(
        'PostgresPublicationStore requires either a pg.Pool or a connectionString',
      );
    }
    this.#schema = schema;
    this.#tablePrefix = tablePrefix;
    this.#tables = tables;
    this.#createSchema = options.createSchema ?? true;
    this.#lockTimeoutMs = lockTimeoutMs;
    this.#statementTimeoutMs = statementTimeoutMs;
    this.#lockNamespace = `zodiac:publication:${schema}:${tablePrefix}`;
    if (new.target === PostgresPublicationStore) {
      PRODUCTION_POSTGRES_STORES.add(this);
    }
  }

  /** Idempotently create schema (when configured) and tables. */
  async initialize(): Promise<void> {
    await this.#ensureSchema();
  }

  /** End the owned pool (created from connectionString); caller-owned pools are left open. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#ownsPool) await this.#pool.end();
  }

  #table(key: TableKey): string {
    return `${quoteIdentifier(this.#schema)}.${quoteIdentifier(this.#tables[key])}`;
  }

  #ensureSchema(): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new Error('publication store is closed'));
    }
    if (!this.#schemaReady) {
      this.#schemaReady = this.#initializeSchema().catch((error: unknown) => {
        this.#schemaReady = undefined;
        throw error;
      });
    }
    return this.#schemaReady;
  }

  async #beginTransaction(client: PoolClient): Promise<void> {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query(
      `SELECT set_config('lock_timeout', $1, true),
              set_config('statement_timeout', $2, true)`,
      [`${this.#lockTimeoutMs}ms`, `${this.#statementTimeoutMs}ms`],
    );
  }

  async #initializeSchema(): Promise<void> {
    const client = await this.#pool.connect();
    let releaseError: Error | undefined;
    try {
      await this.#beginTransaction(client);
      // Schema-scoped lock (independent of tablePrefix): concurrent first-time
      // initializers for different table prefixes in the same schema serialize
      // instead of racing schema/table creation.
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))',
        [`zodiac:publication:${this.#schema}:schema`],
      );
      const existingSchema = await client.query(
        'SELECT 1 FROM pg_namespace WHERE nspname = $1',
        [this.#schema],
      );
      if (existingSchema.rowCount === 0) {
        if (!this.#createSchema) {
          throw new Error('publication store schema does not exist');
        }
        await client.query(
          `CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(this.#schema)}`,
        );
      }
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${this.#table('records')} (
          wiki_id text PRIMARY KEY,
          revision integer NOT NULL,
          payload json NOT NULL
        )`,
      );
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${this.#table('feeds')} (
          wiki_id text PRIMARY KEY,
          head_cursor text NULL,
          sequence bigint NOT NULL,
          events json NOT NULL,
          cursor_bindings json NOT NULL
        )`,
      );
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${this.#table('notifications')} (
          seq bigserial NOT NULL,
          wiki_id text NOT NULL,
          batch_id text NOT NULL,
          payload json NOT NULL,
          PRIMARY KEY (wiki_id, batch_id)
        )`,
      );
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${this.#table('discoveries')} (
          wiki_id text PRIMARY KEY,
          payload json NOT NULL
        )`,
      );
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${this.#table('restoreDirectives')} (
          restore_id text PRIMARY KEY,
          payload json NOT NULL
        )`,
      );
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${this.#table('restoreMarkers')} (
          restore_id text NOT NULL,
          wiki_id text NOT NULL,
          PRIMARY KEY (restore_id, wiki_id)
        )`,
      );
      await client.query('COMMIT');
    } catch (error) {
      releaseError =
        error instanceof Error
          ? error
          : new Error('publication store schema initialization failed');
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        releaseError =
          rollbackError instanceof Error ? rollbackError : releaseError;
      }
      throw releaseError;
    } finally {
      client.release(releaseError);
    }
  }

  async #callHook(
    point: PublicationStoreFaultPoint,
    context: Omit<PublicationStoreFaultContext, 'point'>,
  ): Promise<PublicationStoreFaultResult | undefined> {
    const hook = this.#hooks.get(point);
    if (!hook) return undefined;
    return await hook({ point, ...context });
  }

  async #transactionRaw<T>(
    fn: (client: PoolClient) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    let client: PoolClient | undefined;
    try {
      await this.#ensureSchema();
      client = await this.#pool.connect();
    } catch {
      return refuseOutcome('internal_error', { field: 'store' });
    }
    let releaseError: Error | undefined;
    try {
      await this.#beginTransaction(client);
      const result = await fn(client);
      if (!result.ok) {
        await client.query('ROLLBACK');
        return result;
      }
      await client.query('COMMIT');
      return result;
    } catch (error) {
      releaseError =
        error instanceof Error
          ? error
          : new Error('publication store transaction failed');
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        releaseError =
          rollbackError instanceof Error ? rollbackError : releaseError;
      }
      return refuseOutcome('internal_error', { field: 'store' });
    } finally {
      client.release(releaseError);
    }
  }

  async #withTransaction<T>(
    point: PublicationStoreFaultPoint,
    context: Omit<PublicationStoreFaultContext, 'point'>,
    fn: (client: PoolClient) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    let hookResult: PublicationStoreFaultResult | undefined;
    try {
      hookResult = await this.#callHook(point, context);
    } catch {
      return refuseOutcome('internal_error', { field: 'store' });
    }
    if (hookResult !== undefined && 'fail' in hookResult && hookResult.fail) {
      return refuseOutcome(sanitizeRefusal(hookResult.refusal, 'internal_error'), {
        field: hookResult.field ?? 'store',
      });
    }
    return this.#transactionRaw(fn);
  }

  async #lockWiki(client: PoolClient, wikiId: string): Promise<void> {
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))',
      [`${this.#lockNamespace}:wiki:${wikiId}`],
    );
  }

  async #lockRestore(client: PoolClient, restoreId: string): Promise<void> {
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))',
      [`${this.#lockNamespace}:restore:${restoreId}`],
    );
  }

  async #selectRecord(
    client: PoolClient,
    wikiId: string,
    forUpdate: boolean,
  ): Promise<PublicationRecord | null> {
    const result = await client.query(
      `SELECT payload FROM ${this.#table('records')} WHERE wiki_id = $1${
        forUpdate ? ' FOR UPDATE' : ''
      }`,
      [wikiId],
    );
    const row = result.rows[0] as { payload?: unknown } | undefined;
    if (!row || row.payload === undefined) return null;
    return parseJson<PublicationRecord>(row.payload);
  }

  async #writeRecord(
    client: PoolClient,
    wikiId: string,
    record: PublicationRecord,
  ): Promise<void> {
    await client.query(
      `INSERT INTO ${this.#table('records')} (wiki_id, revision, payload)
       VALUES ($1, $2, $3::json)
       ON CONFLICT (wiki_id) DO UPDATE
       SET revision = EXCLUDED.revision, payload = EXCLUDED.payload`,
      [wikiId, record.revision, JSON.stringify(record)],
    );
  }

  async #selectFeed(
    client: PoolClient,
    wikiId: string,
    forUpdate: boolean,
  ): Promise<StoredFeedState> {
    const result = await client.query(
      `SELECT head_cursor, sequence, events, cursor_bindings
       FROM ${this.#table('feeds')} WHERE wiki_id = $1${
         forUpdate ? ' FOR UPDATE' : ''
       }`,
      [wikiId],
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? feedFromRow(row) : defaultFeed();
  }

  async #writeFeed(
    client: PoolClient,
    wikiId: string,
    feed: StoredFeedState,
  ): Promise<void> {
    await client.query(
      `INSERT INTO ${this.#table('feeds')}
         (wiki_id, head_cursor, sequence, events, cursor_bindings)
       VALUES ($1, $2, $3, $4::json, $5::json)
       ON CONFLICT (wiki_id) DO UPDATE
       SET head_cursor = EXCLUDED.head_cursor,
           sequence = EXCLUDED.sequence,
           events = EXCLUDED.events,
           cursor_bindings = EXCLUDED.cursor_bindings`,
      [
        wikiId,
        feed.headCursor,
        feed.sequence,
        JSON.stringify(feed.events),
        JSON.stringify(feed.cursorBindings),
      ],
    );
  }

  async #addRestoreMarker(
    client: PoolClient,
    restoreId: string,
    wikiId: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO ${this.#table('restoreMarkers')} (restore_id, wiki_id)
       VALUES ($1, $2)
       ON CONFLICT (restore_id, wiki_id) DO NOTHING`,
      [restoreId, wikiId],
    );
  }

  async load(wikiId: string): Promise<PublicationRecord | null> {
    if (!isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store load unavailable');
    }
    const hook = this.#hooks.get('load');
    if (hook) {
      try {
        const res = await hook({ point: 'load', wikiId });
        if (res !== undefined && 'fail' in res && res.fail) {
          throw new Error('publication store load unavailable');
        }
      } catch {
        throw new Error('publication store load unavailable');
      }
    }
    try {
      await this.#ensureSchema();
      const result = await this.#pool.query(
        `SELECT payload FROM ${this.#table('records')} WHERE wiki_id = $1`,
        [wikiId],
      );
      const row = result.rows[0] as { payload?: unknown } | undefined;
      if (!row || row.payload === undefined) return null;
      return parseJson<PublicationRecord>(row.payload);
    } catch {
      throw new Error('publication store load unavailable');
    }
  }

  async saveRecord(input: {
    readonly wikiId: string;
    readonly expectedRevision: number;
    readonly record: PublicationRecord;
  }): Promise<Outcome<PublicationRecord>> {
    const recordWikiCheck: StoreKeyPathCheck = {
      path: ['record', 'wikiId'],
      field: 'wikiId',
    };
    const checks = [WIKI_ID_CHECK, recordWikiCheck];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'record');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    if (
      input.record === null ||
      typeof input.record !== 'object' ||
      Array.isArray(input.record)
    ) {
      return storeFieldRefusal('record');
    }
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#withTransaction(
      'saveRecord',
      { wikiId: input.wikiId },
      async (client) => {
        await this.#lockWiki(client, input.wikiId);
        const existing = await client.query(
          `SELECT revision FROM ${this.#table('records')}
           WHERE wiki_id = $1 FOR UPDATE`,
          [input.wikiId],
        );
        const row = existing.rows[0] as { revision?: number | string } | undefined;
        const currentRevision = row?.revision !== undefined ? Number(row.revision) : 1;
        if (currentRevision !== input.expectedRevision) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const saved = structuredClone(input.record);
        await this.#writeRecord(client, input.wikiId, saved);
        return okOutcome(structuredClone(saved));
      },
    );
  }

  async beginDeletion(input: BeginDeletionInput): Promise<Outcome<PublicationRecord>> {
    const precheck = checkStoreKeyPaths(input, [WIKI_ID_CHECK], false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, [WIKI_ID_CHECK], true);
    if (postcheck) return postcheck;
    return this.#withTransaction(
      'beginDeletion',
      { wikiId: input.wikiId },
      async (client) => {
        await this.#lockWiki(client, input.wikiId);
        const current = await this.#selectRecord(client, input.wikiId, true);
        if (current?.deletion) {
          return okOutcome(structuredClone(current));
        }
        const base =
          current ??
          defaultPublicationRecord({
            wikiId: input.wikiId,
            tenantId: input.tenantId,
            encryptionLevel: input.encryptionLevel,
            now: input.requestedAt,
          });
        if (base.revision !== input.expectedRevision) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const revision = base.revision + 1;
        const closure = {
          ...input.closure,
          state: 'closed' as const,
          tombstoned: true,
          reason: 'deletion' as const,
          publicationRevision: revision,
          closedAt: input.requestedAt,
          tombstoneId: input.tombstoneId,
        };
        const deletion = {
          sweepId: input.sweepId,
          wikiId: input.wikiId,
          tenantId: base.tenantId,
          state: 'requested' as const,
          requestedAt: input.requestedAt,
          retentionWindowDays: input.retentionWindowDays,
          earliestFinalizeAt: input.earliestFinalizeAt,
          gateClosed: true,
          sweepInitialized: true,
          steps: structuredClone(input.steps),
          catalogPublicRowsWithdrawn: false,
          privateRowsPurged: false,
          discoveryWithdrawn: input.discoveryWithdrawn,
          tombstonePropagation: 'pending' as const,
          completionBlockedBy: [...input.completionBlockedBy],
        };
        const next: PublicationRecord = {
          ...base,
          encryptionLevel: input.encryptionLevel,
          revision,
          pendingTransition: null,
          closure,
          publicProjection: { state: 'withdrawn' },
          factSheet: base.factSheet.factSheetRef
            ? { state: 'withdrawn', factSheetRef: base.factSheet.factSheetRef }
            : { state: 'withdrawn' },
          deletion,
          updatedAt: input.requestedAt,
        };
        await this.#writeRecord(client, input.wikiId, next);
        return okOutcome(structuredClone(next));
      },
    );
  }

  async saveSweepStep(
    input: SaveSweepStepInput,
  ): Promise<Outcome<DeletionSweepStatus>> {
    const precheck = checkStoreKeyPaths(input, [WIKI_ID_CHECK], false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, [WIKI_ID_CHECK], true);
    if (postcheck) return postcheck;
    return this.#withTransaction(
      'saveSweepStep',
      { wikiId: input.wikiId, step: input.step },
      async (client) => {
        await this.#lockWiki(client, input.wikiId);
        const current = await this.#selectRecord(client, input.wikiId, true);
        if (!current || !current.deletion) {
          return refuseOutcome('validation_error', { field: 'state' });
        }
        if (current.revision !== input.expectedRevision) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const deletion = current.deletion;
        const existingStep = deletion.steps.find((s) => s.step === input.step);
        if (!existingStep) {
          return refuseOutcome('validation_error', { field: 'state' });
        }
        if (existingStep.attempts !== input.expectedStepAttempts) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const nextStep = {
          step: input.step,
          status: input.status,
          attempts: input.attempts,
          ...(input.lastRefusal !== undefined ? { lastRefusal: input.lastRefusal } : {}),
          ...(input.blockedBy !== undefined ? { blockedBy: input.blockedBy } : {}),
          updatedAt: input.updatedAt,
        };
        const steps = deletion.steps.map((step) =>
          step.step === input.step ? nextStep : step,
        );
        const patch = input.patch ?? {};
        const statusPatch = input.statusPatch ?? {};
        const nextPropagation =
          statusPatch.tombstonePropagation ??
          patch.tombstonePropagation ??
          deletion.tombstonePropagation;
        let nextAuditRef =
          statusPatch.tombstoneAuditRef ??
          patch.tombstoneAuditRef ??
          deletion.tombstoneAuditRef;
        if (
          nextPropagation === 'propagated' &&
          statusPatch.tombstoneAuditRef === undefined &&
          patch.tombstoneAuditRef === undefined
        ) {
          nextAuditRef = undefined;
        }
        const revision = current.revision + 1;
        const closure = {
          ...current.closure,
          publicationRevision: revision,
        };
        const nextDeletion: DeletionSweepStatus = {
          ...deletion,
          state: statusPatch.state ?? deletion.state,
          ...(statusPatch.completedAt !== undefined
            ? { completedAt: statusPatch.completedAt }
            : deletion.completedAt !== undefined
              ? { completedAt: deletion.completedAt }
              : {}),
          steps,
          catalogPublicRowsWithdrawn:
            patch.catalogPublicRowsWithdrawn ?? deletion.catalogPublicRowsWithdrawn,
          privateRowsPurged: patch.privateRowsPurged ?? deletion.privateRowsPurged,
          discoveryWithdrawn:
            patch.discoveryWithdrawn ?? deletion.discoveryWithdrawn,
          tombstonePropagation: nextPropagation,
          ...(nextAuditRef !== undefined ? { tombstoneAuditRef: nextAuditRef } : {}),
          completionBlockedBy: statusPatch.completionBlockedBy
            ? [...statusPatch.completionBlockedBy]
            : deletion.completionBlockedBy,
          ...(patch.keyState !== undefined
            ? { keyState: patch.keyState }
            : deletion.keyState !== undefined
              ? { keyState: deletion.keyState }
              : {}),
        };
        const next: PublicationRecord = {
          ...current,
          revision,
          closure,
          deletion: nextDeletion,
          updatedAt: input.updatedAt,
        };
        await this.#writeRecord(client, input.wikiId, next);
        return okOutcome(structuredClone(nextDeletion));
      },
    );
  }

  async loadFeed(wikiId: string): Promise<StoredFeedState> {
    if (!isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store unavailable');
    }
    try {
      await this.#ensureSchema();
      const result = await this.#pool.query(
        `SELECT head_cursor, sequence, events, cursor_bindings
         FROM ${this.#table('feeds')} WHERE wiki_id = $1`,
        [wikiId],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      return row ? feedFromRow(row) : defaultFeed();
    } catch {
      throw new Error('publication store unavailable');
    }
  }

  async appendOutbox(
    input: AppendOutboxInput,
  ): Promise<Outcome<AppendOutboxResult>> {
    const checks: readonly StoreKeyPathCheck[] = [
      WIKI_ID_CHECK,
      { path: ['expectedHead'], field: 'expectedHead', allowNull: true },
      { path: ['since'], field: 'since', allowUndefined: true },
    ];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'batch');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    const batchCheck = validateBatchIdentity(input.batch);
    if (batchCheck) return batchCheck;
    return this.#withTransaction(
      'appendOutbox',
      { wikiId: input.wikiId },
      async (client) => {
        await this.#lockWiki(client, input.wikiId);
        const current = await this.#selectFeed(client, input.wikiId, true);
        if (current.headCursor !== input.expectedHead) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const eventMap = new Map<string, StoredOutboxEvent>();
        for (const event of current.events) {
          eventMap.set(event.cursor, structuredClone(event));
        }
        const bindings = bindingsMap(current.cursorBindings);
        let sequence = current.sequence;
        const newEvents: StoredOutboxEvent[] = [];
        for (const raw of input.batch.events) {
          const cursor = raw.cursor as unknown as FeedCursor;
          if (bindings.has(cursor)) continue;
          sequence += 1;
          const event = makeEvent({
            wikiId: input.wikiId,
            cursor,
            sequence,
            kind: raw.kind,
            ...(typeof raw.revision === 'string' ? { revision: raw.revision } : {}),
            now: input.now,
            releaseDelaySeconds: input.releaseDelaySeconds,
          });
          newEvents.push(event);
          eventMap.set(cursor, event);
          bindings.set(cursor, {
            wikiId: input.wikiId,
            cursor,
            sequence,
            retained: true,
          });
        }
        const nextHead = input.batch.nextCursor as unknown as FeedCursor;
        const headChanged = current.headCursor !== nextHead;
        if (newEvents.length === 0 && !headChanged) {
          const unchanged: AppendOutboxResult = {
            headCursor: nextHead,
            sequence: current.sequence,
            appendedEvents: [],
            prunedCursors: [],
            changed: false,
          };
          return okOutcome(unchanged);
        }
        bindings.set(nextHead, {
          wikiId: input.wikiId,
          cursor: nextHead,
          sequence,
          retained: true,
        });
        const bounded = applyFeedBounds({
          wikiId: input.wikiId,
          headCursor: nextHead,
          events: [...eventMap.values()].sort((a, b) => a.sequence - b.sequence),
          bindings,
          rowsMax: input.rowsMax,
          bytesMax: input.bytesMax,
        });
        const retainedCursors = new Set(bounded.events.map((e) => e.cursor));
        const previousHead =
          current.headCursor !== null && current.headCursor !== nextHead
            ? current.headCursor
            : undefined;
        const nextFeed: StoredFeedState = {
          headCursor: nextHead,
          sequence,
          events: bounded.events,
          cursorBindings: normalizeFeedBindings({
            bindings,
            retainedCursors,
            headCursor: nextHead,
            ...(previousHead !== undefined ? { previousHead } : {}),
            maxPrunedSequence: bounded.maxPrunedSequence,
            rowsMax: input.rowsMax,
            bytesMax: input.bytesMax,
          }),
        };
        if (input.since !== undefined) {
          const sinceBinding = nextFeed.cursorBindings.find(
            (binding) => binding.cursor === input.since,
          );
          if (!sinceBinding || !sinceBinding.retained) {
            return refuseOutcome('resync_required', { field: 'cursor' });
          }
        }
        await this.#writeFeed(client, input.wikiId, nextFeed);
        const appendedEvents: PublishedChangeEvent[] = newEvents
          .filter((event) => retainedCursors.has(event.cursor))
          .map((event) => toPublishedChangeEvent(event));
        const result: AppendOutboxResult = {
          headCursor: nextHead,
          sequence,
          appendedEvents,
          prunedCursors: bounded.prunedCursors,
          changed: true,
        };
        return okOutcome(result);
      },
    );
  }

  async replaceFeedBaseline(
    input: ReplaceFeedBaselineInput,
  ): Promise<Outcome<ReplaceFeedBaselineResult>> {
    const checks: readonly StoreKeyPathCheck[] = [
      WIKI_ID_CHECK,
      { path: ['expectedHead'], field: 'expectedHead', allowNull: true },
    ];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'batch');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    const batchCheck = validateBatchIdentity(input.batch);
    if (batchCheck) return batchCheck;
    return this.#withTransaction(
      'replaceFeedBaseline',
      { wikiId: input.wikiId },
      async (client) => {
        await this.#lockWiki(client, input.wikiId);
        const current = await this.#selectFeed(client, input.wikiId, true);
        if (current.headCursor !== input.expectedHead) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const bindings = new Map<string, CursorBinding>();
        const eventMap = new Map<string, StoredOutboxEvent>();
        let sequence = 0;
        for (const raw of input.batch.events) {
          const cursor = raw.cursor as unknown as FeedCursor;
          if (bindings.has(cursor)) continue;
          sequence += 1;
          const event = makeEvent({
            wikiId: input.wikiId,
            cursor,
            sequence,
            kind: raw.kind,
            ...(typeof raw.revision === 'string' ? { revision: raw.revision } : {}),
            now: input.now,
            releaseDelaySeconds: input.releaseDelaySeconds,
          });
          eventMap.set(cursor, event);
          bindings.set(cursor, {
            wikiId: input.wikiId,
            cursor,
            sequence,
            retained: true,
          });
        }
        const nextHead = input.batch.nextCursor as unknown as FeedCursor;
        bindings.set(nextHead, {
          wikiId: input.wikiId,
          cursor: nextHead,
          sequence,
          retained: true,
        });
        const bounded = applyFeedBounds({
          wikiId: input.wikiId,
          headCursor: nextHead,
          events: [...eventMap.values()].sort((a, b) => a.sequence - b.sequence),
          bindings,
          rowsMax: input.rowsMax,
          bytesMax: input.bytesMax,
        });
        for (const old of current.cursorBindings) {
          if (old.retained) continue;
          if (!bindings.has(old.cursor)) bindings.set(old.cursor, { ...old });
        }
        const retainedCursors = new Set(bounded.events.map((e) => e.cursor));
        const nextFeed: StoredFeedState = {
          headCursor: nextHead,
          sequence,
          events: bounded.events,
          cursorBindings: normalizeFeedBindings({
            bindings,
            retainedCursors,
            headCursor: nextHead,
            rowsMax: input.rowsMax,
            bytesMax: input.bytesMax,
          }),
        };
        await this.#writeFeed(client, input.wikiId, nextFeed);
        const baseline: FeedBaseline = {
          wikiId: input.wikiId,
          headCursor: nextHead,
          sequence,
        };
        return okOutcome({ baseline, events: bounded.events });
      },
    );
  }

  async listEventsAfter(input: {
    readonly wikiId: string;
    readonly since?: FeedCursor;
    readonly limit: number;
  }): Promise<
    Outcome<{ readonly events: readonly PublishedChangeEvent[]; readonly hasMore: boolean }>
  > {
    const checks: readonly StoreKeyPathCheck[] = [
      WIKI_ID_CHECK,
      { path: ['since'], field: 'since', allowUndefined: true },
    ];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    try {
      await this.#ensureSchema();
      const result = await this.#pool.query(
        `SELECT head_cursor, sequence, events, cursor_bindings
         FROM ${this.#table('feeds')} WHERE wiki_id = $1`,
        [input.wikiId],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      const feed = row ? feedFromRow(row) : defaultFeed();
      let sinceSequence = 0;
      if (input.since !== undefined) {
        const binding = feed.cursorBindings.find((b) => b.cursor === input.since);
        if (!binding) return refuseOutcome('cursor_invalid', { field: 'cursor' });
        if (!binding.retained) return refuseOutcome('resync_required', { field: 'cursor' });
        sinceSequence = binding.sequence;
      }
      const filtered = feed.events.filter((event) => event.sequence > sinceSequence);
      const page = filtered.slice(0, input.limit).map((event) => toPublishedChangeEvent(event));
      return okOutcome({
        events: page,
        hasMore: filtered.length > input.limit,
      });
    } catch {
      return refuseOutcome('internal_error', { field: 'store' });
    }
  }

  async loadNotificationBatches(wikiId: string): Promise<readonly NotificationBatch[]> {
    if (!isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store unavailable');
    }
    try {
      await this.#ensureSchema();
      const result = await this.#pool.query(
        `SELECT payload FROM ${this.#table('notifications')}
         WHERE wiki_id = $1 ORDER BY seq ASC`,
        [wikiId],
      );
      return result.rows.map((row: { payload: unknown }) =>
        parseJson<NotificationBatch>(row.payload),
      );
    } catch {
      throw new Error('publication store unavailable');
    }
  }

  async saveNotificationBatch(
    batch: NotificationBatch,
    bounds?: NotificationBatchBounds,
  ): Promise<Outcome<NotificationBatch>> {
    const checks = [WIKI_ID_CHECK, BATCH_ID_CHECK];
    const precheck = checkStoreKeyPaths(batch, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<NotificationBatch>(batch, 'batch');
    if (!checked.ok) return jsonSafeRefusal(checked);
    batch = checked.value;
    const postcheck = checkStoreKeyPaths(batch, checks, true);
    if (postcheck) return postcheck;
    const eventsCheck = validateNotificationEvents(batch.events);
    if (eventsCheck) return eventsCheck;
    const boundsOutcome = resolveNotificationBatchBounds(bounds);
    if (!boundsOutcome.ok) return boundsOutcome;
    const resolvedBounds = boundsOutcome.value;
    return this.#withTransaction(
      'saveNotificationBatch',
      { wikiId: batch.wikiId },
      async (client) => {
        await this.#lockWiki(client, batch.wikiId);
        const existingResult = await client.query(
          `SELECT payload FROM ${this.#table('notifications')}
           WHERE wiki_id = $1 ORDER BY seq ASC FOR UPDATE`,
          [batch.wikiId],
        );
        const existing = existingResult.rows.map(
          (row: { payload: unknown }) => parseJson<NotificationBatch>(row.payload),
        );
        const plan = planNotificationBatchSave(existing, batch, resolvedBounds);
        if (plan.kind === 'duplicate') {
          return okOutcome(structuredClone(plan.duplicate));
        }
        if (plan.kind === 'refused') {
          return refuseOutcome('payload_too_large', { field: 'notificationBatch' });
        }
        if (plan.prunedBatchIds.length > 0) {
          await client.query(
            `DELETE FROM ${this.#table('notifications')}
             WHERE wiki_id = $1 AND batch_id = ANY($2::text[])`,
            [batch.wikiId, [...plan.prunedBatchIds]],
          );
        }
        const saved = structuredClone(batch);
        await client.query(
          `INSERT INTO ${this.#table('notifications')}
             (wiki_id, batch_id, payload)
           VALUES ($1, $2, $3::json)`,
          [batch.wikiId, batch.batchId, JSON.stringify(saved)],
        );
        return okOutcome(structuredClone(saved));
      },
    );
  }

  async markNotificationDelivered(input: {
    readonly wikiId: string;
    readonly batchId: string;
    readonly deliveredAt: string;
  }): Promise<Outcome<NotificationBatch>> {
    const checks = [WIKI_ID_CHECK, BATCH_ID_CHECK];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#withTransaction(
      'markNotificationDelivered',
      { wikiId: input.wikiId },
      async (client) => {
        await this.#lockWiki(client, input.wikiId);
        const existing = await client.query(
          `SELECT payload FROM ${this.#table('notifications')}
           WHERE wiki_id = $1 AND batch_id = $2 FOR UPDATE`,
          [input.wikiId, input.batchId],
        );
        const row = existing.rows[0] as { payload?: unknown } | undefined;
        if (!row || row.payload === undefined) {
          return refuseOutcome('validation_error', { field: 'batchId' });
        }
        const current = parseJson<NotificationBatch>(row.payload);
        if (current.deliveredAt !== undefined) {
          return okOutcome(structuredClone(current));
        }
        const updated: NotificationBatch = { ...current, deliveredAt: input.deliveredAt };
        await client.query(
          `UPDATE ${this.#table('notifications')}
           SET payload = $3::json
           WHERE wiki_id = $1 AND batch_id = $2`,
          [input.wikiId, input.batchId, JSON.stringify(updated)],
        );
        return okOutcome(structuredClone(updated));
      },
    );
  }

  async markNotificationDeliveries(input: {
    readonly wikiId: string;
    readonly batchIds: readonly string[];
    readonly deliveredAt: string;
  }): Promise<Outcome<readonly NotificationBatch[]>> {
    const precheckWiki = checkStoreKeyPaths(input, [WIKI_ID_CHECK], false);
    if (precheckWiki) return precheckWiki;
    const precheckIds = precheckBatchIds(input);
    if (precheckIds) return precheckIds;
    const checked = validateJsonSafeObject<typeof input>(input, 'batch');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheckWiki = checkStoreKeyPaths(input, [WIKI_ID_CHECK], true);
    if (postcheckWiki) return postcheckWiki;
    if (
      !Array.isArray(input.batchIds) ||
      !input.batchIds.every((batchId) => isJsonSafeStoreKey(batchId))
    ) {
      return storeFieldRefusal('batchIds');
    }
    if (input.batchIds.length === 0) return okOutcome([]);
    return this.#transactionRaw(async (client) => {
      await this.#lockWiki(client, input.wikiId);
      const existing = await client.query(
        `SELECT batch_id, payload FROM ${this.#table('notifications')}
         WHERE wiki_id = $1 AND batch_id = ANY($2::text[]) FOR UPDATE`,
        [input.wikiId, [...input.batchIds]],
      );
      const batches = new Map<string, NotificationBatch>();
      for (const row of existing.rows as Array<{ batch_id: string; payload: unknown }>) {
        batches.set(row.batch_id, parseJson<NotificationBatch>(row.payload));
      }
      const results: NotificationBatch[] = [];
      const dirty = new Map<string, NotificationBatch>();
      for (const batchId of input.batchIds) {
        const fail = await this.#callHook('markNotificationDelivered', {
          wikiId: input.wikiId,
          batchId,
        });
        if (fail !== undefined && 'fail' in fail && fail.fail) {
          return refuseOutcome(sanitizeRefusal(fail.refusal, 'internal_error'), {
            field: fail.field ?? 'store',
          });
        }
        const current = batches.get(batchId);
        if (!current) {
          return refuseOutcome('validation_error', { field: 'batchId' });
        }
        if (current.deliveredAt !== undefined) {
          results.push(structuredClone(current));
          continue;
        }
        const updated: NotificationBatch = {
          ...current,
          deliveredAt: input.deliveredAt,
        };
        batches.set(batchId, updated);
        dirty.set(batchId, updated);
        results.push(structuredClone(updated));
      }
      for (const [batchId, updated] of dirty) {
        await client.query(
          `UPDATE ${this.#table('notifications')}
           SET payload = $3::json
           WHERE wiki_id = $1 AND batch_id = $2`,
          [input.wikiId, batchId, JSON.stringify(updated)],
        );
      }
      return okOutcome(results);
    });
  }

  async loadDiscovery(wikiId: string): Promise<DiscoveryAdvertisementRecord | null> {
    if (!isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store unavailable');
    }
    try {
      await this.#ensureSchema();
      const result = await this.#pool.query(
        `SELECT payload FROM ${this.#table('discoveries')} WHERE wiki_id = $1`,
        [wikiId],
      );
      const row = result.rows[0] as { payload?: unknown } | undefined;
      if (!row || row.payload === undefined) return null;
      return parseJson<DiscoveryAdvertisementRecord>(row.payload);
    } catch {
      throw new Error('publication store unavailable');
    }
  }

  async saveDiscovery(input: {
    readonly record: DiscoveryAdvertisementRecord;
    readonly expectedPublicationRevision: number;
    readonly requireNoDeletion: boolean;
  }): Promise<Outcome<DiscoveryAdvertisementRecord>> {
    const recordWikiCheck: StoreKeyPathCheck = {
      path: ['record', 'wikiId'],
      field: 'wikiId',
    };
    const checks = [recordWikiCheck];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'record');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    if (
      input.record === null ||
      typeof input.record !== 'object' ||
      Array.isArray(input.record)
    ) {
      return storeFieldRefusal('record');
    }
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#withTransaction(
      'saveDiscovery',
      { wikiId: input.record.wikiId },
      async (client) => {
        await this.#lockWiki(client, input.record.wikiId);
        const publication = await this.#selectRecord(
          client,
          input.record.wikiId,
          true,
        );
        if (!publication) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        if (publication.revision !== input.expectedPublicationRevision) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        if (
          input.requireNoDeletion &&
          (publication.deletion !== null ||
            publication.state !== 'published' ||
            publication.closure.state !== 'open' ||
            publication.closure.tombstoned)
        ) {
          return refuseOutcome('validation_error', { field: 'attempt' });
        }
        const saved = structuredClone(input.record);
        await client.query(
          `INSERT INTO ${this.#table('discoveries')} (wiki_id, payload)
           VALUES ($1, $2::json)
           ON CONFLICT (wiki_id) DO UPDATE
           SET payload = EXCLUDED.payload`,
          [input.record.wikiId, JSON.stringify(saved)],
        );
        return okOutcome(structuredClone(saved));
      },
    );
  }

  async loadRestoreDirective(
    restoreId: string,
  ): Promise<RestoreGateClosureDirective | null> {
    if (!isJsonSafeStoreKey(restoreId)) {
      throw new Error('publication store unavailable');
    }
    try {
      await this.#ensureSchema();
      const result = await this.#pool.query(
        `SELECT payload FROM ${this.#table('restoreDirectives')}
         WHERE restore_id = $1`,
        [restoreId],
      );
      const row = result.rows[0] as { payload?: unknown } | undefined;
      if (!row || row.payload === undefined) return null;
      return parseJson<RestoreGateClosureDirective>(row.payload);
    } catch {
      throw new Error('publication store unavailable');
    }
  }

  async saveRestoreClosureDirective(
    directive: RestoreGateClosureDirective,
  ): Promise<Outcome<RestoreGateClosureDirective>> {
    const checks = [RESTORE_ID_CHECK];
    const precheck = checkStoreKeyPaths(directive, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<RestoreGateClosureDirective>(
      directive,
      'directive',
    );
    if (!checked.ok) return jsonSafeRefusal(checked);
    directive = checked.value;
    const postcheck = checkStoreKeyPaths(directive, checks, true);
    if (postcheck) return postcheck;
    return this.#withTransaction(
      'saveRestoreClosureDirective',
      { restoreId: directive.restoreId },
      async (client) => {
        await this.#lockRestore(client, directive.restoreId);
        const saved = structuredClone(directive);
        await client.query(
          `INSERT INTO ${this.#table('restoreDirectives')} (restore_id, payload)
           VALUES ($1, $2::json)
           ON CONFLICT (restore_id) DO UPDATE
           SET payload = EXCLUDED.payload`,
          [directive.restoreId, JSON.stringify(saved)],
        );
        return okOutcome(structuredClone(saved));
      },
    );
  }

  async closeWikiForRestore(
    input: CloseWikiForRestoreInput,
  ): Promise<Outcome<PublicationRecord>> {
    const checks = [WIKI_ID_CHECK, RESTORE_ID_CHECK];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#withTransaction(
      'closeWikiForRestore',
      { wikiId: input.wikiId, restoreId: input.restoreId },
      async (client) => {
        await this.#lockWiki(client, input.wikiId);
        const existing = await this.#selectRecord(client, input.wikiId, true);
        const markerResult = await client.query(
          `SELECT 1 FROM ${this.#table('restoreMarkers')}
           WHERE restore_id = $1 AND wiki_id = $2`,
          [input.restoreId, input.wikiId],
        );
        const markerExists = markerResult.rows.length > 0;
        const currentlyClosed = !existing
          ? false
          : existing.deletion !== null ||
            existing.closure.tombstoned ||
            (existing.closure.state === 'closed' &&
              existing.closure.reason === 'restore_quarantine');
        if (markerExists) {
          if (existing && currentlyClosed) return okOutcome(structuredClone(existing));
          if (!existing) {
            const created = defaultPublicationRecord({
              wikiId: input.wikiId,
              tenantId: 'unassigned',
              encryptionLevel: 'public',
              now: input.closedAt,
            });
            await this.#writeRecord(client, input.wikiId, created);
            return okOutcome(structuredClone(created));
          }
          // Stale marker after a release/reopen: fall through and re-close.
        }
        if (existing && (existing.deletion !== null || existing.closure.tombstoned)) {
          await this.#addRestoreMarker(client, input.restoreId, input.wikiId);
          return okOutcome(structuredClone(existing));
        }
        if (
          existing &&
          existing.closure.state === 'closed' &&
          existing.closure.reason === 'restore_quarantine'
        ) {
          await this.#addRestoreMarker(client, input.restoreId, input.wikiId);
          return okOutcome(structuredClone(existing));
        }
        if (existing) {
          const revision = existing.revision + 1;
          const next: PublicationRecord = {
            ...existing,
            revision,
            closure: {
              state: 'closed',
              tombstoned: false,
              reason: 'restore_quarantine',
              publicationRevision: revision,
              closedAt: input.closedAt,
            },
            updatedAt: input.closedAt,
          };
          await this.#writeRecord(client, input.wikiId, next);
          await this.#addRestoreMarker(client, input.restoreId, input.wikiId);
          return okOutcome(structuredClone(next));
        }
        const base = defaultPublicationRecord({
          wikiId: input.wikiId,
          tenantId: 'unassigned',
          encryptionLevel: 'public',
          now: input.closedAt,
        });
        const revision = base.revision + 1;
        const next: PublicationRecord = {
          ...base,
          revision,
          closure: {
            state: 'closed',
            tombstoned: false,
            reason: 'restore_quarantine',
            publicationRevision: revision,
            closedAt: input.closedAt,
          },
          updatedAt: input.closedAt,
        };
        await this.#writeRecord(client, input.wikiId, next);
        await this.#addRestoreMarker(client, input.restoreId, input.wikiId);
        return okOutcome(structuredClone(next));
      },
    );
  }

  async isRestoreClosed(restoreId: string, wikiId: string): Promise<boolean> {
    if (!isJsonSafeStoreKey(restoreId) || !isJsonSafeStoreKey(wikiId)) {
      throw new Error('publication store unavailable');
    }
    try {
      await this.#ensureSchema();
      const result = await this.#pool.query(
        `SELECT 1 FROM ${this.#table('restoreMarkers')}
         WHERE restore_id = $1 AND wiki_id = $2`,
        [restoreId, wikiId],
      );
      return result.rows.length > 0;
    } catch {
      throw new Error('publication store unavailable');
    }
  }

  async releaseWikiRestoreClosure(input: {
    readonly wikiId: string;
    readonly restoreId: string;
    readonly updatedAt: string;
  }): Promise<Outcome<PublicationRecord>> {
    const checks = [WIKI_ID_CHECK, RESTORE_ID_CHECK];
    const precheck = checkStoreKeyPaths(input, checks, false);
    if (precheck) return precheck;
    const checked = validateJsonSafeObject<typeof input>(input, 'input');
    if (!checked.ok) return jsonSafeRefusal(checked);
    input = checked.value as typeof input;
    const postcheck = checkStoreKeyPaths(input, checks, true);
    if (postcheck) return postcheck;
    return this.#withTransaction(
      'releaseWikiRestoreClosure',
      { wikiId: input.wikiId, restoreId: input.restoreId },
      async (client) => {
        await this.#lockWiki(client, input.wikiId);
        const existing = await this.#selectRecord(client, input.wikiId, true);
        if (!existing) {
          return refuseOutcome('wiki_not_found', {
            field: 'wikiId',
            subject: input.wikiId,
          });
        }
        const markerResult = await client.query(
          `SELECT 1 FROM ${this.#table('restoreMarkers')}
           WHERE restore_id = $1 AND wiki_id = $2`,
          [input.restoreId, input.wikiId],
        );
        if (markerResult.rows.length === 0) {
          return refuseOutcome('validation_error', {
            field: 'restoreId',
            subject: input.wikiId,
          });
        }
        const releasable =
          existing.state === 'published' &&
          existing.deletion === null &&
          !existing.closure.tombstoned &&
          existing.closure.state === 'closed' &&
          existing.closure.reason === 'restore_quarantine';
        if (!releasable) {
          // no-op release (e.g. private or tombstoned): no record/marker mutation
          return okOutcome(structuredClone(existing));
        }
        await client.query(
          `DELETE FROM ${this.#table('restoreMarkers')}
           WHERE restore_id = $1 AND wiki_id = $2`,
          [input.restoreId, input.wikiId],
        );
        const remainingMarkers = await client.query(
          `SELECT 1 FROM ${this.#table('restoreMarkers')}
           WHERE wiki_id = $1 LIMIT 1`,
          [input.wikiId],
        );
        if (remainingMarkers.rows.length > 0) {
          // Another overlapping restore still holds this wiki closed.
          return okOutcome(structuredClone(existing));
        }
        const revision = existing.revision + 1;
        const next: PublicationRecord = {
          ...existing,
          revision,
          closure: {
            state: 'open',
            tombstoned: false,
            publicationRevision: revision,
          },
          updatedAt: input.updatedAt,
        };
        await this.#writeRecord(client, input.wikiId, next);
        return okOutcome(structuredClone(next));
      },
    );
  }

  setFaultHook(point: PublicationStoreFaultPoint, hook: PublicationStoreFaultHook): void {
    this.#hooks.set(point, hook);
  }

  clearFaultHooks(point?: PublicationStoreFaultPoint): void {
    if (point === undefined) this.#hooks.clear();
    else this.#hooks.delete(point);
  }
}

export function createPostgresPublicationStore(
  options: PostgresPublicationStoreOptions,
): PostgresPublicationStore {
  return new PostgresPublicationStore(options);
}
