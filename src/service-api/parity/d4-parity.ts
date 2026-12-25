import type {
  D4ParityEntry,
  ExternalOperationContext,
  Outcome,
  ParitySurfaceReport,
  ServiceOperationId,
} from '../ports/service-surface-port.ts';
import type {
  ParityManifestEntry,
  P1Feature,
  ValidatedDeploymentProfile,
} from '../../deployment-licence/interface.ts';
import { RouteRegistry } from '../transport/route-registry.ts';
import { SecurityCarveoutClassifier } from '../auth/security-carveout.ts';
import { ok } from '../composition/shared.ts';

const P1_FEATURES: readonly P1Feature[] = [
  'backup',
  'remote_search',
  'cross_wiki_interlinking',
  'publication',
  'discovery',
];

function defaultFeatureParity(): readonly ParityManifestEntry[] {
  return P1_FEATURES.map((feature) => ({
    feature,
    managed: 'available' as const,
    selfInstantiated: 'available' as const,
  }));
}

function entriesFromRegistry(
  registry: readonly D4ParityEntry[] | RouteRegistry | undefined,
): readonly D4ParityEntry[] {
  if (!registry) return new RouteRegistry().entries();
  if (Array.isArray(registry)) return registry;
  const maybeEntries = (registry as { entries?: () => readonly D4ParityEntry[] }).entries;
  if (typeof maybeEntries === 'function') {
    return maybeEntries.call(registry);
  }
  return [];
}

export class D4Parity {
  readonly profile: ValidatedDeploymentProfile | null;
  readonly registry: readonly D4ParityEntry[] | RouteRegistry | undefined;
  readonly classifier = new SecurityCarveoutClassifier();

  constructor(
    profile: ValidatedDeploymentProfile | null,
    registry?: readonly D4ParityEntry[] | RouteRegistry,
  ) {
    this.profile = profile;
    this.registry = registry;
  }

  entries(): readonly D4ParityEntry[] {
    return entriesFromRegistry(this.registry);
  }

  isSecurityCarveOut(operation: ServiceOperationId | string): boolean {
    const entry = this.entries().find((e) => e.operationClass === operation);
    if (entry) return entry.mcpForm === 'not_available_security_carve_out';
    return this.classifier.isSecurityConfiguration(operation);
  }

  report(_ctx: ExternalOperationContext): Outcome<ParitySurfaceReport> {
    const featureParity =
      this.profile && Array.isArray(this.profile.parityManifest) && this.profile.parityManifest.length > 0
        ? this.profile.parityManifest
        : defaultFeatureParity();
    return ok({
      deploymentMode: this.profile?.mode ?? 'self_instantiated',
      licence: 'AGPL-3.0-only',
      featureParity,
      d4: this.entries(),
      securityCarveOutRule: 'security_configuration_has_no_mcp_form',
      securityCarveOutRefusal: 'mcp_not_available',
      externalSurfaceStatus: 'enumerated_final',
    });
  }
}
