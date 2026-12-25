import type {
  CapabilityBindingScope,
  OperationContext,
  ResolvedAuthority,
} from '../../identity-tenancy/ports/identity-port.ts';
import type { InterlinkLimitsAdapter } from '../bounds/limits-adapter.ts';
import type {
  CopyQuerySpec,
  InterlinkCursor,
  LiveLinkEnd,
  ReferenceKind,
  ReferenceState,
  TargetEndAccess,
} from '../ports/interlink-port.ts';
import {
  safeGet,
  safeHas,
  validateAuthority,
  validateBindingScopeField,
  validateClosedInput,
  validateCopyQuery,
  validateCtxField,
  validateDirectionField,
  validateEndField,
  validateExpiresAtField,
  validateKindField,
  validateLimitField,
  validateSafeIdField,
  validateStateField,
  validateTargetAccessField,
  valid,
  validationFailure,
  type ValidationResult,
} from './input-validation.ts';

interface BaseParsed {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
}

function parseBase(
  obj: Record<string, unknown>,
  limits: InterlinkLimitsAdapter,
): ValidationResult<BaseParsed> {
  const ctx = validateCtxField(obj, limits.correlationIdBytesMax());
  if (!ctx.ok) return ctx;
  const authority = validateAuthority(safeGet(obj, 'authority'), 'authority');
  if (!authority.ok) return authority;
  return valid({ ctx: ctx.value, authority: authority.value });
}

function parseOptionalSafeId(
  obj: Record<string, unknown>,
  key: string,
): ValidationResult<string | undefined> {
  if (!safeHas(obj, key)) return valid(undefined);
  const raw = safeGet(obj, key);
  if (raw === undefined) return valid(undefined);
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128) {
    return validationFailure(key);
  }
  return validateSafeIdField(raw, key, 128);
}

function parseOptionalCursor(
  obj: Record<string, unknown>,
  key = 'cursor',
): ValidationResult<InterlinkCursor | undefined> {
  if (!safeHas(obj, key)) return valid(undefined);
  const raw = safeGet(obj, key);
  if (raw === undefined) return valid(undefined);
  if (typeof raw !== 'string') return validationFailure(key);
  return valid(raw as InterlinkCursor);
}

export interface ParsedCreateLiveLink {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly direction: 'local_to_remote';
  readonly targetAccess?: TargetEndAccess;
}

export function parseCreateLiveLinkInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedCreateLiveLink> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'authority', 'sourceWikiId', 'targetWikiId', 'targetTenantId', 'direction', 'targetAccess'],
    ['ctx', 'authority', 'sourceWikiId', 'targetWikiId', 'direction'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const sourceWikiId = validateSafeIdField(safeGet(obj, 'sourceWikiId'), 'sourceWikiId');
  if (!sourceWikiId.ok) return sourceWikiId;
  const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
  if (!targetWikiId.ok) return targetWikiId;
  const targetTenantId = parseOptionalSafeId(obj, 'targetTenantId');
  if (!targetTenantId.ok) return targetTenantId;
  const direction = validateDirectionField(safeGet(obj, 'direction'));
  if (!direction.ok) return direction;
  if (direction.value === 'remote_to_local') {
    return validationFailure('direction');
  }
  if (sourceWikiId.value === targetWikiId.value) {
    return validationFailure('targetWikiId');
  }
  const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
  if (!targetAccess.ok) return targetAccess;
  if (targetAccess.value?.mode === 'capability') {
    return validationFailure('targetAccess');
  }
  return valid({
    ...base.value,
    sourceWikiId: sourceWikiId.value,
    targetWikiId: targetWikiId.value,
    ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
    direction: 'local_to_remote',
    ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
  });
}

export interface ParsedCreateCopy {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly direction: 'local_to_remote';
  readonly query: CopyQuerySpec;
  readonly limit: number;
  readonly targetAccess?: TargetEndAccess;
}

