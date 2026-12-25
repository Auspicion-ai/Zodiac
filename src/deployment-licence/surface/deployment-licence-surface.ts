import { types as utilTypes } from 'node:util';
import type {
  AuditDiscoveryEvidenceInput,
  AuditProcessSeamInput,
  CoordinateKeyRotationInput,
  CoordinateTenantDeletionRequestInput,
  DeploymentLicenceSurface,
  DiscoveryEvidenceVerdict,
  EscrowRelease,
  GetDeletionRotationPostureInput,
  GetKeyEscrowPostureInput,
  IdentityPort,
  KeyCustodyPort,
  KeyEscrowPosture,
  KeyRotationCoordination,
  LicenceLintReport,
  LicenceEvidenceSource,
  Outcome,
  ProcessSeamAudit,
  PublicationDeletionGateVerifier,
  RecoverEscrowKeyInput,
  RedactStructuredLogInput,
  ResolveTenantPlacementInput,
  RunLicenceLintInput,
  StructuredLogRecord,
  TenantDeletionCoordination,
  TenantPlacement,
  TenantProvisioningObservation,
  ValidateDeploymentProfileInput,
  ValidatedDeploymentProfile,
  VerifyTenantProvisioningInput,
  DeletionRotationPosture,
} from '../interface.ts';
import {
  CORRELATION_ID_BYTES_MAX,
  LOG_DETAIL_BYTES_MAX,
  REQUEST_TIMEOUT_MS,
} from '../bounds/limits.ts';
import { guardedRead, refuse } from '../errors/refusal-mapping.ts';
import { DeploymentProfileValidator } from '../profile/deployment-profile.ts';
import { ParityManifestEvaluator } from '../profile/parity-manifest.ts';
import { RestorePostureValidator } from '../profile/restore-posture.ts';
import { SourceOfferValidator } from '../profile/source-offer.ts';
import { EncryptionPostureProvider } from '../profile/encryption-posture.ts';
import { KeyHierarchyPostureProvider } from '../profile/key-hierarchy.ts';
import { InstanceRevisitPolicyProvider } from '../profile/instance-revisit.ts';
import {
  assertProductionEvidenceSource,
  type EvidenceSourceMetadata,
} from '../evidence/licence-evidence-source.ts';
import { TenantPlacementResolver } from '../tenancy/tenant-placement.ts';
import { TenantProvisioningObserver } from '../tenancy/tenant-provisioning-observer.ts';
import { EscrowOperations } from '../keys/escrow-operations.ts';
import { KeyCustodyGate } from '../keys/key-custody-gate.ts';
import { LicenceLint } from '../licence/licence-lint.ts';
import { ProcessSeamAuditor } from '../licence/process-seam-audit.ts';
import { DeletionCoordinator } from '../lifecycle/deletion-coordination.ts';
import { DiscoveryEvidenceAuditor } from '../lifecycle/discovery-evidence.ts';
import { LogRedactor, redactionRejectionDescriptor } from '../logging/redaction.ts';
import {
  emitLogRecord,
  emitRefusalLog,
  type LogSink,
} from '../logging/redaction.ts';

export interface DeploymentLicenceFaultsObject {
  isActive?(faultPoint: string): boolean;
  readonly active?: readonly string[];
}

export interface DeploymentLicenceDeps {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly evidence: LicenceEvidenceSource;
  readonly verifyPublicationDeletionGate: PublicationDeletionGateVerifier;
  readonly clock?: () => string;
  readonly logSink?: LogSink;
  readonly timeoutMs?: number;
  readonly isFaultActive?: (faultPoint: string) => boolean;
  readonly faults?: readonly string[] | DeploymentLicenceFaultsObject;
  readonly compositionMode?: 'production' | 'test';
}

function rawCtxOf(input: unknown): unknown {
  return guardedRead(input, 'ctx');
}

export class DeploymentLicenceSurfaceImpl implements DeploymentLicenceSurface {
  readonly #deps: DeploymentLicenceDeps;
  readonly #logSink: LogSink | undefined;
  readonly #timeoutMs: number;
  readonly #profileValidator: DeploymentProfileValidator;
  readonly #placementResolver: TenantPlacementResolver;
  readonly #provisioningObserver: TenantProvisioningObserver;
  readonly #escrowOperations: EscrowOperations;
  readonly #licenceLint: LicenceLint;
  readonly #processSeamAuditor: ProcessSeamAuditor;
  readonly #deletionCoordinator: DeletionCoordinator;
  readonly #discoveryAuditor: DiscoveryEvidenceAuditor;
  readonly #redactor: LogRedactor;

