import type {
  CoordinateTenantDeletionRequestInput,
  DeletionRotationPosture,
  DeletionSweepTarget,
  DeploymentRefusalName,
  GetDeletionRotationPostureInput,
  IdentityPort,
  Outcome,
  PublicationDeletionGate,
  PublicationDeletionGateVerifier,
  SafeLogicalId,
  TenantDeletionCoordination,
  TenantRecord,
} from '../interface.ts';
import {
  REQUEST_TIMEOUT_MS,
  RETENTION_WINDOW_DAYS,
  createOperationDeadline,
} from '../bounds/limits.ts';
import {
  isSafeField,
  isSafeLogicalId,
  ok,
  refuse,
  safeFieldName,
  safeObjectSnapshot,
} from '../errors/refusal-mapping.ts';
import { AuthorityGate, validateResolvedAuthority } from '../authority/authority-gate.ts';
import { isValidatedDeploymentProfile } from '../profile/deployment-profile.ts';
import { KeyHierarchyPostureProvider } from '../profile/key-hierarchy.ts';
import { isValidTenantRecordShape } from '../tenancy/tenant-record-shape.ts';
import {
  emitRefusalLog,
  validateOperationContext,
  type LogSink,
} from '../logging/redaction.ts';

export interface DeletionCoordinationDeps {
  readonly identity: IdentityPort;
  readonly verifyPublicationDeletionGate: PublicationDeletionGateVerifier;
  readonly logSink?: LogSink;
  readonly timeoutMs?: number;
}

const ROTATION_SEQUENCE: readonly ['hard_delete', 'key_rotation', 'repository_rotation'] =
  Object.freeze(['hard_delete', 'key_rotation', 'repository_rotation']);

const SWEEP_TARGETS: readonly DeletionSweepTarget[] = Object.freeze([
  'catalog_projections',
  'indexes',
  'caches',
  'solomon_advertisements',
  'interlinks',
  'backup_generations',
]);

export function buildDeletionRotationPosture(
  tenant: TenantRecord,
  tenantId: SafeLogicalId,
): DeletionRotationPosture {
  return {
    tenantId,
    tenantState: tenant.state,
    deletionProof: 'drop_tenant_database',
    databaseDropProvable: tenant.state === 'deleted',
    retentionWindowDays: RETENTION_WINDOW_DAYS,
    retentionWindowConfigurable: true,
    softDeleteWindow: 'retention_window_days',
    hardDeleteTiming: 'after_retention_window',
    keyRotationTiming: 'after_retention_window',
    backupGenerationSweepTiming: 'after_retention_window',
    repositoryRotationTiming: 'after_retention_window',
    rotationSequence: Object.freeze([...ROTATION_SEQUENCE]) as unknown as readonly [
      'hard_delete',
      'key_rotation',
      'repository_rotation',
    ],
    sweepCompletionSemantics: 'publication_owned_tombstone_propagation',
    tombstoneEvidence: 'publication_owned',
    keyHierarchy: new KeyHierarchyPostureProvider().accepted(),
    sweepTargets: Object.freeze([...SWEEP_TARGETS]),
  };
}

export type DeletionGateValidation = Outcome<PublicationDeletionGate>;

function verifyProvenance(
  verify: PublicationDeletionGateVerifier,
  gate: PublicationDeletionGate,
): boolean {
  try {
    const result: unknown = verify(gate);
    if (result === true) return true;
    if (
      result === null ||
      typeof result !== 'object' ||
      Array.isArray(result)
    ) {
      return false;
    }
    const proto = Object.getPrototypeOf(result) as unknown;
    if (proto !== Object.prototype && proto !== null) return false;
    const raw = result as Record<string, unknown>;
    if (Object.keys(raw).some((key) => !['ok', 'refusal', 'value'].includes(key))) {
      return false;
    }
    if (raw.ok !== true) return false;
    if (Object.hasOwn(raw, 'refusal') && raw.refusal !== undefined) return false;
    if (Object.hasOwn(raw, 'value') && raw.value !== undefined) return false;
    return true;
  } catch {
    return false;
  }
}

