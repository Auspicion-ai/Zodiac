import { isPlainObject } from '../../shared/validation.ts';
import type { IdentityPort } from '../../identity-tenancy/ports/identity-port.ts';
import type {
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingResolved,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  ComposeIssueCrossTenantCapabilityBindingInput,
  ComposeRevokeCrossTenantCapabilityBindingInput,
  ComposeVerifyCrossTenantCapabilityBindingInput,
} from '../ports/composition-operations.ts';
import type { Outcome } from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  normalizePort,
  optionalString,
  refuse,
  requiredString,
  safeRecord,
  validateAuthContext,
  validateContext,
  validateIsoDateString,
} from './shared.ts';

const BINDING_SCOPES = ['interlink.reference', 'interlink.live_pull'];

function validateReferenceLiteral(value: unknown): Outcome<string> {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('*')) {
    return refuse('validation_error', { field: 'targetReference' });
  }
  return { ok: true, value };
}

function validateTokenShape(token: unknown, maxBytes: number): Outcome<string> {
  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    Buffer.byteLength(token, 'utf8') > maxBytes ||
    /[\s\u0000-\u001f]/.test(token)
  ) {
    return refuse('capability_invalid', { field: 'token' });
  }
  return { ok: true, value: token };
}

export async function issueCrossTenantBinding(
  input: ComposeIssueCrossTenantCapabilityBindingInput,
  identity: IdentityPort,
  authz: AuthorizationGate,
  _limits: LimitsAdapter,
): Promise<Outcome<CrossTenantCapabilityBindingIssued>> {
  const rec = safeRecord(input);
  if (!rec.ok) return rec;
  const r = rec.value;
  const allowed = checkAllowedKeys(r, [
    'ctx',
    'auth',
    'sourceWikiId',
    'targetTenantId',
    'targetWikiId',
    'targetReference',
    'scope',
    'expiresAt',
  ]);
  if (!allowed.ok) return allowed;
  const ctx = validateContext(r.ctx);
  if (!ctx.ok) return ctx;
  const auth = validateAuthContext(r.auth);
  if (!auth.ok) return auth;
  const sourceWikiId = requiredString(r, 'sourceWikiId');
  if (!sourceWikiId.ok) return sourceWikiId;
  const targetTenantId = requiredString(r, 'targetTenantId');
  if (!targetTenantId.ok) return targetTenantId;
  const targetWikiId = requiredString(r, 'targetWikiId');
  if (!targetWikiId.ok) return targetWikiId;
  const targetReference = validateReferenceLiteral(r.targetReference);
  if (!targetReference.ok) return targetReference;
  if (typeof r.scope !== 'string' || !BINDING_SCOPES.includes(r.scope)) {
    return refuse('validation_error', { field: 'scope' });
  }
  const expiresAt = optionalString(r, 'expiresAt');
  if (!expiresAt.ok) return expiresAt;
  if (expiresAt.value !== undefined && !validateIsoDateString(expiresAt.value)) {
    return refuse('validation_error', { field: 'expiresAt' });
  }
  const authzResult = await authorizeBoundWiki({
    authz,
    ctx: ctx.value,
    auth: auth.value,
    wikiId: sourceWikiId.value,
    action: 'wiki.manage_capabilities',
    ownerRequired: true,
  });
  if (!authzResult.ok) return authzResult;
  if (auth.value.authority.encryptionLevel !== 'public') {
    return refuse('encryption_lift_required', { field: 'encryptionLevel' });
  }
  const outcome = normalizePort<CrossTenantCapabilityBindingIssued>(
    await identity.issueCrossTenantCapabilityBinding({
      ctx: ctx.value,
      authority: auth.value.authority,
      sourceWikiId: sourceWikiId.value,
      targetTenantId: targetTenantId.value,
      targetWikiId: targetWikiId.value,
      targetReference: targetReference.value,
      scope: r.scope as never,
      ...(expiresAt.value !== undefined ? { expiresAt: expiresAt.value } : {}),
    }),
  );
  if (!outcome.ok) return outcome;
  const value = outcome.value;
  if (!isPlainObject(value) || !isPlainObject(value.binding) || typeof value.token !== 'string' || value.token.length === 0) {
    return refuse('internal_error');
  }
  const binding = value.binding as unknown as Record<string, unknown>;
  if (
    typeof binding.bindingId !== 'string' ||
    binding.bindingId.length === 0 ||
    binding.sourceTenantId !== auth.value.authority.tenantId ||
    binding.sourceWikiId !== sourceWikiId.value ||
    binding.targetTenantId !== targetTenantId.value ||
    binding.targetWikiId !== targetWikiId.value ||
    binding.targetReference !== targetReference.value ||
    binding.scope !== r.scope
  ) {
    return refuse('internal_error');
  }
  return outcome;
}

