import type { RestoreQuarantineDirective } from '../ports/catalog-port.ts';
import type { RestoreDirectiveStore, StoredQuarantine } from './tenant-db.ts';

export interface InMemoryDirectiveView {
  readonly directive: RestoreQuarantineDirective;
  readonly persisted: number;
  readonly releasedWikiIds: readonly string[];
}

export class InMemoryRestoreDirectiveStore implements RestoreDirectiveStore {
  #directives = new Map<string, { directive: RestoreQuarantineDirective; persisted: number }>();
  #wikiQuarantine = new Map<string, StoredQuarantine>();
  #releasedKeys = new Set<string>();
  #releasedLog: string[] = [];
  #onPersist: (() => void) | null = null;

  setPersistHook(hook: (() => void) | null): void {
    this.#onPersist = hook;
  }

  async persist(directive: RestoreQuarantineDirective): Promise<void> {
    if (this.#onPersist) this.#onPersist();
    const existing = this.#directives.get(directive.directiveId);
    this.#directives.set(directive.directiveId, {
      directive,
      persisted: (existing?.persisted ?? 0) + 1,
    });
    for (const wikiId of directive.affectedWikiIds) {
      const releaseKey = `${directive.directiveId}:${wikiId}`;
      if (this.#releasedKeys.has(releaseKey)) continue;
      const prior = this.#wikiQuarantine.get(wikiId);
      if (prior && prior.state === 'quarantined' && prior.directiveId === directive.directiveId) {
        continue;
      }
      this.#wikiQuarantine.set(wikiId, {
        state: 'quarantined',
        directiveId: directive.directiveId,
        restoreId: directive.restoreId,
        since: directive.issuedAt,
        ...(directive.sourceWatermark !== undefined
          ? { sourceWatermark: directive.sourceWatermark }
          : {}),
        ...(directive.restoreRef !== undefined ? { restoreRef: directive.restoreRef } : {}),
      });
    }
  }

  async isQuarantined(wikiId: string): Promise<boolean> {
    const record = this.#wikiQuarantine.get(wikiId);
    return record !== undefined && record.state === 'quarantined';
  }

  async getQuarantine(wikiId: string): Promise<StoredQuarantine | null> {
    return this.#wikiQuarantine.get(wikiId) ?? null;
  }

  async releaseWiki(wikiId: string, releasedAt: string): Promise<void> {
    const existing = this.#wikiQuarantine.get(wikiId);
    if (existing) {
      if (existing.directiveId !== undefined) {
        this.#releasedKeys.add(`${existing.directiveId}:${wikiId}`);
        this.#releasedLog.push(`${existing.directiveId}:${wikiId}`);
      }
      this.#wikiQuarantine.set(wikiId, {
        ...existing,
        state: 'active',
        releasedAt,
        since: existing.since,
      });
    }
  }

  fixtureView(directiveId: string): InMemoryDirectiveView | null {
    const entry = this.#directives.get(directiveId);
    if (!entry) return null;
    return {
      directive: entry.directive,
      persisted: entry.persisted,
      releasedWikiIds: [...this.#releasedLog],
    };
  }

  directiveCount(): number {
    return this.#directives.size;
  }

  quarantinedWikiIds(): readonly string[] {
    const out: string[] = [];
    for (const [wikiId, record] of this.#wikiQuarantine) {
      if (record.state === 'quarantined') out.push(wikiId);
    }
    return out;
  }
}