export function parseCreateCopyInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedCreateCopy> {
  const closed = validateClosedInput(
    raw,
    [
      'ctx',
      'authority',
      'sourceWikiId',
      'targetWikiId',
      'targetTenantId',
      'direction',
      'query',
      'limit',
      'targetAccess',
    ],
    ['ctx', 'authority', 'sourceWikiId', 'targetWikiId', 'direction', 'query'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const sourceWikiId = validateSafeIdField(safeGet(obj, 'sourceWikiId'), 'sourceWikiId');
  if (!sourceWikiId.ok) return sourceWikiId;
  const targetWikiId = validateSafeIdField(safeGet(obj, 'targetWikiId'), 'targetWikiId');
  if (!targetWikiId.ok) return targetWikiId;
  const targetTenantId = parseOptionalSafeId(obj, 'targetTenantId');
  if (!targetTenantId.ok) return targetTenantId;
  const direction = validateDirectionField(safeGet(obj, 'direction'));
  if (!direction.ok) return direction;
  if (direction.value === 'remote_to_local') {
    return validationFailure('direction');
  }
  if (sourceWikiId.value === targetWikiId.value) {
    return validationFailure('targetWikiId');
  }
  const query = validateCopyQuery(safeGet(obj, 'query'));
  if (!query.ok) return query;
  const limit = validateLimitField(
    safeHas(obj, 'limit') ? safeGet(obj, 'limit') : undefined,
    limits.apiPageSizeDefault(),
    limits.apiPageSizeMax(),
  );
  if (!limit.ok) return limit;
  const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
  if (!targetAccess.ok) return targetAccess;
  if (targetAccess.value?.mode === 'capability') {
    return validationFailure('targetAccess');
  }
  return valid({
    ...base.value,
    sourceWikiId: sourceWikiId.value,
    targetWikiId: targetWikiId.value,
    ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
    direction: 'local_to_remote',
    query: query.value,
    limit: limit.value,
    ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
  });
}

export interface ParsedContinueCopy {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly limit: number;
  readonly targetAccess?: TargetEndAccess;
}

export function parseContinueCopyInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedContinueCopy> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'authority', 'referenceId', 'limit', 'targetAccess'],
    ['ctx', 'authority', 'referenceId'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const referenceId = validateSafeIdField(safeGet(obj, 'referenceId'), 'referenceId');
  if (!referenceId.ok) return referenceId;
  const limit = validateLimitField(
    safeHas(obj, 'limit') ? safeGet(obj, 'limit') : undefined,
    limits.apiPageSizeDefault(),
    limits.apiPageSizeMax(),
  );
  if (!limit.ok) return limit;
  const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
  if (!targetAccess.ok) return targetAccess;
  return valid({
    ...base.value,
    referenceId: referenceId.value,
    limit: limit.value,
    ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
  });
}

export interface ParsedResolveReference {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly targetAccess?: TargetEndAccess;
}

export function parseResolveReferenceInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedResolveReference> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'authority', 'referenceId', 'targetAccess'],
    ['ctx', 'authority', 'referenceId'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const referenceId = validateSafeIdField(safeGet(obj, 'referenceId'), 'referenceId');
  if (!referenceId.ok) return referenceId;
  const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
  if (!targetAccess.ok) return targetAccess;
  return valid({
    ...base.value,
    referenceId: referenceId.value,
    ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
  });
}

export interface ParsedResolveCapabilityLink {
  readonly ctx: OperationContext;
  readonly sharedWikiId: string;
  readonly referenceId: string;
  readonly capabilityToken: string;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
}

export function parseResolveCapabilityLinkInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedResolveCapabilityLink> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'sharedWikiId', 'referenceId', 'capabilityToken', 'targetTenantId', 'bindingScope'],
    ['ctx', 'sharedWikiId', 'referenceId', 'capabilityToken'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const ctx = validateCtxField(obj, limits.correlationIdBytesMax());
  if (!ctx.ok) return ctx;
  const sharedWikiId = validateSafeIdField(safeGet(obj, 'sharedWikiId'), 'sharedWikiId');
  if (!sharedWikiId.ok) return sharedWikiId;
  const referenceId = validateSafeIdField(safeGet(obj, 'referenceId'), 'referenceId');
  if (!referenceId.ok) return referenceId;
  const token = safeGet(obj, 'capabilityToken');
  if (typeof token !== 'string') return validationFailure('capabilityToken');
  const targetTenantId = parseOptionalSafeId(obj, 'targetTenantId');
  if (!targetTenantId.ok) return targetTenantId;
  const bindingScope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
  if (!bindingScope.ok) return bindingScope;
  return valid({
    ctx: ctx.value,
    sharedWikiId: sharedWikiId.value,
    referenceId: referenceId.value,
    capabilityToken: token,
    ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
    ...(bindingScope.value !== undefined ? { bindingScope: bindingScope.value } : {}),
  });
}