export function validatePublicationDeletionGate(
  gate: unknown,
  authority: { readonly wikiId: string; readonly tenantId: string },
  verify: PublicationDeletionGateVerifier,
): DeletionGateValidation {
  const snapshot = safeObjectSnapshot(gate);
  if (snapshot === undefined) {
    return refuse<PublicationDeletionGate>('validation_error', { field: 'deletionGate' });
  }
  const required = [
    '__brand',
    'source',
    'wikiId',
    'tenantId',
    'publicationState',
    'gateClosed',
    'sweepInitialized',
  ] as const;
  const allowed = [...required, 'sweepId'];
  if (
    required.some((key) => !Object.hasOwn(snapshot, key)) ||
    Object.keys(snapshot).some((key) => !allowed.includes(key))
  ) {
    return refuse<PublicationDeletionGate>('validation_error', { field: 'deletionGate' });
  }
  if (snapshot.__brand !== 'PublicationDeletionGate') {
    return refuse<PublicationDeletionGate>('validation_error', {
      field: 'deletionGate.__brand',
    });
  }
  if (snapshot.source !== 'publication_deletion_sweep') {
    return refuse<PublicationDeletionGate>('validation_error', {
      field: 'deletionGate.source',
    });
  }
  if (snapshot.wikiId !== authority.wikiId) {
    return refuse<PublicationDeletionGate>('validation_error', {
      field: 'deletionGate.wikiId',
    });
  }
  if (snapshot.tenantId !== authority.tenantId) {
    return refuse<PublicationDeletionGate>('validation_error', {
      field: 'deletionGate.tenantId',
    });
  }
  if (snapshot.publicationState !== 'deletion_pending') {
    return refuse<PublicationDeletionGate>('validation_error', {
      field: 'deletionGate.publicationState',
    });
  }
  if (snapshot.gateClosed !== true) {
    return refuse<PublicationDeletionGate>('validation_error', {
      field: 'deletionGate.gateClosed',
    });
  }
  if (snapshot.sweepInitialized !== true) {
    return refuse<PublicationDeletionGate>('validation_error', {
      field: 'deletionGate.sweepInitialized',
    });
  }
  if (snapshot.sweepId !== undefined && !isSafeLogicalId(snapshot.sweepId, 64)) {
    return refuse<PublicationDeletionGate>('validation_error', {
      field: 'deletionGate.sweepId',
    });
  }
  const gateValue = gate as PublicationDeletionGate;
  if (!verifyProvenance(verify, gateValue)) {
    // A complete but unproven/forged plain object is still refused as an
    // invalid deletion gate; no identity operation is attempted.
    return refuse<PublicationDeletionGate>('validation_error', { field: 'deletionGate' });
  }
  return ok(gateValue);
}

export class DeletionCoordinator {
  readonly #authority: AuthorityGate;
  readonly #logSink: LogSink | undefined;
  readonly #verifyPublicationDeletionGate: PublicationDeletionGateVerifier;
  readonly #timeoutMs: number;

  constructor(deps: DeletionCoordinationDeps) {
    this.#timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.#authority = new AuthorityGate(deps.identity, this.#timeoutMs);
    this.#verifyPublicationDeletionGate = deps.verifyPublicationDeletionGate;
    this.#logSink = deps.logSink;
  }

