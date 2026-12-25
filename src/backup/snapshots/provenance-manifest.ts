import { isIsoDateString, isPlainObject } from '../../shared/validation.ts';
import type {
  BackupManifestVersion,
  ExpectedProvenance,
  ExportProvenance,
  ExportSnapshot,
  ItemRevisionRef,
  Outcome,
  SnapshotId,
  SnapshotProvenanceManifest,
  Watermark,
} from '../ports/backup-repository-port.ts';
import type { RepositoryBinding } from '../repository/repository-binding.ts';
import { okOutcome, refuseBackup } from '../errors/refusal-mapping.ts';

export interface ValidatedSnapshotContent {
  readonly provenance: ExportProvenance;
  readonly items: ExportSnapshot['items'];
  readonly counts: {
    readonly documents: number;
    readonly facts: number;
    readonly ignoredUnknown: number;
  };
}

export interface ProvenanceManifestCodec {
  validateExportSnapshot(
    snapshot: unknown,
    expectedWikiId: string,
  ): Outcome<ValidatedSnapshotContent>;
  buildManifest(
    binding: RepositoryBinding,
    provenance: ExportProvenance,
    affectedWikiIds: readonly string[],
    previousSnapshotId: SnapshotId | null,
    createdAt: string,
  ): SnapshotProvenanceManifest;
  validateStoredManifest(
    raw: unknown,
    binding: RepositoryBinding,
    expectedWikiId: string,
  ): Outcome<SnapshotProvenanceManifest>;
  matchesExpected(
    manifest: SnapshotProvenanceManifest,
    expected: ExpectedProvenance | undefined,
  ): Outcome<true>;
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(obj[key])}`);
  return `{${parts.join(',')}}`;
}

export function clonePlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function safeIsPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    return isPlainObject(value);
  } catch {
    return false;
  }
}

function validatePerItemRevisions(value: unknown): value is readonly ItemRevisionRef[] {
  if (!Array.isArray(value)) return false;
  for (const entry of value) {
    if (!safeIsPlainObject(entry)) return false;
    const kind = entry['kind'];
    const itemId = entry['itemId'];
    const revision = entry['revision'];
    if (typeof kind !== 'string' || kind.length === 0) return false;
    if (typeof itemId !== 'string' || itemId.length === 0) return false;
    if (typeof revision !== 'string' || revision.length === 0) return false;
  }
  return true;
}

function isValidCountsObject(value: unknown): value is {
  readonly documents: number;
  readonly facts: number;
  readonly ignoredUnknown: number;
} {
  if (!safeIsPlainObject(value)) return false;
  for (const key of ['documents', 'facts', 'ignoredUnknown']) {
    const v = value[key];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return false;
  }
  return true;
}

export class DefaultProvenanceManifestCodec implements ProvenanceManifestCodec {
  validateExportSnapshot(
    snapshot: unknown,
    expectedWikiId: string,
  ): Outcome<ValidatedSnapshotContent> {
    if (!safeIsPlainObject(snapshot)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    const provenanceRaw = snapshot['provenance'];
    if (!safeIsPlainObject(provenanceRaw)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    if (provenanceRaw['format'] !== 'provident-graph/1') {
      return refuseBackup('snapshot_integrity_failed', { field: 'format' });
    }
    if (provenanceRaw['formatVersion'] !== 1) {
      return refuseBackup('snapshot_integrity_failed', { field: 'formatVersion' });
    }
    const watermark = provenanceRaw['watermark'];
    if (typeof watermark !== 'string' || watermark.trim().length === 0) {
      return refuseBackup('snapshot_integrity_failed', { field: 'watermark' });
    }
    const provenanceWikiId = provenanceRaw['wikiId'];
    if (typeof provenanceWikiId !== 'string' || provenanceWikiId.length === 0) {
      return refuseBackup('snapshot_integrity_failed', { field: 'wikiId' });
    }
    if (provenanceWikiId !== expectedWikiId) {
      return refuseBackup('snapshot_integrity_failed', { field: 'wikiId' });
    }
    const wikiName = provenanceRaw['wikiName'];
    if (typeof wikiName !== 'string' || wikiName.length === 0) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    const capturedAt = provenanceRaw['capturedAt'];
    if (!isIsoDateString(capturedAt)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    if (!validatePerItemRevisions(provenanceRaw['perItemRevisions'])) {
      return refuseBackup('snapshot_integrity_failed', { field: 'perItemRevisions' });
    }
    if (!isValidCountsObject(provenanceRaw['counts'])) {
      return refuseBackup('snapshot_integrity_failed', { field: 'counts' });
    }
    const itemsRaw = snapshot['items'];
    if (!Array.isArray(itemsRaw)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'items' });
    }
    const knownItems: unknown[] = [];
    let documents = 0;
    let facts = 0;
    let ignoredUnknown = 0;
    for (const item of itemsRaw) {
      if (!safeIsPlainObject(item)) {
        return refuseBackup('snapshot_integrity_failed', { field: 'items' });
      }
      const kind = item['kind'];
      if (typeof kind !== 'string' || kind.trim().length === 0) {
        return refuseBackup('snapshot_integrity_failed', { field: 'kind' });
      }
      if (kind === 'document') {
        documents += 1;
        knownItems.push(clonePlain(item));
      } else if (kind === 'fact') {
        facts += 1;
        knownItems.push(clonePlain(item));
      } else {
        ignoredUnknown += 1;
      }
    }
    const providedCounts = provenanceRaw['counts'] as {
      readonly documents: number;
      readonly facts: number;
      readonly ignoredUnknown: number;
    };
    if (
      providedCounts.documents !== documents ||
      providedCounts.facts !== facts ||
      providedCounts.ignoredUnknown !== ignoredUnknown
    ) {
      return refuseBackup('snapshot_integrity_failed', { field: 'counts' });
    }
    const provenance: ExportProvenance = {
      wikiId: expectedWikiId,
      wikiName,
      watermark: watermark as Watermark,
      format: 'provident-graph/1',
      formatVersion: 1,
      perItemRevisions: clonePlain(provenanceRaw['perItemRevisions']),
      counts: { documents, facts, ignoredUnknown },
      capturedAt,
    };
    return okOutcome({
      provenance,
      items: knownItems as unknown as ExportSnapshot['items'],
      counts: { documents, facts, ignoredUnknown },
    });
  }

  buildManifest(
    binding: RepositoryBinding,
    provenance: ExportProvenance,
    affectedWikiIds: readonly string[],
    previousSnapshotId: SnapshotId | null,
    createdAt: string,
  ): SnapshotProvenanceManifest {
    const affected =
      affectedWikiIds.length > 0 ? [...affectedWikiIds] : [binding.wikiId];
    return {
      manifestVersion: 1,
      repositoryId: binding.repositoryId,
      wikiId: binding.wikiId,
      tenantId: binding.tenantId,
      provenance: clonePlain(provenance),
      ...(affected.length > 0 ? { affectedWikiIds: affected } : {}),
      previousSnapshotId,
      createdAt,
    };
  }

  validateStoredManifest(
    raw: unknown,
    binding: RepositoryBinding,
    expectedWikiId: string,
  ): Outcome<SnapshotProvenanceManifest> {
    if (!safeIsPlainObject(raw)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    if (raw['manifestVersion'] !== 1) {
      return refuseBackup('snapshot_integrity_failed', { field: 'manifestVersion' });
    }
    const provenanceRaw = raw['provenance'];
    if (!safeIsPlainObject(provenanceRaw)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    if (provenanceRaw['format'] !== 'provident-graph/1') {
      return refuseBackup('snapshot_integrity_failed', { field: 'format' });
    }
    if (provenanceRaw['formatVersion'] !== 1) {
      return refuseBackup('snapshot_integrity_failed', { field: 'formatVersion' });
    }
    const watermark = provenanceRaw['watermark'];
    if (typeof watermark !== 'string' || watermark.trim().length === 0) {
      return refuseBackup('snapshot_integrity_failed', { field: 'watermark' });
    }
    if (
      provenanceRaw['wikiId'] !== expectedWikiId ||
      raw['wikiId'] !== expectedWikiId ||
      raw['tenantId'] !== binding.tenantId ||
      raw['repositoryId'] !== binding.repositoryId
    ) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    if (
      typeof provenanceRaw['wikiName'] !== 'string' ||
      provenanceRaw['wikiName'].length === 0 ||
      !isIsoDateString(provenanceRaw['capturedAt']) ||
      !validatePerItemRevisions(provenanceRaw['perItemRevisions']) ||
      !isValidCountsObject(provenanceRaw['counts'])
    ) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    const previous = raw['previousSnapshotId'];
    if (previous !== null && (typeof previous !== 'string' || previous.length === 0)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    const createdAt = raw['createdAt'];
    if (!isIsoDateString(createdAt)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
    }
    let affectedWikiIds: readonly string[] | undefined;
    const affectedRaw = raw['affectedWikiIds'];
    if (affectedRaw !== undefined) {
      if (!Array.isArray(affectedRaw)) {
        return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
      }
      const arr: string[] = [];
      const seen = new Set<string>();
      for (const entry of affectedRaw) {
        if (typeof entry !== 'string' || entry.length === 0 || seen.has(entry)) {
          return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
        }
        seen.add(entry);
        arr.push(entry);
      }
      if (!arr.includes(expectedWikiId)) {
        return refuseBackup('snapshot_integrity_failed', { field: 'provenance' });
      }
      affectedWikiIds = arr;
    }
    const manifest: SnapshotProvenanceManifest = {
      manifestVersion: 1 as BackupManifestVersion,
      repositoryId: binding.repositoryId,
      wikiId: expectedWikiId,
      tenantId: binding.tenantId,
      provenance: clonePlain(provenanceRaw) as unknown as ExportProvenance,
      ...(affectedWikiIds !== undefined ? { affectedWikiIds } : {}),
      previousSnapshotId: previous as SnapshotId | null,
      createdAt,
    };
    return okOutcome(manifest);
  }

  matchesExpected(
    manifest: SnapshotProvenanceManifest,
    expected: ExpectedProvenance | undefined,
  ): Outcome<true> {
    if (expected === undefined) return okOutcome(true);
    if (expected.wikiId !== undefined && expected.wikiId !== manifest.provenance.wikiId) {
      return refuseBackup('snapshot_integrity_failed', { field: 'expectedProvenance' });
    }
    if (expected.watermark !== undefined && expected.watermark !== manifest.provenance.watermark) {
      return refuseBackup('snapshot_integrity_failed', { field: 'expectedProvenance' });
    }
    if (expected.format !== undefined && expected.format !== manifest.provenance.format) {
      return refuseBackup('snapshot_integrity_failed', { field: 'expectedProvenance' });
    }
    if (
      expected.formatVersion !== undefined &&
      expected.formatVersion !== manifest.provenance.formatVersion
    ) {
      return refuseBackup('snapshot_integrity_failed', { field: 'expectedProvenance' });
    }
    return okOutcome(true);
  }
}
