import { isPlainObject } from '../../shared/validation.ts';
import type {
  DeploymentLicenceSurface,
  DeploymentProfileInput,
  ValidatedDeploymentProfile,
  ProcessSeamAudit,
  LicenceLintReport,
} from '../../deployment-licence/interface.ts';
import type {
  ComposeDeploymentChecksInput,
  DeploymentChecksResult,
} from '../ports/composition-operations.ts';
import type { OperationContext, Outcome, ParsedServiceRequest } from '../ports/service-surface-port.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import { normalizePort, ok, refuse, safeRecord } from './shared.ts';

const PROFILE_ALLOWED = [
  'profileId',
  'mode',
  'licence',
  'noticeRef',
  'sourceOfferRef',
  'gnosisProcess',
  'backupBackend',
  'regionPolicy',
  'restorePosture',
  'discoveryPosture',
  'parity',
];

function isSafeLogicalRef(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (Buffer.byteLength(value, 'utf8') > 256) return false;
  if (/[\\/]|\.\.|\0|\r|\n/.test(value)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(value);
}

function validateInternalCtx(value: unknown): Outcome<OperationContext> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'ctx' });
  const ctx = value as Record<string, unknown>;
  if (
    typeof ctx.requestId !== 'string' ||
    ctx.requestId.length === 0 ||
    typeof ctx.correlationId !== 'string' ||
    ctx.correlationId.length === 0
  ) {
    return refuse('validation_error', { field: 'ctx' });
  }
  if (ctx.surface !== 'internal') {
    return refuse('validation_error', { field: 'surface' });
  }
  return ok(value as unknown as OperationContext);
}

function validateProfileInput(value: unknown): Outcome<DeploymentProfileInput> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'profile' });
  const p = value as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!PROFILE_ALLOWED.includes(key)) return refuse('validation_error', { field: key });
  }
  if (!isSafeLogicalRef(p.profileId)) return refuse('validation_error', { field: 'profileId' });
  if (p.sourceOfferRef !== undefined && !isSafeLogicalRef(p.sourceOfferRef)) {
    return refuse('validation_error', { field: 'sourceOfferRef' });
  }
  if (p.noticeRef !== undefined && !isSafeLogicalRef(p.noticeRef)) {
    return refuse('validation_error', { field: 'noticeRef' });
  }
  if (p.mode !== 'managed' && p.mode !== 'self_instantiated') {
    return refuse('validation_error', { field: 'mode' });
  }
  if (typeof p.licence !== 'string') return refuse('validation_error', { field: 'licence' });
  if (!isPlainObject(p.gnosisProcess)) return refuse('validation_error', { field: 'gnosisProcess' });
  if (typeof p.backupBackend !== 'string') return refuse('validation_error', { field: 'backupBackend' });
  if (!isPlainObject(p.regionPolicy)) return refuse('validation_error', { field: 'regionPolicy' });
  const regionPolicy = p.regionPolicy as Record<string, unknown>;
  for (const key of Object.keys(regionPolicy)) {
    if (key !== 'defaultRegion' && key !== 'allowedRegions') {
      return refuse('validation_error', { field: 'regionPolicy' });
    }
  }
  if (
    !Array.isArray(regionPolicy.allowedRegions) ||
    !regionPolicy.allowedRegions.every((r) => isSafeLogicalRef(r))
  ) {
    return refuse('validation_error', { field: 'regionPolicy' });
  }
  if (regionPolicy.defaultRegion !== undefined && !isSafeLogicalRef(regionPolicy.defaultRegion)) {
    return refuse('validation_error', { field: 'regionPolicy' });
  }
  if (!isPlainObject(p.restorePosture)) return refuse('validation_error', { field: 'restorePosture' });
  if (!isPlainObject(p.discoveryPosture)) return refuse('validation_error', { field: 'discoveryPosture' });
  if (!Array.isArray(p.parity)) return refuse('validation_error', { field: 'parity' });
  return ok(value as unknown as DeploymentProfileInput);
}

export class DeploymentOrchestrator {
  readonly deployment: DeploymentLicenceSurface;
  readonly log: RedactedLogEmitter;

  constructor(deployment: DeploymentLicenceSurface, log: RedactedLogEmitter) {
    this.deployment = deployment;
    this.log = log;
  }

  async composeDeploymentChecks(input: ComposeDeploymentChecksInput): Promise<Outcome<DeploymentChecksResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    for (const key of Object.keys(r)) {
      if (key !== 'ctx' && key !== 'profile') {
        return refuse('validation_error', { field: key });
      }
    }
    const ctx = validateInternalCtx(r.ctx);
    if (!ctx.ok) return ctx;
    const profile = validateProfileInput(r.profile);
    if (!profile.ok) return profile;
    const validated = normalizePort<ValidatedDeploymentProfile>(
      await this.deployment.validateDeploymentProfile({
        ctx: ctx.value,
        profile: profile.value,
      }),
    );
    if (!validated.ok) return validated;
    const seam = normalizePort<ProcessSeamAudit>(
      await this.deployment.auditProcessSeam({
        ctx: ctx.value,
        profile: validated.value,
      }),
    );
    if (!seam.ok) return seam;
    const lint = normalizePort<LicenceLintReport>(
      await this.deployment.runLicenceLint({ ctx: ctx.value }),
    );
    if (!lint.ok) return lint;
    return ok({
      profile: validated.value,
      processSeam: seam.value,
      licenceLint: lint.value,
    });
  }

  async validateProfile(input: { readonly ctx: OperationContext; readonly profile: DeploymentProfileInput }): Promise<Outcome<ValidatedDeploymentProfile>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    for (const key of Object.keys(r)) {
      if (key !== 'ctx' && key !== 'profile') return refuse('validation_error', { field: key });
    }
    const ctx = validateInternalCtx(r.ctx);
    if (!ctx.ok) return ctx;
    const profile = validateProfileInput(r.profile);
    if (!profile.ok) return profile;
    return normalizePort<ValidatedDeploymentProfile>(
      await this.deployment.validateDeploymentProfile({
        ctx: ctx.value,
        profile: profile.value,
      }),
    );
  }

  async auditProcessSeam(input: {
    readonly ctx: OperationContext;
    readonly profile: ValidatedDeploymentProfile;
  }): Promise<Outcome<ProcessSeamAudit>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    for (const key of Object.keys(r)) {
      if (key !== 'ctx' && key !== 'profile') return refuse('validation_error', { field: key });
    }
    const ctx = validateInternalCtx(r.ctx);
    if (!ctx.ok) return ctx;
    if (!isPlainObject(r.profile)) return refuse('validation_error', { field: 'profile' });
    return normalizePort<ProcessSeamAudit>(
      await this.deployment.auditProcessSeam({
        ctx: ctx.value,
        profile: r.profile as unknown as ValidatedDeploymentProfile,
      }),
    );
  }

  async runLicenceLint(input: { readonly ctx: OperationContext }): Promise<Outcome<LicenceLintReport>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    for (const key of Object.keys(r)) {
      if (key !== 'ctx') return refuse('validation_error', { field: key });
    }
    const ctx = validateInternalCtx(r.ctx);
    if (!ctx.ok) return ctx;
    return normalizePort<LicenceLintReport>(
      await this.deployment.runLicenceLint({ ctx: ctx.value }),
    );
  }
}

export type { ParsedServiceRequest };
