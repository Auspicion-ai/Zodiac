import type {
  OperationContext,
  RetiredSetting,
  SettingsRecord,
  SyncWireClient,
  WikiSettingsView,
  WireResult,
} from '../ports/gnosis-export-port.ts';
import { mapWireRefusal, raiseRefusal } from '../errors/refusal-mapping.ts';
import type { SettingsValidator, ValidatedSettingInput } from './settings-record.ts';

export interface SettingsClientDeps {
  readonly wire: SyncWireClient;
  readonly validator: SettingsValidator;
}

export class SettingsClient {
  readonly #wire: SyncWireClient;
  readonly #validator: SettingsValidator;

  constructor(deps: SettingsClientDeps) {
    this.#wire = deps.wire;
    this.#validator = deps.validator;
  }

  async read(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<WikiSettingsView> {
    const result = await this.#wire.getSettings({ ctx: input.ctx, wikiId: input.wikiId });
    const body = this.#unwrap(result);
    return this.#validator.validateView(body, input.wikiId);
  }

  async replace(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly validated: ValidatedSettingInput;
  }): Promise<SettingsRecord> {
    const result = await this.#wire.postSetting({
      ctx: input.ctx,
      wikiId: input.wikiId,
      schemaId: input.validated.schemaId,
      version: input.validated.version,
      settingKey: input.validated.settingKey,
      value: input.validated.value,
    });
    const body = this.#unwrap(result);
    return this.#validator.validateRecordResponse(body, input.wikiId, {
      settingKey: input.validated.settingKey,
      schemaId: input.validated.schemaId,
    });
  }

  async retire(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly settingKey: string;
    readonly schemaId: string;
  }): Promise<RetiredSetting> {
    const result = await this.#wire.retireSetting({
      ctx: input.ctx,
      wikiId: input.wikiId,
      settingKey: input.settingKey,
      schemaId: input.schemaId,
    });
    const body = this.#unwrap(result);
    return this.#validator.validateRetireResponse(
      body,
      input.wikiId,
      input.settingKey,
      input.schemaId,
    );
  }

  #unwrap(result: WireResult<unknown>): unknown {
    if (result.kind === 'unavailable') {
      raiseRefusal('upstream_unavailable', {
        subject: 'gnosis.settings',
        detail: { stage: 'wire', cause: result.cause },
      });
    }
    if (result.kind === 'refusal') {
      raiseRefusal(result.refusal, {
        ...(result.field !== undefined ? { field: result.field } : {}),
        ...(result.subject !== undefined ? { subject: result.subject } : {}),
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
      });
    }
    if (result.kind === 'refused') {
      const refusal = mapWireRefusal({
        status: result.status,
        route: 'settings',
        upstreamRefusal: result.upstreamRefusal,
        hasCursor: false,
      });
      if (refusal === 'settings_ownership_conflict') {
        raiseRefusal(refusal, {
          field: 'settingKey',
          detail: { stage: 'wire' },
        });
      }
      if (refusal === 'wiki_not_found') {
        raiseRefusal(refusal, {
          field: 'wikiId',
          subject: 'wiki',
          detail: { stage: 'wire' },
        });
      }
      if (refusal === 'upstream_unavailable') {
        raiseRefusal(refusal, {
          subject: 'gnosis.settings',
          detail: { stage: 'wire', cause: `http_${result.status}` },
        });
      }
      raiseRefusal('validation_error', {
        subject: 'settings.record',
        field: 'response',
        detail: { stage: 'wire', cause: `http_${result.status}` },
      });
    }
    return result.body;
  }
}
