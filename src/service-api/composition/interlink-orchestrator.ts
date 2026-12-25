import { isPlainObject } from '../../shared/validation.ts';
import type {
  InterlinkPort,
  InterlinkCursor,
  ReferenceRecord,
  ResolvedCapabilityLink,
  PullLiveUpdateResult,
  CapabilityLinkIssued,
  CapabilityLinkBinding,
  RevalidateReferencesResult,
  ListReferencesResult,
  ListCapabilityLinkGrantsResult,
} from '../../interlink/ports/interlink-port.ts';
import type {
  CrossInstanceTransportPort,
  CrossInstanceCatalogPage,
  CrossInstanceChangePage,
} from '../../interlink/ports/cross-instance-transport-port.ts';
import type { PublicationGateDecision } from '../../publication/ports/publication-port.ts';
import type { CatalogCursor, CatalogQueryResult } from '../../catalog/ports/catalog-port.ts';
import type {
  ResolvedAuthority,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingResolved,
  CrossTenantCapabilityBindingRecord,
  IdentityPort,
  WikiAction,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  ComposeCapabilityResolveInput,
  ComposeCrossInstanceCatalogPageInput,
  ComposeCrossInstanceChangesInput,
  ComposeCrossInstancePublicGateInput,
  ComposeFetchTargetAuthorityInput,
  ComposeInterlinkCommand,
  ComposeInterlinkRevalidationInput,
  ComposeIssueCrossTenantCapabilityBindingInput,
  ComposeRevokeCrossTenantCapabilityBindingInput,
  ComposeVerifyCrossTenantCapabilityBindingInput,
  CreateLiveLinkInput,
  CreateCopyInput,
  ContinueCopyInput,
  ResolveReferenceInput,
  PullLiveUpdateInput,
  ResyncLiveLinkInput,
  RevokeLiveLinkInput,
  IssueCapabilityLinkGrantInput,
  RevokeCapabilityLinkGrantInput,
  ListReferencesInput,
  ListCapabilityLinkGrantsInput,
} from '../ports/composition-operations.ts';
import type {
  AuthContext,
  ExternalOperationContext,
  Outcome,
} from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  enrichPublicOutcome,
  normalizeCursorOutcome,
  normalizePort,
  ok,
  optionalString,
  refuse,
  requiredString,
  resolvedPageLimit,
  safeRecord,
  validateAuthContext,
  validateContext,
  validateIsoDateString,
  validatePageLimit,
  validateResolvedAuthorityShape,
} from './shared.ts';
import {
  issueCrossTenantBinding,
  revokeCrossTenantBinding,
  verifyCrossTenantBinding,
} from './cross-tenant-bindings.ts';

const BINDING_SCOPES = ['interlink.reference', 'interlink.live_pull'];

function validateCopyQuery(value: unknown): Outcome<Record<string, unknown>> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'query' });
  const q = value as Record<string, unknown>;
  for (const key of Object.keys(q)) {
    if (!['text', 'kinds', 'itemId'].includes(key)) return refuse('validation_error', { field: 'query' });
  }
  if (Object.hasOwn(q, 'text') && typeof q.text !== 'string') return refuse('validation_error', { field: 'query' });
  if (Object.hasOwn(q, 'itemId') && typeof q.itemId !== 'string') return refuse('validation_error', { field: 'query' });
  if (
    Object.hasOwn(q, 'kinds') &&
    (!Array.isArray(q.kinds) || !q.kinds.every((k) => k === 'document' || k === 'fact'))
  ) {
    return refuse('validation_error', { field: 'query' });
  }
  return ok(q);
}

