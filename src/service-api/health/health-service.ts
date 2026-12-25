import type {
  ValidatedDeploymentProfile,
  ProcessSeamAudit,
} from '../../deployment-licence/interface.ts';
import type {
  Clock,
  DependencyHealth,
  ExternalOperationContext,
  Outcome,
  ServiceDependencyName,
  ServiceHealth,
  ServiceReadiness,
} from '../ports/service-surface-port.ts';
import { ok } from '../composition/shared.ts';

export const SERVICE_DEPENDENCY_NAMES: readonly ServiceDependencyName[] = [
  'identity-tenancy',
  'gnosis-sync',
  'backup',
  'catalog',
  'publication',
  'interlink',
  'deployment-licence',
];

type DependencyState = DependencyHealth['state'];

export class ReadinessStore {
  readonly #states: Map<ServiceDependencyName, DependencyHealth> = new Map();

  constructor(initial?: Partial<Record<ServiceDependencyName, DependencyHealth>>) {
    if (initial) {
      for (const name of SERVICE_DEPENDENCY_NAMES) {
        const entry = initial[name];
        if (entry && typeof entry === 'object') {
          this.set(name, entry.state, entry.lastRefusal);
        }
      }
    }
  }

  set(name: ServiceDependencyName, state: DependencyState, lastRefusal?: DependencyHealth['lastRefusal']): void {
    if (!SERVICE_DEPENDENCY_NAMES.includes(name)) return;
    this.#states.set(name, {
      state,
      ...(lastRefusal !== undefined ? { lastRefusal } : {}),
    });
  }

  get(name: ServiceDependencyName): DependencyHealth | undefined {
    return this.#states.get(name);
  }

  snapshot(defaultState: DependencyState): Readonly<Record<ServiceDependencyName, DependencyHealth>> {
    const out: Partial<Record<ServiceDependencyName, DependencyHealth>> = {};
    for (const name of SERVICE_DEPENDENCY_NAMES) {
      out[name] = this.#states.get(name) ?? { state: defaultState };
    }
    return out as Readonly<Record<ServiceDependencyName, DependencyHealth>>;
  }
}

function nowIso(clock: Clock): string {
  try {
    const value = clock.now() as unknown;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'string' && value.length > 0) return value;
  } catch {
    // fallthrough
  }
  return new Date().toISOString();
}

function postureValid(
  profile: ValidatedDeploymentProfile | null,
  seamAudit: ProcessSeamAudit | null,
): { readonly profileValid: boolean; readonly seamValid: boolean } {
  const profileValid = profile !== null && typeof profile === 'object';
  const seamValid =
    seamAudit !== null &&
    typeof seamAudit === 'object' &&
    seamAudit.seam === 'separate_unmodified_process';
  return { profileValid, seamValid };
}

export class HealthService {
  readonly profile: ValidatedDeploymentProfile | null;
  readonly seamAudit: ProcessSeamAudit | null;
  readonly readinessStore: ReadinessStore;
  readonly clock: Clock;

  constructor(
    profile: ValidatedDeploymentProfile | null,
    seamAudit: ProcessSeamAudit | null,
    readiness: ReadinessStore,
    clock: Clock,
  ) {
    this.profile = profile;
    this.seamAudit = seamAudit;
    this.readinessStore = readiness;
    this.clock = clock;
  }

  health(_ctx: ExternalOperationContext): Outcome<ServiceHealth> {
    const { profileValid, seamValid } = postureValid(this.profile, this.seamAudit);
    const valid = profileValid && seamValid;
    const dependencies = this.readinessStore.snapshot(valid ? 'ready' : 'configured');
    const degraded = SERVICE_DEPENDENCY_NAMES.some((name) => {
      const state = dependencies[name].state;
      return state === 'degraded' || state === 'unavailable';
    });
    const status: 'ok' | 'degraded' = valid && !degraded ? 'ok' : 'degraded';
    return ok({
      status,
      checkedAt: nowIso(this.clock),
      deploymentMode: this.profile?.mode ?? 'self_instantiated',
      parityClass: 'P1-PARITY',
      dependencies,
    });
  }

  readiness(_ctx: ExternalOperationContext): Outcome<ServiceReadiness> {
    const { profileValid, seamValid } = postureValid(this.profile, this.seamAudit);
    const dependencies = this.readinessStore.snapshot(profileValid && seamValid ? 'ready' : 'configured');
    const unavailable = SERVICE_DEPENDENCY_NAMES.some(
      (name) => dependencies[name].state === 'unavailable',
    );
    return ok({
      ready: profileValid && seamValid && !unavailable,
      checkedAt: nowIso(this.clock),
      profileValid,
      processSeam: seamValid ? 'separate_unmodified_process' : 'invalid',
      dependencies,
    });
  }

  readinessReport(ctx: ExternalOperationContext): Outcome<ServiceReadiness> {
    return this.readiness(ctx);
  }
}
