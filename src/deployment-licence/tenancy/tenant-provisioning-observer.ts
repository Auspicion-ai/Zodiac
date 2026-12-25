import type {
  DeploymentRefusalName,
  IdentityPort,
  KeyCustodyPort,
  Outcome,
  TenantProvisioningObservation,
  VerifyTenantProvisioningInput,
} from '../interface.ts';
import {
  REQUEST_TIMEOUT_MS,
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
import { KeyCustodyGate } from '../keys/key-custody-gate.ts';
import { isValidKeyRecordShape } from '../keys/key-record-shape.ts';
import { isValidatedDeploymentProfile } from '../profile/deployment-profile.ts';
import { ACCEPTED_INSTANCE_REVISIT_POLICY } from '../profile/instance-revisit.ts';
import { isTenantPlacement } from './tenant-placement.ts';
import { isValidTenantRecordShape } from './tenant-record-shape.ts';
import {
  emitRefusalLog,
  validateOperationContext,
  type LogSink,
} from '../logging/redaction.ts';

export interface TenantProvisioningObserverDeps {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly logSink?: LogSink;
  readonly timeoutMs?: number;
}

export class TenantProvisioningObserver {
  readonly #authority: AuthorityGate;
  readonly #keys: KeyCustodyGate;
  readonly #logSink: LogSink | undefined;
  readonly #timeoutMs: number;

  constructor(deps: TenantProvisioningObserverDeps) {
    const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.#timeoutMs = timeoutMs;
    this.#authority = new AuthorityGate(deps.identity, timeoutMs);
    this.#keys = new KeyCustodyGate(deps.keyCustody, timeoutMs);
    this.#logSink = deps.logSink;
  }

  async verify(
    input: VerifyTenantProvisioningInput,
  ): Promise<Outcome<TenantProvisioningObservation>> {
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: false });
    const fail = (
      refusal: DeploymentRefusalName,
      field: string | undefined,
      stage: 'shape' | 'authority' | 'tenantState' | 'region' | 'key',
      subject?: string,
    ): Outcome<TenantProvisioningObservation> => {
      const safeField = field !== undefined && isSafeField(field) ? field : undefined;
      const safeSubj = subject !== undefined && isSafeLogicalId(subject, 64) ? subject : undefined;
      emitRefusalLog(this.#logSink, rawCtx, {
        event: 'tenant_provisioning_rejected',
        operation: 'verifyTenantProvisioning',
        refusal,
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
        detail: { stage },
      });
      return refuse<TenantProvisioningObservation>(refusal, {
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
      });
    };

    if (!ctxResult.ok) {
      return fail('validation_error', ctxResult.field, 'shape');
    }
    if (!inputRecord) {
      return fail('validation_error', 'ctx', 'shape');
    }
    const allowedKeys = ['ctx', 'authority', 'profile', 'placement', 'tenantId'];
    const extraKey = Object.keys(inputRecord).find((key) => !allowedKeys.includes(key));
    if (extraKey !== undefined) {
      return fail('validation_error', isSafeField(extraKey) ? extraKey : 'ctx', 'shape');
    }
    for (const key of allowedKeys) {
      if (!Object.hasOwn(inputRecord, key)) {
        return fail('validation_error', key, 'shape');
      }
    }
    const rawTenantId = inputRecord.tenantId;
    if (!isSafeLogicalId(rawTenantId, 64)) {
      return fail('validation_error', 'tenantId', 'shape');
    }
    const tenantId = rawTenantId;
    if (!isValidatedDeploymentProfile(inputRecord.profile)) {
      return fail('validation_error', 'profile', 'shape', tenantId);
    }
    const profile = inputRecord.profile;
    if (!validateResolvedAuthority(inputRecord.authority)) {
      return fail('validation_error', 'authority', 'shape', tenantId);
    }
    const authority = inputRecord.authority;
    if (!isTenantPlacement(inputRecord.placement)) {
      return fail('validation_error', 'placement', 'shape', tenantId);
    }
    const placement = inputRecord.placement;
    if (placement.regionPolicyDigest !== profile.regionPolicy.policyDigest) {
      return fail('validation_error', 'placement', 'shape', tenantId);
    }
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
      return fail('internal_error', 'tenant', 'shape', tenantId);
    }
    if (tenant.tenantId !== tenantId || tenant.wikiId !== authority.wikiId) {
      return fail('wiki_not_found', undefined, 'authority', tenantId);
    }
    if (tenant.state !== 'active') {
      return fail('validation_error', 'tenantState', 'tenantState', tenantId);
    }
    if (tenant.region !== placement.region) {
      return fail('validation_error', 'region', 'region', tenantId);
    }
    const keyResult = await this.#keys.getKeyRecord(ctx, authority, deadline);
    if (!keyResult.ok) {
      const stage =
        keyResult.refusal === 'forbidden' || keyResult.refusal === 'wiki_not_found'
          ? 'authority'
          : 'key';
      const subject =
        keyResult.subject !== undefined && isSafeLogicalId(keyResult.subject, 64)
          ? keyResult.subject
          : tenantId;
      return fail(keyResult.refusal, safeFieldName(keyResult.field), stage, subject);
    }
    const key = keyResult.value;
    if (!isValidKeyRecordShape(key)) {
      return fail('internal_error', 'key', 'key', tenantId);
    }
    if (key.tenantId !== tenantId || key.wikiId !== authority.wikiId) {
      return fail('key_unavailable', undefined, 'key', tenantId);
    }
    if (key.state !== 'active') {
      return fail('key_unavailable', undefined, 'key', key.keyId);
    }
    const observation: TenantProvisioningObservation = {
      tenantId,
      wikiId: tenant.wikiId as TenantProvisioningObservation['wikiId'],
      tenantState: tenant.state,
      ...(placement.region !== undefined ? { region: placement.region } : {}),
      regionPolicyDigest: profile.regionPolicy.policyDigest,
      databaseLocatorPresent: true,
      encryptionLevel: key.level,
      keyState: key.state,
      escrowPresent: key.escrowPresent,
      deletionProof: 'drop_tenant_database',
      instanceRevisitPolicy: { ...ACCEPTED_INSTANCE_REVISIT_POLICY },
      backupOnly: key.level !== 'public',
      publicationEligible: key.level === 'public',
    };
    return ok(observation);
  }
}