  constructor(deps: DeploymentLicenceDeps) {
    this.#deps = deps;
    this.#logSink = deps.logSink;
    this.#timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.#profileValidator = new DeploymentProfileValidator({
      evidence: deps.evidence,
      parity: new ParityManifestEvaluator(),
      restore: new RestorePostureValidator(),
      sourceOffer: new SourceOfferValidator(),
      encryptionPosture: new EncryptionPostureProvider(),
      keyHierarchy: new KeyHierarchyPostureProvider(),
      instanceRevisit: new InstanceRevisitPolicyProvider(),
      logSink: deps.logSink,
      timeoutMs: this.#timeoutMs,
    });
    this.#placementResolver = new TenantPlacementResolver(deps.logSink);
    this.#provisioningObserver = new TenantProvisioningObserver({
      identity: deps.identity,
      keyCustody: deps.keyCustody,
      logSink: deps.logSink,
      timeoutMs: this.#timeoutMs,
    });
    this.#escrowOperations = new EscrowOperations({
      identity: deps.identity,
      keys: new KeyCustodyGate(deps.keyCustody, this.#timeoutMs),
      logSink: deps.logSink,
      timeoutMs: this.#timeoutMs,
    });
    this.#licenceLint = new LicenceLint({
      evidence: deps.evidence,
      logSink: deps.logSink,
      timeoutMs: this.#timeoutMs,
      isFaultActive: (point) => this.#isFaultActive(point),
    });
    this.#processSeamAuditor = new ProcessSeamAuditor({
      evidence: deps.evidence,
      logSink: deps.logSink,
      timeoutMs: this.#timeoutMs,
    });
    const verifyGate: PublicationDeletionGateVerifier =
      typeof deps.verifyPublicationDeletionGate === 'function'
        ? deps.verifyPublicationDeletionGate
        : () => false;
    this.#deletionCoordinator = new DeletionCoordinator({
      identity: deps.identity,
      verifyPublicationDeletionGate: verifyGate,
      logSink: deps.logSink,
      timeoutMs: this.#timeoutMs,
    });
    this.#discoveryAuditor = new DiscoveryEvidenceAuditor(deps.logSink);
    this.#redactor = new LogRedactor({
      maxDetailBytes: LOG_DETAIL_BYTES_MAX,
      maxCorrelationIdBytes: CORRELATION_ID_BYTES_MAX,
    });
  }

  #isFaultActive(point: string): boolean {
    if (typeof this.#deps.isFaultActive === 'function') {
      try {
        if (this.#deps.isFaultActive(point)) return true;
      } catch {
        return true;
      }
    }
    const faults = this.#deps.faults;
    if (Array.isArray(faults)) {
      return (faults as readonly string[]).includes(point);
    }
    if (faults !== undefined && faults !== null && typeof faults === 'object') {
      const faultObject = faults as DeploymentLicenceFaultsObject;
      if (Array.isArray(faultObject.active)) return faultObject.active.includes(point);
      if (typeof faultObject.isActive === 'function') {
        try {
          return faultObject.isActive(point);
        } catch {
          return true;
        }
      }
    }
    const metadata = this.#deps.evidence as LicenceEvidenceSource & EvidenceSourceMetadata;
    if (typeof metadata.isFaultActive === 'function') {
      try {
        return metadata.isFaultActive(point);
      } catch {
        return true;
      }
    }
    return false;
  }

  async validateDeploymentProfile(
    input: ValidateDeploymentProfileInput,
  ): Promise<Outcome<ValidatedDeploymentProfile>> {
    try {
      return await this.#profileValidator.validate(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'deployment_profile_rejected',
        operation: 'validateDeploymentProfile',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<ValidatedDeploymentProfile>('internal_error');
    }
  }

  async resolveTenantPlacement(
    input: ResolveTenantPlacementInput,
  ): Promise<Outcome<TenantPlacement>> {
    try {
      return await this.#placementResolver.resolve(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'tenant_placement_rejected',
        operation: 'resolveTenantPlacement',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<TenantPlacement>('internal_error');
    }
  }

  async verifyTenantProvisioning(
    input: VerifyTenantProvisioningInput,
  ): Promise<Outcome<TenantProvisioningObservation>> {
    try {
      return await this.#provisioningObserver.verify(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'tenant_provisioning_rejected',
        operation: 'verifyTenantProvisioning',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<TenantProvisioningObservation>('internal_error');
    }
  }

  async getKeyEscrowPosture(
    input: GetKeyEscrowPostureInput,
  ): Promise<Outcome<KeyEscrowPosture>> {
    try {
      return await this.#escrowOperations.getPosture(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'key_posture_rejected',
        operation: 'getKeyEscrowPosture',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<KeyEscrowPosture>('internal_error');
    }
  }

  async recoverEscrowKey(input: RecoverEscrowKeyInput): Promise<Outcome<EscrowRelease>> {
    try {
      return await this.#escrowOperations.recover(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'escrow_recovery_rejected',
        operation: 'recoverEscrowKey',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<EscrowRelease>('internal_error');
    }
  }

  async coordinateKeyRotation(
    input: CoordinateKeyRotationInput,
  ): Promise<Outcome<KeyRotationCoordination>> {
    try {
      return await this.#escrowOperations.coordinateRotation(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'key_rotation_rejected',
        operation: 'coordinateKeyRotation',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<KeyRotationCoordination>('internal_error');
    }
  }

  async runLicenceLint(input: RunLicenceLintInput): Promise<Outcome<LicenceLintReport>> {
    try {
      return await this.#licenceLint.run(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'licence_lint_failed',
        operation: 'runLicenceLint',
        refusal: 'internal_error',
        detail: { stage: 'lint' },
      });
      return refuse<LicenceLintReport>('internal_error');
    }
  }

  async auditProcessSeam(input: AuditProcessSeamInput): Promise<Outcome<ProcessSeamAudit>> {
    try {
      return await this.#processSeamAuditor.audit(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'process_seam_rejected',
        operation: 'auditProcessSeam',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<ProcessSeamAudit>('internal_error');
    }
  }

  async getDeletionRotationPosture(
    input: GetDeletionRotationPostureInput,
  ): Promise<Outcome<DeletionRotationPosture>> {
    try {
      return await this.#deletionCoordinator.getPosture(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'deletion_posture_rejected',
        operation: 'getDeletionRotationPosture',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<DeletionRotationPosture>('internal_error');
    }
  }

  async coordinateTenantDeletionRequest(
    input: CoordinateTenantDeletionRequestInput,
  ): Promise<Outcome<TenantDeletionCoordination>> {
    try {
      return await this.#deletionCoordinator.coordinateRequest(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'deletion_request_rejected',
        operation: 'coordinateTenantDeletionRequest',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<TenantDeletionCoordination>('internal_error');
    }
  }

  async auditDiscoveryEvidence(
    input: AuditDiscoveryEvidenceInput,
  ): Promise<Outcome<DiscoveryEvidenceVerdict>> {
    try {
      return await this.#discoveryAuditor.audit(input);
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'discovery_evidence_rejected',
        operation: 'auditDiscoveryEvidence',
        refusal: 'internal_error',
        detail: { stage: 'shape' },
      });
      return refuse<DiscoveryEvidenceVerdict>('internal_error');
    }
  }

  async redactStructuredLog(
    input: RedactStructuredLogInput,
  ): Promise<Outcome<StructuredLogRecord>> {
    try {
      const result = await this.#redactor.redact(input);
      if (result.ok) {
        emitLogRecord(this.#logSink, result.value);
        return result;
      }
      const descriptor = redactionRejectionDescriptor(result);
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: descriptor.event,
        operation: 'redactStructuredLog',
        refusal: result.refusal,
        field: descriptor.field,
        detail: descriptor.detail,
      });
      return result;
    } catch {
      emitRefusalLog(this.#logSink, rawCtxOf(input), {
        event: 'log_record_rejected',
        operation: 'redactStructuredLog',
        refusal: 'internal_error',
        field: 'record',
        detail: { stage: 'schema' },
      });
      return refuse<StructuredLogRecord>('internal_error', { field: 'record' });
    }
  }
}