export interface ParsedPullLiveUpdate {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly end: LiveLinkEnd;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
  readonly limit: number;
}

export function parsePullLiveUpdateInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedPullLiveUpdate> {
  const closed = validateClosedInput(
    raw,
    [
      'ctx',
      'authority',
      'referenceId',
      'end',
      'targetAccess',
      'targetTenantId',
      'bindingScope',
      'limit',
    ],
    ['ctx', 'authority', 'referenceId', 'end'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const referenceId = validateSafeIdField(safeGet(obj, 'referenceId'), 'referenceId');
  if (!referenceId.ok) return referenceId;
  const end = validateEndField(safeGet(obj, 'end'));
  if (!end.ok) return end;
  const limit = validateLimitField(
    safeHas(obj, 'limit') ? safeGet(obj, 'limit') : undefined,
    limits.apiPageSizeDefault(),
    limits.apiPageSizeMax(),
  );
  if (!limit.ok) return limit;
  const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
  if (!targetAccess.ok) return targetAccess;
  const targetTenantId = parseOptionalSafeId(obj, 'targetTenantId');
  if (!targetTenantId.ok) return targetTenantId;
  const bindingScope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
  if (!bindingScope.ok) return bindingScope;
  return valid({
    ...base.value,
    referenceId: referenceId.value,
    end: end.value,
    limit: limit.value,
    ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
    ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
    ...(bindingScope.value !== undefined ? { bindingScope: bindingScope.value } : {}),
  });
}

export interface ParsedResyncLiveLink {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
}

export function parseResyncLiveLinkInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedResyncLiveLink> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'authority', 'referenceId', 'targetAccess', 'targetTenantId', 'bindingScope'],
    ['ctx', 'authority', 'referenceId'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const referenceId = validateSafeIdField(safeGet(obj, 'referenceId'), 'referenceId');
  if (!referenceId.ok) return referenceId;
  const targetAccess = validateTargetAccessField(safeGet(obj, 'targetAccess'));
  if (!targetAccess.ok) return targetAccess;
  const targetTenantId = parseOptionalSafeId(obj, 'targetTenantId');
  if (!targetTenantId.ok) return targetTenantId;
  const bindingScope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
  if (!bindingScope.ok) return bindingScope;
  return valid({
    ...base.value,
    referenceId: referenceId.value,
    ...(targetAccess.value !== undefined ? { targetAccess: targetAccess.value } : {}),
    ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
    ...(bindingScope.value !== undefined ? { bindingScope: bindingScope.value } : {}),
  });
}

export interface ParsedRevokeLiveLink {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
}

export function parseRevokeLiveLinkInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedRevokeLiveLink> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'authority', 'referenceId'],
    ['ctx', 'authority', 'referenceId'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const referenceId = validateSafeIdField(safeGet(obj, 'referenceId'), 'referenceId');
  if (!referenceId.ok) return referenceId;
  return valid({ ...base.value, referenceId: referenceId.value });
}

export interface ParsedRevalidateReferences {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly limit: number;
  readonly cursor?: InterlinkCursor;
}

