import type {
  OperationContext,
  Outcome,
  ResolveTenantPlacementInput,
  SafeRegion,
  TenantPlacement,
} from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { deepFreeze } from '../bounds/freeze.ts';
import {
  isSafeField,
  isSafeRegion,
  ok,
  refuse,
  safeObjectSnapshot,
} from '../errors/refusal-mapping.ts';
import { isValidatedDeploymentProfile } from '../profile/deployment-profile.ts';
import { ACCEPTED_INSTANCE_REVISIT_POLICY } from '../profile/instance-revisit.ts';
import {
  emitRefusalLog,
  validateOperationContext,
  type LogSink,
} from '../logging/redaction.ts';

const issuedPlacements = new WeakSet<object>();

export function isTenantPlacement(value: unknown): value is TenantPlacement {
  if (!isPlainObject(value)) return false;
  if (!issuedPlacements.has(value)) return false;
  if (value.__brand !== 'TenantPlacement') return false;
  if (value.region !== undefined && !isSafeRegion(value.region)) return false;
  if (typeof value.regionPolicyDigest !== 'string' || value.regionPolicyDigest.length === 0) {
    return false;
  }
  if (value.databaseIsolation !== 'one_database_per_tenant_shared_cluster') return false;
  const policy = value.instanceRevisitPolicy;
  if (!isPlainObject(policy)) return false;
  return (
    policy.currentShape === 'one_database_per_tenant_shared_cluster' &&
    policy.revisitTrigger === 'tenant_requires_own_region_and_own_blast_radius' &&
    policy.revisitOwner === 'deployment-licence' &&
    policy.instanceProvisionedInP1 === false
  );
}

export class TenantPlacementResolver {
  readonly #logSink: LogSink | undefined;

  constructor(logSink?: LogSink) {
    this.#logSink = logSink;
  }

  async resolve(input: ResolveTenantPlacementInput): Promise<Outcome<TenantPlacement>> {
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: true });
    const fail = (
      refusal: 'validation_error' | 'forbidden',
      field: string,
      stage: 'shape' | 'region' | 'profile' | 'surface',
      subject?: string,
    ): Outcome<TenantPlacement> => {
      emitRefusalLog(this.#logSink, rawCtx, {
        event: stage === 'surface' ? 'operator_surface_rejected' : 'tenant_placement_rejected',
        operation: 'resolveTenantPlacement',
        refusal,
        field,
        ...(subject !== undefined ? { subject } : {}),
        detail: { stage: stage === 'surface' ? 'surface' : stage },
      });
      return refuse<TenantPlacement>(refusal, {
        field,
        ...(subject !== undefined ? { subject } : {}),
      });
    };

    if (!ctxResult.ok) {
      if (ctxResult.reason === 'surface') {
        return fail('forbidden', 'ctx.surface', 'surface');
      }
      return fail('validation_error', ctxResult.field, 'shape');
    }
    if (!inputRecord) {
      return fail('validation_error', 'ctx', 'shape');
    }
    const extraKey = Object.keys(inputRecord).find(
      (key) => key !== 'ctx' && key !== 'profile' && key !== 'requestedRegion',
    );
    if (extraKey !== undefined) {
      return fail(
        'validation_error',
        isSafeField(extraKey) ? extraKey : 'profile',
        'shape',
      );
    }
    if (!Object.hasOwn(inputRecord, 'profile')) {
      return fail('validation_error', 'profile', 'shape');
    }
    if (!isValidatedDeploymentProfile(inputRecord.profile)) {
      return fail('validation_error', 'profile', 'profile');
    }
    const profile = inputRecord.profile;
    const hasRequested = Object.hasOwn(inputRecord, 'requestedRegion');
    let requestedRegion: SafeRegion | undefined;
    if (hasRequested && inputRecord.requestedRegion !== undefined) {
      const rawRegion = inputRecord.requestedRegion;
      if (typeof rawRegion !== 'string' || !isSafeRegion(rawRegion)) {
        return fail('validation_error', 'requestedRegion', 'shape');
      }
      if (!profile.regionPolicy.allowedRegions.includes(rawRegion)) {
        return fail('validation_error', 'region', 'region');
      }
      requestedRegion = rawRegion;
    }
    const region: SafeRegion | undefined =
      requestedRegion ?? profile.regionPolicy.defaultRegion;
    const placement: TenantPlacement = deepFreeze({
      __brand: 'TenantPlacement',
      ...(region !== undefined ? { region } : {}),
      regionPolicyDigest: profile.regionPolicy.policyDigest,
      databaseIsolation: 'one_database_per_tenant_shared_cluster',
      instanceRevisitPolicy: {
        ...ACCEPTED_INSTANCE_REVISIT_POLICY,
      },
    });
    issuedPlacements.add(placement);
    return ok(placement);
  }
}

export type { OperationContext };
