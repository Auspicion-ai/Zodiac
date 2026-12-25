import type {
  DeploymentRefusalName,
  EscrowRelease,
  GetKeyEscrowPostureInput,
  IdentityPort,
  KeyEscrowPosture,
  KeyRecord,
  KeyRotationCoordination,
  CoordinateKeyRotationInput,
  OperationContext,
  Outcome,
  RecoverEscrowKeyInput,
  ResolvedAuthority,
  SecondFactorProof,
} from '../interface.ts';
import {
  JSON_REQUEST_BODY_BYTES_MAX,
  REQUEST_TIMEOUT_MS,
  RETENTION_WINDOW_DAYS,
  createOperationDeadline,
  utf8ByteLength,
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
import { KeyCustodyGate } from './key-custody-gate.ts';
import { isValidKeyRecordShape } from './key-record-shape.ts';
import { isValidatedDeploymentProfile } from '../profile/deployment-profile.ts';
import { KeyHierarchyPostureProvider } from '../profile/key-hierarchy.ts';
import {
  emitRefusalLog,
  validateOperationContext,
  type LogSink,
} from '../logging/redaction.ts';

export interface EscrowOperationsDeps {
  readonly identity: IdentityPort;
  readonly keys: KeyCustodyGate;
  readonly logSink?: LogSink;
  readonly timeoutMs?: number;
}

const ROTATION_SEQUENCE: readonly ['hard_delete', 'key_rotation', 'repository_rotation'] =
  Object.freeze(['hard_delete', 'key_rotation', 'repository_rotation']);

export class EscrowOperations {
  readonly #authority: AuthorityGate;
  readonly #keys: KeyCustodyGate;
  readonly #logSink: LogSink | undefined;
  readonly #timeoutMs: number;

  constructor(deps: EscrowOperationsDeps) {
    this.#timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.#authority = new AuthorityGate(deps.identity, this.#timeoutMs);
    this.#keys = deps.keys;
    this.#logSink = deps.logSink;
  }

  #keySubject(
    authority: ResolvedAuthority | undefined,
    resultSubject: string | undefined,
    keyId?: string,
  ): string | undefined {
    if (keyId !== undefined && isSafeLogicalId(keyId, 64)) return keyId;
    if (resultSubject !== undefined && isSafeLogicalId(resultSubject, 64)) return resultSubject;
    if (authority !== undefined && isSafeLogicalId(authority.wikiId, 64)) return authority.wikiId;
    return authority !== undefined && isSafeLogicalId(authority.tenantId, 64)
      ? authority.tenantId
      : undefined;
  }

  async getPosture(input: GetKeyEscrowPostureInput): Promise<Outcome<KeyEscrowPosture>> {
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: false });
    const fail = (
      refusal: DeploymentRefusalName,
      field: string | undefined,
      stage: 'shape' | 'authority' | 'key',
      subject?: string,
    ): Outcome<KeyEscrowPosture> => {
      const safeField = field !== undefined && isSafeField(field) ? field : undefined;
      const safeSubj = subject !== undefined && isSafeLogicalId(subject, 64) ? subject : undefined;
      emitRefusalLog(this.#logSink, rawCtx, {
        event: 'key_posture_rejected',
        operation: 'getKeyEscrowPosture',
        refusal,
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
        detail: { stage },
      });
      return refuse<KeyEscrowPosture>(refusal, {
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
      });
    };

    if (!ctxResult.ok) return fail('validation_error', ctxResult.field, 'shape');
    if (!inputRecord) return fail('validation_error', 'ctx', 'shape');
    const allowedKeys = ['ctx', 'authority', 'profile'];
    const extraKey = Object.keys(inputRecord).find((key) => !allowedKeys.includes(key));
    if (extraKey !== undefined) {
      return fail('validation_error', isSafeField(extraKey) ? extraKey : 'ctx', 'shape');
    }
    for (const key of allowedKeys) {
      if (!Object.hasOwn(inputRecord, key)) {
        return fail('validation_error', key, 'shape');
      }
    }
    if (!isValidatedDeploymentProfile(inputRecord.profile)) {
      return fail('validation_error', 'profile', 'shape');
    }
    if (!validateResolvedAuthority(inputRecord.authority)) {
      return fail('validation_error', 'authority', 'shape');
    }
    const authority = inputRecord.authority;
    if (authority.role !== 'owner') {
      return fail(
        'forbidden',
        'authority.role',
        'authority',
        this.#keySubject(authority, undefined),
      );
    }
    const ctx = ctxResult.ctx;
    const deadline = createOperationDeadline(this.#timeoutMs);
    const authResult = await this.#authority.authorize(ctx, authority, 'wiki.read', deadline);
    if (!authResult.ok) {
      return fail(
        authResult.refusal,
        safeFieldName(authResult.field),
        'authority',
        this.#keySubject(authority, authResult.subject),
      );
    }
    const keyResult = await this.#keys.getKeyRecord(ctx, authority, deadline);
    if (!keyResult.ok) {
      const stage =
        keyResult.refusal === 'forbidden' || keyResult.refusal === 'wiki_not_found'
          ? 'authority'
          : 'key';
      return fail(
        keyResult.refusal,
        safeFieldName(keyResult.field),
        stage,
        this.#keySubject(authority, keyResult.subject),
      );
    }
    const key = keyResult.value;
    if (!isValidKeyRecordShape(key)) {
      return fail(
        'internal_error',
        'key',
        'key',
        this.#keySubject(authority, undefined),
      );
    }
    if (key.tenantId !== authority.tenantId || key.wikiId !== authority.wikiId) {
      return fail(
        'key_unavailable',
        undefined,
        'key',
        this.#keySubject(authority, undefined),
      );
    }
    if (key.state !== 'active') {
      return fail('key_unavailable', undefined, 'key', key.keyId);
    }
    const hierarchy = new KeyHierarchyPostureProvider().accepted();
    const backupOnly = key.level !== 'public';
    const posture: KeyEscrowPosture = {
      keyId: key.keyId as KeyEscrowPosture['keyId'],
      wikiId: key.wikiId as KeyEscrowPosture['wikiId'],
      level: key.level,
      keyState: key.state,
      escrowPresent: key.escrowPresent,
      repositoryKeyId: key.repositoryKeyId,
      repositoryKeySource: key.repositoryKeySource,
      repositoryKeyGeneration: key.repositoryKeyGeneration,
      keyHierarchy: hierarchy,
      secondFactorRequiredForRecovery: key.level === 'client_escrow_wrapped',
      ...(key.level === 'client_no_escrow' ? { noEscrowHazard: 'EX-01' as const } : {}),
      backupOnly,
      publicationEligible: key.level === 'public',
      requiresEncryptionLiftForPublication: backupOnly,
      clientOwnsVectorIndexing: backupOnly,
      retentionWindowDays: RETENTION_WINDOW_DAYS,
      retentionWindowConfigurable: true,
      rotationTiming: 'after_retention_window',
      hardDeleteAfterWindow: true,
      keyRotationAfterWindow: true,
      repositoryRotationAfterWindow: true,
    };
    return ok(posture);
  }

  async recover(input: RecoverEscrowKeyInput): Promise<Outcome<EscrowRelease>> {
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: false });
    const fail = (
      refusal: DeploymentRefusalName,
      field: string | undefined,
      stage: 'shape' | 'authority' | 'factor' | 'key' | 'unwrap',
      subject?: string,
    ): Outcome<EscrowRelease> => {
      const safeField = field !== undefined && isSafeField(field) ? field : undefined;
      const safeSubj = subject !== undefined && isSafeLogicalId(subject, 64) ? subject : undefined;
      emitRefusalLog(this.#logSink, rawCtx, {
        event: 'escrow_recovery_rejected',
        operation: 'recoverEscrowKey',
        refusal,
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
        detail: { stage },
      });
      return refuse<EscrowRelease>(refusal, {
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
      });
    };

    if (!ctxResult.ok) return fail('validation_error', ctxResult.field, 'shape');
    if (!inputRecord) return fail('validation_error', 'ctx', 'shape');
    const allowedKeys = ['ctx', 'authority', 'profile', 'secondFactor'];
    const extraKey = Object.keys(inputRecord).find((key) => !allowedKeys.includes(key));
    if (extraKey !== undefined) {
      return fail('validation_error', isSafeField(extraKey) ? extraKey : 'ctx', 'shape');
    }
    for (const key of ['ctx', 'authority', 'profile']) {
      if (!Object.hasOwn(inputRecord, key)) {
        return fail('validation_error', key, 'shape');
      }
    }
    if (!isValidatedDeploymentProfile(inputRecord.profile)) {
      return fail('validation_error', 'profile', 'shape');
    }
    if (!validateResolvedAuthority(inputRecord.authority)) {
      return fail('validation_error', 'authority', 'shape');
    }
    const authority = inputRecord.authority;
    if (authority.role !== 'owner') {
      return fail(
        'forbidden',
        'authority.role',
        'authority',
        this.#keySubject(authority, undefined),
      );
    }
    const ctx = ctxResult.ctx;
    const deadline = createOperationDeadline(this.#timeoutMs);
    const authResult = await this.#authority.authorize(ctx, authority, 'key.recover', deadline);
    if (!authResult.ok) {
      return fail(
        authResult.refusal,
        safeFieldName(authResult.field),
        'authority',
        this.#keySubject(authority, authResult.subject),
      );
    }

    const authoritySubject = this.#keySubject(authority, undefined);
    let secondFactor: SecondFactorProof | undefined;
    if (inputRecord.secondFactor !== undefined) {
      const rawProof = safeObjectSnapshot(inputRecord.secondFactor);
      if (rawProof === undefined) {
        return fail('validation_error', 'secondFactor', 'shape', authoritySubject);
      }
      const extraProofKey = Object.keys(rawProof).find(
        (key) => key !== 'method' && key !== 'proof',
      );
      if (extraProofKey !== undefined) {
        return fail(
          'validation_error',
          isSafeField(extraProofKey) ? `secondFactor.${extraProofKey}` : 'secondFactor',
          'shape',
          authoritySubject,
        );
      }
      const method = rawProof.method;
      if (method !== 'totp' && method !== 'webauthn' && method !== 'recovery_code') {
        return fail('validation_error', 'secondFactor.method', 'shape', authoritySubject);
      }
      const proof = rawProof.proof;
      if (typeof proof !== 'string') {
        return fail('validation_error', 'secondFactor.proof', 'shape', authoritySubject);
      }
      if (utf8ByteLength(proof) > JSON_REQUEST_BODY_BYTES_MAX) {
        return fail('payload_too_large', 'secondFactor.proof', 'shape', authoritySubject);
      }
      if (proof.trim().length === 0) {
        return fail('validation_error', 'secondFactor.proof', 'shape', authoritySubject);
      }
      secondFactor = { method, proof };
    }

    const releaseResult = await this.#keys.releaseEscrowKey(
      ctx,
      authority,
      secondFactor,
      deadline,
    );
    if (!releaseResult.ok) {
      const subjectForKey = this.#keySubject(authority, releaseResult.subject);
      if (releaseResult.refusal === 'escrow_factor_required') {
        return fail(
          'escrow_factor_required',
          'secondFactor',
          'factor',
          subjectForKey,
        );
      }
      if (releaseResult.refusal === 'key_unavailable') {
        const stage = authority.encryptionLevel === 'client_no_escrow' ? 'key' : 'unwrap';
        return fail(
          'key_unavailable',
          safeFieldName(releaseResult.field),
          stage,
          subjectForKey,
        );
      }
      if (releaseResult.refusal === 'forbidden' || releaseResult.refusal === 'wiki_not_found') {
        return fail(
          releaseResult.refusal,
          safeFieldName(releaseResult.field),
          'authority',
          subjectForKey,
        );
      }
      return fail(
        releaseResult.refusal,
        safeFieldName(releaseResult.field),
        'key',
        subjectForKey,
      );
    }
    return ok(releaseResult.value);
  }

  async coordinateRotation(
    input: CoordinateKeyRotationInput,
  ): Promise<Outcome<KeyRotationCoordination>> {
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: false });
    const fail = (
      refusal: DeploymentRefusalName,
      field: string | undefined,
      stage: 'shape' | 'authority' | 'key',
      subject?: string,
    ): Outcome<KeyRotationCoordination> => {
      const safeField = field !== undefined && isSafeField(field) ? field : undefined;
      const safeSubj = subject !== undefined && isSafeLogicalId(subject, 64) ? subject : undefined;
      emitRefusalLog(this.#logSink, rawCtx, {
        event: 'key_rotation_rejected',
        operation: 'coordinateKeyRotation',
        refusal,
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
        detail: { stage },
      });
      return refuse<KeyRotationCoordination>(refusal, {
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
    const keyResult = await this.#keys.getKeyRecord(ctx, authority, deadline);
    if (!keyResult.ok) {
      const stage =
        keyResult.refusal === 'forbidden' || keyResult.refusal === 'wiki_not_found'
          ? 'authority'
          : 'key';
      return fail(
        keyResult.refusal,
        safeFieldName(keyResult.field),
        stage,
        keyResult.subject !== undefined && isSafeLogicalId(keyResult.subject, 64)
          ? keyResult.subject
          : tenantId,
      );
    }
    const key = keyResult.value;
    if (!isValidKeyRecordShape(key)) {
      return fail('internal_error', 'key', 'key', tenantId);
    }
    if (key.tenantId !== tenantId || key.wikiId !== authority.wikiId) {
      return fail('key_unavailable', undefined, 'key', tenantId);
    }
    const coordination: KeyRotationCoordination = {
      tenantId,
      keyId: key.keyId as KeyRotationCoordination['keyId'],
      repositoryKeyId: key.repositoryKeyId,
      repositoryKeySource: key.repositoryKeySource,
      keyState: key.state,
      keyHierarchy: new KeyHierarchyPostureProvider().accepted(),
      retentionWindowDays: RETENTION_WINDOW_DAYS,
      retentionWindowConfigurable: true,
      rotationTiming: 'after_retention_window',
      rotationSequence: Object.freeze([...ROTATION_SEQUENCE]) as unknown as readonly [
        'hard_delete',
        'key_rotation',
        'repository_rotation',
      ],
      destroyRequested: false,
    };
    return ok(coordination);
  }
}
