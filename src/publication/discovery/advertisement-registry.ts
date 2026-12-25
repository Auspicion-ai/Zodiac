import type {
  DiscoveryAdvertisementRecord,
  OperationContext,
  Outcome,
  PublicationRefusalName,
} from '../ports/publication-port.ts';
import type { PublicationStoreAdapter } from '../ports/publication-store-adapter.ts';
import type { SolomonClient } from './solomon-client.ts';
import type { PublicationFaultInjector } from '../bounds/faults.ts';
import type { TimeoutSeam } from '../bounds/timeout.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';

export function defaultDiscoveryRecord(input: {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly publicationRevision: number;
}): DiscoveryAdvertisementRecord {
  return {
    wikiId: input.wikiId,
    tenantId: input.tenantId,
    state: 'not_advertised',
    advertiseVectors: false,
    publicationRevision: input.publicationRevision,
  };
}

export function withdrawPendingRecord(input: {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly publicationRevision: number;
  readonly advertiseVectors: boolean;
}): DiscoveryAdvertisementRecord {
  return {
    wikiId: input.wikiId,
    tenantId: input.tenantId,
    state: 'withdraw_pending',
    advertiseVectors: input.advertiseVectors,
    publicationRevision: input.publicationRevision,
  };
}

export interface DiscoveryWithdrawalOutcome {
  readonly outcome: Outcome<DiscoveryAdvertisementRecord>;
  readonly logError?: {
    readonly refusal: PublicationRefusalName;
    readonly field: string;
  };
  readonly info: boolean;
}

export class DiscoveryWithdrawal {
  readonly #store: PublicationStoreAdapter;
  readonly #solomon: SolomonClient;
  readonly #faults: PublicationFaultInjector;
  readonly #timeout: TimeoutSeam;

  constructor(deps: {
    readonly store: PublicationStoreAdapter;
    readonly solomon: SolomonClient;
    readonly faults: PublicationFaultInjector;
    readonly timeout: TimeoutSeam;
  }) {
    this.#store = deps.store;
    this.#solomon = deps.solomon;
    this.#faults = deps.faults;
    this.#timeout = deps.timeout;
  }

  async withdrawIfNeeded(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly tenantId: string;
    readonly publicationRevision: number;
    readonly now: string;
    readonly operation: string;
  }): Promise<DiscoveryWithdrawalOutcome> {
    let existing: DiscoveryAdvertisementRecord | null;
    try {
      existing = await this.#store.loadDiscovery(input.wikiId);
    } catch {
      return {
        outcome: refuseOutcome('internal_error', {
          field: 'discovery',
          subject: input.wikiId,
        }),
        logError: { refusal: 'internal_error', field: 'discovery' },
        info: false,
      };
    }
    if (
      existing === null ||
      existing.state === 'not_advertised' ||
      existing.state === 'withdrawn'
    ) {
      return {
        outcome: okOutcome(
          existing ?? defaultDiscoveryRecord({
            wikiId: input.wikiId,
            tenantId: input.tenantId,
            publicationRevision: input.publicationRevision,
          }),
        ),
        info: false,
      };
    }
    if (this.#timeout.expired(input.operation)) {
      return {
        outcome: refuseOutcome('upstream_unavailable', {
          field: 'discovery',
          subject: input.wikiId,
        }),
        logError: { refusal: 'upstream_unavailable', field: 'discovery' },
        info: false,
      };
    }
    if (this.#faults.isActive('fault.discovery.advertise')) {
      return {
        outcome: refuseOutcome('upstream_unavailable', {
          field: 'discovery',
          subject: input.wikiId,
        }),
        logError: { refusal: 'upstream_unavailable', field: 'discovery' },
        info: false,
      };
    }
    try {
      const result = await this.#solomon.withdraw({ ctx: input.ctx, wikiId: input.wikiId });
      if (!result.ok) {
        return {
          outcome: refuseOutcome('upstream_unavailable', {
            field: 'discovery',
            subject: input.wikiId,
          }),
          logError: { refusal: 'upstream_unavailable', field: 'discovery' },
          info: false,
        };
      }
    } catch {
      return {
        outcome: refuseOutcome('upstream_unavailable', {
          field: 'discovery',
          subject: input.wikiId,
        }),
        logError: { refusal: 'upstream_unavailable', field: 'discovery' },
        info: false,
      };
    }
    const updated: DiscoveryAdvertisementRecord = {
      wikiId: input.wikiId,
      tenantId: existing.tenantId || input.tenantId,
      state: 'withdrawn',
      advertiseVectors: existing.advertiseVectors,
      publicationRevision: input.publicationRevision,
      ...(existing.advertisedAt !== undefined ? { advertisedAt: existing.advertisedAt } : {}),
      withdrawnAt: input.now,
    };
    try {
      const saved = await this.#store.saveDiscovery({
        record: updated,
        expectedPublicationRevision: input.publicationRevision,
        requireNoDeletion: false,
      });
      if (!saved.ok) {
        return {
          outcome: refuseOutcome('internal_error', {
            field: 'discovery',
            subject: input.wikiId,
          }),
          logError: { refusal: 'internal_error', field: 'discovery' },
          info: false,
        };
      }
      return { outcome: okOutcome(saved.value), info: true };
    } catch {
      return {
        outcome: refuseOutcome('internal_error', {
          field: 'discovery',
          subject: input.wikiId,
        }),
        logError: { refusal: 'internal_error', field: 'discovery' },
        info: false,
      };
    }
  }
}
