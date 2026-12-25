import type {
  Outcome,
  RestoreId,
  RestoreQuarantineDirective,
} from '../ports/backup-repository-port.ts';
import type { DurableRestoreQuarantineStore } from './quarantine-store.ts';
import {
  directiveMatchesRecord,
  expectedDirectiveForRecord,
  validateRestoreQuarantineDirective,
  validateRestoreRecordQuarantine,
} from './quarantine-store.ts';

export {
  validateRestoreQuarantineDirective,
  directiveMatchesRecord,
  expectedDirectiveForRecord,
  validateRestoreRecordQuarantine,
};

export interface QuarantineRegistry {
  isQuarantined(wikiId: string, tenantId: string): Promise<Outcome<boolean>>;
  directiveFor(
    restoreId: RestoreId,
    wikiId: string,
    tenantId: string,
  ): Promise<Outcome<RestoreQuarantineDirective | null>>;
}

export class DefaultQuarantineRegistry implements QuarantineRegistry {
  readonly #store: DurableRestoreQuarantineStore;

  constructor(store: DurableRestoreQuarantineStore) {
    this.#store = store;
  }

  async isQuarantined(
    wikiId: string,
    tenantId: string,
  ): Promise<Outcome<boolean>> {
    const listed = await this.#store.listForWiki(wikiId, tenantId);
    if (!listed.ok) return listed;
    for (const record of listed.value) {
      if (record.perWikiState.get(wikiId) === 'quarantined') return { ok: true, value: true };
    }
    return { ok: true, value: false };
  }

  async directiveFor(
    restoreId: RestoreId,
    wikiId: string,
    tenantId: string,
  ): Promise<Outcome<RestoreQuarantineDirective | null>> {
    const found = await this.#store.findRecord(restoreId, wikiId, tenantId);
    if (!found.ok) return found;
    if (found.value === null) return { ok: true, value: null };
    return { ok: true, value: found.value.quarantine };
  }
}
