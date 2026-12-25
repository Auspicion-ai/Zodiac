import type {
  CapabilityLinkBindingView,
  ReferenceRecord,
} from '../ports/interlink-port.ts';

export interface StoredBindingRecord {
  readonly sourceWikiId: string;
  readonly binding: CapabilityLinkBindingView;
}

export interface CopyProgress {
  readonly pages: number;
  readonly bytes: number;
}

export type InterlinkStoreWritePoint =
  | 'save_reference'
  | 'delete_reference'
  | 'save_binding'
  | 'delete_binding'
  | 'save_copy_progress'
  | 'delete_copy_progress';

export interface InterlinkStoreWriteContext {
  readonly point: InterlinkStoreWritePoint;
  readonly tenantId: string;
  readonly id: string;
}

export interface InterlinkStoreHooks {
  beforeWrite?(context: InterlinkStoreWriteContext): void;
  shouldFail?(context: InterlinkStoreWriteContext): boolean;
}

export interface InterlinkStoreSnapshot {
  readonly references: readonly ReferenceRecord[];
  readonly bindings: readonly {
    readonly tenantId: string;
    readonly record: StoredBindingRecord;
  }[];
  readonly copyProgress: readonly {
    readonly tenantId: string;
    readonly referenceId: string;
    readonly progress: CopyProgress;
  }[];
}

export interface InterlinkStore {
  getReference(tenantId: string, referenceId: string): ReferenceRecord | undefined;
  findReferenceById(referenceId: string): ReferenceRecord | undefined;
  listReferences(tenantId: string, wikiId: string): readonly ReferenceRecord[];
  saveReference(record: ReferenceRecord): void;
  deleteReference(tenantId: string, referenceId: string): boolean;
  getBinding(tenantId: string, bindingId: string): StoredBindingRecord | undefined;
  listBindings(tenantId: string, wikiId: string): readonly StoredBindingRecord[];
  listAllBindings(tenantId: string): readonly StoredBindingRecord[];
  saveBinding(tenantId: string, record: StoredBindingRecord): void;
  deleteBinding(tenantId: string, bindingId: string): boolean;
  getCopyProgress(tenantId: string, referenceId: string): CopyProgress | undefined;
  saveCopyProgress(tenantId: string, referenceId: string, progress: CopyProgress): void;
  deleteCopyProgress(tenantId: string, referenceId: string): boolean;
  transaction<T>(fn: (store: InterlinkStore) => T): T;
  exportSnapshot(): InterlinkStoreSnapshot;
}
