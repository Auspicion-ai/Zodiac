import { getLimitNumber } from '../../shared/canonical.ts';
import { isPlainObject, type PlainObject } from '../../shared/validation.ts';
import type {
  ExportCursor,
  NormalizedExportItem,
  OntologySummary,
  Watermark,
} from '../ports/gnosis-export-port.ts';
import { raiseRefusal } from '../errors/refusal-mapping.ts';
import {
  assertMaxDepth,
  assertNoUnknownKeys,
  isNonEmptyString,
  isNonNegativeInteger,
  MAX_WIRE_DEPTH,
  serializedJsonBytes,
} from '../wire/wire-shapes.ts';

export interface ValidatedExportItem extends NormalizedExportItem {}

export interface ValidatedExportPage {
  readonly kind: 'page';
  readonly watermark: Watermark;
  readonly wikiName: string;
  readonly limit: number;
  readonly cursor: ExportCursor | null;
  readonly complete: boolean;
  readonly counts: {
    readonly documents: number;
    readonly facts: number;
    readonly ignoredUnknown: number;
  };
  readonly items: readonly ValidatedExportItem[];
  readonly ignoredUnknown: number;
  readonly ontology?: OntologySummary;
  readonly serializedBytes: number;
}

export interface RetryExhaustedPage {
  readonly kind: 'retry';
}

export type ValidatedExportResult = ValidatedExportPage | RetryExhaustedPage;

export interface ValidateExportEnvelopeInput {
  readonly wikiId: string;
  readonly requestedLimit: number;
  readonly expectedWatermark: Watermark | null;
  readonly requestedOrdinal: number;
  readonly previousCursor: ExportCursor | null;
  readonly visitedCursors: ReadonlySet<string>;
}

const EXPORT_SUBJECT = 'gnosis.export.page';
const NORMAL_PAGE_KEYS = [
  'format',
  'format_version',
  'wiki_id',
  'wiki',
  'watermark',
  'limit',
  'cursor',
  'complete',
  'counts',
  'ontology',
  'items',
] as const;
const RETRY_PAGE_KEYS = ['retry', 'items', 'complete', 'cursor'] as const;

function failPage(field: string): never {
  raiseRefusal('validation_error', { field, subject: EXPORT_SUBJECT });
}

function failCursor(): never {
  raiseRefusal('cursor_invalid', { field: 'cursor', subject: EXPORT_SUBJECT });
}

function validateRetryPage(raw: PlainObject, input: ValidateExportEnvelopeInput): RetryExhaustedPage {
  assertNoUnknownKeys(raw, RETRY_PAGE_KEYS, 'page', EXPORT_SUBJECT);
  const items = raw['items'];
  if (!Array.isArray(items) || items.length !== 0) failPage('items');
  if (raw['complete'] !== false) failPage('complete');
  if (!Object.hasOwn(raw, 'cursor')) failPage('cursor');
  const cursor = raw['cursor'];
  if (input.previousCursor === null) {
    if (cursor !== null) failPage('cursor');
  } else if (cursor !== input.previousCursor) {
    failPage('cursor');
  }
  return { kind: 'retry' };
}

function validateOntology(raw: unknown): OntologySummary {
  if (!isPlainObject(raw)) failPage('ontology');
  assertNoUnknownKeys(
    raw,
    ['version', 'registry_schema_version', 'counts'],
    'ontology',
    EXPORT_SUBJECT,
  );
  const version = raw['version'];
  if (!isNonEmptyString(version)) failPage('ontology.version');
  const registrySchemaVersion = raw['registry_schema_version'];
  if (!isNonEmptyString(registrySchemaVersion)) failPage('ontology.registry_schema_version');
  const rawCounts = raw['counts'];
  if (!isPlainObject(rawCounts)) failPage('ontology.counts');
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(rawCounts)) {
    if (!isNonNegativeInteger(value)) failPage('ontology.counts');
    counts[key] = value;
  }
  return { version, registrySchemaVersion, counts };
}

