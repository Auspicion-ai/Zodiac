import type { DirectoryLookup, TenantDbLocator } from './tenant-db.ts';
import { CATALOG_SCHEMA_VERSION, isOpaqueLocatorValue } from '../schema/directory.ts';
import { StoragePermissionError } from '../errors/refusal-mapping.ts';

export interface CatalogDirectory {
  remember(
    wikiId: string,
    locator: TenantDbLocator,
    expectedSchemaVersion: string,
  ): Promise<void>;
  tombstone(wikiId: string): Promise<void>;
  forget(wikiId: string): Promise<void>;
  resolveForPublic(wikiId: string): Promise<DirectoryLookup>;
  lookup(wikiId: string): Promise<DirectoryLookup>;
  // Test/compensation seam for transactional directory mutation paired with
  // store transactions. Real adapters implement equivalent compare-and-swap or
  // idempotent compensation.
  snapshotEntry(wikiId: string): Promise<DirectoryEntryFixture | null>;
  restoreEntry(wikiId: string, entry: DirectoryEntryFixture | null): Promise<void>;
}

export type DirectoryMutationOp = 'remember' | 'tombstone' | 'forget';

export interface DirectoryEntryFixture {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly databaseId: string;
  readonly schemaVersion: string;
  readonly state: 'active' | 'tombstoned' | 'forgotten';
  readonly tombstonedAt?: string;
  readonly updatedAt: string;
  readonly stale?: boolean;
}

export class InMemoryCatalogDirectory implements CatalogDirectory {
  #entries = new Map<string, DirectoryEntryFixture>();
  #expectedSchemaVersion: string;
  #stale = new Set<string>();
  readonly calls: { readonly operation: string; readonly wikiId: string }[] = [];
  #hooks = new Map<DirectoryMutationOp, (wikiId: string) => void>();
  #now: () => string;

  constructor(input: {
    readonly expectedSchemaVersion?: string;
    readonly clock?: () => string;
  } = {}) {
    this.#expectedSchemaVersion = input.expectedSchemaVersion ?? CATALOG_SCHEMA_VERSION;
    this.#now = input.clock ?? (() => new Date().toISOString());
  }

  setExpectedSchemaVersion(version: string): void {
    this.#expectedSchemaVersion = version;
  }

  setMutationHook(op: DirectoryMutationOp, hook: ((wikiId: string) => void) | null): void {
    if (hook === null) this.#hooks.delete(op);
    else this.#hooks.set(op, hook);
  }

  #runHook(op: DirectoryMutationOp, wikiId: string): void {
    const hook = this.#hooks.get(op);
    if (hook) hook(wikiId);
  }

  async snapshotEntry(wikiId: string): Promise<DirectoryEntryFixture | null> {
    const existing = this.#entries.get(wikiId);
    return existing ? { ...existing } : null;
  }

  async restoreEntry(wikiId: string, entry: DirectoryEntryFixture | null): Promise<void> {
    if (entry === null) this.#entries.delete(wikiId);
    else this.#entries.set(wikiId, { ...entry });
  }

  async remember(
    wikiId: string,
    locator: TenantDbLocator,
    expectedSchemaVersion: string,
  ): Promise<void> {
    if (!isOpaqueLocatorValue(wikiId)) throw new Error('invalid-wiki-locator');
    if (!isOpaqueLocatorValue(locator.databaseId)) throw new Error('invalid-database-locator');
    if (!isOpaqueLocatorValue(locator.tenantId)) throw new Error('invalid-tenant-locator');
    const existing = this.#entries.get(wikiId);
    if (existing?.state === 'tombstoned') {
      throw new StoragePermissionError('directory-tombstoned');
    }
    this.#runHook('remember', wikiId);
    this.calls.push({ operation: 'remember', wikiId });
    this.#stale.delete(wikiId);
    this.#entries.set(wikiId, {
      wikiId,
      tenantId: locator.tenantId,
      databaseId: locator.databaseId,
      schemaVersion: expectedSchemaVersion,
      state: 'active',
      updatedAt: this.#now(),
    });
  }

  async tombstone(wikiId: string): Promise<void> {
    this.#runHook('tombstone', wikiId);
    this.calls.push({ operation: 'tombstone', wikiId });
    const existing = this.#entries.get(wikiId);
    const now = this.#now();
    if (!existing) {
      this.#entries.set(wikiId, {
        wikiId,
        tenantId: 'unknown',
        databaseId: 'unknown',
        schemaVersion: this.#expectedSchemaVersion,
        state: 'tombstoned',
        tombstonedAt: now,
        updatedAt: now,
      });
      return;
    }
    this.#entries.set(wikiId, {
      ...existing,
      state: 'tombstoned',
      tombstonedAt: now,
      updatedAt: now,
    });
  }

  async forget(wikiId: string): Promise<void> {
    this.#runHook('forget', wikiId);
    this.calls.push({ operation: 'forget', wikiId });
    const existing = this.#entries.get(wikiId);
    const now = this.#now();
    if (!existing) {
      this.#entries.set(wikiId, {
        wikiId,
        tenantId: 'unknown',
        databaseId: 'unknown',
        schemaVersion: this.#expectedSchemaVersion,
        state: 'forgotten',
        updatedAt: now,
      });
      return;
    }
    this.#entries.set(wikiId, {
      ...existing,
      state: 'forgotten',
      updatedAt: now,
    });
  }

  async resolveForPublic(wikiId: string): Promise<DirectoryLookup> {
    this.calls.push({ operation: 'resolveForPublic', wikiId });
    const existing = this.#entries.get(wikiId);
    if (!existing) return { status: 'missing' };
    if (existing.state === 'tombstoned') return { status: 'tombstoned' };
    if (existing.state === 'forgotten') return { status: 'forgotten' };
    if (existing.schemaVersion !== this.#expectedSchemaVersion) return { status: 'drifted' };
    if (existing.stale || this.#stale.has(wikiId)) return { status: 'stale' };
    if (!isOpaqueLocatorValue(existing.databaseId) || !isOpaqueLocatorValue(existing.tenantId)) {
      return { status: 'drifted' };
    }
    return {
      status: 'active',
      locator: { tenantId: existing.tenantId, databaseId: existing.databaseId },
    };
  }

  async lookup(wikiId: string): Promise<DirectoryLookup> {
    return this.resolveForPublic(wikiId);
  }

  // Fixture-only directory mutation helpers.
  seed(entry: DirectoryEntryFixture): void {
    this.#entries.set(entry.wikiId, entry);
  }

  remove(wikiId: string): void {
    this.#entries.delete(wikiId);
  }

  setState(wikiId: string, state: 'active' | 'tombstoned' | 'forgotten'): void {
    const existing = this.#entries.get(wikiId);
    if (!existing) return;
    this.#entries.set(wikiId, { ...existing, state });
  }

  setSchemaVersion(wikiId: string, schemaVersion: string): void {
    const existing = this.#entries.get(wikiId);
    if (!existing) return;
    this.#entries.set(wikiId, { ...existing, schemaVersion });
  }

  markStale(wikiId: string, stale: boolean): void {
    if (stale) this.#stale.add(wikiId);
    else this.#stale.delete(wikiId);
  }

  entries(): readonly DirectoryEntryFixture[] {
    return [...this.#entries.values()].map((entry) => ({ ...entry }));
  }

  entry(wikiId: string): DirectoryEntryFixture | null {
    const existing = this.#entries.get(wikiId);
    return existing ? { ...existing } : null;
  }
}
