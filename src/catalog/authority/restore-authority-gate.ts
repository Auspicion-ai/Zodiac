import { isPlainObject, isSafeLogicalId } from '../../shared/validation.ts';
import type {
  OperationContext,
  Outcome,
  RestoreAuthorization,
  RestoreAuthorizationVerifier,
  RestoreQuarantineDirective,
} from '../ports/catalog-port.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';
import {
  validateOptionalOpaqueRestoreRef,
  validateWatermarkValue,
} from '../index/item-validator.ts';
import { CATALOG_LIMITS, UNKNOWN_FIELD } from '../bounds/limits.ts';

function isNonEmptyString(value: unknown, maxBytes = 512): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, 'utf8') <= maxBytes
  );
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

export function validateRestoreQuarantineDirective(
  raw: unknown,
): Outcome<RestoreQuarantineDirective> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field: 'directive' });
  try {
    const allowed = new Set([
      'directiveId',
      'restoreId',
      'affectedWikiIds',
      'restoreRef',
      'sourceWatermark',
      'issuedBy',
      'issuedAt',
    ]);
    for (const key of Object.keys(raw)) {
      if (!allowed.has(key)) {
        return refuseOutcome('validation_error', { field: UNKNOWN_FIELD });
      }
    }
    for (const key of ['directiveId', 'restoreId', 'affectedWikiIds', 'issuedBy', 'issuedAt']) {
      if (!Object.hasOwn(raw, key)) {
        return refuseOutcome('validation_error', { field: `directive.${key}` });
      }
    }
    if (!isSafeLogicalId(raw.directiveId)) {
      return refuseOutcome('validation_error', { field: 'directive.directiveId' });
    }
    if (!isNonEmptyString(raw.restoreId) || /[\/\\\0\r\n]/.test(raw.restoreId)) {
      return refuseOutcome('validation_error', { field: 'directive.restoreId' });
    }
    if (!Array.isArray(raw.affectedWikiIds) || raw.affectedWikiIds.length === 0) {
      return refuseOutcome('validation_error', { field: 'directive.affectedWikiIds' });
    }
    if (raw.affectedWikiIds.length > Math.floor(CATALOG_LIMITS.jsonRequestBodyBytesMax / 4)) {
      return refuseOutcome('payload_too_large', { field: 'envelope' });
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < raw.affectedWikiIds.length; i += 1) {
      if (!Object.hasOwn(raw.affectedWikiIds, i)) {
        return refuseOutcome('validation_error', { field: 'directive.affectedWikiIds' });
      }
      const id = raw.affectedWikiIds[i];
      if (!isSafeLogicalId(id) || seen.has(id)) {
        return refuseOutcome('validation_error', { field: 'directive.affectedWikiIds' });
      }
      seen.add(id);
      ids.push(id);
    }
    const restoreRef = validateOptionalOpaqueRestoreRef(raw.restoreRef);
    if (!restoreRef.ok) {
      return refuseOutcome('validation_error', { field: 'directive.restoreRef' });
    }
    let sourceWatermark: RestoreQuarantineDirective['sourceWatermark'];
    if (raw.sourceWatermark !== undefined) {
      const wm = validateWatermarkValue(raw.sourceWatermark);
      if (!wm.ok) {
        return refuseOutcome('validation_error', { field: 'directive.sourceWatermark' });
      }
      sourceWatermark = wm.value;
    }
    if (!isNonEmptyString(raw.issuedBy)) {
      return refuseOutcome('validation_error', { field: 'directive.issuedBy' });
    }
    if (!isIsoDate(raw.issuedAt)) {
      return refuseOutcome('validation_error', { field: 'directive.issuedAt' });
    }
    return okOutcome({
      directiveId: raw.directiveId,
      restoreId: raw.restoreId,
      affectedWikiIds: ids,
      ...(restoreRef.value !== undefined ? { restoreRef: restoreRef.value } : {}),
      ...(sourceWatermark !== undefined ? { sourceWatermark } : {}),
      issuedBy: raw.issuedBy,
      issuedAt: raw.issuedAt,
    });
  } catch {
    return refuseOutcome('validation_error', { field: 'directive' });
  }
}

