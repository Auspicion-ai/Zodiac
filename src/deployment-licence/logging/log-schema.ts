import type { DeploymentLogEvent, LogLevel, RedactedDetail } from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { isSafeLogicalId } from '../errors/refusal-mapping.ts';

export const DEPLOYMENT_LOG_LEVELS: readonly LogLevel[] = Object.freeze([
  'debug',
  'info',
  'warn',
  'error',
]);

export const DEPLOYMENT_LOG_EVENTS: readonly DeploymentLogEvent[] = Object.freeze([
  'deployment_profile_rejected',
  'deployment_profile_validated',
  'tenant_placement_rejected',
  'tenant_provisioning_rejected',
  'key_posture_rejected',
  'escrow_recovery_rejected',
  'key_rotation_rejected',
  'licence_lint_failed',
  'licence_lint_passed',
  'process_seam_rejected',
  'deletion_posture_rejected',
  'deletion_request_rejected',
  'discovery_evidence_rejected',
  'log_record_rejected',
  'operator_surface_rejected',
]);

export const DEPLOYMENT_OPERATIONS: readonly string[] = Object.freeze([
  'validateDeploymentProfile',
  'resolveTenantPlacement',
  'verifyTenantProvisioning',
  'getKeyEscrowPosture',
  'recoverEscrowKey',
  'coordinateKeyRotation',
  'runLicenceLint',
  'auditProcessSeam',
  'getDeletionRotationPosture',
  'coordinateTenantDeletionRequest',
  'auditDiscoveryEvidence',
  'redactStructuredLog',
]);

export interface LogRedactorLimits {
  readonly maxDetailBytes: number;
  readonly maxCorrelationIdBytes: number;
}

type FieldRule =
  | { readonly kind: 'enum'; readonly values: readonly string[] }
  | { readonly kind: 'safeLogicalId' }
  | { readonly kind: 'nonNegativeInt' }
  | { readonly kind: 'licenceClass' }
  | { readonly kind: 'processSeamField' };

interface EventSchema {
  readonly required: Readonly<Record<string, FieldRule>>;
  readonly optional: Readonly<Record<string, FieldRule>>;
}

const stageRule = (values: readonly string[]): FieldRule => ({ kind: 'enum', values });

const EVENT_SCHEMAS: Readonly<Record<DeploymentLogEvent, EventSchema>> = {
  deployment_profile_rejected: {
    required: {
      stage: stageRule([
        'shape',
        'licence',
        'notice',
        'sourceOffer',
        'process',
        'parity',
        'backend',
        'region',
        'restore',
        'discovery',
        'surface',
      ]),
    },
    optional: {},
  },
  deployment_profile_validated: {
    required: {
      stage: stageRule(['profile']),
      parity: stageRule(['verified']),
    },
    optional: {},
  },
  tenant_placement_rejected: {
    required: { stage: stageRule(['shape', 'region', 'profile']) },
    optional: {},
  },
  tenant_provisioning_rejected: {
    required: { stage: stageRule(['shape', 'authority', 'tenantState', 'region', 'key']) },
    optional: {},
  },
  key_posture_rejected: {
    required: { stage: stageRule(['shape', 'authority', 'key']) },
    optional: {},
  },
  escrow_recovery_rejected: {
    required: {
      stage: stageRule(['shape', 'authority', 'factor', 'key', 'unwrap']),
    },
    optional: {},
  },
  key_rotation_rejected: {
    required: { stage: stageRule(['shape', 'authority', 'key']) },
    optional: {},
  },
  licence_lint_failed: {
    required: {
      stage: stageRule([
        'census',
        'productLicence',
        'dependencies',
        'engine',
        'notice',
        'sourceOffer',
        'lint',
      ]),
    },
    optional: {
      dependencyId: { kind: 'safeLogicalId' },
      licenceClass: { kind: 'licenceClass' },
    },
  },
  licence_lint_passed: {
    required: {
      stage: stageRule(['lint']),
      checkedDependencies: { kind: 'nonNegativeInt' },
    },
    optional: {},
  },
  process_seam_rejected: {
    required: {
      stage: stageRule(['shape', 'launch', 'moduleGraph', 'processInspection']),
    },
    optional: {
      field: { kind: 'processSeamField' },
    },
  },
  deletion_posture_rejected: {
    required: {
      stage: stageRule(['shape', 'authority', 'tenant', 'publicationGate']),
    },
    optional: {},
  },
  deletion_request_rejected: {
    required: {
      stage: stageRule(['shape', 'authority', 'publicationGate', 'identityRequest']),
    },
    optional: {},
  },
  discovery_evidence_rejected: {
    required: {
      stage: stageRule([
        'shape',
        'advertisement',
        'withdrawal',
        'flagConsultation',
        'localOptOut',
      ]),
    },
    optional: {},
  },
  log_record_rejected: {
    required: { stage: stageRule(['schema', 'detail', 'size', 'redaction']) },
    optional: {},
  },
  operator_surface_rejected: {
    required: { stage: stageRule(['surface']) },
    optional: {},
  },
};

