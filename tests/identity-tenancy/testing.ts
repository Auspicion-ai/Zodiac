import {
  buildIdentityTenancy,
  type IdentityTenancyInternal,
  type IdentityTenancyOptions,
  type IdentityTenancyTestOptions,
} from '../../src/identity-tenancy/wiring.ts';

export type { IdentityTenancyInternal, IdentityTenancyOptions, IdentityTenancyTestOptions };

export async function createIdentityTenancyTesting(
  options: IdentityTenancyOptions & IdentityTenancyTestOptions = {},
): Promise<IdentityTenancyInternal> {
  return buildIdentityTenancy(options);
}
