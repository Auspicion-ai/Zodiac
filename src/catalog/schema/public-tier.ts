// Schema descriptors for the separate public_catalog tier (D-10, D-23).
// Presence in public_catalog is listability; there is no private/public flag
// column and no private columns or foreign keys into private tables.

export const PUBLIC_CATALOG_TABLE = {
  name: 'public_catalog',
  columns: [
    'wiki_id',
    'generation',
    'watermark',
    'kind',
    'item_id',
    'revision',
    'payload',
    'embedding',
    'projected_at',
  ],
  writerRole: 'catalog_public_writer',
  readerRole: 'catalog_public_reader',
  privateColumns: [],
} as const;

export const PUBLIC_CATALOG_CLOSURE_TABLE = {
  name: 'public_catalog_closure',
  columns: ['wiki_id', 'closed', 'reason', 'updated_at'],
  writerRole: 'catalog_public_writer',
  readerRole: 'catalog_public_reader',
} as const;

export const PUBLIC_ROLE_GRANTS = {
  catalog_public_writer: {
    tables: ['public_catalog', 'public_catalog_closure'],
    privileges: ['select', 'insert', 'update', 'delete'],
    privateTables: [],
  },
  catalog_public_reader: {
    tables: ['public_catalog', 'public_catalog_closure'],
    privileges: ['select'],
    privateTables: [],
  },
} as const;

export function describePublicTierPosture(): {
  readonly table: typeof PUBLIC_CATALOG_TABLE;
  readonly closureTable: typeof PUBLIC_CATALOG_CLOSURE_TABLE;
  readonly roleGrants: typeof PUBLIC_ROLE_GRANTS;
  readonly publicReaderPrivatePrivileges: readonly string[];
  readonly hasCountFloor: false;
} {
  return {
    table: PUBLIC_CATALOG_TABLE,
    closureTable: PUBLIC_CATALOG_CLOSURE_TABLE,
    roleGrants: PUBLIC_ROLE_GRANTS,
    publicReaderPrivatePrivileges: [],
    hasCountFloor: false,
  };
}

export function isPublicRowEligible(input: {
  readonly decision: 'private' | 'published';
  readonly aclPresent: boolean;
  readonly encryptionLevel: string;
  readonly closureClosed: boolean;
  readonly tombstoneActive: boolean;
  readonly kind: string;
}): boolean {
  return (
    input.decision === 'published' &&
    input.aclPresent &&
    input.encryptionLevel === 'public' &&
    !input.closureClosed &&
    !input.tombstoneActive &&
    (input.kind === 'document' || input.kind === 'fact')
  );
}
