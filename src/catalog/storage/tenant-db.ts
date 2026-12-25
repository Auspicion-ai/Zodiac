import type {
  ResolvedAuthority,
  Watermark,
  FeedCursor,
  CatalogItemKind,
  CatalogQuarantineState,
  RestoreQuarantineDirective,
  CatalogItemView,
} from '../ports/catalog-port.ts';
import { StoragePermissionError, StorageUnavailableError } from '../errors/refusal-mapping.ts';
import { matchAndPaginate } from '../query/matching.ts';
import { describePrivateTierPosture } from '../schema/private-tier.ts';
import { describePublicTierPosture } from '../schema/public-tier.ts';
import { describeDirectoryPosture } from '../schema/directory.ts';

export interface TenantDbLocator {
  readonly tenantId: string;
  readonly databaseId: string;
}

export type DirectoryLookup =
  | { readonly status: 'active'; readonly locator: TenantDbLocator }
  | {
      readonly status: 'missing' | 'drifted' | 'stale' | 'tombstoned' | 'forgotten';
    };

export interface StoredClosure {
  readonly closed: boolean;
  readonly reason?: 'deleting' | 'tombstoned' | 'quarantined';
  readonly reference?: string;
  readonly updatedAt: string;
}

export interface StoredDeletion {
  readonly tombstoneActive: boolean;
  readonly deletionRequestedAt?: string;
  readonly earliestFinalizeAt?: string;
  readonly withdrawnAt?: string;
  readonly privateRowsPurgedAt?: string;
}

export interface StoredProjection {
  readonly projected: boolean;
  readonly watermark?: Watermark;
  readonly projectedAt?: string;
}

export interface StoredQuarantine {
  readonly state: 'active' | 'quarantined';
  readonly directiveId?: string;
  readonly restoreId?: string;
  readonly since?: string;
  readonly sourceWatermark?: Watermark;
  readonly restoreRef?: string;
  readonly releasedAt?: string;
}

export interface StagedGeneration {
  readonly wikiId: string;
  readonly stageId: string;
  readonly generation: number;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly source: 'snapshot' | 'rebuild' | 'change_sync';
  readonly createdAt: string;
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
}

