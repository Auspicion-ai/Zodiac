import type { InstanceRevisitPolicy } from '../interface.ts';
import { deepFreeze } from '../bounds/freeze.ts';

export class InstanceRevisitPolicyProvider {
  accepted(): InstanceRevisitPolicy {
    return deepFreeze({
      currentShape: 'one_database_per_tenant_shared_cluster',
      revisitTrigger: 'tenant_requires_own_region_and_own_blast_radius',
      revisitOwner: 'deployment-licence',
      instanceProvisionedInP1: false,
    });
  }
}

export const ACCEPTED_INSTANCE_REVISIT_POLICY: InstanceRevisitPolicy = deepFreeze({
  currentShape: 'one_database_per_tenant_shared_cluster',
  revisitTrigger: 'tenant_requires_own_region_and_own_blast_radius',
  revisitOwner: 'deployment-licence',
  instanceProvisionedInP1: false,
});
