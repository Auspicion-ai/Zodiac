import type {
  DiscoveryPort,
} from '../ports/discovery-port.ts';
import type {
  AdvertiseWikiInput,
  WithdrawWikiInput,
  GetDiscoveryRecordInput,
} from '../ports/discovery-port.ts';
import type {
  DiscoveryAdvertisementRecord,
  OperationContext,
  Outcome,
  PublicationRecord,
  PublicationRefusalName,
  ResolvedAuthority,
  RestoreAuthorization,
} from '../ports/publication-port.ts';
import type { PublicationStoreAdapter } from '../ports/publication-store-adapter.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { PublicationClock } from '../bounds/clock.ts';
import { nowIso } from '../bounds/clock.ts';
import type { PublicationFaultInjector } from '../bounds/faults.ts';
import type { TimeoutSeam } from '../bounds/timeout.ts';
import type { RateLimiter } from '../bounds/rate-limiter.ts';
import type { PerWikiFence } from '../bounds/fence.ts';
import type { RedactedLogger } from '../logging/redacted-events.ts';
import type { AuthorityGate } from '../authority/authority-gate.ts';
import type { SolomonClient } from './solomon-client.ts';
import { DiscoveryWithdrawal, defaultDiscoveryRecord } from './advertisement-registry.ts';
import {
  candidateSubject,
  validateAuthorityShape,
  validateBooleanInput,
  validateEnvelope,
  validateWikiId,
} from '../service/input-validation.ts';
import { enforceRateLimit } from '../service/common.ts';
import {
  isClientEncrypted,
  withAuthorityEncryptionLevel,
  defaultPublicationRecord,
  isActivePublished,
} from '../one-way-publication/record.ts';
import { evaluateAuthorityGate } from '../gates/public-closure.ts';
import { factSheetRefFor } from '../fact-sheets/fact-sheet-gate.ts';
import { okOutcome, refuseOutcome, refusalSeverity, sanitizeRefusal } from '../errors/refusal-mapping.ts';

export interface DiscoveryServiceDeps {
  readonly store: PublicationStoreAdapter;
  readonly solomonClient: SolomonClient;
  readonly faults: PublicationFaultInjector;
  readonly timeout: TimeoutSeam;
  readonly limits: LimitsAdapter;
  readonly clock: PublicationClock;
  readonly rateLimiter: RateLimiter;
  readonly fence: PerWikiFence;
  readonly logger: RedactedLogger;
  readonly authorityGate: AuthorityGate;
}

export class DiscoveryService implements DiscoveryPort {
  readonly #deps: DiscoveryServiceDeps;
  readonly #withdrawal: DiscoveryWithdrawal;