export function parseRevalidateReferencesInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedRevalidateReferences> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'authority', 'wikiId', 'limit', 'cursor'],
    ['ctx', 'authority', 'wikiId'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const wikiId = validateSafeIdField(safeGet(obj, 'wikiId'), 'wikiId');
  if (!wikiId.ok) return wikiId;
  const limit = validateLimitField(
    safeHas(obj, 'limit') ? safeGet(obj, 'limit') : undefined,
    limits.apiPageSizeDefault(),
    limits.apiPageSizeMax(),
  );
  if (!limit.ok) return limit;
  const cursor = parseOptionalCursor(obj);
  if (!cursor.ok) return cursor;
  return valid({
    ...base.value,
    wikiId: wikiId.value,
    limit: limit.value,
    ...(cursor.value !== undefined ? { cursor: cursor.value } : {}),
  });
}

export interface ParsedIssueCapabilityLinkGrant {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly referenceId: string;
  readonly expiresAt?: string;
  readonly targetTenantId?: string;
  readonly targetWikiId?: string;
  readonly targetReference?: string;
  readonly bindingScope?: CapabilityBindingScope;
}

export function parseIssueCapabilityLinkGrantInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
  nowMs: number,
): ValidationResult<ParsedIssueCapabilityLinkGrant> {
  const closed = validateClosedInput(
    raw,
    [
      'ctx',
      'authority',
      'wikiId',
      'referenceId',
      'expiresAt',
      'targetTenantId',
      'targetWikiId',
      'targetReference',
      'bindingScope',
    ],
    ['ctx', 'authority', 'wikiId', 'referenceId'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const wikiId = validateSafeIdField(safeGet(obj, 'wikiId'), 'wikiId');
  if (!wikiId.ok) return wikiId;
  const referenceId = validateSafeIdField(safeGet(obj, 'referenceId'), 'referenceId');
  if (!referenceId.ok) return referenceId;
  const expiresAtRaw = safeHas(obj, 'expiresAt') ? safeGet(obj, 'expiresAt') : undefined;
  const expiresAt = validateExpiresAtField(expiresAtRaw, nowMs);
  if (!expiresAt.ok) return expiresAt;
  const targetTenantId = parseOptionalSafeId(obj, 'targetTenantId');
  if (!targetTenantId.ok) return targetTenantId;
  const targetWikiId = parseOptionalSafeId(obj, 'targetWikiId');
  if (!targetWikiId.ok) return targetWikiId;
  const targetReferenceRaw = safeHas(obj, 'targetReference')
    ? safeGet(obj, 'targetReference')
    : undefined;
  let targetReference: string | undefined;
  if (targetReferenceRaw !== undefined) {
    if (!validateSafeIdField(targetReferenceRaw, 'targetReference').ok) {
      return validationFailure('targetReference');
    }
    targetReference = targetReferenceRaw as string;
    if (targetReference !== referenceId.value) {
      return validationFailure('targetReference');
    }
  }
  const bindingScope = validateBindingScopeField(safeGet(obj, 'bindingScope'));
  if (!bindingScope.ok) return bindingScope;
  const crossTenantRequested =
    targetTenantId.value !== undefined ||
    targetWikiId.value !== undefined ||
    targetReference !== undefined ||
    bindingScope.value !== undefined;
  if (crossTenantRequested) {
    if (targetTenantId.value === undefined) return validationFailure('targetTenantId');
    if (targetWikiId.value === undefined) return validationFailure('targetWikiId');
    if (targetReference === undefined) return validationFailure('targetReference');
    if (bindingScope.value === undefined) return validationFailure('bindingScope');
  }
  return valid({
    ...base.value,
    wikiId: wikiId.value,
    referenceId: referenceId.value,
    ...(expiresAt.value !== undefined ? { expiresAt: expiresAt.value } : {}),
    ...(targetTenantId.value !== undefined ? { targetTenantId: targetTenantId.value } : {}),
    ...(targetWikiId.value !== undefined ? { targetWikiId: targetWikiId.value } : {}),
    ...(targetReference !== undefined ? { targetReference } : {}),
    ...(bindingScope.value !== undefined ? { bindingScope: bindingScope.value } : {}),
  });
}

export interface ParsedRevokeCapabilityLinkGrant {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly bindingId: string;
}

export function parseRevokeCapabilityLinkGrantInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedRevokeCapabilityLinkGrant> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'authority', 'wikiId', 'bindingId'],
    ['ctx', 'authority', 'wikiId', 'bindingId'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const wikiId = validateSafeIdField(safeGet(obj, 'wikiId'), 'wikiId');
  if (!wikiId.ok) return wikiId;
  const bindingId = validateSafeIdField(safeGet(obj, 'bindingId'), 'bindingId');
  if (!bindingId.ok) return bindingId;
  return valid({ ...base.value, wikiId: wikiId.value, bindingId: bindingId.value });
}

export interface ParsedListReferences {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly kind?: ReferenceKind;
  readonly state?: ReferenceState;
  readonly limit: number;
  readonly cursor?: InterlinkCursor;
}

export function parseListReferencesInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedListReferences> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'authority', 'wikiId', 'kind', 'state', 'limit', 'cursor'],
    ['ctx', 'authority', 'wikiId'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const wikiId = validateSafeIdField(safeGet(obj, 'wikiId'), 'wikiId');
  if (!wikiId.ok) return wikiId;
  let kind: ReferenceKind | undefined;
  if (safeHas(obj, 'kind') && safeGet(obj, 'kind') !== undefined) {
    const parsed = validateKindField(safeGet(obj, 'kind'));
    if (!parsed.ok) return parsed;
    kind = parsed.value;
  }
  let state: ReferenceState | undefined;
  if (safeHas(obj, 'state') && safeGet(obj, 'state') !== undefined) {
    const parsed = validateStateField(safeGet(obj, 'state'));
    if (!parsed.ok) return parsed;
    state = parsed.value;
  }
  const limit = validateLimitField(
    safeHas(obj, 'limit') ? safeGet(obj, 'limit') : undefined,
    limits.apiPageSizeDefault(),
    limits.apiPageSizeMax(),
  );
  if (!limit.ok) return limit;
  const cursor = parseOptionalCursor(obj);
  if (!cursor.ok) return cursor;
  return valid({
    ...base.value,
    wikiId: wikiId.value,
    ...(kind !== undefined ? { kind } : {}),
    ...(state !== undefined ? { state } : {}),
    limit: limit.value,
    ...(cursor.value !== undefined ? { cursor: cursor.value } : {}),
  });
}

