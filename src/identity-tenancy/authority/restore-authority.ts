import type { Clock, IdSource } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import { RESTORE_AUTHORITY_TTL_MS } from '../constants.ts';
import {
  OperationGuard,
  refuse,
  readString,
  readStringArray,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  OperationContext,
  Outcome,
  RestoreAuthorization,
} from '../ports/identity-port.ts';
import {
  toPublicRestore,
  type InMemoryControlPlaneStore,
  type StoredRestoreAuthority,
} from '../storage/control-plane.ts';
import type { AccountService } from '../auth/accounts.ts';

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

type RestoreParsed = { sessionRef: string; restoreId: string; affectedWikiIds: string[] };

export class RestoreAuthorityService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #accounts: AccountService;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    accounts: AccountService;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
  }) {
    this.#store = deps.store;
    this.#accounts = deps.accounts;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
  }

  async authorizeSystemRestore(raw: unknown): Promise<Outcome<RestoreAuthorization>> {
    const spec: OperationSpec<PlainObject, RestoreParsed> = {
      allowedKeys: ['ctx', 'sessionRef', 'restoreId', 'affectedWikiIds'],
      requiredKeys: ['ctx', 'sessionRef', 'restoreId', 'affectedWikiIds'],
      validate: (input) => {
        const sessionRef = readString(input, 'sessionRef', { safeId: true, maxBytes: 256 }) as string;
        const restoreId = readString(input, 'restoreId', { safeId: true, maxBytes: 256 }) as string;
        const affected = readStringArray(input, 'affectedWikiIds', { required: true }) as string[];
        if (affected.length === 0) refuse('validation_error', { field: 'affectedWikiIds' });
        if (new Set(affected).size !== affected.length) {
          refuse('validation_error', { field: 'affectedWikiIds' });
        }
        for (const wikiId of affected) {
          if (
            Buffer.byteLength(wikiId, 'utf8') > 256 ||
            /[\/\\\0\r\n]/.test(wikiId) ||
            !/^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(wikiId)
          ) {
            refuse('validation_error', { field: 'affectedWikiIds' });
          }
        }
        return { sessionRef, restoreId, affectedWikiIds: affected };
      },
    };
    return this.#guard.run('authorizeSystemRestore', raw, spec, async (ctx, input) => {
      const now = this.#clock.now();
      const session = await this.#accounts.getActiveSession(input.sessionRef, now);
      if (!session) refuse('unauthenticated', { subject: 'session' });
      const account = this.#accounts.getAccount(session.accountId);
      if (!account || account.state !== 'active') {
        refuse('unauthenticated', { subject: 'session' });
      }
      if (account.kind !== 'operator') {
        refuse('forbidden', {
          subject: 'restore.authority',
          detail: { restoreId: input.restoreId, reason: 'non_operator' },
        });
      }
      for (const wikiId of input.affectedWikiIds) {
        const wiki = this.#store.getWiki(wikiId);
        const tenant = wiki ? this.#store.getTenant(wiki.tenantId) : undefined;
        if (!wiki || wiki.state === 'deleted' || !tenant || tenant.state === 'deleted') {
          refuse('forbidden', {
            subject: 'restore.authority',
            detail: { restoreId: input.restoreId, reason: 'unknown_wiki' },
          });
        }
      }
      const existing = this.#store.listRestoreAuthoritiesByRestoreId(input.restoreId);
      if (existing.length > 0) {
        const active = existing.find(
          (record) =>
            record.state === 'active' &&
            record.revokedAt === undefined &&
            Date.parse(record.expiresAt) > now.getTime(),
        );
        if (!active) {
          refuse('forbidden', {
            subject: 'restore.authority',
            detail: { restoreId: input.restoreId, reason: 'expired_or_revoked' },
          });
        }
        const covered = input.affectedWikiIds.every((wikiId) => active.affectedWikiIds.includes(wikiId));
        if (!covered) {
          refuse('forbidden', {
            subject: 'restore.authority',
            detail: { restoreId: input.restoreId, reason: 'uncovered' },
          });
        }
        this.#logger.audit({
          operation: 'authorizeSystemRestore',
          ids: idsOf(ctx),
          subject: active.restoreAuthorityId,
          detail: { restoreId: input.restoreId, affectedCount: active.affectedWikiIds.length, idempotent: true },
        });
        return toPublicRestore(active);
      }
      const restoreAuthorityId = this.#idSource.next('restore');
      const expiresAt = new Date(now.getTime() + RESTORE_AUTHORITY_TTL_MS).toISOString();
      const record: StoredRestoreAuthority = {
        restoreAuthorityId,
        restoreId: input.restoreId,
        operatorAccountId: account.accountId,
        affectedWikiIds: [...input.affectedWikiIds],
        authorityKind: 'system_operator',
        issuedAt: now.toISOString(),
        expiresAt,
        state: 'active',
      };
      this.#store.putRestoreAuthority(record);
      this.#logger.audit({
        operation: 'authorizeSystemRestore',
        ids: idsOf(ctx),
        subject: restoreAuthorityId,
        detail: {
          restoreId: input.restoreId,
          affectedCount: input.affectedWikiIds.length,
          authorityKind: 'system_operator',
        },
      });
      return toPublicRestore(record);
    });
  }

  affectedWikiIdsComplete(record: RestoreAuthorization, affectedWikiIds: string[]): boolean {
    return affectedWikiIds.every((wikiId) => record.affectedWikiIds.includes(wikiId));
  }
}