  constructor(deps: DiscoveryServiceDeps) {
    this.#deps = deps;
    this.#withdrawal = new DiscoveryWithdrawal({
      store: deps.store,
      solomon: deps.solomonClient,
      faults: deps.faults,
      timeout: deps.timeout,
    });
  }

  #refuse(input: {
    readonly raw: unknown;
    readonly operation: string;
    readonly event: string;
    readonly refusal: PublicationRefusalName;
    readonly field?: string;
    readonly subject?: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  }): Outcome<never> {
    return this.#deps.logger.refusal({
      input: input.raw,
      operation: input.operation,
      event: input.event,
      refusal: input.refusal,
      ...(input.field !== undefined ? { field: input.field } : {}),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
    });
  }

  async advertiseWiki(rawInput: AdvertiseWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>> {
    const operation = 'advertiseWiki';
    const event = 'discovery.advertise_refused';
    try {
      const env = validateEnvelope(
        rawInput,
        {
          allowed: ['ctx', 'authority', 'wikiId', 'advertiseVectors'],
          required: ['ctx', 'authority', 'wikiId', 'advertiseVectors'],
        },
        this.#deps.limits,
      );
      if (!env.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...env.failure,
        });
      }
      const authShape = validateAuthorityShape(env.obj.authority);
      if (!authShape.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...authShape.failure,
          subject: candidateSubject(env.obj),
        });
      }
      const wikiIdResult = validateWikiId(env.obj.wikiId);
      if (!wikiIdResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...wikiIdResult.failure,
          subject: candidateSubject(env.obj),
        });
      }
      const flagResult = validateBooleanInput(env.obj.advertiseVectors, 'advertiseVectors');
      if (!flagResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...flagResult.failure,
          subject: wikiIdResult.value,
        });
      }
      const ctx = env.obj.ctx as OperationContext;
      const authority = authShape.value;
      const wikiId = wikiIdResult.value;
      const advertiseVectors = flagResult.value;
      const rate = await enforceRateLimit({
        rateLimiter: this.#deps.rateLimiter,
        operation,
        wikiId,
        ctx,
        principalId: authority.principalId,
      });
      if (!rate.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'rate_limited',
          field: 'rateLimit',
          subject: wikiId,
        });
      }
      return await this.#deps.fence.run(wikiId, async () => {
        const now = nowIso(this.#deps.clock);
        const auth = await this.#deps.authorityGate.requireAction({
          ctx,
          authority,
          wikiId,
          action: 'wiki.publish',
          operation,
          now,
        });
        if (!auth.ok) {
          const refusal = this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: auth.refusal,
            ...(auth.field !== undefined ? { field: auth.field } : {}),
            subject: auth.subject ?? wikiId,
          });
          return refusal as Outcome<never>;
        }
        let existing: PublicationRecord | null;
        try {
          existing = await this.#deps.store.load(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (existing !== null && existing.tenantId !== authority.tenantId) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'wiki_not_found',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const effective = existing
          ? withAuthorityEncryptionLevel(existing, authority.encryptionLevel)
          : defaultPublicationRecord({
              wikiId,
              tenantId: authority.tenantId,
              encryptionLevel: authority.encryptionLevel,
              now,
            });
        if (isClientEncrypted(effective.encryptionLevel)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'encryption_lift_required',
            field: 'encryptionLevel',
            subject: wikiId,
          });
        }
        if (!isActivePublished(effective)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'not_published',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const discoverability = evaluateAuthorityGate(effective, 'discoverability');
        if (!discoverability.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: discoverability.refusal,
            ...(discoverability.field !== undefined ? { field: discoverability.field } : {}),
            subject: discoverability.subject ?? wikiId,
          });
        }
        if (advertiseVectors) {
          const vectorGate = evaluateAuthorityGate(effective, 'vector_egress');
          if (!vectorGate.ok) {
            return this.#refuse({
              raw: rawInput,
              operation,
              event,
              refusal: vectorGate.refusal,
              ...(vectorGate.field !== undefined ? { field: vectorGate.field } : {}),
              subject: vectorGate.subject ?? wikiId,
            });
          }
        }
        let existingAd: DiscoveryAdvertisementRecord | null;
        try {
          existingAd = await this.#deps.store.loadDiscovery(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (
          existingAd !== null &&
          existingAd.state === 'advertised' &&
          existingAd.advertiseVectors === advertiseVectors &&
          existingAd.publicationRevision === effective.revision
        ) {
          return okOutcome(existingAd);
        }
        if (this.#deps.timeout.expired(operation)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'upstream_unavailable',
            field: 'discovery',
            subject: wikiId,
          });
        }
        if (this.#deps.faults.isActive('fault.discovery.advertise')) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'upstream_unavailable',
            field: 'discovery',
            subject: wikiId,
          });
        }
        try {
          const advertised = await this.#deps.solomonClient.advertise({
            ctx,
            wikiId,
            publicationRevision: effective.revision,
            advertiseVectors,
            ...(effective.factSheet.state === 'ready'
              ? { factSheetRef: factSheetRefFor(effective) }
              : {}),
          });
          if (!advertised.ok) {
            return this.#refuse({
              raw: rawInput,
              operation,
              event,
              refusal: 'upstream_unavailable',
              field: 'discovery',
              subject: wikiId,
            });
          }
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'upstream_unavailable',
            field: 'discovery',
            subject: wikiId,
          });
        }
        const persistCompensationFailure = async (
          currentRecord: PublicationRecord | null,
        ): Promise<boolean> => {
          const revision = currentRecord?.revision ?? effective.revision;
          const tenantId = currentRecord?.tenantId ?? effective.tenantId;
          const pendingRecord: DiscoveryAdvertisementRecord = {
            wikiId,
            tenantId,
            state: 'withdraw_pending',
            advertiseVectors,
            publicationRevision: revision,
            lastRefusal: 'upstream_unavailable',
          };
          try {
            const savedPending = await this.#deps.store.saveDiscovery({
              record: pendingRecord,
              expectedPublicationRevision: revision,
              requireNoDeletion: false,
            });
            return savedPending.ok;
          } catch {
            return false;
          }
        };
        const compensate = async (
          currentRecord: PublicationRecord | null,
        ): Promise<boolean> => {
          try {
            const withdrawn = await this.#deps.solomonClient.withdraw({ ctx, wikiId });
            if (withdrawn.ok) return true;
          } catch {
            // Fall through to durable withdraw_pending record.
          }
          const persisted = await persistCompensationFailure(currentRecord);
          this.#deps.logger.refusal({
            ctx,
            operation,
            event: 'discovery.withdraw_refused',
            refusal: 'upstream_unavailable',
            field: 'discovery',
            subject: wikiId,
            level: 'error',
          });
          if (!persisted) {
            this.#deps.logger.refusal({
              ctx,
              operation,
              event: 'publication.state_refused',
              refusal: 'internal_error',
              field: 'store',
              subject: wikiId,
              level: 'error',
            });
          }
          return false;
        };
        let current: PublicationRecord | null;
        try {
          current = await this.#deps.store.load(wikiId);
        } catch {
          await compensate(null);
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (
          current === null ||
          current.tenantId !== authority.tenantId ||
          current.deletion !== null ||
          current.closure.tombstoned ||
          current.state !== 'published' ||
          current.closure.state !== 'open' ||
          current.revision !== effective.revision ||
          isClientEncrypted(current.encryptionLevel) ||
          current.encryptionLevel !== 'public'
        ) {
          await compensate(current);
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'not_published',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const record: DiscoveryAdvertisementRecord = {
          wikiId,
          tenantId: effective.tenantId,
          state: 'advertised',
          advertiseVectors,
          publicationRevision: effective.revision,
          advertisedAt: now,
        };
        let saved: Outcome<DiscoveryAdvertisementRecord>;
        try {
          saved = await this.#deps.store.saveDiscovery({
            record,
            expectedPublicationRevision: effective.revision,
            requireNoDeletion: true,
          });
        } catch {
          await compensate(current);
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (!saved.ok) {
          let latest: PublicationRecord | null = null;
          try {
            latest = await this.#deps.store.load(wikiId);
          } catch {
            latest = null;
          }
          await compensate(latest ?? current);
          const refusal = sanitizeRefusal(saved.refusal, 'internal_error');
          if (refusal === 'validation_error') {
            return this.#refuse({
              raw: rawInput,
              operation,
              event,
              refusal: 'not_published',
              field: 'wikiId',
              subject: wikiId,
            });
          }
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal,
            field: saved.field ?? 'store',
            subject: wikiId,
          });
        }
        this.#deps.logger.audit({
          ctx,
          operation,
          event: 'discovery.advertised',
          subject: wikiId,
        });
        return okOutcome(saved.value);
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async withdrawWiki(rawInput: WithdrawWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>> {
    const operation = 'withdrawWiki';
    const event = 'discovery.withdraw_refused';
    try {
      const env = validateEnvelope(
        rawInput,
        {
          allowed: ['ctx', 'authority', 'wikiId'],
          required: ['ctx', 'authority', 'wikiId'],
        },
        this.#deps.limits,
      );
      if (!env.ok) {
        return this.#refuse({ raw: rawInput, operation, event, ...env.failure });
      }
      const authShape = validateAuthorityShape(env.obj.authority);
      if (!authShape.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...authShape.failure,
          subject: candidateSubject(env.obj),
        });
      }
      const wikiIdResult = validateWikiId(env.obj.wikiId);
      if (!wikiIdResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...wikiIdResult.failure,
          subject: candidateSubject(env.obj),
        });
      }
      const ctx = env.obj.ctx as OperationContext;
      const authority = authShape.value;
      const wikiId = wikiIdResult.value;
      const rate = await enforceRateLimit({
        rateLimiter: this.#deps.rateLimiter,
        operation,
        wikiId,
        ctx,
        principalId: authority.principalId,
      });
      if (!rate.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'rate_limited',
          field: 'rateLimit',
          subject: wikiId,
        });
      }
      return await this.#deps.fence.run(wikiId, async () => {
        const now = nowIso(this.#deps.clock);
        const auth = await this.#deps.authorityGate.requireAction({
          ctx,
          authority,
          wikiId,
          action: 'wiki.delete',
          operation,
          now,
        });
        if (!auth.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: auth.refusal,
            ...(auth.field !== undefined ? { field: auth.field } : {}),
            subject: auth.subject ?? wikiId,
          });
        }
        let record: PublicationRecord | null;
        try {
          record = await this.#deps.store.load(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (record !== null && record.tenantId !== authority.tenantId) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'wiki_not_found',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        if (!record || record.deletion === null) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'validation_error',
            field: 'state',
            subject: wikiId,
          });
        }
        const result = await this.#withdrawal.withdrawIfNeeded({
          ctx,
          wikiId,
          tenantId: record.tenantId,
          publicationRevision: record.revision,
          now,
          operation,
        });
        if (!result.outcome.ok) {
          const refusal = result.logError?.refusal ?? result.outcome.refusal;
          const field = result.logError?.field ?? result.outcome.field ?? 'discovery';
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal,
            field,
            subject: wikiId,
          });
        }
        if (result.info) {
          this.#deps.logger.audit({
            ctx,
            operation,
            event: 'discovery.withdrawn',
            subject: wikiId,
          });
        }
        return okOutcome(result.outcome.value);
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async getDiscoveryRecord(
    rawInput: GetDiscoveryRecordInput,
  ): Promise<Outcome<DiscoveryAdvertisementRecord>> {
    const operation = 'getDiscoveryRecord';
    const event = 'discovery.read_refused';
    try {
      const env = validateEnvelope(
        rawInput,
        {
          allowed: ['ctx', 'authority', 'wikiId'],
          required: ['ctx', 'authority', 'wikiId'],
        },
        this.#deps.limits,
      );
      if (!env.ok) {
        return this.#refuse({ raw: rawInput, operation, event, ...env.failure });
      }
      const authShape = validateAuthorityShape(env.obj.authority);
      if (!authShape.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...authShape.failure,
          subject: candidateSubject(env.obj),
        });
      }
      const wikiIdResult = validateWikiId(env.obj.wikiId);
      if (!wikiIdResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...wikiIdResult.failure,
          subject: candidateSubject(env.obj),
        });
      }
      const ctx = env.obj.ctx as OperationContext;
      const authority = authShape.value;
      const wikiId = wikiIdResult.value;
      const rate = await enforceRateLimit({
        rateLimiter: this.#deps.rateLimiter,
        operation,
        wikiId,
        ctx,
        principalId: authority.principalId,
      });
      if (!rate.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'rate_limited',
          field: 'rateLimit',
          subject: wikiId,
        });
      }
      const now = nowIso(this.#deps.clock);
      const auth = await this.#deps.authorityGate.requireAction({
        ctx,
        authority,
        wikiId,
        action: 'wiki.read',
        operation,
        now,
      });
      if (!auth.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: auth.refusal,
          ...(auth.field !== undefined ? { field: auth.field } : {}),
          subject: auth.subject ?? wikiId,
        });
      }
      let record: PublicationRecord | null;
      try {
        record = await this.#deps.store.load(wikiId);
      } catch {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'internal_error',
          field: 'store',
          subject: wikiId,
        });
      }
      if (record !== null && record.tenantId !== authority.tenantId) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'wiki_not_found',
          field: 'wikiId',
          subject: wikiId,
        });
      }
      let discovery: DiscoveryAdvertisementRecord | null;
      try {
        discovery = await this.#deps.store.loadDiscovery(wikiId);
      } catch {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'internal_error',
          field: 'store',
          subject: wikiId,
        });
      }
      if (discovery === null) {
        return okOutcome(
          defaultDiscoveryRecord({
            wikiId,
            tenantId: authority.tenantId,
            publicationRevision: record?.revision ?? 1,
          }),
        );
      }
      if (discovery.tenantId !== authority.tenantId) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'wiki_not_found',
          field: 'wikiId',
          subject: wikiId,
        });
      }
      return okOutcome(discovery);
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }
}