export async function verifyCrossTenantBinding(
  input: ComposeVerifyCrossTenantCapabilityBindingInput,
  identity: IdentityPort,
  limits: LimitsAdapter,
): Promise<Outcome<CrossTenantCapabilityBindingResolved>> {
  const rec = safeRecord(input);
  if (!rec.ok) return rec;
  const r = rec.value;
  const allowed = checkAllowedKeys(r, [
    'ctx',
    'token',
    'targetTenantId',
    'targetWikiId',
    'targetReference',
    'scope',
  ]);
  if (!allowed.ok) return allowed;
  const ctx = validateContext(r.ctx);
  if (!ctx.ok) return ctx;
  const token = validateTokenShape(r.token, limits.capabilityTokenBytesMax());
  if (!token.ok) return token;
  const targetTenantId = requiredString(r, 'targetTenantId');
  if (!targetTenantId.ok) return targetTenantId;
  const targetWikiId = requiredString(r, 'targetWikiId');
  if (!targetWikiId.ok) return targetWikiId;
  const targetReference = validateReferenceLiteral(r.targetReference);
  if (!targetReference.ok) return targetReference;
  if (typeof r.scope !== 'string' || !BINDING_SCOPES.includes(r.scope)) {
    return refuse('validation_error', { field: 'scope' });
  }
  const outcome = normalizePort<CrossTenantCapabilityBindingResolved>(
    await identity.verifyCrossTenantCapabilityBinding({
      ctx: ctx.value,
      token: token.value,
      targetTenantId: targetTenantId.value,
      targetWikiId: targetWikiId.value,
      targetReference: targetReference.value,
      scope: r.scope as never,
    }),
  );
  if (!outcome.ok) return outcome;
  const value = outcome.value;
  if (!isPlainObject(value) || !isPlainObject(value.binding)) {
    return refuse('internal_error');
  }
  const binding = value.binding as unknown as Record<string, unknown>;
  if (
    typeof binding.bindingId !== 'string' ||
    binding.bindingId.length === 0 ||
    binding.state !== 'active' ||
    binding.targetTenantId !== targetTenantId.value ||
    binding.targetWikiId !== targetWikiId.value ||
    binding.targetReference !== targetReference.value ||
    binding.scope !== r.scope
  ) {
    return refuse('internal_error');
  }
  return outcome;
}

export async function revokeCrossTenantBinding(
  input: ComposeRevokeCrossTenantCapabilityBindingInput,
  identity: IdentityPort,
  authz: AuthorizationGate,
): Promise<Outcome<CrossTenantCapabilityBindingRecord>> {
  const rec = safeRecord(input);
  if (!rec.ok) return rec;
  const r = rec.value;
  const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'sourceWikiId', 'bindingId']);
  if (!allowed.ok) return allowed;
  const ctx = validateContext(r.ctx);
  if (!ctx.ok) return ctx;
  const auth = validateAuthContext(r.auth);
  if (!auth.ok) return auth;
  const sourceWikiId = requiredString(r, 'sourceWikiId');
  if (!sourceWikiId.ok) return sourceWikiId;
  const bindingId = requiredString(r, 'bindingId');
  if (!bindingId.ok) return bindingId;
  const authzResult = await authorizeBoundWiki({
    authz,
    ctx: ctx.value,
    auth: auth.value,
    wikiId: sourceWikiId.value,
    action: 'wiki.manage_capabilities',
    ownerRequired: true,
  });
  if (!authzResult.ok) return authzResult;
  const outcome = normalizePort<CrossTenantCapabilityBindingRecord>(
    await identity.revokeCrossTenantCapabilityBinding({
      ctx: ctx.value,
      authority: auth.value.authority,
      sourceWikiId: sourceWikiId.value,
      bindingId: bindingId.value,
    }),
  );
  if (!outcome.ok) return outcome;
  const value = outcome.value;
  if (!isPlainObject(value)) return refuse('internal_error');
  const v = value as unknown as Record<string, unknown>;
  if (
    typeof v.bindingId !== 'string' ||
    v.bindingId !== bindingId.value ||
    v.sourceWikiId !== sourceWikiId.value ||
    v.sourceTenantId !== auth.value.authority.tenantId ||
    typeof v.targetTenantId !== 'string' ||
    v.targetTenantId.length === 0 ||
    typeof v.targetWikiId !== 'string' ||
    v.targetWikiId.length === 0 ||
    typeof v.targetReference !== 'string' ||
    v.targetReference.length === 0 ||
    (typeof v.scope !== 'string' || !BINDING_SCOPES.includes(v.scope)) ||
    v.state !== 'revoked'
  ) {
    return refuse('internal_error');
  }
  return outcome;
}