export function createDeploymentLicenceSurface(
  deps: DeploymentLicenceDeps,
): DeploymentLicenceSurface {
  return new DeploymentLicenceSurfaceImpl(deps);
}

function snapshotProductionDeps(
  deps: unknown,
): Record<string, unknown> | undefined {
  if (deps === null || typeof deps !== 'object') return undefined;
  if (utilTypes.isProxy(deps)) return undefined;
  try {
    const proto = Object.getPrototypeOf(deps) as unknown;
    if (proto !== Object.prototype && proto !== null) return undefined;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(deps as Record<string, unknown>)) {
      const descriptor = Object.getOwnPropertyDescriptor(
        deps as Record<string, unknown>,
        key,
      );
      if (descriptor === undefined) return undefined;
      if ('value' in descriptor) {
        Object.defineProperty(out, key, {
          value: descriptor.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        continue;
      }
      if (typeof descriptor.get === 'function') {
        // Read the accessor at most once, then fail closed: an accessor-backed
        // production dependency snapshot is never a trusted plain-data value.
        try {
          descriptor.get.call(deps);
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
    return out;
  } catch {
    return undefined;
  }
}

export function createProductionDeploymentLicenceSurface(
  deps: DeploymentLicenceDeps,
): Outcome<DeploymentLicenceSurface> {
  const snapshot = snapshotProductionDeps(deps);
  if (snapshot === undefined) {
    return refuse<DeploymentLicenceSurface>('internal_error', { field: 'evidence' });
  }
  const evidence = snapshot.evidence as LicenceEvidenceSource;
  const guard = assertProductionEvidenceSource(evidence);
  if (!guard.ok) return guard;
  const validatedDeps = { ...snapshot, evidence } as unknown as DeploymentLicenceDeps;
  return { ok: true, value: new DeploymentLicenceSurfaceImpl(validatedDeps) };
}
