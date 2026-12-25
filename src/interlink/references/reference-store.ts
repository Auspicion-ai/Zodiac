import type { ReferenceRecord } from '../ports/interlink-port.ts';
import type {
  CopyProgress,
  InterlinkStore,
  InterlinkStoreHooks,
  InterlinkStoreSnapshot,
  InterlinkStoreWriteContext,
  InterlinkStoreWritePoint,
  StoredBindingRecord,
} from '../storage/tenant-store.ts';
import { isPlainObject, isSafeLogicalId } from '../../shared/validation.ts';

function clone<T>(value: T): T {
  return structuredClone(value);
}

export interface InMemoryReferenceStoreOptions {
  readonly hooks?: InterlinkStoreHooks;
}

export class InMemoryReferenceStore implements InterlinkStore {
  #references = new Map<string, Map<string, ReferenceRecord>>();
  #bindings = new Map<string, Map<string, StoredBindingRecord>>();
  #copyProgress = new Map<string, CopyProgress>();
  #hooks: InterlinkStoreHooks;

  constructor(options: InMemoryReferenceStoreOptions = {}) {
    this.#hooks = options.hooks ?? {};
  }

  setHooks(hooks: InterlinkStoreHooks): void {
    this.#hooks = hooks;
  }

  #beforeWrite(point: InterlinkStoreWritePoint, tenantId: string, id: string): void {
    const context: InterlinkStoreWriteContext = { point, tenantId, id };
    this.#hooks.beforeWrite?.(context);
    if (this.#hooks.shouldFail?.(context) === true) {
      throw new Error(`injected interlink store fault at ${point}`);
    }
  }

  #tenantReferences(tenantId: string): Map<string, ReferenceRecord> {
    let map = this.#references.get(tenantId);
    if (!map) {
      map = new Map();
      this.#references.set(tenantId, map);
    }
    return map;
  }

  #tenantBindings(tenantId: string): Map<string, StoredBindingRecord> {
    let map = this.#bindings.get(tenantId);
    if (!map) {
      map = new Map();
      this.#bindings.set(tenantId, map);
    }
    return map;
  }

  getReference(tenantId: string, referenceId: string): ReferenceRecord | undefined {
    if (typeof tenantId !== 'string' || typeof referenceId !== 'string') return undefined;
    const record = this.#references.get(tenantId)?.get(referenceId);
    return record ? clone(record) : undefined;
  }

  findReferenceById(referenceId: string): ReferenceRecord | undefined {
    if (typeof referenceId !== 'string') return undefined;
    for (const map of this.#references.values()) {
      const record = map.get(referenceId);
      if (record) return clone(record);
    }
    return undefined;
  }

  listReferences(tenantId: string, wikiId: string): readonly ReferenceRecord[] {
    const map = this.#references.get(tenantId);
    if (!map) return [];
    const out: ReferenceRecord[] = [];
    for (const record of map.values()) {
      if (record.sourceWikiId === wikiId) out.push(clone(record));
    }
    out.sort((a, b) => (a.referenceId < b.referenceId ? -1 : a.referenceId > b.referenceId ? 1 : 0));
    return out;
  }

  saveReference(record: ReferenceRecord): void {
    if (!isPlainObject(record)) throw new Error('invalid reference record');
    if (!isSafeLogicalId(record.tenantId) || !isSafeLogicalId(record.referenceId)) {
      throw new Error('invalid reference record key');
    }
    this.#beforeWrite('save_reference', record.tenantId, record.referenceId);
    this.#tenantReferences(record.tenantId).set(record.referenceId, clone(record));
  }

  deleteReference(tenantId: string, referenceId: string): boolean {
    const map = this.#references.get(tenantId);
    if (!map || !map.has(referenceId)) return false;
    this.#beforeWrite('delete_reference', tenantId, referenceId);
    return map.delete(referenceId);
  }

  getBinding(tenantId: string, bindingId: string): StoredBindingRecord | undefined {
    if (typeof tenantId !== 'string' || typeof bindingId !== 'string') return undefined;
    const record = this.#bindings.get(tenantId)?.get(bindingId);
    return record ? clone(record) : undefined;
  }

  listBindings(tenantId: string, wikiId: string): readonly StoredBindingRecord[] {
    const map = this.#bindings.get(tenantId);
    if (!map) return [];
    const out: StoredBindingRecord[] = [];
    for (const record of map.values()) {
      if (record.sourceWikiId === wikiId) out.push(clone(record));
    }
    out.sort((a, b) =>
      a.binding.bindingId < b.binding.bindingId ? -1 : a.binding.bindingId > b.binding.bindingId ? 1 : 0,
    );
    return out;
  }

  listAllBindings(tenantId: string): readonly StoredBindingRecord[] {
    const map = this.#bindings.get(tenantId);
    if (!map) return [];
    const out: StoredBindingRecord[] = [];
    for (const record of map.values()) out.push(clone(record));
    out.sort((a, b) =>
      a.binding.bindingId < b.binding.bindingId ? -1 : a.binding.bindingId > b.binding.bindingId ? 1 : 0,
    );
    return out;
  }

  saveBinding(tenantId: string, record: StoredBindingRecord): void {
    if (!isPlainObject(record) || !isPlainObject(record.binding)) {
      throw new Error('invalid binding record');
    }
    const id = record.binding.bindingId;
    if (!isSafeLogicalId(tenantId) || !isSafeLogicalId(id)) {
      throw new Error('invalid binding record key');
    }
    this.#beforeWrite('save_binding', tenantId, id);
    this.#tenantBindings(tenantId).set(id, clone(record));
  }

  deleteBinding(tenantId: string, bindingId: string): boolean {
    const map = this.#bindings.get(tenantId);
    if (!map || !map.has(bindingId)) return false;
    this.#beforeWrite('delete_binding', tenantId, bindingId);
    return map.delete(bindingId);
  }

  #progressKey(tenantId: string, referenceId: string): string {
    return `${tenantId}\u0000${referenceId}`;
  }

  getCopyProgress(tenantId: string, referenceId: string): CopyProgress | undefined {
    const progress = this.#copyProgress.get(this.#progressKey(tenantId, referenceId));
    return progress ? clone(progress) : undefined;
  }

  saveCopyProgress(tenantId: string, referenceId: string, progress: CopyProgress): void {
    if (
      !isSafeLogicalId(tenantId) ||
      !isSafeLogicalId(referenceId) ||
      !Number.isInteger(progress.pages) ||
      progress.pages < 1 ||
      !Number.isFinite(progress.bytes) ||
      progress.bytes < 0
    ) {
      throw new Error('invalid copy progress');
    }
    this.#beforeWrite('save_copy_progress', tenantId, referenceId);
    this.#copyProgress.set(this.#progressKey(tenantId, referenceId), clone(progress));
  }

  deleteCopyProgress(tenantId: string, referenceId: string): boolean {
    const key = this.#progressKey(tenantId, referenceId);
    if (!this.#copyProgress.has(key)) return false;
    this.#beforeWrite('delete_copy_progress', tenantId, referenceId);
    return this.#copyProgress.delete(key);
  }

  transaction<T>(fn: (store: InterlinkStore) => T): T {
    const referencesSnapshot = clone(this.#references);
    const bindingsSnapshot = clone(this.#bindings);
    const copyProgressSnapshot = clone(this.#copyProgress);
    try {
      return fn(this);
    } catch (error) {
      this.#references = referencesSnapshot;
      this.#bindings = bindingsSnapshot;
      this.#copyProgress = copyProgressSnapshot;
      throw error;
    }
  }

  exportSnapshot(): InterlinkStoreSnapshot {
    const references: ReferenceRecord[] = [];
    for (const map of this.#references.values()) {
      for (const record of map.values()) references.push(clone(record));
    }
    references.sort((a, b) =>
      `${a.tenantId}\u0000${a.referenceId}` < `${b.tenantId}\u0000${b.referenceId}`
        ? -1
        : `${a.tenantId}\u0000${a.referenceId}` > `${b.tenantId}\u0000${b.referenceId}`
          ? 1
          : 0,
    );
    const bindings: { tenantId: string; record: StoredBindingRecord }[] = [];
    for (const [tenantId, map] of this.#bindings) {
      for (const record of map.values()) bindings.push({ tenantId, record: clone(record) });
    }
    bindings.sort((a, b) =>
      `${a.tenantId}\u0000${a.record.binding.bindingId}` <
      `${b.tenantId}\u0000${b.record.binding.bindingId}`
        ? -1
        : `${a.tenantId}\u0000${a.record.binding.bindingId}` >
            `${b.tenantId}\u0000${b.record.binding.bindingId}`
          ? 1
          : 0,
    );
    const copyProgress: { tenantId: string; referenceId: string; progress: CopyProgress }[] = [];
    for (const [key, progress] of this.#copyProgress) {
      const sep = key.indexOf('\u0000');
      const tenantId = sep >= 0 ? key.slice(0, sep) : '';
      const referenceId = sep >= 0 ? key.slice(sep + 1) : key;
      copyProgress.push({ tenantId, referenceId, progress: clone(progress) });
    }
    copyProgress.sort((a, b) =>
      `${a.tenantId}\u0000${a.referenceId}` < `${b.tenantId}\u0000${b.referenceId}`
        ? -1
        : `${a.tenantId}\u0000${a.referenceId}` > `${b.tenantId}\u0000${b.referenceId}`
          ? 1
          : 0,
    );
    return { references, bindings, copyProgress };
  }
}