export interface StagedItemInput {
  readonly kind: CatalogItemKind;
  readonly itemId: string;
  readonly revision: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly embedding?: readonly number[];
  readonly watermark: Watermark;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StagedItems {
  readonly generation: number;
  readonly items: readonly StagedItemInput[];
  readonly mode: 'replace' | 'upsert';
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
}

export interface StoredPrivateItem {
  readonly tenantId: string;
  readonly wikiId: string;
  readonly generation: number;
  readonly kind: CatalogItemKind;
  readonly itemId: string;
  readonly revision: string;
  readonly watermark: Watermark;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly embedding?: readonly number[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PublicRow {
  readonly wikiId: string;
  readonly generation: number;
  readonly watermark: Watermark;
  readonly kind: CatalogItemKind;
  readonly itemId: string;
  readonly revision: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly embedding?: readonly number[];
  readonly projectedAt: string;
}

export interface CatalogMatchPlan {
  readonly text?: string;
  readonly embedding?: readonly number[];
  readonly kinds?: readonly CatalogItemKind[];
  readonly itemId?: string;
  readonly offset: number;
  readonly limit: number;
  readonly includeEmbeddings: boolean;
}

export type PrivateQueryPlan = CatalogMatchPlan;
export type PublicQueryPlan = CatalogMatchPlan;

export interface PrivateQueryRows {
  readonly items: readonly StoredPrivateItem[];
  readonly total: number;
  readonly watermark: Watermark | null;
}

export interface PublicQueryRows {
  readonly items: readonly PublicRow[];
  readonly total: number;
  readonly watermark: Watermark | null;
}

export interface StoredCatalogState {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly watermark: Watermark | null;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly generation: number;
  readonly activeGeneration: number;
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
  readonly feedCursor: FeedCursor | null;
  readonly quarantine: StoredQuarantine;
  readonly closure: StoredClosure;
  readonly publicClosure: StoredClosure | null;
  readonly deletion: StoredDeletion;
  readonly projection: StoredProjection;
}

export interface TenantQuery {
  loadState(wikiId: string): Promise<StoredCatalogState>;
  stageGeneration(input: StagedGeneration): Promise<void>;
  swapGeneration(wikiId: string, generation: number): Promise<void>;
  upsertItems(input: StagedItems): Promise<void>;
  selectPrivateItems(input: PrivateQueryPlan): Promise<PrivateQueryRows>;
  selectPublicItems(wikiId: string, plan: PublicQueryPlan): Promise<PublicQueryRows>;
  replacePublicRows(wikiId: string, rows: readonly PublicRow[]): Promise<void>;
  deletePublicRows(wikiId: string): Promise<void>;
  purgePrivateRows(wikiId: string): Promise<void>;
  setQuarantine(wikiId: string, state: StoredQuarantine): Promise<void>;
  setClosure(wikiId: string, state: StoredClosure): Promise<void>;
  checkClosure(wikiId: string): Promise<StoredClosure | null>;
  setPublicClosure(wikiId: string, state: StoredClosure | null): Promise<void>;
  checkPublicClosure(wikiId: string): Promise<StoredClosure | null>;
  loadPublicProjection(wikiId: string): Promise<StoredProjection | null>;
  setDeletion(wikiId: string, state: StoredDeletion): Promise<void>;
  setProjection(wikiId: string, state: StoredProjection): Promise<void>;
  recordFeedCursor(wikiId: string, cursor: FeedCursor | null): Promise<void>;
  loadDirectory(wikiId: string): Promise<TenantDbLocator | null>;
}

export interface TenantTransaction {
  readonly tenantId: string;
  readonly wikiId: string;
  query<T>(operation: (tx: TenantQuery) => Promise<T>): Promise<T>;
}

export interface TenantStore {
  withTenant<T>(
    authority: ResolvedAuthority,
    operation: (tx: TenantTransaction) => Promise<T>,
  ): Promise<T>;
  withPublicReader<T>(
    locator: TenantDbLocator,
    wikiId: string,
    operation: (tx: TenantTransaction) => Promise<T>,
  ): Promise<T>;
}

export interface RestoreDirectiveStore {
  persist(directive: RestoreQuarantineDirective): Promise<void>;
  isQuarantined(wikiId: string): Promise<boolean>;
  getQuarantine(wikiId: string): Promise<StoredQuarantine | null>;
  releaseWiki(wikiId: string, releasedAt: string): Promise<void>;
}

export type StorageHookPoint =
  | 'tenant.stageGeneration'
  | 'tenant.upsertItems'
  | 'tenant.swapGeneration'
  | 'tenant.replacePublicRows'
  | 'tenant.deletePublicRows'
  | 'tenant.purgePrivateRows'
  | 'tenant.setQuarantine'
  | 'tenant.setClosure'
  | 'tenant.setPublicClosure'
  | 'tenant.setDeletion'
  | 'tenant.setProjection'
  | 'tenant.recordFeedCursor';

export interface StorageHookEvent {
  readonly point: StorageHookPoint;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly generation?: number;
}

export type StorageHook = (event: StorageHookEvent) => void;

export interface TenantContextView {
  readonly tenantId: string;
  readonly wikiId: string;
  readonly role: 'tenant_private' | 'public_reader' | 'system';
}

export interface CatalogStorageAdapter extends TenantStore {
  withSystemWiki<T>(
    locator: TenantDbLocator,
    wikiId: string,
    operation: (tx: TenantTransaction) => Promise<T>,
  ): Promise<T>;
  describePosture(): {
    readonly privateTier: ReturnType<typeof describePrivateTierPosture>;
    readonly publicTier: ReturnType<typeof describePublicTierPosture>;
    readonly directory: ReturnType<typeof describeDirectoryPosture>;
  };
  currentContext(): TenantContextView | null;
  setHook(point: StorageHookPoint, hook: StorageHook | null): void;
  clearHooks(): void;
  registerTenantWiki(input: {
    readonly tenantId: string;
    readonly wikiId: string;
    readonly databaseId: string;
  }): void;
  fixtureView(wikiId: string): WikiFixtureView | null;
}

export interface WikiFixtureView {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly watermark: Watermark | null;
  readonly generation: number;
  readonly activeGeneration: number;
  readonly generations: readonly {
    readonly generation: number;
    readonly watermark: Watermark;
    readonly state: 'staging' | 'active' | 'retired';
    readonly source: string;
    readonly itemCount: number;
  }[];
  readonly privateRows: readonly StoredPrivateItem[];
  readonly publicRows: readonly PublicRow[];
  readonly quarantine: StoredQuarantine;
  readonly closure: StoredClosure;
  readonly publicClosure: StoredClosure | null;
  readonly deletion: StoredDeletion;
  readonly projection: StoredProjection;
  readonly feedCursor: FeedCursor | null;
}

interface GenerationData {
  readonly generation: number;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly state: 'staging' | 'active' | 'retired';
  readonly source: 'snapshot' | 'rebuild' | 'change_sync';
  readonly createdAt: string;
  readonly activatedAt?: string;
  readonly stageId?: string;
  readonly items: readonly StoredPrivateItem[];
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
}

interface WikiData {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly watermark: Watermark | null;
  readonly generation: number;
  readonly activeGeneration: number;
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
  readonly feedCursor: FeedCursor | null;
  readonly quarantine: StoredQuarantine;
  readonly closure: StoredClosure;
  readonly publicClosure: StoredClosure | null;
  readonly deletion: StoredDeletion;
  readonly projection: StoredProjection;
  readonly generations: ReadonlyMap<number, GenerationData>;
  readonly publicRows: readonly PublicRow[];
}

interface TenantDbData {
  readonly tenantId: string;
  readonly databaseId: string;
  readonly wikis: ReadonlyMap<string, WikiData>;
}

interface WorkingState {
  readonly tenants: Map<string, TenantDbData>;
  readonly baseVersion: number;
  mutated: boolean;
}

interface TxContext {
  readonly tenantId: string;
  readonly wikiId: string;
  readonly role: 'tenant_private' | 'public_reader' | 'system';
}

function defaultClosure(): StoredClosure {
  return { closed: false, updatedAt: '' };
}

function defaultWikiData(wikiId: string, tenantId: string): WikiData {
  return {
    wikiId,
    tenantId,
    watermark: null,
    generation: 0,
    activeGeneration: 0,
    indexedDocuments: 0,
    indexedFacts: 0,
    ignoredUnknown: 0,
    feedCursor: null,
    quarantine: { state: 'active' },
    closure: defaultClosure(),
    publicClosure: null,
    deletion: { tombstoneActive: false },
    projection: { projected: false },
    generations: new Map<number, GenerationData>(),
    publicRows: [],
  };
}

function cloneWorking(tenants: ReadonlyMap<string, TenantDbData>, baseVersion: number): WorkingState {
  const out = new Map<string, TenantDbData>();
  for (const [tenantId, db] of tenants) {
    out.set(tenantId, {
      tenantId: db.tenantId,
      databaseId: db.databaseId,
      wikis: new Map(db.wikis),
    });
  }
  return { tenants: out, baseVersion, mutated: false };
}

function stateFromWiki(wiki: WikiData): StoredCatalogState {
  return {
    wikiId: wiki.wikiId,
    tenantId: wiki.tenantId,
    watermark: wiki.watermark,
    format: 'provident-graph/1',
    formatVersion: 1,
    generation: wiki.generation,
    activeGeneration: wiki.activeGeneration,
    indexedDocuments: wiki.indexedDocuments,
    indexedFacts: wiki.indexedFacts,
    ignoredUnknown: wiki.ignoredUnknown,
    feedCursor: wiki.feedCursor,
    quarantine: wiki.quarantine,
    closure: wiki.closure,
    publicClosure: wiki.publicClosure,
    deletion: wiki.deletion,
    projection: wiki.projection,
  };
}

function stripPrivateEmbedding(item: StoredPrivateItem): StoredPrivateItem {
  if (item.embedding === undefined) return item;
  const { embedding: _embedding, ...rest } = item;
  return rest;
}

function stripPublicEmbedding(row: PublicRow): PublicRow {
  if (row.embedding === undefined) return row;
  const { embedding: _embedding, ...rest } = row;
  return rest;
}

class InMemoryTenantQuery implements TenantQuery {
  readonly #adapter: InMemoryCatalogStorageAdapter;
  readonly #working: WorkingState;
  readonly #context: TxContext;
  readonly #state: { closed: boolean };

  constructor(
    adapter: InMemoryCatalogStorageAdapter,
    working: WorkingState,
    context: TxContext,
    state: { closed: boolean },
  ) {
    this.#adapter = adapter;
    this.#working = working;
    this.#context = context;
    this.#state = state;
  }

  #assertOpen(): void {
    if (this.#state.closed) throw new StoragePermissionError('transaction-closed');
  }

  #requireRole(allowed: readonly TxContext['role'][]): void {
    this.#assertOpen();
    if (!allowed.includes(this.#context.role)) {
      throw new StoragePermissionError(`role-${this.#context.role}-denied`);
    }
  }

  #requireWiki(wikiId: string): void {
    if (typeof wikiId !== 'string' || wikiId.length === 0) {
      throw new StoragePermissionError('wiki-context-missing');
    }
    if (wikiId !== this.#context.wikiId) {
      throw new StoragePermissionError('wiki-context-mismatch');
    }
  }

  #tenantDb(tenantId: string, create: boolean): TenantDbData | null {
    const existing = this.#working.tenants.get(tenantId);
    if (existing) return existing;
    if (!create) return null;
    const created: TenantDbData = {
      tenantId,
      databaseId: `db-${tenantId}`,
      wikis: new Map<string, WikiData>(),
    };
    this.#working.tenants.set(tenantId, created);
    return created;
  }

