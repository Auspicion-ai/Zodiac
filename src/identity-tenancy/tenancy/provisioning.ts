import { getLimitNumber } from '../../shared/canonical.ts';
import type { Clock, IdSource } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import { AUTHORITY_TTL_MS } from '../constants.ts';
import {
  ENCRYPTION_LEVELS,
  OperationGuard,
  refuse,
  readBoolean,
  readEnum,
  readString,
  WIKI_NAME_MAX_BYTES,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  EncryptionLevel,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  TenantRecord,
  TenantWikiRecord,
} from '../ports/identity-port.ts';
import type {
  InMemoryControlPlaneStore,
  StoredAuthority,
  StoredTenantRecord,
  StoredWiki,
} from '../storage/control-plane.ts';
import type { InMemoryTenantDbRouter, ProvisioningAdapter } from '../storage/tenant-db.ts';
import type { AccountService } from '../auth/accounts.ts';
import type { KeyRecordStore } from '../keys/key-records.ts';
import { assertOperationActive, runInCompensationScope } from '../operation-scope.ts';

export interface RegionPolicy {
  readonly defaultRegion?: string;
  isAllowed(region: string): boolean;
}

const SAFE_REGION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;


function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

type ProvisionParsed = {
  sessionRef: string;
  wikiName: string;
  encryptionLevel?: EncryptionLevel;
  acknowledgeNoEscrowHazard?: boolean;
  escrowWrappedKey?: string;
  region?: string;
};