export class ExportPageValidator {
  validateEnvelope(raw: unknown, input: ValidateExportEnvelopeInput): ValidatedExportResult {
    if (!isPlainObject(raw)) failPage('page');

    if (Object.hasOwn(raw, 'retry')) {
      const retry = raw['retry'];
      if (typeof retry !== 'boolean') failPage('retry');
      if (retry) return validateRetryPage(raw, input);
      failPage('retry');
    }

    assertNoUnknownKeys(raw, NORMAL_PAGE_KEYS, 'page', EXPORT_SUBJECT);
    if (raw['format'] !== 'provident-graph/1') failPage('format');
    if (raw['format_version'] !== 1) failPage('format_version');
    if (raw['wiki_id'] !== input.wikiId) failPage('wiki_id');

    const rawWiki = raw['wiki'];
    if (!isPlainObject(rawWiki)) failPage('wiki');
    assertNoUnknownKeys(rawWiki, ['wiki_id', 'name'], 'wiki', EXPORT_SUBJECT);
    if (rawWiki['wiki_id'] !== input.wikiId) failPage('wiki.wiki_id');
    const wikiName = rawWiki['name'];
    if (!isNonEmptyString(wikiName)) failPage('wiki.name');

    const rawWatermark = raw['watermark'];
    if (!isNonEmptyString(rawWatermark) || !/^[0-9]{1,64}$/.test(rawWatermark)) {
      failPage('watermark');
    }
    const watermark = rawWatermark as Watermark;

    const minLimit = getLimitNumber('gnosis_export_page_limit_min');
    const maxLimit = getLimitNumber('gnosis_export_page_limit_max');
    const pageLimit = raw['limit'];
    if (
      typeof pageLimit !== 'number' ||
      !Number.isInteger(pageLimit) ||
      pageLimit < minLimit ||
      pageLimit > maxLimit
    ) {
      failPage('limit');
    }

    const complete = raw['complete'];
    if (typeof complete !== 'boolean') failPage('complete');

    const rawCounts = raw['counts'];
    if (!isPlainObject(rawCounts)) failPage('counts');
    assertNoUnknownKeys(rawCounts, ['documents', 'facts'], 'counts', EXPORT_SUBJECT);
    const countDocuments = rawCounts['documents'];
    const countFacts = rawCounts['facts'];
    if (!isNonNegativeInteger(countDocuments) || !isNonNegativeInteger(countFacts)) {
      failPage('counts');
    }

    const rawItems = raw['items'];
    if (!Array.isArray(rawItems)) failPage('items');
    if (rawItems.length > pageLimit || rawItems.length > input.requestedLimit) {
      failPage('items');
    }
    if (rawItems.length > maxLimit) failPage('items');

    // Cursor / complete consistency and exact requested-next ordinal progression.
    let cursor: ExportCursor | null = null;
    if (complete) {
      if (!Object.hasOwn(raw, 'cursor') || raw['cursor'] !== null) failCursor();
    } else {
      if (!Object.hasOwn(raw, 'cursor')) failCursor();
      const rawCursor = raw['cursor'];
      if (!isNonEmptyString(rawCursor) || rawCursor.length > 512) failCursor();
      const expected = `${watermark}:${input.requestedOrdinal + 1}`;
      if (!/^[0-9]+:[0-9]+$/.test(rawCursor) || rawCursor !== expected) failCursor();
      if (input.visitedCursors.has(rawCursor)) failCursor();
      cursor = rawCursor as ExportCursor;
    }

    const normalizedItems: ValidatedExportItem[] = [];
    let documents = 0;
    let facts = 0;
    let ignoredUnknown = 0;

    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      const prefix = `items[${i}]`;
      if (!isPlainObject(item)) failPage(prefix);
      const kind = item['kind'];
      if (!isNonEmptyString(kind)) failPage(`${prefix}.kind`);
      if (kind === 'document' || kind === 'fact') {
        assertNoUnknownKeys(item, ['kind', kind], prefix, EXPORT_SUBJECT);
        const memberField = `${prefix}.${kind}`;
        const member = item[kind];
        if (!isPlainObject(member)) failPage(memberField);
        assertMaxDepth(member, MAX_WIRE_DEPTH, memberField, EXPORT_SUBJECT);
        const id = member['id'];
        if (!isNonEmptyString(id)) failPage(`${memberField}.id`);
        const revision = member['revision'];
        if (!isNonEmptyString(revision)) failPage(`${memberField}.revision`);
        normalizedItems.push({
          kind,
          itemId: id,
          revision,
          payload: member as Readonly<Record<string, unknown>>,
        });
        if (kind === 'document') documents += 1;
        else facts += 1;
      } else {
        // Unknown kinds are tolerated and ignored without inspecting their member.
        ignoredUnknown += 1;
      }
    }

    if (documents !== countDocuments || facts !== countFacts) {
      raiseRefusal('validation_error', {
        field: 'counts',
        subject: EXPORT_SUBJECT,
        detail: { stage: 'counts', itemCount: normalizedItems.length },
      });
    }

    let ontology: OntologySummary | undefined;
    if (Object.hasOwn(raw, 'ontology') && raw['ontology'] !== undefined) {
      ontology = validateOntology(raw['ontology']);
    }

    const serializedPage = {
      format: 'provident-graph/1',
      format_version: 1,
      wiki_id: input.wikiId,
      wiki: { wiki_id: input.wikiId, name: wikiName },
      watermark,
      limit: pageLimit,
      cursor: complete ? null : cursor,
      complete,
      counts: { documents: countDocuments, facts: countFacts },
      ...(ontology !== undefined
        ? {
            ontology: {
              version: ontology.version,
              registry_schema_version: ontology.registrySchemaVersion,
              counts: ontology.counts,
            },
          }
        : {}),
      items: normalizedItems.map((item) =>
        item.kind === 'document'
          ? { kind: 'document', document: item.payload }
          : { kind: 'fact', fact: item.payload },
      ),
    };
    const serializedBytes = serializedJsonBytes(serializedPage, 'page', EXPORT_SUBJECT);

    return {
      kind: 'page',
      watermark,
      wikiName,
      limit: pageLimit,
      cursor,
      complete,
      counts: { documents: countDocuments, facts: countFacts, ignoredUnknown },
      items: normalizedItems,
      ignoredUnknown,
      ...(ontology !== undefined ? { ontology } : {}),
      serializedBytes,
    };
  }
}