  #getWiki(wikiId: string): WikiData | null {
    const db = this.#tenantDb(this.#context.tenantId, false);
    if (!db) return null;
    const wiki = db.wikis.get(wikiId);
    if (!wiki) return null;
    if (wiki.tenantId !== this.#context.tenantId || wiki.wikiId !== this.#context.wikiId) {
      return null;
    }
    return wiki;
  }

  #setWiki(wiki: WikiData): void {
    this.#requireRole(['tenant_private', 'system']);
    let db = this.#tenantDb(this.#context.tenantId, true);
    if (!db) {
      db = {
        tenantId: this.#context.tenantId,
        databaseId: `db-${this.#context.tenantId}`,
        wikis: new Map<string, WikiData>(),
      };
      this.#working.tenants.set(this.#context.tenantId, db);
    }
    const wikis = new Map(db.wikis);
    wikis.set(wiki.wikiId, wiki);
    this.#working.tenants.set(this.#context.tenantId, {
      tenantId: db.tenantId,
      databaseId: db.databaseId,
      wikis,
    });
    this.#working.mutated = true;
  }

  #ensureWiki(wikiId: string): WikiData {
    this.#requireWiki(wikiId);
    const existing = this.#getWiki(wikiId);
    if (existing) return existing;
    const fresh = defaultWikiData(wikiId, this.#context.tenantId);
    this.#setWiki(fresh);
    return fresh;
  }

  #hook(point: StorageHookPoint, generation?: number): void {
    this.#adapter.invokeHook({
      point,
      tenantId: this.#context.tenantId,
      wikiId: this.#context.wikiId,
      ...(generation !== undefined ? { generation } : {}),
    });
  }

  async loadState(wikiId: string): Promise<StoredCatalogState> {
    this.#requireRole(['tenant_private', 'system']);
    this.#requireWiki(wikiId);
    const wiki = this.#getWiki(wikiId) ?? defaultWikiData(wikiId, this.#context.tenantId);
    return stateFromWiki(wiki);
  }

  async stageGeneration(input: StagedGeneration): Promise<void> {
    this.#requireRole(['tenant_private']);
    this.#requireWiki(input.wikiId);
    const wiki = this.#ensureWiki(input.wikiId);
    const generations = new Map(wiki.generations);
    generations.set(input.generation, {
      generation: input.generation,
      watermark: input.watermark,
      format: input.format,
      formatVersion: input.formatVersion,
      state: 'staging',
      source: input.source,
      createdAt: input.createdAt,
      stageId: input.stageId,
      items: [],
      indexedDocuments: input.indexedDocuments,
      indexedFacts: input.indexedFacts,
      ignoredUnknown: input.ignoredUnknown,
    });
    this.#setWiki({ ...wiki, generations });
    this.#hook('tenant.stageGeneration', input.generation);
  }

  async upsertItems(input: StagedItems): Promise<void> {
    this.#requireRole(['tenant_private']);
    const wiki = this.#ensureWiki(this.#context.wikiId);
    const existingGen = wiki.generations.get(input.generation);
    if (!existingGen) throw new StoragePermissionError('generation-missing');
    let items: StoredPrivateItem[];
    let ignoredUnknown: number;
    if (input.mode === 'replace') {
      items = input.items.map((item) => ({
        tenantId: this.#context.tenantId,
        wikiId: this.#context.wikiId,
        generation: input.generation,
        kind: item.kind,
        itemId: item.itemId,
        revision: item.revision,
        watermark: item.watermark,
        payload: item.payload,
        ...(item.embedding !== undefined ? { embedding: item.embedding } : {}),
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      }));
      ignoredUnknown = input.ignoredUnknown;
    } else {
      const byKey = new Map<string, StoredPrivateItem>();
      for (const row of existingGen.items) {
        byKey.set(`${row.kind}:${row.itemId}`, row);
      }
      for (const item of input.items) {
        byKey.set(`${item.kind}:${item.itemId}`, {
          tenantId: this.#context.tenantId,
          wikiId: this.#context.wikiId,
          generation: input.generation,
          kind: item.kind,
          itemId: item.itemId,
          revision: item.revision,
          watermark: item.watermark,
          payload: item.payload,
          ...(item.embedding !== undefined ? { embedding: item.embedding } : {}),
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        });
      }
      items = [...byKey.values()];
      ignoredUnknown = existingGen.ignoredUnknown + input.ignoredUnknown;
    }
    const indexedDocuments = items.filter((item) => item.kind === 'document').length;
    const indexedFacts = items.filter((item) => item.kind === 'fact').length;
    const generations = new Map(wiki.generations);
    generations.set(input.generation, {
      ...existingGen,
      items,
      indexedDocuments,
      indexedFacts,
      ignoredUnknown,
    });
    const isActive = wiki.activeGeneration === input.generation;
    this.#setWiki({
      ...wiki,
      generations,
      ...(isActive
        ? {
            indexedDocuments,
            indexedFacts,
            ignoredUnknown,
          }
        : {}),
    });
    this.#hook('tenant.upsertItems', input.generation);
  }

  async swapGeneration(wikiId: string, generation: number): Promise<void> {
    this.#requireRole(['tenant_private']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    const target = wiki.generations.get(generation);
    if (!target) throw new StoragePermissionError('generation-missing');
    const generations = new Map(wiki.generations);
    for (const [genNumber, genData] of generations) {
      if (genNumber === generation) continue;
      if (genData.state === 'active') {
        generations.set(genNumber, { ...genData, state: 'retired' });
      }
    }
    generations.set(generation, {
      ...target,
      state: 'active',
      activatedAt: target.activatedAt ?? target.createdAt,
    });
    this.#setWiki({
      ...wiki,
      generations,
      generation,
      activeGeneration: generation,
      watermark: target.watermark,
      indexedDocuments: target.indexedDocuments,
      indexedFacts: target.indexedFacts,
      ignoredUnknown: target.ignoredUnknown,
    });
    this.#hook('tenant.swapGeneration', generation);
  }

  async selectPrivateItems(input: PrivateQueryPlan): Promise<PrivateQueryRows> {
    this.#requireRole(['tenant_private']);
    const wiki = this.#getWiki(this.#context.wikiId);
    if (!wiki || wiki.activeGeneration === 0) {
      return { items: [], total: 0, watermark: null };
    }
    const genData = wiki.generations.get(wiki.activeGeneration);
    if (!genData || genData.state !== 'active') {
      return { items: [], total: 0, watermark: null };
    }
    const visibleRows = genData.items.filter(
      (item) =>
        item.tenantId === this.#context.tenantId &&
        item.wikiId === this.#context.wikiId &&
        item.generation === wiki.activeGeneration,
    );
    const matched = matchAndPaginate(visibleRows, {
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.embedding !== undefined ? { embedding: input.embedding } : {}),
      ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
      ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
      offset: input.offset,
      limit: input.limit,
    });
    const items = input.includeEmbeddings
      ? matched.items
      : matched.items.map((item) => stripPrivateEmbedding(item));
    return { items, total: matched.total, watermark: genData.watermark };
  }

  async selectPublicItems(wikiId: string, plan: PublicQueryPlan): Promise<PublicQueryRows> {
    this.#requireRole(['public_reader', 'tenant_private']);
    this.#requireWiki(wikiId);
    const wiki = this.#getWiki(wikiId);
    if (!wiki) return { items: [], total: 0, watermark: null };
    const matched = matchAndPaginate(wiki.publicRows, {
      ...(plan.text !== undefined ? { text: plan.text } : {}),
      ...(plan.embedding !== undefined ? { embedding: plan.embedding } : {}),
      ...(plan.kinds !== undefined ? { kinds: plan.kinds } : {}),
      ...(plan.itemId !== undefined ? { itemId: plan.itemId } : {}),
      offset: plan.offset,
      limit: plan.limit,
    });
    const items = plan.includeEmbeddings
      ? matched.items
      : matched.items.map((row) => stripPublicEmbedding(row));
    const watermark = wiki.projection.watermark ?? matched.items[0]?.watermark ?? null;
    return { items, total: matched.total, watermark };
  }

  async replacePublicRows(wikiId: string, rows: readonly PublicRow[]): Promise<void> {
    this.#requireRole(['tenant_private']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    this.#setWiki({ ...wiki, publicRows: rows });
    this.#hook('tenant.replacePublicRows');
  }

  async deletePublicRows(wikiId: string): Promise<void> {
    this.#requireRole(['tenant_private', 'system']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    this.#setWiki({ ...wiki, publicRows: [] });
    this.#hook('tenant.deletePublicRows');
  }

  async purgePrivateRows(wikiId: string): Promise<void> {
    this.#requireRole(['tenant_private']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    this.#setWiki({
      ...wiki,
      watermark: null,
      generation: 0,
      activeGeneration: 0,
      indexedDocuments: 0,
      indexedFacts: 0,
      ignoredUnknown: 0,
      feedCursor: null,
      generations: new Map<number, GenerationData>(),
    });
    this.#hook('tenant.purgePrivateRows');
  }

  async setQuarantine(wikiId: string, state: StoredQuarantine): Promise<void> {
    this.#requireRole(['tenant_private', 'system']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    this.#setWiki({ ...wiki, quarantine: state });
    this.#hook('tenant.setQuarantine');
  }

  async setClosure(wikiId: string, state: StoredClosure): Promise<void> {
    this.#requireRole(['tenant_private', 'system']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    this.#setWiki({ ...wiki, closure: state });
    this.#hook('tenant.setClosure');
  }

  async checkClosure(wikiId: string): Promise<StoredClosure | null> {
    this.#requireRole(['tenant_private', 'system']);
    this.#requireWiki(wikiId);
    const wiki = this.#getWiki(wikiId);
    return wiki ? wiki.closure : null;
  }

  async setPublicClosure(wikiId: string, state: StoredClosure | null): Promise<void> {
    this.#requireRole(['tenant_private', 'system']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    this.#setWiki({ ...wiki, publicClosure: state });
    this.#hook('tenant.setPublicClosure');
  }

  async checkPublicClosure(wikiId: string): Promise<StoredClosure | null> {
    this.#requireRole(['public_reader', 'tenant_private', 'system']);
    this.#requireWiki(wikiId);
    const wiki = this.#getWiki(wikiId);
    return wiki ? wiki.publicClosure : null;
  }

  async loadPublicProjection(wikiId: string): Promise<StoredProjection | null> {
    this.#requireRole(['public_reader', 'tenant_private', 'system']);
    this.#requireWiki(wikiId);
    const wiki = this.#getWiki(wikiId);
    return wiki ? wiki.projection : null;
  }

  async setDeletion(wikiId: string, state: StoredDeletion): Promise<void> {
    this.#requireRole(['tenant_private']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    this.#setWiki({ ...wiki, deletion: state });
    this.#hook('tenant.setDeletion');
  }

  async setProjection(wikiId: string, state: StoredProjection): Promise<void> {
    this.#requireRole(['tenant_private', 'system']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    this.#setWiki({ ...wiki, projection: state });
    this.#hook('tenant.setProjection');
  }

  async recordFeedCursor(wikiId: string, cursor: FeedCursor | null): Promise<void> {
    this.#requireRole(['tenant_private']);
    this.#requireWiki(wikiId);
    const wiki = this.#ensureWiki(wikiId);
    this.#setWiki({ ...wiki, feedCursor: cursor });
    this.#hook('tenant.recordFeedCursor');
  }

  async loadDirectory(wikiId: string): Promise<TenantDbLocator | null> {
    this.#requireRole(['tenant_private', 'system']);
    const locator = this.#adapter.lookupRegisteredLocator(wikiId);
    return locator;
  }
}

