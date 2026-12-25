import { getLimitNumber } from '../../shared/canonical.ts';
import { isPlainObject, type PlainObject } from '../../shared/validation.ts';
import type {
  RetiredSetting,
  SettingsBookmark,
  SettingsRecord,
  WikiSettingsView,
} from '../ports/gnosis-export-port.ts';
import { raiseRefusal } from '../errors/refusal-mapping.ts';
import {
  MAX_WIRE_DEPTH,
  pickDualField,
  serializedJsonBytes,
} from '../wire/wire-shapes.ts';

export interface ValidatedSettingInput {
  readonly settingKey: string;
  readonly schemaId: string;
  readonly version: number;
  readonly value: Readonly<Record<string, unknown>>;
  readonly valueBytes: number;
}

const SETTINGS_SUBJECT = 'settings.record';
const KEY_GRAMMAR = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MAX_BOOKMARK_BYTES = 512;
const RESERVED_TOKEN_SHAPE = /^(?:synfc|synbm|synbk)(?:[0-9]+)?(?:\.|$)/i;

function fail(field: string, subject = SETTINGS_SUBJECT): never {
  raiseRefusal('validation_error', { field, subject });
}

function validateKeyLike(value: unknown, field: string): string {
  if (typeof value !== 'string' || !KEY_GRAMMAR.test(value)) {
    fail(field);
  }
  if (Buffer.byteLength(value, 'utf8') > 128) fail(field);
  return value;
}

function validateBookmark(value: unknown): SettingsBookmark {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > MAX_BOOKMARK_BYTES ||
    /[\0\r\n]/.test(value) ||
    RESERVED_TOKEN_SHAPE.test(value)
  ) {
    fail('bookmark');
  }
  return value as SettingsBookmark;
}

function cloneStrictJsonValue(
  root: unknown,
  field: string,
  subject: string,
): Record<string, unknown> {
  if (!isPlainObject(root)) fail(field, subject);
  const active = new WeakSet<object>();

  const clone = (value: unknown, depth: number): unknown => {
    if (depth > MAX_WIRE_DEPTH) fail(field, subject);
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail(field, subject);
      return value;
    }
    if (typeof value !== 'object') fail(field, subject);
    if (!Array.isArray(value) && !isPlainObject(value)) fail(field, subject);
    if (active.has(value)) fail(field, subject);
    if (Object.getOwnPropertySymbols(value).length > 0) fail(field, subject);
    active.add(value);
    try {
      if (Array.isArray(value)) {
        const length = value.length;
        for (const key of Object.getOwnPropertyNames(value)) {
          if (key === 'length') continue;
          if (!/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= length) {
            fail(field, subject);
          }
        }
        const out: unknown[] = new Array(length);
        for (let i = 0; i < length; i += 1) {
          const desc = Object.getOwnPropertyDescriptor(value, i);
          if (desc === undefined || !('value' in desc) || desc.enumerable !== true) {
            fail(field, subject);
          }
          if (desc.value === undefined) fail(field, subject);
          out[i] = clone(desc.value, depth + 1);
        }
        Object.freeze(out);
        return out;
      }
      const out = Object.create(null) as Record<string, unknown>;
      for (const key of Object.getOwnPropertyNames(value)) {
        if (key === 'toJSON' || key === 'prototype' || key === 'constructor') {
          fail(field, subject);
        }
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc === undefined || !('value' in desc) || desc.enumerable !== true) {
          fail(field, subject);
        }
        if (desc.value === undefined) fail(field, subject);
        const cloned = clone(desc.value, depth + 1);
        Object.defineProperty(out, key, {
          value: cloned,
          enumerable: true,
          writable: false,
          configurable: false,
        });
      }
      Object.freeze(out);
      return out;
    } finally {
      active.delete(value);
    }
  };

  return clone(root, 0) as Record<string, unknown>;
}

export class SettingsValidator {
  validateSettingKey(value: unknown, field = 'settingKey'): string {
    return validateKeyLike(value, field);
  }

  validateSchemaId(value: unknown, field = 'schemaId'): string {
    return validateKeyLike(value, field);
  }

