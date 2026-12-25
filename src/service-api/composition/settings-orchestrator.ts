import { isPlainObject } from '../../shared/validation.ts';
import type {
  GnosisExportPort,
  SettingsRecord,
  WikiSettingsView,
  RetiredSetting,
} from '../../gnosis-sync/ports/gnosis-export-port.ts';
import type {
  ComposeReadSettingsInput,
  ComposeReplaceSettingInput,
  ComposeRetireSettingInput,
} from '../ports/composition-operations.ts';
import type { Outcome } from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import { LimitsAdapter } from '../bounds/limits-adapter.ts';
import {
  authorizeBoundWiki,
  bytesOfJson,
  checkAllowedKeys,
  enrichRefusal,
  normalizePort,
  refuse,
  requiredString,
  safeRecord,
  validateAuthContext,
  validateContext,
} from './shared.ts';

export class SettingsOrchestrator {
  readonly gnosis: GnosisExportPort;
  readonly authz: AuthorizationGate;
  readonly limits: LimitsAdapter;

  constructor(gnosis: GnosisExportPort, authz: AuthorizationGate, limits: LimitsAdapter = new LimitsAdapter()) {
    this.gnosis = gnosis;
    this.authz = authz;
    this.limits = limits;
  }

  async read(input: ComposeReadSettingsInput): Promise<Outcome<WikiSettingsView>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    return normalizePort<WikiSettingsView>(
      await this.gnosis.readWikiSettings({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
      }),
    );
  }

  async replace(input: ComposeReplaceSettingInput): Promise<Outcome<SettingsRecord>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'wikiId',
      'settingKey',
      'schemaId',
      'version',
      'value',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const settingKey = requiredString(r, 'settingKey');
    if (!settingKey.ok) return settingKey;
    const schemaId = requiredString(r, 'schemaId');
    if (!schemaId.ok) return schemaId;
    if (typeof r.version !== 'number' || !Number.isInteger(r.version) || r.version <= 0) {
      return refuse('validation_error', { field: 'version' });
    }
    if (!isPlainObject(r.value)) return refuse('validation_error', { field: 'value' });
    const bytes = bytesOfJson(r.value);
    if (bytes === undefined) return refuse('validation_error', { field: 'value' });
    if (bytes > this.limits.settingsRecordBytesMax()) {
      return refuse('payload_too_large', { subject: 'settings.record' });
    }
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.write',
    });
    if (!authz.ok) return authz;
    const outcome = normalizePort<SettingsRecord>(
      await this.gnosis.replaceSettingRecord({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        settingKey: settingKey.value,
        schemaId: schemaId.value,
        version: r.version,
        value: r.value,
      }),
    );
    if (outcome.ok) return outcome;
    if (outcome.refusal === 'payload_too_large' && outcome.subject === undefined) {
      return enrichRefusal(outcome, { refusal: 'payload_too_large', subject: 'settings.record' });
    }
    if (outcome.refusal === 'settings_ownership_conflict' && outcome.subject === undefined) {
      return enrichRefusal(outcome, {
        refusal: 'settings_ownership_conflict',
        subject: 'settings.ownership',
      });
    }
    return outcome;
  }

  async retire(input: ComposeRetireSettingInput): Promise<Outcome<RetiredSetting>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'settingKey', 'schemaId']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const settingKey = requiredString(r, 'settingKey');
    if (!settingKey.ok) return settingKey;
    const schemaId = requiredString(r, 'schemaId');
    if (!schemaId.ok) return schemaId;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.write',
    });
    if (!authz.ok) return authz;
    return normalizePort<RetiredSetting>(
      await this.gnosis.retireSettingKey({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        settingKey: settingKey.value,
        schemaId: schemaId.value,
      }),
    );
  }
}