class InMemoryTenantTransaction implements TenantTransaction {
  readonly tenantId: string;
  readonly wikiId: string;
  readonly #adapter: InMemoryCatalogStorageAdapter;
  readonly #working: WorkingState;
  readonly #context: TxContext;
  readonly #state: { closed: boolean } = { closed: false };

  constructor(
    adapter: InMemoryCatalogStorageAdapter,
    working: WorkingState,
    context: TxContext,
  ) {
    this.#adapter = adapter;
    this.#working = working;
    this.#context = context;
    this.tenantId = context.tenantId;
    this.wikiId = context.wikiId;
  }

  async query<T>(operation: (tx: TenantQuery) => Promise<T>): Promise<T> {
    if (this.#state.closed) throw new StoragePermissionError('transaction-closed');
    const query = new InMemoryTenantQuery(
      this.#adapter,
      this.#working,
      this.#context,
      this.#state,
    );
    return operation(query);
  }

  close(): void {
    this.#state.closed = true;
  }
}

export class InMemoryCatalogStorageAdapter implements CatalogStorageAdapter {
  #tenants = new Map<string, TenantDbData>();
  #wikiLocators = new Map<string, TenantDbLocator>();
  #hooks = new Map<StorageHookPoint, StorageHook>();
  #version = 0;
  #contextStack: TenantContextView[] = [];

