import { freezeClone } from '../clone.ts';
import { sha256Hex } from '../crypto.ts';
import { assertOperationActive } from '../operation-scope.ts';
import type { AclRow } from '../ports/identity-port.ts';
import type { StoredCapabilityGrant } from './control-plane.ts';

export interface GrantTokenIndexEntry {
  readonly tenantId: string;
  readonly wikiId: string;
  readonly grantId: string;
}

function sortedMapEntries<T>(map: Map<string, T>): [string, T][] {
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => [k, freezeClone(v)]);
}

export class InMemoryTenantDb {
  readonly tenantId: string;
  readonly databaseId: string;
  readonly #acls = new Map<string, AclRow>();
  readonly #grants = new Map<string, StoredCapabilityGrant>();

  constructor(tenantId: string, databaseId: string) {
    this.tenantId = tenantId;
    this.databaseId = databaseId;
  }

  #aclKey(wikiId: string, accountId: string): string {
    return `${wikiId}\u0000${accountId}`;
  }

  getAcl(wikiId: string, accountId: string): AclRow | undefined {
    const value = this.#acls.get(this.#aclKey(wikiId, accountId));
    return value === undefined ? undefined : freezeClone(value);
  }

  putAcl(row: AclRow): void {
    assertOperationActive();
    this.#acls.set(this.#aclKey(row.wikiId, row.accountId), freezeClone(row));
  }

  deleteAcl(wikiId: string, accountId: string): boolean {
    assertOperationActive();
    return this.#acls.delete(this.#aclKey(wikiId, accountId));
  }

  listAclByWiki(wikiId: string): AclRow[] {
    const out: AclRow[] = [];
    for (const row of this.#acls.values()) {
      if (row.wikiId === wikiId) out.push(freezeClone(row));
    }
    return out;
  }

  getGrant(grantId: string): StoredCapabilityGrant | undefined {
    const value = this.#grants.get(grantId);
    return value === undefined ? undefined : freezeClone(value);
  }

  putGrant(grant: StoredCapabilityGrant): void {
    assertOperationActive();
    this.#grants.set(grant.grantId, freezeClone(grant));
  }

  listGrantsByWiki(wikiId: string): StoredCapabilityGrant[] {
    const out: StoredCapabilityGrant[] = [];
    for (const grant of this.#grants.values()) {
      if (grant.wikiId === wikiId) out.push(freezeClone(grant));
    }
    return out;
  }

  listGrants(): StoredCapabilityGrant[] {
    return [...this.#grants.values()].map((grant) => freezeClone(grant));
  }

  snapshot(): unknown {
    return {
      tenantId: this.tenantId,
      databaseId: this.databaseId,
      acls: sortedMapEntries(this.#acls),
      grants: sortedMapEntries(this.#grants),
    };
  }
}

interface TenantDatabaseSlot {
  readonly tenantId: string;
  readonly databaseId: string;
  readonly db: InMemoryTenantDb;
}

export class InMemoryTenantDbRouter {
  readonly #byTenant = new Map<string, TenantDatabaseSlot>();
  readonly #tenantByDatabase = new Map<string, string>();
  readonly #grantTokenIndex = new Map<string, GrantTokenIndexEntry>();

  async createDatabase(tenantId: string, _region?: string): Promise<{ databaseId: string }> {
    assertOperationActive();
    if (this.#byTenant.has(tenantId)) {
      throw new Error('tenant database already exists');
    }
    const databaseId = `db-${sha256Hex(tenantId).slice(0, 16)}`;
    const db = new InMemoryTenantDb(tenantId, databaseId);
    this.#byTenant.set(tenantId, { tenantId, databaseId, db });
    this.#tenantByDatabase.set(databaseId, tenantId);
    return freezeClone({ databaseId });
  }

  attachDatabase(tenantId: string, databaseId: string, db?: InMemoryTenantDb): InMemoryTenantDb {
    assertOperationActive();
    const existing = this.#byTenant.get(tenantId);
    if (existing && existing.databaseId !== databaseId) {
      throw new Error('tenant already has a different database');
    }
    if (existing) {
      const existingDb = db ?? existing.db;
      const slot: TenantDatabaseSlot = { tenantId, databaseId, db: existingDb };
      this.#byTenant.set(tenantId, slot);
      this.#tenantByDatabase.set(databaseId, tenantId);
      return existingDb;
    }
    const existingOwner = this.#tenantByDatabase.get(databaseId);
    if (existingOwner !== undefined && existingOwner !== tenantId) {
      throw new Error('database id already attached to another tenant');
    }
    const tenantDb = db ?? new InMemoryTenantDb(tenantId, databaseId);
    this.#byTenant.set(tenantId, { tenantId, databaseId, db: tenantDb });
    this.#tenantByDatabase.set(databaseId, tenantId);
    return tenantDb;
  }

  async dropDatabase(databaseId: string): Promise<void> {
    assertOperationActive();
    const tenantId = this.#tenantByDatabase.get(databaseId);
    if (tenantId === undefined) return;
    this.#tenantByDatabase.delete(databaseId);
    this.#byTenant.delete(tenantId);
    for (const [hash, entry] of this.#grantTokenIndex.entries()) {
      if (entry.tenantId === tenantId) this.#grantTokenIndex.delete(hash);
    }
  }

  detachDatabase(databaseId: string): void {
    assertOperationActive();
    const tenantId = this.#tenantByDatabase.get(databaseId);
    if (tenantId === undefined) return;
    this.#tenantByDatabase.delete(databaseId);
    this.#byTenant.delete(tenantId);
    for (const [hash, entry] of this.#grantTokenIndex.entries()) {
      if (entry.tenantId === tenantId) this.#grantTokenIndex.delete(hash);
    }
  }

  getDatabaseId(tenantId: string): string | undefined {
    return this.#byTenant.get(tenantId)?.databaseId;
  }

  getTenantDb(tenantId: string): InMemoryTenantDb | undefined {
    return this.#byTenant.get(tenantId)?.db;
  }

  hasDatabase(databaseId: string): boolean {
    return this.#tenantByDatabase.has(databaseId);
  }

  registerGrantTokenHash(hash: string, entry: GrantTokenIndexEntry): void {
    assertOperationActive();
    this.#grantTokenIndex.set(hash, freezeClone(entry));
  }

  lookupGrantTokenHash(hash: string): GrantTokenIndexEntry | undefined {
    const value = this.#grantTokenIndex.get(hash);
    return value === undefined ? undefined : freezeClone(value);
  }

  snapshot(): unknown {
    const databases = [...this.#byTenant.values()]
      .sort((a, b) => (a.tenantId < b.tenantId ? -1 : a.tenantId > b.tenantId ? 1 : 0))
      .map((slot) => slot.db.snapshot());
    const grantIndex = sortedMapEntries(this.#grantTokenIndex);
    return { databases, grantIndex };
  }
}

export interface CreatedTenantDatabase {
  readonly databaseId: string;
  readonly tenantDb?: InMemoryTenantDb;
}

export interface ProvisioningAdapter {
  createTenantDatabase(tenantId: string, region?: string): Promise<CreatedTenantDatabase>;
  dropTenantDatabase(databaseId: string): Promise<void>;
}

export class RouterProvisioningAdapter implements ProvisioningAdapter {
  readonly #router: InMemoryTenantDbRouter;

  constructor(router: InMemoryTenantDbRouter) {
    this.#router = router;
  }

  async createTenantDatabase(tenantId: string, region?: string): Promise<CreatedTenantDatabase> {
    const created = await this.#router.createDatabase(tenantId, region);
    return {
      databaseId: created.databaseId,
      tenantDb: this.#router.getTenantDb(tenantId),
    };
  }

  async dropTenantDatabase(databaseId: string): Promise<void> {
    return this.#router.dropDatabase(databaseId);
  }
}