function validateTargetAccess(
  value: unknown,
  expected: {
    readonly targetWikiId?: string;
    readonly targetTenantId?: string;
    readonly localWikiId?: string;
  } = {},
): Outcome<true> {
  if (value === undefined) return ok(true);
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'targetAccess' });
  const v = value as Record<string, unknown>;
  if (v.mode === 'authority') {
    for (const key of Object.keys(v)) {
      if (key !== 'mode' && key !== 'authority') return refuse('validation_error', { field: 'targetAccess' });
    }
    if (!isPlainObject(v.authority)) return refuse('validation_error', { field: 'targetAccess' });
    const authority = validateResolvedAuthorityShape(v.authority, { field: 'targetAccess' });
    if (!authority.ok) return authority;
    if (
      expected.targetWikiId !== undefined &&
      authority.value.wikiId !== expected.targetWikiId
    ) {
      return refuse('validation_error', { field: 'targetAccess' });
    }
    if (
      expected.targetTenantId !== undefined &&
      authority.value.tenantId !== expected.targetTenantId
    ) {
      return refuse('validation_error', { field: 'targetAccess' });
    }
    if (expected.localWikiId !== undefined && authority.value.wikiId === expected.localWikiId) {
      return refuse('validation_error', { field: 'targetAccess' });
    }
    return ok(true);
  }
  if (v.mode === 'capability') {
    for (const key of Object.keys(v)) {
      if (key !== 'mode' && key !== 'capabilityToken') return refuse('validation_error', { field: 'targetAccess' });
    }
    if (typeof v.capabilityToken !== 'string' || v.capabilityToken.length === 0) {
      return refuse('validation_error', { field: 'targetAccess' });
    }
    return ok(true);
  }
  return refuse('validation_error', { field: 'targetAccess' });
}

function validateScopedBinding(command: Record<string, unknown>): Outcome<true> {
  if (Object.hasOwn(command, 'bindingScope') && command.bindingScope !== undefined) {
    if (typeof command.bindingScope !== 'string' || !BINDING_SCOPES.includes(command.bindingScope)) {
      return refuse('validation_error', { field: 'bindingScope' });
    }
  }
  if (Object.hasOwn(command, 'expiresAt') && command.expiresAt !== undefined) {
    if (!validateIsoDateString(command.expiresAt)) {
      return refuse('validation_error', { field: 'expiresAt' });
    }
  }
  if (Object.hasOwn(command, 'targetReference') && command.targetReference !== undefined) {
    const ref = command.targetReference;
    if (typeof ref !== 'string' || ref.trim().length === 0 || ref.includes('*')) {
      return refuse('validation_error', { field: 'targetReference' });
    }
  }
  return ok(true);
}

interface ParsedCommand {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly command: Record<string, unknown>;
}

function validateCommandInput(
  input: unknown,
  commandAllowed: readonly string[],
  commandRequired: readonly string[],
): Outcome<ParsedCommand> {
  const rec = safeRecord(input);
  if (!rec.ok) return rec;
  const r = rec.value;
  const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'command']);
  if (!allowed.ok) return allowed;
  const ctx = validateContext(r.ctx);
  if (!ctx.ok) return ctx;
  const auth = validateAuthContext(r.auth);
  if (!auth.ok) return auth;
  const wikiId = requiredString(r, 'wikiId');
  if (!wikiId.ok) return wikiId;
  if (!isPlainObject(r.command)) return refuse('validation_error', { field: 'command' });
  const commandRecord: Record<string, unknown> = {};
  try {
    for (const key of Object.keys(r.command)) {
      commandRecord[key] = (r.command as Record<string, unknown>)[key];
    }
  } catch {
    return refuse('validation_error', { field: 'command' });
  }
  const cmdAllowed = checkAllowedKeys(commandRecord, commandAllowed);
  if (!cmdAllowed.ok) return cmdAllowed;
  if (Object.hasOwn(commandRecord, 'wikiId') && commandRecord.wikiId !== wikiId.value) {
    return refuse('wiki_not_found', { subject: 'wikiId' });
  }
  for (const key of commandRequired) {
    if (!Object.hasOwn(commandRecord, key) || commandRecord[key] === undefined) {
      if (key === 'wikiId') {
        commandRecord.wikiId = wikiId.value;
        continue;
      }
      return refuse('validation_error', { field: key });
    }
    const value = commandRecord[key];
    if (key === 'query' || key === 'targetAccess' || key === 'targetAccess') continue;
    if (typeof value !== 'string' || value.trim().length === 0) {
      return refuse('validation_error', { field: key });
    }
  }
  commandRecord.wikiId = wikiId.value;
  return ok({ ctx: ctx.value, auth: auth.value, wikiId: wikiId.value, command: commandRecord });
}

