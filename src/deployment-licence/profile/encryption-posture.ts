import type { EncryptionLevelCapabilityPosture } from '../interface.ts';
import { deepFreeze } from '../bounds/freeze.ts';

export class EncryptionPostureProvider {
  accepted(): EncryptionLevelCapabilityPosture {
    return deepFreeze({
      client_no_escrow: {
        backupRestore: true,
        clientOwnsVectorIndexing: true,
        privateIndexing: false,
        externalIndexing: false,
        publicationAllowed: false,
        referencesAllowed: false,
        citationAllowed: false,
        discoveryAllowed: false,
        vectorEgressAllowed: false,
        requiresEncryptionLiftForPublication: true,
      },
      client_escrow_wrapped: {
        backupRestore: true,
        clientOwnsVectorIndexing: true,
        privateIndexing: false,
        externalIndexing: false,
        publicationAllowed: false,
        referencesAllowed: false,
        citationAllowed: false,
        discoveryAllowed: false,
        vectorEgressAllowed: false,
        requiresEncryptionLiftForPublication: true,
      },
      public: {
        backupRestore: true,
        clientOwnsVectorIndexing: false,
        privateIndexing: true,
        externalIndexing: true,
        publicationAllowed: true,
        referencesAllowed: true,
        citationAllowed: true,
        discoveryAllowed: true,
        vectorEgressAllowed: true,
        requiresEncryptionLiftForPublication: false,
      },
    });
  }
}
