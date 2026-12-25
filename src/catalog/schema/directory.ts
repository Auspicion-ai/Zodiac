// Catalog control-plane routing directory schema (derived, never authority).
// Only the internal catalog directory role/service lookup may access it.

export const CATALOG_SCHEMA_VERSION = 'catalog-schema/1';

export const CATALOG_DIRECTORY_SCHEMA = {
  table: 'catalog_directory',
  columns: [
    'wiki_id',
    'tenant_id',
    'database_id',
    'schema_version',
    'state',
    'tombstoned_at',
    'updated_at',
  ],
  stateValues: ['active', 'tombstoned', 'forgotten'],
  role: 'catalog_directory_rw',
  tenantPrivileges: [],
  publicPrivileges: [],
  forbiddenColumns: ['host_path', 'dsn', 'credential', 'acl', 'publication', 'key_material'],
} as const;

export function describeDirectoryPosture(): {
  readonly schema: typeof CATALOG_DIRECTORY_SCHEMA;
  readonly internalRoleOnly: true;
  readonly tenantDirectGrant: false;
  readonly publicDirectGrant: false;
} {
  return {
    schema: CATALOG_DIRECTORY_SCHEMA,
    internalRoleOnly: true,
    tenantDirectGrant: false,
    publicDirectGrant: false,
  };
}

export function isOpaqueLocatorValue(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  if (/[\/\\\0\r\n]/.test(value)) return false;
  if (/:\/\//.test(value)) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  if (/password|secret|token|dsn/i.test(value)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(value) || /^[A-Za-z0-9_.-]+$/.test(value);
}