  registerTenantWiki(input: {
    readonly tenantId: string;
    readonly wikiId: string;
    readonly databaseId: string;
  }): void {
    const existing = this.#tenants.get(input.tenantId);
    if (!existing) {
      this.#tenants.set(input.tenantId, {
        tenantId: input.tenantId,
        databaseId: input.databaseId,
        wikis: new Map<string, WikiData>(),
      });
    } else if (existing.databaseId !== input.databaseId) {
      this.#tenants.set(input.tenantId, {
        tenantId: existing.tenantId,
        databaseId: input.databaseId,
        wikis: existing.wikis,
      });
    }
    this.#wikiLocators.set(input.wikiId, {
      tenantId: input.tenantId,
      databaseId: input.databaseId,
    });
  }

  lookupRegisteredLocator(wikiId: string): TenantDbLocator | null {
    const locator = this.#wikiLocators.get(wikiId);
    return locator ?? null;
  }

  currentContext(): TenantContextView | null {
    return this.#contextStack.length > 0
      ? (this.#contextStack[this.#contextStack.length - 1] ?? null)
      : null;
  }

  setHook(point: StorageHookPoint, hook: StorageHook | null): void {
    if (hook === null) this.#hooks.delete(point);
    else this.#hooks.set(point, hook);
  }

  clearHooks(): void {
    this.#hooks.clear();
  }

  invokeHook(event: StorageHookEvent): void {
    const hook = this.#hooks.get(event.point);
    if (hook) hook(event);
  }

  #pushContext(context: TenantContextView): void {
    this.#contextStack.push(context);
  }

  #popContext(): void {
    this.#contextStack.pop();
  }

  #commit(working: WorkingState): void {
    if (!working.mutated) return;
    if (working.baseVersion !== this.#version) {
      throw new StorageUnavailableError('storage-conflict');
    }
    this.#tenants = working.tenants;
    this.#version += 1;
  }

  async withTenant<T>(
    authority: ResolvedAuthority,
    operation: (tx: TenantTransaction) => Promise<T>,
  ): Promise<T> {
    if (
      typeof authority.tenantId !== 'string' ||
      authority.tenantId.length === 0 ||
      typeof authority.wikiId !== 'string' ||
      authority.wikiId.length === 0
    ) {
      throw new StoragePermissionError('tenant-context-missing');
    }
    const working = cloneWorking(this.#tenants, this.#version);
    const context: TxContext = {
      tenantId: authority.tenantId,
      wikiId: authority.wikiId,
      role: 'tenant_private',
    };
    const tx = new InMemoryTenantTransaction(this, working, context);
    this.#pushContext({ tenantId: context.tenantId, wikiId: context.wikiId, role: context.role });
    try {
      const result = await operation(tx);
      this.#commit(working);
      return result;
    } finally {
      tx.close();
      this.#popContext();
    }
  }

  async withPublicReader<T>(
    locator: TenantDbLocator,
    wikiId: string,
    operation: (tx: TenantTransaction) => Promise<T>,
  ): Promise<T> {
    if (typeof wikiId !== 'string' || wikiId.length === 0) {
      throw new StoragePermissionError('wiki-context-missing');
    }
    if (
      !locator ||
      typeof locator.tenantId !== 'string' ||
      locator.tenantId.length === 0 ||
      typeof locator.databaseId !== 'string' ||
      locator.databaseId.length === 0
    ) {
      throw new StoragePermissionError('tenant-locator-invalid');
    }
    const db = this.#tenants.get(locator.tenantId);
    if (!db || db.databaseId !== locator.databaseId) {
      throw new StoragePermissionError('tenant-locator-mismatch');
    }
    const working = cloneWorking(this.#tenants, this.#version);
    const context: TxContext = { tenantId: locator.tenantId, wikiId, role: 'public_reader' };
    const tx = new InMemoryTenantTransaction(this, working, context);
    this.#pushContext({ tenantId: context.tenantId, wikiId, role: 'public_reader' });
    try {
      return await operation(tx);
    } finally {
      tx.close();
      this.#popContext();
    }
  }

  fixtureBumpVersion(): void {
    this.#version += 1;
  }

  async withSystemWiki<T>(
    locator: TenantDbLocator,
    wikiId: string,
    operation: (tx: TenantTransaction) => Promise<T>,
  ): Promise<T> {
    const working = cloneWorking(this.#tenants, this.#version);
    const existing = working.tenants.get(locator.tenantId);
    if (!existing || existing.databaseId !== locator.databaseId) {
      throw new StorageUnavailableError('tenant-database-locator-mismatch');
    }
    const context: TxContext = { tenantId: locator.tenantId, wikiId, role: 'system' };
    const tx = new InMemoryTenantTransaction(this, working, context);
    this.#pushContext({ tenantId: context.tenantId, wikiId: context.wikiId, role: context.role });
    try {
      const result = await operation(tx);
      this.#commit(working);
      return result;
    } finally {
      tx.close();
      this.#popContext();
    }
  }

  describePosture(): {
    readonly privateTier: ReturnType<typeof describePrivateTierPosture>;
    readonly publicTier: ReturnType<typeof describePublicTierPosture>;
    readonly directory: ReturnType<typeof describeDirectoryPosture>;
  } {
    return {
      privateTier: describePrivateTierPosture(),
      publicTier: describePublicTierPosture(),
      directory: describeDirectoryPosture(),
    };
  }

  fixtureView(wikiId: string): WikiFixtureView | null {
    for (const db of this.#tenants.values()) {
      const wiki = db.wikis.get(wikiId);
      if (!wiki) continue;
      const generations: Array<{
        generation: number;
        watermark: Watermark;
        state: 'staging' | 'active' | 'retired';
        source: string;
        itemCount: number;
      }> = [];
      let activeRows: StoredPrivateItem[] = [];
      for (const gen of wiki.generations.values()) {
        generations.push({
          generation: gen.generation,
          watermark: gen.watermark,
          state: gen.state,
          source: gen.source,
          itemCount: gen.items.length,
        });
        if (gen.generation === wiki.activeGeneration) activeRows = [...gen.items];
      }
      return {
        wikiId: wiki.wikiId,
        tenantId: wiki.tenantId,
        watermark: wiki.watermark,
        generation: wiki.generation,
        activeGeneration: wiki.activeGeneration,
        generations,
        privateRows: activeRows,
        publicRows: [...wiki.publicRows],
        quarantine: wiki.quarantine,
        closure: wiki.closure,
        publicClosure: wiki.publicClosure,
        deletion: wiki.deletion,
        projection: wiki.projection,
        feedCursor: wiki.feedCursor,
      };
    }
    return null;
  }
}

export interface InMemoryDirectiveRecord {
  readonly directive: RestoreQuarantineDirective;
  readonly persistCount: number;
}
