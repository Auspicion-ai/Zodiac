// Schema descriptors for forced-RLS private-tier tables (D-10).
// These declarations are the single catalog-side description consumed by the
// storage adapter contract. Real Postgres DDL/RLS execution is a tracked
// adapter gap (see tests/catalog/COVERAGE.md); the in-memory reference adapter
// enforces the same tenant/wiki binding semantics deterministically.

export interface PrivateTableDescriptor {
  readonly name: string;
  readonly ownerRole: 'catalog_private_rw';
  readonly enableRowLevelSecurity: true;
  readonly forceRowLevelSecurity: true;
  readonly bypassRls: false;
  readonly policy: 'tenant_context_matches_tenant_and_wiki';
  readonly tenantColumn: 'tenant_id';
  readonly wikiColumn: 'wiki_id';
  readonly columns: readonly string[];
}

const TABLE_NAMES = [
  'catalog_generations',
  'catalog_items_private',
  'catalog_embeddings_private',
  'catalog_watermark_state',
  'catalog_public_projection_state',
  'catalog_quarantine_state',
  'catalog_deletion_state',
  'catalog_closure_state',
] as const;

export const PRIVATE_TABLES: readonly PrivateTableDescriptor[] = [
  {
    name: 'catalog_generations',
    ownerRole: 'catalog_private_rw',
    enableRowLevelSecurity: true,
    forceRowLevelSecurity: true,
    bypassRls: false,
    policy: 'tenant_context_matches_tenant_and_wiki',
    tenantColumn: 'tenant_id',
    wikiColumn: 'wiki_id',
    columns: [
      'tenant_id',
      'wiki_id',
      'generation',
      'watermark',
      'format',
      'format_version',
      'state',
      'source',
      'created_at',
      'activated_at',
    ],
  },
  {
    name: 'catalog_items_private',
    ownerRole: 'catalog_private_rw',
    enableRowLevelSecurity: true,
    forceRowLevelSecurity: true,
    bypassRls: false,
    policy: 'tenant_context_matches_tenant_and_wiki',
    tenantColumn: 'tenant_id',
    wikiColumn: 'wiki_id',
    columns: [
      'tenant_id',
      'wiki_id',
      'generation',
      'kind',
      'item_id',
      'revision',
      'watermark',
      'payload',
      'created_at',
      'updated_at',
    ],
  },
  {
    name: 'catalog_embeddings_private',
    ownerRole: 'catalog_private_rw',
    enableRowLevelSecurity: true,
    forceRowLevelSecurity: true,
    bypassRls: false,
    policy: 'tenant_context_matches_tenant_and_wiki',
    tenantColumn: 'tenant_id',
    wikiColumn: 'wiki_id',
    columns: [
      'tenant_id',
      'wiki_id',
      'generation',
      'kind',
      'item_id',
      'embedding',
      'created_at',
    ],
  },
  {
    name: 'catalog_watermark_state',
    ownerRole: 'catalog_private_rw',
    enableRowLevelSecurity: true,
    forceRowLevelSecurity: true,
    bypassRls: false,
    policy: 'tenant_context_matches_tenant_and_wiki',
    tenantColumn: 'tenant_id',
    wikiColumn: 'wiki_id',
    columns: [
      'tenant_id',
      'wiki_id',
      'active_generation',
      'last_watermark',
      'format',
      'format_version',
      'feed_cursor',
      'updated_at',
    ],
  },
  {
    name: 'catalog_public_projection_state',
    ownerRole: 'catalog_private_rw',
    enableRowLevelSecurity: true,
    forceRowLevelSecurity: true,
    bypassRls: false,
    policy: 'tenant_context_matches_tenant_and_wiki',
    tenantColumn: 'tenant_id',
    wikiColumn: 'wiki_id',
    columns: ['tenant_id', 'wiki_id', 'watermark', 'projected', 'projected_at', 'updated_at'],
  },
  {
    name: 'catalog_quarantine_state',
    ownerRole: 'catalog_private_rw',
    enableRowLevelSecurity: true,
    forceRowLevelSecurity: true,
    bypassRls: false,
    policy: 'tenant_context_matches_tenant_and_wiki',
    tenantColumn: 'tenant_id',
    wikiColumn: 'wiki_id',
    columns: [
      'tenant_id',
      'wiki_id',
      'state',
      'directive_id',
      'restore_id',
      'since',
      'source_watermark',
      'restore_ref',
      'released_at',
    ],
  },
  {
    name: 'catalog_deletion_state',
    ownerRole: 'catalog_private_rw',
    enableRowLevelSecurity: true,
    forceRowLevelSecurity: true,
    bypassRls: false,
    policy: 'tenant_context_matches_tenant_and_wiki',
    tenantColumn: 'tenant_id',
    wikiColumn: 'wiki_id',
    columns: [
      'tenant_id',
      'wiki_id',
      'deletion_requested_at',
      'withdrawn_at',
      'earliest_finalize_at',
      'tombstone_active',
      'private_rows_purged_at',
    ],
  },
  {
    name: 'catalog_closure_state',
    ownerRole: 'catalog_private_rw',
    enableRowLevelSecurity: true,
    forceRowLevelSecurity: true,
    bypassRls: false,
    policy: 'tenant_context_matches_tenant_and_wiki',
    tenantColumn: 'tenant_id',
    wikiColumn: 'wiki_id',
    columns: ['tenant_id', 'wiki_id', 'closed', 'reason', 'reference', 'updated_at'],
  },
];

export const PRIVATE_TABLE_NAMES: readonly string[] = TABLE_NAMES;

export function describePrivateTierPosture(): {
  readonly tables: readonly PrivateTableDescriptor[];
  readonly allForcedRls: boolean;
  readonly bypassRls: false;
  readonly allowedRole: 'catalog_private_rw';
  readonly publicReaderPrivatePrivileges: readonly string[];
} {
  return {
    tables: PRIVATE_TABLES,
    allForcedRls: PRIVATE_TABLES.every(
      (t) => t.enableRowLevelSecurity && t.forceRowLevelSecurity && !t.bypassRls,
    ),
    bypassRls: false,
    allowedRole: 'catalog_private_rw',
    publicReaderPrivatePrivileges: [],
  };
}

export function tenantContextPolicyMatches(
  context: { readonly tenantId: string | null; readonly wikiId: string | null } | null,
  row: { readonly tenantId: string; readonly wikiId: string },
): boolean {
  if (!context) return false;
  if (context.tenantId === null || context.tenantId === '') return false;
  if (context.wikiId === null || context.wikiId === '') return false;
  return context.tenantId === row.tenantId && context.wikiId === row.wikiId;
}