export interface ParsedListCapabilityLinkGrants {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly referenceId?: string;
  readonly limit: number;
  readonly cursor?: InterlinkCursor;
}

export function parseListCapabilityLinkGrantsInput(
  raw: unknown,
  limits: InterlinkLimitsAdapter,
): ValidationResult<ParsedListCapabilityLinkGrants> {
  const closed = validateClosedInput(
    raw,
    ['ctx', 'authority', 'wikiId', 'referenceId', 'limit', 'cursor'],
    ['ctx', 'authority', 'wikiId'],
    limits.jsonRequestBodyBytesMax(),
  );
  if (!closed.ok) return closed;
  const obj = closed.value;
  const base = parseBase(obj, limits);
  if (!base.ok) return base;
  const wikiId = validateSafeIdField(safeGet(obj, 'wikiId'), 'wikiId');
  if (!wikiId.ok) return wikiId;
  let referenceId: string | undefined;
  if (safeHas(obj, 'referenceId') && safeGet(obj, 'referenceId') !== undefined) {
    const rawRef = safeGet(obj, 'referenceId');
    if (typeof rawRef !== 'string') return validationFailure('referenceId');
    const parsed = validateSafeIdField(rawRef, 'referenceId');
    if (!parsed.ok) return parsed;
    referenceId = parsed.value;
  }
  const limit = validateLimitField(
    safeHas(obj, 'limit') ? safeGet(obj, 'limit') : undefined,
    limits.apiPageSizeDefault(),
    limits.apiPageSizeMax(),
  );
  if (!limit.ok) return limit;
  const cursor = parseOptionalCursor(obj);
  if (!cursor.ok) return cursor;
  return valid({
    ...base.value,
    wikiId: wikiId.value,
    ...(referenceId !== undefined ? { referenceId } : {}),
    limit: limit.value,
    ...(cursor.value !== undefined ? { cursor: cursor.value } : {}),
  });
}
