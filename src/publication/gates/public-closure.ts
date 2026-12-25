import type {
  Outcome,
  PublicAvailabilityDecision,
  PublicPublicationGatePath,
  PublicationGateDecision,
  PublicationGatePath,
  PublicationRecord,
  PublicationTombstoneRecord,
} from '../ports/publication-port.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';
import { isActivePublished, isClientEncrypted } from '../one-way-publication/record.ts';

export function evaluateAuthorityGate(
  record: PublicationRecord,
  path: PublicationGatePath,
): Outcome<PublicationGateDecision> {
  const wikiId = record.wikiId;
  if (isClientEncrypted(record.encryptionLevel)) {
    return refuseOutcome('encryption_lift_required', {
      field: 'path',
      subject: wikiId,
    });
  }
  if (!isActivePublished(record)) {
    return refuseOutcome('not_published', {
      field: 'path',
      subject: wikiId,
    });
  }
  if (
    (path === 'citation' || path === 'citability') &&
    record.factSheet.state !== 'ready'
  ) {
    return refuseOutcome('not_published', {
      field: 'path',
      subject: wikiId,
    });
  }
  return okOutcome({
    allowed: true,
    wikiId,
    path,
    publicationRevision: record.revision,
  });
}

export function evaluatePublicGate(
  record: PublicationRecord | null,
  wikiId: string,
  path: PublicPublicationGatePath,
): Outcome<PublicationGateDecision> {
  // Authority-free public probes intentionally collapse unknown/private/
  // deleting/deleted/client-encrypted records to the same not_published shape
  // (no existence or encryption-level oracle).
  if (
    record === null ||
    isClientEncrypted(record.encryptionLevel) ||
    !isActivePublished(record)
  ) {
    return refuseOutcome('not_published', { field: 'path', subject: wikiId });
  }
  if (path === 'citation' && record.factSheet.state !== 'ready') {
    return refuseOutcome('not_published', { field: 'path', subject: wikiId });
  }
  return okOutcome({
    allowed: true,
    wikiId,
    path,
    publicationRevision: record.revision,
  });
}

export function evaluateAvailability(
  record: PublicationRecord | null,
  wikiId: string,
): Outcome<PublicAvailabilityDecision> {
  if (
    record === null ||
    isClientEncrypted(record.encryptionLevel) ||
    !isActivePublished(record)
  ) {
    return refuseOutcome('not_published', { field: 'wikiId', subject: wikiId });
  }
  return okOutcome({
    publiclyAvailable: true,
    wikiId,
    publicationRevision: record.revision,
  });
}

export function evaluateTombstone(
  record: PublicationRecord | null,
  wikiId: string,
): Outcome<PublicationTombstoneRecord> {
  if (record === null || isClientEncrypted(record.encryptionLevel)) {
    return refuseOutcome('not_published', { field: 'wikiId', subject: wikiId });
  }
  const tombstoned =
    record.closure.tombstoned ||
    record.closure.reason === 'deletion' ||
    record.deletion !== null;
  if (tombstoned) {
    return okOutcome({
      wikiId: record.wikiId,
      tenantId: record.tenantId,
      tombstoned: true,
      ...(record.closure.tombstoneId !== undefined
        ? { tombstoneId: record.closure.tombstoneId }
        : {}),
      ...(record.closure.closedAt !== undefined
        ? { tombstonedAt: record.closure.closedAt }
        : {}),
      publicationRevision: record.revision,
    });
  }
  if (isActivePublished(record)) {
    return okOutcome({
      wikiId: record.wikiId,
      tenantId: record.tenantId,
      tombstoned: false,
      publicationRevision: record.revision,
    });
  }
  return refuseOutcome('not_published', { field: 'wikiId', subject: wikiId });
}