function forbiddenRestoreAuthority<T>(): Outcome<T> {
  return refuseOutcome<T>('forbidden', { subject: 'restore.authority' });
}

export function validateRestoreAuthorization(input: {
  readonly authorization: RestoreAuthorization;
  readonly directive: RestoreQuarantineDirective;
  readonly now: string;
}): Outcome<RestoreAuthorization> {
  try {
    const raw = input.authorization as unknown;
    if (!isPlainObject(raw)) return forbiddenRestoreAuthority();
    const allowed = new Set([
      'restoreAuthorityId',
      'restoreId',
      'affectedWikiIds',
      'authorityKind',
      'issuedAt',
      'expiresAt',
      'state',
    ]);
    if (!Object.keys(raw).every((key) => allowed.has(key))) return forbiddenRestoreAuthority();
    const required = [
      'restoreAuthorityId',
      'restoreId',
      'affectedWikiIds',
      'authorityKind',
      'issuedAt',
      'expiresAt',
      'state',
    ];
    for (const key of required) {
      if (!Object.hasOwn(raw, key)) return forbiddenRestoreAuthority();
    }
    if (raw.authorityKind !== 'system_operator') return forbiddenRestoreAuthority();
    if (raw.state !== 'active') return forbiddenRestoreAuthority();
    if (!isNonEmptyString(raw.restoreAuthorityId)) return forbiddenRestoreAuthority();
    if (!isNonEmptyString(raw.restoreId) || /[\/\\\0\r\n]/.test(raw.restoreId)) {
      return forbiddenRestoreAuthority();
    }
    if (!isIsoDate(raw.issuedAt) || !isIsoDate(raw.expiresAt) || !isIsoDate(input.now)) {
      return forbiddenRestoreAuthority();
    }
    const nowMs = Date.parse(input.now);
    const expiresMs = Date.parse(raw.expiresAt);
    if (!(expiresMs > nowMs)) return forbiddenRestoreAuthority();
    if (!Array.isArray(raw.affectedWikiIds) || raw.affectedWikiIds.length === 0) {
      return forbiddenRestoreAuthority();
    }
    const authIds = new Set<string>();
    for (let i = 0; i < raw.affectedWikiIds.length; i += 1) {
      const id = raw.affectedWikiIds[i];
      if (!isSafeLogicalId(id) || authIds.has(id)) return forbiddenRestoreAuthority();
      authIds.add(id);
    }
    if (raw.restoreId !== input.directive.restoreId) return forbiddenRestoreAuthority();
    if (authIds.size !== input.directive.affectedWikiIds.length) {
      return forbiddenRestoreAuthority();
    }
    for (const wikiId of input.directive.affectedWikiIds) {
      if (!authIds.has(wikiId)) return forbiddenRestoreAuthority();
    }
    return okOutcome({
      restoreAuthorityId: raw.restoreAuthorityId,
      restoreId: raw.restoreId,
      affectedWikiIds: [...authIds],
      authorityKind: 'system_operator',
      issuedAt: raw.issuedAt,
      expiresAt: raw.expiresAt,
      state: 'active',
    });
  } catch {
    return forbiddenRestoreAuthority();
  }
}

export async function verifyRestoreAuthorizationBinding(input: {
  readonly verifier: RestoreAuthorizationVerifier | undefined | null;
  readonly ctx: OperationContext;
  readonly authorization: RestoreAuthorization;
  readonly directive: RestoreQuarantineDirective;
}): Promise<Outcome<void>> {
  if (
    !input.verifier ||
    typeof input.verifier !== 'object' ||
    typeof input.verifier.verify !== 'function'
  ) {
    return forbiddenRestoreAuthority<void>();
  }
  try {
    const result = await input.verifier.verify({
      ctx: input.ctx,
      authorization: input.authorization,
      directive: input.directive,
    });
    if (result && result.status === 'verified') return okOutcome(undefined);
    return forbiddenRestoreAuthority<void>();
  } catch {
    return forbiddenRestoreAuthority<void>();
  }
}