export function isDeploymentLogEvent(value: unknown): value is DeploymentLogEvent {
  return typeof value === 'string' && (DEPLOYMENT_LOG_EVENTS as readonly string[]).includes(value);
}

export function isDeploymentOperation(value: unknown): value is string {
  return typeof value === 'string' && DEPLOYMENT_OPERATIONS.includes(value);
}

export function isDeploymentLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (DEPLOYMENT_LOG_LEVELS as readonly string[]).includes(value);
}

function validateRule(rule: FieldRule, value: unknown): string | number | undefined {
  switch (rule.kind) {
    case 'enum': {
      if (typeof value !== 'string' || !rule.values.includes(value)) return undefined;
      // Return the literal from the allowlist, never the caller's string instance.
      return rule.values.find((candidate) => candidate === value);
    }
    case 'licenceClass': {
      if (value !== 'open' && value !== 'non_open') return undefined;
      return value;
    }
    case 'processSeamField': {
      const allowed = [
        'linkedImport',
        'importedModuleIds',
        'separateProcess',
        'unmodified',
        'wireContractOnly',
        'engine',
      ] as const;
      if (typeof value !== 'string') return undefined;
      return allowed.find((candidate) => candidate === value);
    }
    case 'safeLogicalId': {
      if (!isSafeLogicalId(value, 64)) return undefined;
      return value;
    }
    case 'nonNegativeInt': {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return undefined;
      if (!Number.isSafeInteger(value)) return undefined;
      return value;
    }
  }
}

export interface DetailValidationResult {
  readonly ok: boolean;
  readonly detail?: RedactedDetail;
}

export function validateAllowlistedDetail(
  event: DeploymentLogEvent,
  detail: unknown,
): DetailValidationResult {
  const schema = EVENT_SCHEMAS[event];
  if (!isPlainObject(detail)) return { ok: false };
  if (Object.getOwnPropertySymbols(detail).length > 0) return { ok: false };
  const keys = Object.keys(detail);
  for (const key of keys) {
    if (!Object.hasOwn(schema.required, key) && !Object.hasOwn(schema.optional, key)) {
      return { ok: false };
    }
  }
  const out: Record<string, string | number> = {};
  for (const [key, rule] of Object.entries(schema.required)) {
    if (!Object.hasOwn(detail, key)) return { ok: false };
    const validated = validateRule(rule, detail[key]);
    if (validated === undefined) return { ok: false };
    out[key] = validated;
  }
  for (const [key, rule] of Object.entries(schema.optional)) {
    if (!Object.hasOwn(detail, key)) continue;
    const rawValue = detail[key];
    if (rawValue === undefined) continue;
    const validated = validateRule(rule, rawValue);
    if (validated === undefined) return { ok: false };
    out[key] = validated;
  }
  return { ok: true, detail: out };
}

export function buildDetailForEvent(
  event: DeploymentLogEvent,
  detail: RedactedDetail,
): RedactedDetail | undefined {
  const result = validateAllowlistedDetail(event, detail);
  return result.ok ? result.detail : undefined;
}