export class TenantProvisioner {
  readonly #store: InMemoryControlPlaneStore;
  readonly #router: InMemoryTenantDbRouter;
  readonly #adapter: ProvisioningAdapter;
  readonly #accounts: AccountService;
  readonly #keys: KeyRecordStore;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;
  readonly #regionPolicy?: RegionPolicy;
  readonly #provisioningFault?: (step: string) => boolean;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    router: InMemoryTenantDbRouter;
    adapter: ProvisioningAdapter;
    accounts: AccountService;
    keys: KeyRecordStore;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
    regionPolicy?: RegionPolicy;
    provisioningFault?: (step: string) => boolean;
  }) {
    this.#store = deps.store;
    this.#router = deps.router;
    this.#adapter = deps.adapter;
    this.#accounts = deps.accounts;
    this.#keys = deps.keys;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
    this.#regionPolicy = deps.regionPolicy;
    this.#provisioningFault = deps.provisioningFault;
  }

  #shouldFail(step: string): boolean {
    return this.#provisioningFault ? this.#provisioningFault(step) : false;
  }

  async provisionTenantWiki(raw: unknown): Promise<Outcome<TenantWikiRecord>> {
    const spec: OperationSpec<PlainObject, ProvisionParsed> = {
      allowedKeys: [
        'ctx',
        'sessionRef',
        'wikiName',
        'encryptionLevel',
        'acknowledgeNoEscrowHazard',
        'escrowWrappedKey',
        'region',
      ],
      requiredKeys: ['ctx', 'sessionRef', 'wikiName'],
      validate: (input) => {
        const sessionRef = readString(input, 'sessionRef', { safeId: true, maxBytes: 256 }) as string;
        const wikiName = readString(input, 'wikiName', {
          maxBytes: WIKI_NAME_MAX_BYTES,
          nonEmpty: true,
        }) as string;
        if (/[\0\r\n]/.test(wikiName)) {
          refuse('validation_error', { field: 'wikiName' });
        }
        const encryptionLevel = readEnum<EncryptionLevel>(
          input,
          'encryptionLevel',
          ENCRYPTION_LEVELS,
          { required: false },
        );
        const acknowledgeNoEscrowHazard = readBoolean(input, 'acknowledgeNoEscrowHazard', {
          required: false,
        });
        const escrowWrappedKey = readString(input, 'escrowWrappedKey', {
          required: false,
          maxBytes: getLimitNumber('json_request_body_bytes_max'),
          nonEmpty: false,
        });
        const region = readString(input, 'region', {
          required: false,
          maxBytes: 128,
          nonEmpty: true,
        });
        return {
          sessionRef,
          wikiName,
          ...(encryptionLevel !== undefined ? { encryptionLevel } : {}),
          ...(acknowledgeNoEscrowHazard !== undefined ? { acknowledgeNoEscrowHazard } : {}),
          ...(escrowWrappedKey !== undefined ? { escrowWrappedKey } : {}),
          ...(region !== undefined ? { region } : {}),
        };
      },
    };
    return this.#guard.run('provisionTenantWiki', raw, spec, async (ctx, input) => {
      const now = this.#clock.now();
      const session = await this.#accounts.getActiveSession(input.sessionRef, now);
      if (!session) refuse('unauthenticated', { subject: 'session' });
      const account = this.#accounts.getAccount(session.accountId);
      if (!account || account.state !== 'active') {
        refuse('unauthenticated', { subject: 'session' });
      }
      const level: EncryptionLevel = input.encryptionLevel ?? 'client_escrow_wrapped';
      if (level === 'client_escrow_wrapped') {
        if (input.escrowWrappedKey === undefined || input.escrowWrappedKey.length === 0) {
          refuse('validation_error', { field: 'escrowWrappedKey' });
        }
      } else if (input.escrowWrappedKey !== undefined) {
        refuse('validation_error', { field: 'escrowWrappedKey' });
      }
      if (level === 'client_no_escrow' && input.acknowledgeNoEscrowHazard !== true) {
        refuse('validation_error', { field: 'acknowledgeNoEscrowHazard' });
      }
      const regionPolicy = this.#regionPolicy;
      if (!regionPolicy) {
        refuse('validation_error', {
          field: 'region',
          detail: { reason: 'region_policy_unconfigured' },
        });
      }
      let resolvedRegion: string | undefined;
      if (input.region !== undefined) {
        if (!SAFE_REGION_PATTERN.test(input.region) || !regionPolicy.isAllowed(input.region)) {
          refuse('validation_error', { field: 'region' });
        }
        resolvedRegion = input.region;
      } else if (regionPolicy.defaultRegion !== undefined) {
        const fallback = regionPolicy.defaultRegion;
        if (!SAFE_REGION_PATTERN.test(fallback) || !regionPolicy.isAllowed(fallback)) {
          refuse('validation_error', { field: 'region' });
        }
        resolvedRegion = fallback;
      }

      const tenantId = this.#idSource.next('ten');
      const wikiId = this.#idSource.next('wiki');
      let databaseId: string | undefined;
      let tenantCreated = false;
      let wikiCreated = false;
      let authorityRef: string | undefined;
      let keyInitialized = false;
      try {
        if (this.#shouldFail('database')) {
          throw new Error('provisioning_fault');
        }
        const createdDb = await this.#adapter.createTenantDatabase(tenantId, resolvedRegion);
        databaseId = createdDb.databaseId;
        assertOperationActive();
        const tenantDb = this.#router.attachDatabase(tenantId, databaseId, createdDb.tenantDb);
        const createdAt = now.toISOString();
        const tenantRecord: StoredTenantRecord = {
          tenantId,
          wikiId,
          ...(resolvedRegion !== undefined ? { region: resolvedRegion } : {}),
          databaseId,
          state: 'provisioning',
          createdAt,
        };
        this.#store.putTenant(tenantRecord);
        tenantCreated = true;
        const wikiRecord: StoredWiki = {
          wikiId,
          tenantId,
          name: input.wikiName,
          ownerAccountId: session.accountId,
          encryptionLevel: level,
          ...(resolvedRegion !== undefined ? { region: resolvedRegion } : {}),
          keyId: '',
          state: 'provisioning',
          createdAt,
          ...(level === 'client_no_escrow' ? { noEscrowHazardAcknowledged: true } : {}),
        };
        this.#store.putWiki(wikiRecord);
        wikiCreated = true;
        tenantDb.putAcl({
          wikiId,
          accountId: session.accountId,
          role: 'owner',
          createdAt,
          updatedAt: createdAt,
          grantedBy: session.accountId,
        });
        if (this.#shouldFail('wiki_acl')) {
          throw new Error('provisioning_fault');
        }
        if (this.#shouldFail('key_init')) {
          throw new Error('provisioning_fault');
        }
        authorityRef = this.#idSource.next('auth');
        const authorityExpiry = Math.min(
          now.getTime() + AUTHORITY_TTL_MS,
          Date.parse(session.expiresAt),
        );
        const expiresAt = new Date(authorityExpiry).toISOString();
        const storedAuthority: StoredAuthority = {
          authorityRef,
          accountId: session.accountId,
          authMethod: session.authMethod,
          ...(session.deviceId !== undefined ? { deviceId: session.deviceId } : {}),
          wikiId,
          tenantId,
          role: 'owner',
          sessionRef: session.sessionRef,
          issuedAt: createdAt,
          expiresAt,
        };
        this.#store.putAuthority(storedAuthority);
        const authority: ResolvedAuthority = {
          authorityRef,
          principalId: session.accountId,
          tenantId,
          wikiId,
          role: 'owner',
          encryptionLevel: level,
          authMethod: session.authMethod,
          issuedAt: createdAt,
          expiresAt,
        };
        const internalCtx: OperationContext = {
          requestId: ctx.requestId,
          correlationId: ctx.correlationId,
          surface: 'internal',
        };
        const keyRecord = await this.#keys.initializeWikiKeyForProvisioning(
          internalCtx,
          {
            authority,
            tenantId,
            wikiId,
            encryptionLevel: level,
            ...(input.acknowledgeNoEscrowHazard !== undefined
              ? { acknowledgeNoEscrowHazard: input.acknowledgeNoEscrowHazard }
              : {}),
            ...(input.escrowWrappedKey !== undefined
              ? { escrowWrappedKey: input.escrowWrappedKey }
              : {}),
          },
          { emitAudit: false },
        );
        assertOperationActive();
        keyInitialized = true;
        if (this.#shouldFail('commit')) {
          throw new Error('provisioning_fault');
        }
        this.#store.putWiki({ ...wikiRecord, keyId: keyRecord.keyId, state: 'active' });
        const activeTenant: StoredTenantRecord = { ...tenantRecord, state: 'active' };
        this.#store.putTenant(activeTenant);
        this.#logger.audit({
          operation: 'initializeWikiKey',
          ids: idsOf(ctx),
          subject: keyRecord.keyId,
          detail: {
            wikiId,
            tenantId,
            level,
            escrowPresent: keyRecord.escrowPresent,
            repositoryKeySource: keyRecord.repositoryKeySource,
            provisioning: true,
            noEscrowHazardAcknowledged: level === 'client_no_escrow',
          },
        });
        this.#logger.audit({
          operation: 'provisionTenantWiki',
          ids: idsOf(ctx),
          subject: tenantId,
          detail: {
            wikiId,
            level,
            escrowPresent: keyRecord.escrowPresent,
            repositoryKeySource: keyRecord.repositoryKeySource,
            region: resolvedRegion ?? 'default',
            noEscrowHazardAcknowledged: level === 'client_no_escrow',
          },
        });
        return {
          tenantId,
          wikiId,
          ownerAccountId: session.accountId,
          encryptionLevel: level,
          ...(resolvedRegion !== undefined ? { region: resolvedRegion } : {}),
          keyId: keyRecord.keyId,
          state: 'active',
          createdAt,
        };
      } catch {
        await runInCompensationScope(async () => {
          if (databaseId !== undefined) {
            try {
              await this.#adapter.dropTenantDatabase(databaseId);
            } catch {
              // Compensation is best-effort; the original failure remains the outcome.
            }
            try {
              this.#router.detachDatabase(databaseId);
            } catch {
              // Ignore detach failures during compensation.
            }
          }
          try {
            if (wikiCreated) this.#store.deleteWiki(wikiId);
            if (tenantCreated) this.#store.deleteTenant(tenantId);
            if (authorityRef !== undefined) this.#store.deleteAuthority(authorityRef);
            if (keyInitialized) this.#store.deleteKeyRecord(wikiId);
          } catch {
            // Ignore cleanup failures during compensation.
          }
        });
        throw new Error('provisioning_failed');
      }
    });
  }
}
