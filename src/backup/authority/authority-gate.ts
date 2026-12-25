import type {
  BackupRefusalName,
  IdentityPort,
  Outcome,
  ResolvedAuthority,
  RestoreAuthorization,
  RestoreId,
  WikiAction,
  OperationContext,
} from '../ports/backup-repository-port.ts';
import { okOutcome, refuseBackup } from '../errors/refusal-mapping.ts';
import type { BackupClock } from '../ports/backup-repository-port.ts';

export interface AuthorityGate {
  authorizeWiki(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    wikiId: string,
    action: WikiAction,
  ): Promise<Outcome<true>>;
  authorizeSystemRestore(input: {
    readonly ctx: OperationContext;
    readonly operatorSessionRef: string;
    readonly restoreId: RestoreId;
    readonly affectedWikiIds: readonly string[];
  }): Promise<Outcome<RestoreAuthorization>>;
}

function normalizeIdentityRefusal(
  refusal: BackupRefusalName,
  field: string | undefined,
  subject: string | undefined,
): Outcome<never> {
  return refuseBackup(refusal, {
    ...(field !== undefined ? { field } : {}),
    ...(subject !== undefined ? { subject } : {}),
  });
}

export class IdentityAuthorityGate implements AuthorityGate {
  readonly #identity: IdentityPort;
  readonly #clock: BackupClock;

  constructor(identity: IdentityPort, clock: BackupClock) {
    this.#identity = identity;
    this.#clock = clock;
  }

  async authorizeWiki(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    wikiId: string,
    action: WikiAction,
  ): Promise<Outcome<true>> {
    if (wikiId !== authority.wikiId) {
      return refuseBackup('wiki_not_found', { field: 'wikiId' });
    }
    let decision;
    try {
      decision = await this.#identity.authorizeAction({
        ctx,
        authority,
        action,
      });
    } catch {
      return refuseBackup('internal_error');
    }
    if (!decision.ok) {
      let field = decision.field;
      const subject = decision.subject;
      if (action === 'key.repository' && decision.refusal === 'forbidden' && field === undefined) {
        field = 'authority';
      }
      return normalizeIdentityRefusal(decision.refusal, field, subject);
    }
    if (action === 'key.repository' && authority.role !== 'owner') {
      // Defense in depth: owner key.repository authority is required even if a
      // caller/fixture allowed a weaker role.
      return refuseBackup('forbidden', { field: 'authority' });
    }
    if (decision.value.allowed !== true) {
      return refuseBackup('forbidden');
    }
    return okOutcome(true);
  }

  async authorizeSystemRestore(input: {
    readonly ctx: OperationContext;
    readonly operatorSessionRef: string;
    readonly restoreId: RestoreId;
    readonly affectedWikiIds: readonly string[];
  }): Promise<Outcome<RestoreAuthorization>> {
    let authorization;
    try {
      authorization = await this.#identity.authorizeSystemRestore({
        ctx: input.ctx,
        sessionRef: input.operatorSessionRef,
        restoreId: input.restoreId,
        affectedWikiIds: [...input.affectedWikiIds],
      });
    } catch {
      return refuseBackup('internal_error');
    }
    if (!authorization.ok) {
      const field = authorization.field;
      const subject =
        authorization.refusal === 'forbidden'
          ? authorization.subject ?? 'restore.authority'
          : authorization.subject;
      return normalizeIdentityRefusal(authorization.refusal, field, subject);
    }
    const auth = authorization.value;
    const requested = new Set(input.affectedWikiIds);
    const granted = new Set(auth.affectedWikiIds ?? []);
    let coversAll = requested.size > 0 && granted.size === requested.size;
    if (coversAll) {
      for (const wiki of requested) {
        if (!granted.has(wiki)) {
          coversAll = false;
          break;
        }
      }
    }
    const nowMs = Date.parse(this.#clock.now());
    const expiresMs = Date.parse(auth.expiresAt);
    const active =
      auth.authorityKind === 'system_operator' &&
      auth.state === 'active' &&
      auth.restoreId === input.restoreId &&
      Number.isFinite(expiresMs) &&
      Number.isFinite(nowMs) &&
      expiresMs > nowMs;
    if (!coversAll || !active || !Array.isArray(auth.affectedWikiIds)) {
      return refuseBackup('forbidden', { subject: 'restore.authority' });
    }
    return okOutcome(auth);
  }
}