export class InterlinkOrchestrator {
  readonly interlink: InterlinkPort;
  readonly crossInstance: CrossInstanceTransportPort;
  readonly authz: AuthorizationGate;
  readonly log: RedactedLogEmitter;
  readonly identity?: IdentityPort;
  readonly limits: LimitsAdapter;

  constructor(
    interlink: InterlinkPort,
    crossInstance: CrossInstanceTransportPort,
    authz: AuthorizationGate,
    log: RedactedLogEmitter,
    identity?: IdentityPort,
    limits: LimitsAdapter = new LimitsAdapter(),
  ) {
    this.interlink = interlink;
    this.crossInstance = crossInstance;
    this.authz = authz;
    this.log = log;
    this.identity = identity;
    this.limits = limits;
  }

  async #authorize(
    ctx: ExternalOperationContext,
    auth: AuthContext,
    wikiId: string,
    action: WikiAction,
    ownerRequired = false,
    requiresPublic = false,
  ): Promise<Outcome<true>> {
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx,
      auth,
      wikiId,
      action,
      ...(ownerRequired ? { ownerRequired: true } : {}),
    });
    if (!authz.ok) return authz;
    if (requiresPublic && auth.authority.encryptionLevel !== 'public') {
      return refuse('encryption_lift_required', { field: 'encryptionLevel' });
    }
    return ok(true);
  }

  async revalidate(input: ComposeInterlinkRevalidationInput): Promise<Outcome<RevalidateReferencesResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'limit', 'cursor']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const limit = validatePageLimit(this.limits, r.limit);
    if (!limit.ok) return limit;
    const cursor = optionalString(r, 'cursor');
    if (!cursor.ok) return cursor;
    const authorized = await this.#authorize(ctx.value, auth.value, wikiId.value, 'wiki.write', false, true);
    if (!authorized.ok) return authorized;
    return normalizeCursorOutcome<RevalidateReferencesResult>(
      await this.interlink.revalidateReferences({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        limit: resolvedPageLimit(this.limits, limit.value),
        ...(cursor.value !== undefined ? { cursor: cursor.value as InterlinkCursor } : {}),
      }),
    );
  }

  async createLiveLink(input: ComposeInterlinkCommand<CreateLiveLinkInput>): Promise<Outcome<ReferenceRecord>> {
    const parsed = validateCommandInput(
      input,
      ['sourceWikiId', 'targetWikiId', 'targetTenantId', 'direction', 'targetAccess'],
      ['sourceWikiId', 'targetWikiId', 'direction'],
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    if (command.sourceWikiId !== wikiId) return refuse('wiki_not_found', { subject: 'wikiId' });
    if (command.targetWikiId === command.sourceWikiId) return refuse('validation_error', { field: 'targetWikiId' });
    if (command.direction !== 'local_to_remote') return refuse('validation_error', { field: 'direction' });
    const access = validateTargetAccess(command.targetAccess, {
      localWikiId: wikiId,
      ...(typeof command.targetWikiId === 'string' ? { targetWikiId: command.targetWikiId } : {}),
      ...(typeof command.targetTenantId === 'string' ? { targetTenantId: command.targetTenantId } : {}),
    });
    if (!access.ok) return access;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.write', false, true);
    if (!authorized.ok) return authorized;
    return enrichPublicOutcome(
      normalizePort<ReferenceRecord>(
        await this.interlink.createLiveLink({
          ctx,
          authority: auth.authority,
          sourceWikiId: command.sourceWikiId as string,
          targetWikiId: command.targetWikiId as string,
          ...(typeof command.targetTenantId === 'string' ? { targetTenantId: command.targetTenantId } : {}),
          direction: command.direction as never,
          ...(command.targetAccess !== undefined ? { targetAccess: command.targetAccess as never } : {}),
        }),
      ),
    );
  }

  async createCopy(input: ComposeInterlinkCommand<CreateCopyInput>): Promise<Outcome<ReferenceRecord>> {
    const parsed = validateCommandInput(
      input,
      ['sourceWikiId', 'targetWikiId', 'targetTenantId', 'direction', 'query', 'limit', 'targetAccess'],
      ['sourceWikiId', 'targetWikiId', 'direction', 'query'],
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    if (command.sourceWikiId !== wikiId) return refuse('wiki_not_found', { subject: 'wikiId' });
    if (command.targetWikiId === command.sourceWikiId) return refuse('validation_error', { field: 'targetWikiId' });
    if (command.direction !== 'local_to_remote') return refuse('validation_error', { field: 'direction' });
    const query = validateCopyQuery(command.query);
    if (!query.ok) return query;
    const limit = validatePageLimit(this.limits, command.limit);
    if (!limit.ok) return limit;
    const access = validateTargetAccess(command.targetAccess, {
      localWikiId: wikiId,
      ...(typeof command.targetWikiId === 'string' ? { targetWikiId: command.targetWikiId } : {}),
      ...(typeof command.targetTenantId === 'string' ? { targetTenantId: command.targetTenantId } : {}),
    });
    if (!access.ok) return access;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.write', false, true);
    if (!authorized.ok) return authorized;
    return enrichPublicOutcome(
      normalizePort<ReferenceRecord>(
        await this.interlink.createCopy({
          ctx,
          authority: auth.authority,
          sourceWikiId: command.sourceWikiId as string,
          targetWikiId: command.targetWikiId as string,
          ...(typeof command.targetTenantId === 'string' ? { targetTenantId: command.targetTenantId } : {}),
          direction: command.direction as never,
          query: query.value as never,
          ...(limit.value !== undefined ? { limit: limit.value } : {}),
          ...(command.targetAccess !== undefined ? { targetAccess: command.targetAccess as never } : {}),
        }),
      ),
    );
  }

  async continueCopy(input: ComposeInterlinkCommand<ContinueCopyInput>): Promise<Outcome<ReferenceRecord>> {
    const parsed = validateCommandInput(input, ['referenceId', 'limit', 'targetAccess'], ['referenceId']);
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    const limit = validatePageLimit(this.limits, command.limit);
    if (!limit.ok) return limit;
    const access = validateTargetAccess(command.targetAccess, { localWikiId: wikiId });
    if (!access.ok) return access;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.write', false, true);
    if (!authorized.ok) return authorized;
    return enrichPublicOutcome(
      normalizePort<ReferenceRecord>(
        await this.interlink.continueCopy({
          ctx,
          authority: auth.authority,
          referenceId: command.referenceId as string,
          ...(limit.value !== undefined ? { limit: limit.value } : {}),
          ...(command.targetAccess !== undefined ? { targetAccess: command.targetAccess as never } : {}),
        }),
      ),
    );
  }

  async resolveReference(input: ComposeInterlinkCommand<ResolveReferenceInput>): Promise<Outcome<ReferenceRecord>> {
    const parsed = validateCommandInput(input, ['referenceId', 'targetAccess'], ['referenceId']);
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    const access = validateTargetAccess(command.targetAccess, { localWikiId: wikiId });
    if (!access.ok) return access;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.write', false, true);
    if (!authorized.ok) return authorized;
    return enrichPublicOutcome(
      normalizePort<ReferenceRecord>(
        await this.interlink.resolveReference({
          ctx,
          authority: auth.authority,
          referenceId: command.referenceId as string,
          ...(command.targetAccess !== undefined ? { targetAccess: command.targetAccess as never } : {}),
        }),
      ),
    );
  }

  async resolveCapabilityLink(input: ComposeCapabilityResolveInput): Promise<Outcome<ResolvedCapabilityLink>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'sharedWikiId', 'referenceId', 'capabilityToken']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const sharedWikiId = requiredString(r, 'sharedWikiId');
    if (!sharedWikiId.ok) return sharedWikiId;
    const referenceId = requiredString(r, 'referenceId');
    if (!referenceId.ok) return referenceId;
    const token = r.capabilityToken;
    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      Buffer.byteLength(token, 'utf8') > this.limits.capabilityTokenBytesMax() ||
      /[\s\u0000-\u001f]/.test(token)
    ) {
      return refuse('capability_invalid', { field: 'capabilityToken' });
    }
    const outcome = enrichPublicOutcome(
      normalizePort<ResolvedCapabilityLink>(
        await this.interlink.resolveCapabilityLink({
          ctx: ctx.value,
          sharedWikiId: sharedWikiId.value,
          referenceId: referenceId.value,
          capabilityToken: token,
        }),
      ),
    );
    if (
      !outcome.ok &&
      (outcome.refusal === 'capability_invalid' || outcome.refusal === 'capability_revoked') &&
      outcome.field === undefined &&
      outcome.subject === undefined
    ) {
      return refuse(outcome.refusal, { field: 'capabilityToken' });
    }
    return outcome;
  }

  async pullLiveUpdate(input: ComposeInterlinkCommand<PullLiveUpdateInput>): Promise<Outcome<PullLiveUpdateResult>> {
    const parsed = validateCommandInput(
      input,
      ['referenceId', 'end', 'targetAccess', 'targetTenantId', 'bindingScope', 'limit'],
      ['referenceId', 'end'],
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    if (command.end !== 'source' && command.end !== 'target') return refuse('validation_error', { field: 'end' });
    const access = validateTargetAccess(command.targetAccess, { localWikiId: wikiId });
    if (!access.ok) return access;
    const scope = validateScopedBinding(command);
    if (!scope.ok) return scope;
    const limit = validatePageLimit(this.limits, command.limit);
    if (!limit.ok) return limit;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.write', false, true);
    if (!authorized.ok) return authorized;
    return enrichPublicOutcome(
      normalizeCursorOutcome<PullLiveUpdateResult>(
        await this.interlink.pullLiveUpdate({
          ctx,
          authority: auth.authority,
          referenceId: command.referenceId as string,
          end: command.end as never,
          ...(command.targetAccess !== undefined ? { targetAccess: command.targetAccess as never } : {}),
          ...(typeof command.targetTenantId === 'string' ? { targetTenantId: command.targetTenantId } : {}),
          ...(typeof command.bindingScope === 'string' ? { bindingScope: command.bindingScope as never } : {}),
          ...(limit.value !== undefined ? { limit: limit.value } : {}),
        }),
      ),
    );
  }

  async resyncLiveLink(input: ComposeInterlinkCommand<ResyncLiveLinkInput>): Promise<Outcome<ReferenceRecord>> {
    const parsed = validateCommandInput(
      input,
      ['referenceId', 'targetAccess', 'targetTenantId', 'bindingScope'],
      ['referenceId'],
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    const access = validateTargetAccess(command.targetAccess, { localWikiId: wikiId });
    if (!access.ok) return access;
    const scope = validateScopedBinding(command);
    if (!scope.ok) return scope;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.write', false, true);
    if (!authorized.ok) return authorized;
    return enrichPublicOutcome(
      normalizeCursorOutcome<ReferenceRecord>(
        await this.interlink.resyncLiveLink({
          ctx,
          authority: auth.authority,
          referenceId: command.referenceId as string,
          ...(command.targetAccess !== undefined ? { targetAccess: command.targetAccess as never } : {}),
          ...(typeof command.targetTenantId === 'string' ? { targetTenantId: command.targetTenantId } : {}),
          ...(typeof command.bindingScope === 'string' ? { bindingScope: command.bindingScope as never } : {}),
        }),
      ),
    );
  }

  async revokeLiveLink(input: ComposeInterlinkCommand<RevokeLiveLinkInput>): Promise<Outcome<ReferenceRecord>> {
    const parsed = validateCommandInput(input, ['referenceId'], ['referenceId']);
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.write');
    if (!authorized.ok) return authorized;
    return enrichPublicOutcome(
      normalizePort<ReferenceRecord>(
        await this.interlink.revokeLiveLink({
          ctx,
          authority: auth.authority,
          referenceId: command.referenceId as string,
        }),
      ),
    );
  }

  async issueCapabilityLinkGrant(
    input: ComposeInterlinkCommand<IssueCapabilityLinkGrantInput>,
  ): Promise<Outcome<CapabilityLinkIssued>> {
    const parsed = validateCommandInput(
      input,
      ['wikiId', 'referenceId', 'expiresAt', 'targetTenantId', 'targetWikiId', 'targetReference', 'bindingScope'],
      ['referenceId'],
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    const scope = validateScopedBinding(command);
    if (!scope.ok) return scope;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.manage_capabilities', true, true);
    if (!authorized.ok) return authorized;
    return enrichPublicOutcome(
      normalizePort<CapabilityLinkIssued>(
        await this.interlink.issueCapabilityLinkGrant({
          ctx,
          authority: auth.authority,
          wikiId,
          referenceId: command.referenceId as string,
          ...(typeof command.expiresAt === 'string' ? { expiresAt: command.expiresAt } : {}),
          ...(typeof command.targetTenantId === 'string' ? { targetTenantId: command.targetTenantId } : {}),
          ...(typeof command.targetWikiId === 'string' ? { targetWikiId: command.targetWikiId } : {}),
          ...(typeof command.targetReference === 'string' ? { targetReference: command.targetReference } : {}),
          ...(typeof command.bindingScope === 'string' ? { bindingScope: command.bindingScope as never } : {}),
        }),
      ),
    );
  }

  async revokeCapabilityLinkGrant(
    input: ComposeInterlinkCommand<RevokeCapabilityLinkGrantInput>,
  ): Promise<Outcome<CapabilityLinkBinding>> {
    const parsed = validateCommandInput(input, ['wikiId', 'bindingId'], ['bindingId']);
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.manage_capabilities', true);
    if (!authorized.ok) return authorized;
    return normalizePort<CapabilityLinkBinding>(
      await this.interlink.revokeCapabilityLinkGrant({
        ctx,
        authority: auth.authority,
        wikiId,
        bindingId: command.bindingId as string,
      }),
    );
  }

  async listReferences(input: ComposeInterlinkCommand<ListReferencesInput>): Promise<Outcome<ListReferencesResult>> {
    const parsed = validateCommandInput(input, ['wikiId', 'kind', 'state', 'limit', 'cursor'], []);
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    if (command.kind !== undefined && command.kind !== 'live_link' && command.kind !== 'copy') {
      return refuse('validation_error', { field: 'kind' });
    }
    if (
      command.state !== undefined &&
      command.state !== 'active' &&
      command.state !== 'revoked' &&
      command.state !== 'tombstoned'
    ) {
      return refuse('validation_error', { field: 'state' });
    }
    const limit = validatePageLimit(this.limits, command.limit);
    if (!limit.ok) return limit;
    const cursor = optionalString(command, 'cursor');
    if (!cursor.ok) return cursor;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.read');
    if (!authorized.ok) return authorized;
    return normalizeCursorOutcome<ListReferencesResult>(
      await this.interlink.listReferences({
        ctx,
        authority: auth.authority,
        wikiId,
        ...(typeof command.kind === 'string' ? { kind: command.kind as never } : {}),
        ...(typeof command.state === 'string' ? { state: command.state as never } : {}),
        limit: resolvedPageLimit(this.limits, limit.value),
        ...(cursor.value !== undefined ? { cursor: cursor.value as InterlinkCursor } : {}),
      }),
    );
  }

  async listCapabilityLinkGrants(
    input: ComposeInterlinkCommand<ListCapabilityLinkGrantsInput>,
  ): Promise<Outcome<ListCapabilityLinkGrantsResult>> {
    const parsed = validateCommandInput(input, ['wikiId', 'referenceId', 'limit', 'cursor'], []);
    if (!parsed.ok) return parsed;
    const { ctx, auth, wikiId, command } = parsed.value;
    const limit = validatePageLimit(this.limits, command.limit);
    if (!limit.ok) return limit;
    const cursor = optionalString(command, 'cursor');
    if (!cursor.ok) return cursor;
    const authorized = await this.#authorize(ctx, auth, wikiId, 'wiki.read');
    if (!authorized.ok) return authorized;
    return normalizeCursorOutcome<ListCapabilityLinkGrantsResult>(
      await this.interlink.listCapabilityLinkGrants({
        ctx,
        authority: auth.authority,
        wikiId,
        ...(typeof command.referenceId === 'string' ? { referenceId: command.referenceId } : {}),
        limit: resolvedPageLimit(this.limits, limit.value),
        ...(cursor.value !== undefined ? { cursor: cursor.value as InterlinkCursor } : {}),
      }),
    );
  }

  async crossInstanceCatalogPage(
    input: ComposeCrossInstanceCatalogPageInput,
  ): Promise<Outcome<CrossInstanceCatalogPage>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'localWikiId',
      'targetWikiId',
      'query',
      'limit',
      'cursor',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const localWikiId = requiredString(r, 'localWikiId');
    if (!localWikiId.ok) return localWikiId;
    const targetWikiId = requiredString(r, 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const query = validateCopyQuery(r.query);
    if (!query.ok) return query;
    const limit = validatePageLimit(this.limits, r.limit);
    if (!limit.ok) return limit;
    const cursor = optionalString(r, 'cursor');
    if (!cursor.ok) return cursor;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: localWikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    return enrichPublicOutcome(
      normalizeCursorOutcome<CrossInstanceCatalogPage>(
        await this.crossInstance.fetchPublishedCatalogPage({
          ctx: ctx.value,
          targetWikiId: targetWikiId.value,
          query: query.value as never,
          limit: resolvedPageLimit(this.limits, limit.value),
          ...(cursor.value !== undefined ? { cursor: cursor.value as CatalogCursor } : {}),
        }),
      ),
    );
  }

  async crossInstanceChanges(input: ComposeCrossInstanceChangesInput): Promise<Outcome<CrossInstanceChangePage>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'localWikiId',
      'targetWikiId',
      'since',
      'limit',
      'targetAccess',
      'targetTenantId',
      'bindingScope',
      'targetReference',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const localWikiId = requiredString(r, 'localWikiId');
    if (!localWikiId.ok) return localWikiId;
    const targetWikiId = requiredString(r, 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const since = optionalString(r, 'since');
    if (!since.ok) return since;
    const limit = validatePageLimit(this.limits, r.limit);
    if (!limit.ok) return limit;
    const access = validateTargetAccess(r.targetAccess, {
      targetWikiId: targetWikiId.value,
      localWikiId: localWikiId.value,
      ...(typeof r.targetTenantId === 'string' ? { targetTenantId: r.targetTenantId } : {}),
    });
    if (!access.ok) return access;
    const scope = validateScopedBinding(r);
    if (!scope.ok) return scope;
    const targetReference = optionalString(r, 'targetReference');
    if (!targetReference.ok) return targetReference;
    if (targetReference.value !== undefined && targetReference.value.includes('*')) {
      return refuse('validation_error', { field: 'targetReference' });
    }
    const capabilityMode = isPlainObject(r.targetAccess) && r.targetAccess.mode === 'capability';
    if (capabilityMode && targetReference.value === undefined) {
      return refuse('validation_error', { field: 'targetReference' });
    }
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: localWikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    return enrichPublicOutcome(
      normalizeCursorOutcome<CrossInstanceChangePage>(
        await this.crossInstance.fetchPublishedChanges({
          ctx: ctx.value,
          targetWikiId: targetWikiId.value,
          ...(since.value !== undefined ? { since: since.value as never } : {}),
          limit: resolvedPageLimit(this.limits, limit.value),
          ...(r.targetAccess !== undefined ? { targetAccess: r.targetAccess as never } : {}),
          ...(typeof r.targetTenantId === 'string' ? { targetTenantId: r.targetTenantId } : {}),
          ...(typeof r.bindingScope === 'string' ? { bindingScope: r.bindingScope as never } : {}),
          ...(targetReference.value !== undefined ? { targetReference: targetReference.value } : {}),
        }),
      ),
    );
  }

  async crossInstancePublicGate(
    input: ComposeCrossInstancePublicGateInput,
  ): Promise<Outcome<PublicationGateDecision>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'localWikiId', 'targetWikiId', 'path']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const localWikiId = requiredString(r, 'localWikiId');
    if (!localWikiId.ok) return localWikiId;
    const targetWikiId = requiredString(r, 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    if (
      r.path !== 'searchability' &&
      r.path !== 'reference' &&
      r.path !== 'citation' &&
      r.path !== 'vector_egress'
    ) {
      return refuse('validation_error', { field: 'path' });
    }
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: localWikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    return enrichPublicOutcome(
      normalizePort<PublicationGateDecision>(
        await this.crossInstance.checkPublicGate({
          ctx: ctx.value,
          targetWikiId: targetWikiId.value,
          path: r.path,
        }),
      ),
    );
  }

  async fetchTargetAuthority(input: ComposeFetchTargetAuthorityInput): Promise<Outcome<ResolvedAuthority>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'localWikiId',
      'targetWikiId',
      'targetTenantId',
      'targetReference',
      'capabilityToken',
      'bindingScope',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const localWikiId = requiredString(r, 'localWikiId');
    if (!localWikiId.ok) return localWikiId;
    const targetWikiId = requiredString(r, 'targetWikiId');
    if (!targetWikiId.ok) return targetWikiId;
    const targetTenantId = requiredString(r, 'targetTenantId');
    if (!targetTenantId.ok) return targetTenantId;
    const targetReference = requiredString(r, 'targetReference');
    if (!targetReference.ok) return targetReference;
    if (targetReference.value.includes('*')) {
      return refuse('validation_error', { field: 'targetReference' });
    }
    if (typeof r.capabilityToken !== 'string' || r.capabilityToken.length === 0) {
      return refuse('validation_error', { field: 'capabilityToken' });
    }
    if (
      Buffer.byteLength(r.capabilityToken, 'utf8') > this.limits.capabilityTokenBytesMax() ||
      /[\s\u0000-\u001f]/.test(r.capabilityToken)
    ) {
      return refuse('capability_invalid', { field: 'capabilityToken' });
    }
    if (typeof r.bindingScope !== 'string' || !BINDING_SCOPES.includes(r.bindingScope)) {
      return refuse('validation_error', { field: 'bindingScope' });
    }
    const bound = this.authz.bindWiki(auth.value, localWikiId.value);
    if (!bound.ok) return bound;
    return normalizePort<ResolvedAuthority>(
      await this.crossInstance.fetchTargetAuthority({
        ctx: ctx.value,
        targetWikiId: targetWikiId.value,
        targetTenantId: targetTenantId.value,
        targetReference: targetReference.value,
        capabilityToken: r.capabilityToken,
        bindingScope: r.bindingScope as never,
      }),
    );
  }

  async issueCrossTenantCapabilityBinding(
    input: ComposeIssueCrossTenantCapabilityBindingInput,
  ): Promise<Outcome<CrossTenantCapabilityBindingIssued>> {
    const identity = this.identity ?? this.authz.identity;
    return issueCrossTenantBinding(input, identity, this.authz, this.limits);
  }

  async verifyCrossTenantCapabilityBinding(
    input: ComposeVerifyCrossTenantCapabilityBindingInput,
  ): Promise<Outcome<CrossTenantCapabilityBindingResolved>> {
    const identity = this.identity ?? this.authz.identity;
    return verifyCrossTenantBinding(input, identity, this.limits);
  }

  async revokeCrossTenantCapabilityBinding(
    input: ComposeRevokeCrossTenantCapabilityBindingInput,
  ): Promise<Outcome<CrossTenantCapabilityBindingRecord>> {
    const identity = this.identity ?? this.authz.identity;
    return revokeCrossTenantBinding(input, identity, this.authz);
  }
}

export type { CatalogQueryResult };
