import type {
  EncryptionLevel,
  PublicationRecord,
  PublicClosureRecord,
} from '../ports/publication-port.ts';

export function defaultPublicationRecord(input: {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly encryptionLevel: EncryptionLevel;
  readonly now: string;
}): PublicationRecord {
  return {
    wikiId: input.wikiId,
    tenantId: input.tenantId,
    state: 'private',
    encryptionLevel: input.encryptionLevel,
    revision: 1,
    pendingTransition: null,
    closure: {
      state: 'closed',
      tombstoned: false,
      publicationRevision: 1,
    },
    publicProjection: { state: 'none' },
    factSheet: { state: 'none' },
    deletion: null,
    updatedAt: input.now,
  };
}

export function defaultClosedClosure(publicationRevision: number): PublicClosureRecord {
  return {
    state: 'closed',
    tombstoned: false,
    publicationRevision,
  };
}

export function openClosure(publicationRevision: number): PublicClosureRecord {
  return {
    state: 'open',
    tombstoned: false,
    publicationRevision,
  };
}

export function isClientEncrypted(level: EncryptionLevel): boolean {
  return level === 'client_no_escrow' || level === 'client_escrow_wrapped';
}

export function withAuthorityEncryptionLevel(
  record: PublicationRecord,
  authorityLevel: EncryptionLevel,
): PublicationRecord {
  if (record.encryptionLevel === authorityLevel) return record;
  return { ...record, encryptionLevel: authorityLevel };
}

export function isActivePublished(record: PublicationRecord | null): boolean {
  return (
    record !== null &&
    record.state === 'published' &&
    record.closure.state === 'open' &&
    record.closure.tombstoned === false &&
    record.deletion === null &&
    record.pendingTransition === null
  );
}
