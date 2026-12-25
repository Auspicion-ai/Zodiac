import type {
  ExportCursor,
  NormalizedExportItem,
  OntologySummary,
  Watermark,
} from '../ports/gnosis-export-port.ts';
import { raiseRefusal } from '../errors/refusal-mapping.ts';

export interface StagedPageCounts {
  readonly documents: number;
  readonly facts: number;
  readonly ignoredUnknown: number;
}

export interface StagedPage {
  readonly watermark: Watermark;
  readonly wikiName: string;
  readonly items: readonly NormalizedExportItem[];
  readonly counts: StagedPageCounts;
  readonly complete: boolean;
  readonly cursor: ExportCursor | null;
  readonly ontology?: OntologySummary;
  readonly serializedBytes: number;
}

/**
 * Tenant-scoped, call-local ephemeral staging. No durable state; cleanup is
 * performed on every export exit path. The internal per-call nonce keeps
 * colliding caller-id/session-id values isolated.
 */
export class EphemeralStaging {
  readonly #sessions = new Map<string, StagedPage[]>();

  #key(tenantId: string, sessionId: string, nonce: string): string {
    return `${tenantId}\u0000${sessionId}\u0000${nonce}`;
  }

  begin(tenantId: string, sessionId: string, nonce: string): void {
    this.#sessions.set(this.#key(tenantId, sessionId, nonce), []);
  }

  appendPage(
    tenantId: string,
    sessionId: string,
    nonce: string,
    page: StagedPage,
  ): void {
    const pages = this.#sessions.get(this.#key(tenantId, sessionId, nonce));
    if (!pages) {
      raiseRefusal('validation_error', {
        subject: 'gnosis.export.session',
        field: 'state',
      });
    }
    pages.push(page);
  }

  getPages(tenantId: string, sessionId: string, nonce: string): readonly StagedPage[] {
    return this.#sessions.get(this.#key(tenantId, sessionId, nonce)) ?? [];
  }

  discardAll(tenantId: string, sessionId: string, nonce: string): void {
    this.#sessions.delete(this.#key(tenantId, sessionId, nonce));
  }

  hasSession(tenantId: string, sessionId: string, nonce: string): boolean {
    return this.#sessions.has(this.#key(tenantId, sessionId, nonce));
  }

  activeSessionCount(): number {
    return this.#sessions.size;
  }
}
