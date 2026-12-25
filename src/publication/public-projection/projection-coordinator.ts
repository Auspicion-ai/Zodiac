import type {
  CatalogDeletionState,
  CatalogPort,
  CatalogStateView,
  OperationContext,
  Outcome,
  PublicProjectionState,
  PublicationRefusalName,
  ResolvedAuthority,
} from '../ports/publication-port.ts';
import { okOutcome, refuseOutcome, sanitizeRefusal } from '../errors/refusal-mapping.ts';
import type { TimeoutSeam } from '../bounds/timeout.ts';

export class ProjectionCoordinator {
  readonly #catalog: CatalogPort;
  readonly #timeout: TimeoutSeam;

  constructor(catalog: CatalogPort, timeout: TimeoutSeam) {
    this.#catalog = catalog;
    this.#timeout = timeout;
  }

  async precheckCatalog(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly operation: string;
  }): Promise<Outcome<CatalogStateView>> {
    if (this.#timeout.expired(input.operation)) {
      return refuseOutcome('upstream_unavailable', {
        field: 'catalog',
        subject: input.wikiId,
      });
    }
    try {
      const result = await this.#catalog.getCatalogState({
        ctx: input.ctx,
        authority: input.authority,
        wikiId: input.wikiId,
      });
      if (!result.ok) {
        return refuseOutcome(sanitizeRefusal(result.refusal, 'upstream_unavailable'), {
          field: 'catalog',
          subject: input.wikiId,
        });
      }
      if (result.value.quarantine.state === 'quarantined') {
        return refuseOutcome('quarantined', {
          field: 'catalog',
          subject: input.wikiId,
        });
      }
      return okOutcome(result.value);
    } catch {
      return refuseOutcome('upstream_unavailable', {
        field: 'catalog',
        subject: input.wikiId,
      });
    }
  }

  async projectPublished(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly operation: string;
  }): Promise<Outcome<PublicProjectionState>> {
    if (this.#timeout.expired(input.operation)) {
      return refuseOutcome('upstream_unavailable', {
        field: 'catalog',
        subject: input.wikiId,
      });
    }
    try {
      const result = await this.#catalog.projectPublicCatalog({
        ctx: input.ctx,
        authority: input.authority,
        wikiId: input.wikiId,
        decision: 'published',
      });
      if (!result.ok) {
        return refuseOutcome(sanitizeRefusal(result.refusal, 'upstream_unavailable'), {
          field: 'catalog',
          subject: input.wikiId,
        });
      }
      return okOutcome(result.value);
    } catch {
      return refuseOutcome('upstream_unavailable', {
        field: 'catalog',
        subject: input.wikiId,
      });
    }
  }

  async compensateDelete(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly operation: string;
  }): Promise<Outcome<CatalogDeletionState>> {
    if (this.#timeout.expired(input.operation)) {
      return refuseOutcome('upstream_unavailable', {
        field: 'catalog',
        subject: input.wikiId,
      });
    }
    try {
      const result = await this.#catalog.deleteWikiCatalog({
        ctx: input.ctx,
        authority: input.authority,
        wikiId: input.wikiId,
      });
      if (!result.ok) {
        return refuseOutcome(sanitizeRefusal(result.refusal, 'upstream_unavailable'), {
          field: 'catalog',
          subject: input.wikiId,
        });
      }
      return okOutcome(result.value);
    } catch {
      return refuseOutcome('upstream_unavailable', {
        field: 'catalog',
        subject: input.wikiId,
      });
    }
  }
}
