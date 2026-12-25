import type { RepositoryKeyHierarchyPosture } from '../interface.ts';
import { deepFreeze } from '../bounds/freeze.ts';

export class KeyHierarchyPostureProvider {
  accepted(): RepositoryKeyHierarchyPosture {
    return deepFreeze({
      hierarchy: 'per_wiki_repository_key_hierarchy',
      masterKey: 'deployment_repository_master',
      perWikiDataKey: 'per_wiki_data_key',
      clientLevels: 'client_owned',
      escrowWrappedRelease: 'owner_second_factor',
      publicLevel: 'public_managed_explicit',
      backupMaterialAccess: 'scoped_key_custody_capability',
      rawKeysNeverLogged: true,
    });
  }
}
