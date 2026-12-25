import type { IdentityPort } from './ports/identity-port.ts';
import type { KeyCustodyPort } from './ports/key-custody-port.ts';
import {
  buildIdentityTenancy,
  validateIdentityTenancyConfig,
  type IdentityTenancyConfigDiagnostics,
  type IdentityTenancyOptions,
} from './wiring.ts';

export type {
  IdentityTenancyOptions,
  OidcProviderConfig,
  OperatorSeed,
} from './wiring.ts';
export type { RegionPolicy } from './tenancy/provisioning.ts';
export type { OidcCallbackVerifier, OidcVerifierResult, OidcVerifiedClaims } from './auth/oidc-relying-party.ts';
export type { SecondFactorVerifier } from './auth/second-factor.ts';
export type { ProvisioningAdapter, CreatedTenantDatabase } from './storage/tenant-db.ts';
export type { FaultInjector } from './guards.ts';
export { validateIdentityTenancyConfig };
export type { IdentityTenancyConfigDiagnostics };

export interface IdentityTenancyPorts {
  readonly identityPort: IdentityPort;
  readonly keyCustodyPort: KeyCustodyPort;
}

/**
 * Public production entry point for identity-tenancy.
 *
 * Import boundary: sibling components may import only this module's
 * `createIdentityTenancy`/`validateIdentityTenancyConfig` API and the
 * type-only contracts in `ports/`. Internal modules (wiring, storage, auth,
 * authority, capability, keys, tenancy, logging, guards) are not a public
 * surface and must not be imported by sibling components.
 */
export async function createIdentityTenancy(
  options: IdentityTenancyOptions = {},
): Promise<IdentityTenancyPorts> {
  const diagnostics = validateIdentityTenancyConfig(options);
  if (!diagnostics.ok) {
    throw new Error(`identity-tenancy configuration invalid: ${diagnostics.errors.join('; ')}`);
  }
  const internal = await buildIdentityTenancy(options);
  return {
    identityPort: internal.identityPort,
    keyCustodyPort: internal.keyCustodyPort,
  };
}