  validateVersion(value: unknown, field = 'version'): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      fail(field);
    }
    return value;
  }

  validateValue(
    value: unknown,
    options: { field?: string; subject?: string } = {},
  ): { readonly value: Readonly<Record<string, unknown>>; readonly bytes: number } {
    const field = options.field ?? 'value';
    const subject = options.subject ?? SETTINGS_SUBJECT;
    if (!isPlainObject(value)) fail(field, subject);
    const cloned = cloneStrictJsonValue(value, field, subject);
    const bytes = serializedJsonBytes(cloned, field, subject);
    const maxBytes = getLimitNumber('settings_record_bytes_max');
    if (bytes > maxBytes) {
      raiseRefusal('payload_too_large', {
        field,
        subject,
        detail: { bytes },
      });
    }
    return { value: cloned, bytes };
  }

  validateRecordInput(input: {
    readonly settingKey: unknown;
    readonly schemaId: unknown;
    readonly version: unknown;
    readonly value: unknown;
  }): ValidatedSettingInput {
    const settingKey = this.validateSettingKey(input.settingKey);
    const schemaId = this.validateSchemaId(input.schemaId);
    const version = this.validateVersion(input.version);
    const validatedValue = this.validateValue(input.value);
    return {
      settingKey,
      schemaId,
      version,
      value: validatedValue.value,
      valueBytes: validatedValue.bytes,
    };
  }

  validateView(raw: unknown, wikiId: string): WikiSettingsView {
    if (!isPlainObject(raw)) fail('response');
    for (const key of Object.keys(raw)) {
      if (
        key !== 'wiki_id' &&
        key !== 'wikiId' &&
        key !== 'bookmark' &&
        key !== 'live_key_count' &&
        key !== 'liveKeyCount' &&
        key !== 'records'
      ) {
        fail('response');
      }
    }
    const rawWikiId = pickDualField(raw, 'wiki_id', 'wikiId', {
      field: 'wikiId',
      subject: SETTINGS_SUBJECT,
    });
    if (!rawWikiId.present || rawWikiId.value !== wikiId) fail('wikiId');
    if (!Object.hasOwn(raw, 'bookmark')) fail('bookmark');
    const bookmark = validateBookmark(raw['bookmark']);

    const rawRecords = raw['records'];
    if (!Array.isArray(rawRecords)) fail('records');
    const maxKeys = getLimitNumber('settings_live_keys_max');
    const rawLive = pickDualField(raw, 'live_key_count', 'liveKeyCount', {
      field: 'liveKeyCount',
      subject: SETTINGS_SUBJECT,
    });
    let liveKeyCount: number;
    if (rawLive.present) {
      if (
        typeof rawLive.value !== 'number' ||
        !Number.isInteger(rawLive.value) ||
        rawLive.value < 0
      ) {
        fail('liveKeyCount');
      }
      if (rawLive.value > maxKeys) fail('liveKeyCount');
      if (rawLive.value !== rawRecords.length) fail('liveKeyCount');
      liveKeyCount = rawLive.value;
    } else {
      liveKeyCount = rawRecords.length;
      if (liveKeyCount > maxKeys) fail('records');
    }
    if (rawRecords.length > maxKeys) {
      fail(rawLive.present ? 'liveKeyCount' : 'records');
    }

    const records: SettingsRecord[] = [];
    for (const rawRecord of rawRecords) {
      if (!isPlainObject(rawRecord)) fail('records');
      const record = this.#parseRecord(rawRecord, wikiId, bookmark, {});
      records.push(record);
    }

    return { wikiId, bookmark, liveKeyCount, records };
  }

  validateRecordResponse(
    raw: unknown,
    wikiId: string,
    expected: { readonly settingKey: string; readonly schemaId: string },
  ): SettingsRecord {
    if (!isPlainObject(raw)) fail('response');
    if (!Object.hasOwn(raw, 'bookmark')) fail('bookmark');
    const bookmark = validateBookmark(raw['bookmark']);
    return this.#parseRecord(raw, wikiId, bookmark, {
      expectedSettingKey: expected.settingKey,
      expectedSchemaId: expected.schemaId,
    });
  }

  validateRetireResponse(
    raw: unknown,
    wikiId: string,
    expectedSettingKey: string,
    expectedSchemaId: string,
  ): RetiredSetting {
    if (!isPlainObject(raw)) fail('response');
    for (const key of Object.keys(raw)) {
      if (
        key !== 'wiki_id' &&
        key !== 'wikiId' &&
        key !== 'setting_key' &&
        key !== 'settingKey' &&
        key !== 'bookmark' &&
        key !== 'schema_id' &&
        key !== 'schemaId'
      ) {
        fail('response');
      }
    }
    const rawWikiId = pickDualField(raw, 'wiki_id', 'wikiId', {
      field: 'wikiId',
      subject: SETTINGS_SUBJECT,
    });
    if (!rawWikiId.present || rawWikiId.value !== wikiId) fail('wikiId');
    const rawKey = pickDualField(raw, 'setting_key', 'settingKey', {
      field: 'settingKey',
      subject: SETTINGS_SUBJECT,
    });
    if (!rawKey.present) fail('settingKey');
    const settingKey = validateKeyLike(rawKey.value, 'settingKey');
    if (settingKey !== expectedSettingKey) fail('settingKey');
    if (!Object.hasOwn(raw, 'bookmark')) fail('bookmark');
    const bookmark = validateBookmark(raw['bookmark']);
    const rawSchema = pickDualField(raw, 'schema_id', 'schemaId', {
      field: 'schemaId',
      subject: SETTINGS_SUBJECT,
    });
    if (rawSchema.present) {
      const schemaId = validateKeyLike(rawSchema.value, 'schemaId');
      if (schemaId !== expectedSchemaId) fail('schemaId');
    }
    return { wikiId, settingKey, bookmark };
  }

  #parseRecord(
    raw: PlainObject,
    wikiId: string,
    fallbackBookmark: SettingsBookmark,
    expectations: {
      readonly expectedSettingKey?: string;
      readonly expectedSchemaId?: string;
    },
  ): SettingsRecord {
    for (const key of Object.keys(raw)) {
      if (
        key !== 'wiki_id' &&
        key !== 'wikiId' &&
        key !== 'setting_key' &&
        key !== 'settingKey' &&
        key !== 'schema_id' &&
        key !== 'schemaId' &&
        key !== 'version' &&
        key !== 'value' &&
        key !== 'bookmark'
      ) {
        fail('response');
      }
    }
    const rawWikiId = pickDualField(raw, 'wiki_id', 'wikiId', {
      field: 'wikiId',
      subject: SETTINGS_SUBJECT,
    });
    if (rawWikiId.present && rawWikiId.value !== wikiId) fail('wikiId');

    const rawKey = pickDualField(raw, 'setting_key', 'settingKey', {
      field: 'settingKey',
      subject: SETTINGS_SUBJECT,
    });
    if (!rawKey.present) fail('settingKey');
    const settingKey = validateKeyLike(rawKey.value, 'settingKey');
    if (
      expectations.expectedSettingKey !== undefined &&
      settingKey !== expectations.expectedSettingKey
    ) {
      fail('settingKey');
    }

    const rawSchema = pickDualField(raw, 'schema_id', 'schemaId', {
      field: 'schemaId',
      subject: SETTINGS_SUBJECT,
    });
    if (!rawSchema.present) fail('schemaId');
    const schemaId = validateKeyLike(rawSchema.value, 'schemaId');
    if (
      expectations.expectedSchemaId !== undefined &&
      schemaId !== expectations.expectedSchemaId
    ) {
      fail('schemaId');
    }

    if (!Object.hasOwn(raw, 'version')) fail('version');
    const version = this.validateVersion(raw['version']);

    if (!Object.hasOwn(raw, 'value')) fail('value');
    const validated = this.validateValue(raw['value']);

    let bookmark = fallbackBookmark;
    if (Object.hasOwn(raw, 'bookmark')) {
      bookmark = validateBookmark(raw['bookmark']);
    }

    return {
      wikiId,
      settingKey,
      schemaId,
      version,
      bookmark,
      value: validated.value,
    };
  }
}