  async getPosture(
    input: GetDeletionRotationPostureInput,
  ): Promise<Outcome<DeletionRotationPosture>> {
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: false });
    const fail = (
      refusal: DeploymentRefusalName,
      field: string | undefined,
      stage: 'shape' | 'authority' | 'tenant' | 'publicationGate',
      subject?: string,
    ): Outcome<DeletionRotationPosture> => {
      const safeField = field !== undefined && isSafeField(field) ? field : undefined;
      const safeSubj = subject !== undefined && isSafeLogicalId(subject, 64) ? subject : undefined;
      emitRefusalLog(this.#logSink, rawCtx, {
        event: 'deletion_posture_rejected',
        operation: 'getDeletionRotationPosture',
        refusal,
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
        detail: { stage },
      });
      return refuse<DeletionRotationPosture>(refusal, {
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
      });
    };

    if (!ctxResult.ok) return fail('validation_error', ctxResult.field, 'shape');
    if (!inputRecord) return fail('validation_error', 'ctx', 'shape');
    const allowedKeys = ['ctx', 'authority', 'profile', 'tenantId'];
    const extraKey = Object.keys(inputRecord).find((key) => !allowedKeys.includes(key));
    if (extraKey !== undefined) {
      return fail('validation_error', isSafeField(extraKey) ? extraKey : 'ctx', 'shape');
    }
    for (const key of allowedKeys) {
      if (!Object.hasOwn(inputRecord, key)) return fail('validation_error', key, 'shape');
    }
    const rawTenantId = inputRecord.tenantId;
    if (!isSafeLogicalId(rawTenantId, 64)) {
      return fail('validation_error', 'tenantId', 'shape');
    }
    const tenantId = rawTenantId;
    if (!isValidatedDeploymentProfile(inputRecord.profile)) {
      return fail('validation_error', 'profile', 'shape', tenantId);
    }
    if (!validateResolvedAuthority(inputRecord.authority)) {
      return fail('validation_error', 'authority', 'shape', tenantId);
    }
    const authority = inputRecord.authority;
    if (authority.role !== 'owner') {
      return fail('forbidden', 'authority.role', 'authority', tenantId);
    }
    const ctx = ctxResult.ctx;
    const deadline = createOperationDeadline(this.#timeoutMs);
    const authResult = await this.#authority.authorize(ctx, authority, 'wiki.read', deadline);
    if (!authResult.ok) {
      return fail(
        authResult.refusal,
        safeFieldName(authResult.field),
        'authority',
        tenantId,
      );
    }
    if (tenantId !== authority.tenantId) {
      return fail('wiki_not_found', undefined, 'authority', tenantId);
    }
    const tenantResult = await this.#authority.getTenantRecord(
      ctx,
      authority,
      tenantId,
      deadline,
    );
    if (!tenantResult.ok) {
      return fail(
        tenantResult.refusal,
        safeFieldName(tenantResult.field),
        'authority',
        tenantId,
      );
    }
    const tenant = tenantResult.value;
    if (!isValidTenantRecordShape(tenant)) {
      return fail('internal_error', 'tenant', 'tenant', tenantId);
    }
    if (tenant.tenantId !== tenantId || tenant.wikiId !== authority.wikiId) {
      return fail('wiki_not_found', undefined, 'authority', tenantId);
    }
    return ok(buildDeletionRotationPosture(tenant, tenantId));
  }

  async coordinateRequest(
    input: CoordinateTenantDeletionRequestInput,
  ): Promise<Outcome<TenantDeletionCoordination>> {
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: false });
    const fail = (
      refusal: DeploymentRefusalName,
      field: string | undefined,
      stage: 'shape' | 'authority' | 'publicationGate' | 'identityRequest',
      subject?: string,
    ): Outcome<TenantDeletionCoordination> => {
      const safeField = field !== undefined && isSafeField(field) ? field : undefined;
      const safeSubj = subject !== undefined && isSafeLogicalId(subject, 64) ? subject : undefined;
      emitRefusalLog(this.#logSink, rawCtx, {
        event: 'deletion_request_rejected',
        operation: 'coordinateTenantDeletionRequest',
        refusal,
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
        detail: { stage },
      });
      return refuse<TenantDeletionCoordination>(refusal, {
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
      });
    };

    if (!ctxResult.ok) return fail('validation_error', ctxResult.field, 'shape');
    if (!inputRecord) return fail('validation_error', 'ctx', 'shape');
    const allowedKeys = ['ctx', 'authority', 'profile', 'tenantId', 'deletionGate'];
    const extraKey = Object.keys(inputRecord).find((key) => !allowedKeys.includes(key));
    if (extraKey !== undefined) {
      return fail('validation_error', isSafeField(extraKey) ? extraKey : 'ctx', 'shape');
    }
    if (!Object.hasOwn(inputRecord, 'tenantId')) {
      return fail('validation_error', 'tenantId', 'shape');
    }
    const rawTenantId = inputRecord.tenantId;
    if (!isSafeLogicalId(rawTenantId, 64)) {
      return fail('validation_error', 'tenantId', 'shape');
    }
    const tenantId = rawTenantId;
    if (!Object.hasOwn(inputRecord, 'profile')) {
      return fail('validation_error', 'profile', 'shape', tenantId);
    }
    if (!isValidatedDeploymentProfile(inputRecord.profile)) {
      return fail('validation_error', 'profile', 'shape', tenantId);
    }
    if (!Object.hasOwn(inputRecord, 'authority')) {
      return fail('validation_error', 'authority', 'shape', tenantId);
    }
    if (!validateResolvedAuthority(inputRecord.authority)) {
      return fail('validation_error', 'authority', 'shape', tenantId);
    }
    const authority = inputRecord.authority;
    if (authority.role !== 'owner') {
      return fail('forbidden', 'authority.role', 'authority', tenantId);
    }
    if (tenantId !== authority.tenantId) {
      return fail('wiki_not_found', undefined, 'authority', tenantId);
    }
    if (!Object.hasOwn(inputRecord, 'deletionGate')) {
      return fail('validation_error', 'deletionGate', 'publicationGate', tenantId);
    }
    const gateResult = validatePublicationDeletionGate(
      inputRecord.deletionGate,
      authority,
      this.#verifyPublicationDeletionGate,
    );
    if (!gateResult.ok) {
      return fail(
        'validation_error',
        gateResult.field ?? 'deletionGate',
        'publicationGate',
        tenantId,
      );
    }
    const ctx = ctxResult.ctx;
    const deadline = createOperationDeadline(this.#timeoutMs);
    const authResult = await this.#authority.authorize(
      ctx,
      authority,
      'wiki.delete',
      deadline,
    );
    if (!authResult.ok) {
      return fail(
        authResult.refusal,
        safeFieldName(authResult.field),
        'authority',
        tenantId,
      );
    }
    const requestResult = await this.#authority.requestTenantDeletion(
      ctx,
      authority,
      tenantId,
      deadline,
    );
    if (!requestResult.ok) {
      const subject =
        requestResult.subject !== undefined && isSafeLogicalId(requestResult.subject, 64)
          ? requestResult.subject
          : tenantId;
      return fail(
        requestResult.refusal,
        safeFieldName(requestResult.field),
        'identityRequest',
        subject,
      );
    }
    const tenant = requestResult.value;
    if (!isValidTenantRecordShape(tenant)) {
      return fail('internal_error', 'tenant', 'identityRequest', tenantId);
    }
    const posture = buildDeletionRotationPosture(tenant, tenantId);
    return ok({ tenant, posture });
  }
}
