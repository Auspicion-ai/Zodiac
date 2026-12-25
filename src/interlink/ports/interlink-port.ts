import type {
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  CapabilityScope,
  CapabilityBindingScope,
  CapabilityGrantRecord,
  CapabilityGrantIssued,
  CapabilityGrantResolved,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingResolved,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  PublicationRefusalName,
  PublicationGatePath,
  PublicPublicationGatePath,
  PublicationGateDecision,
  PublishedChangeEvent,
  PublishedChangeBatch,
  FeedBaseline,
  PublicAvailabilityDecision,
  PublicationTombstoneRecord,
  DeletionSweepStatus,
  TombstonePropagationState,
} from '../../publication/ports/publication-port.ts';
import type {
  CatalogRefusalName,
  CatalogCursor,
  CatalogItemKind,
  CatalogItemView,
} from '../../catalog/ports/catalog-port.ts';

export type {
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  CapabilityScope,
  CapabilityBindingScope,
  CapabilityGrantRecord,
  CapabilityGrantIssued,
  CapabilityGrantResolved,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingResolved,
};
export type {
  PublicationRefusalName,
  PublicationGatePath,
  PublicPublicationGatePath,
  PublicationGateDecision,
  PublishedChangeEvent,
  PublishedChangeBatch,
  FeedBaseline,
  PublicAvailabilityDecision,
  PublicationTombstoneRecord,
  DeletionSweepStatus,
  TombstonePropagationState,
};
export type { CatalogRefusalName, CatalogCursor, CatalogItemKind, CatalogItemView };

// Canonical refusals owned by interlink (strata/canonical/refusals.json).
export type InterlinkOwnedRefusalName =
  | 'validation_error'
  | 'forbidden'
  | 'wiki_not_found'
  | 'not_published'
  | 'encryption_lift_required'
  | 'capability_invalid'
  | 'capability_revoked'
  | 'resync_required'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'payload_too_large'
  | 'rate_limited'
  | 'internal_error';

export type InterlinkRefusalName =
  | InterlinkOwnedRefusalName
  | IdentityRefusalName
  | PublicationRefusalName
  | CatalogRefusalName;

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: InterlinkRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };

// Cursor derived from publication's result; never redefined.
export type PublishedCursor = NonNullable<PublishedChangeBatch['nextCursor']>;
export type InterlinkCursor = string & { readonly __brand: 'InterlinkCursor' };

export type ReferenceKind = 'live_link' | 'copy';
export type ReferenceState = 'active' | 'revoked' | 'tombstoned';
export type ReferenceDirection = 'local_to_remote';
export type ReferenceDirectionInput = 'local_to_remote' | 'remote_to_local';
export type LiveLinkEnd = 'source' | 'target';

export interface LiveLinkLeakDisclosure {
  readonly kind: 'live_link';
  readonly existenceLeak: 'disclosed';
  readonly livenessLeak: 'disclosed';
  readonly eventDelivery: 'real_time_outbox';
  readonly changeEventMaxDelaySeconds: 0;
  readonly notificationDelivery: 'batched';
  readonly notificationBatchDelaySeconds: number;
  readonly exceptionRef: 'EX-04';
}

export interface CopyLeakDisclosure {
  readonly kind: 'copy';
  readonly existenceLeak: 'none_beyond_publication';
  readonly livenessLeak: 'none';
  readonly livenessChannel: 'none';
  readonly eventDelivery: 'none';
  readonly notificationDelivery: 'not_applicable';
}

export type ReferenceLeakDisclosure = LiveLinkLeakDisclosure | CopyLeakDisclosure;

export type DeliveryState = 'idle' | 'pending' | 'retrying' | 'failed';

export interface DeliveryRetryState {
  readonly state: DeliveryState;
  readonly attempts: number;
  readonly lastAttemptAt?: string;
  readonly nextAttemptAt?: string;
  readonly lastRefusal?: InterlinkRefusalName;
}

export interface LiveLinkEndState {
  readonly end: LiveLinkEnd;
  readonly cursor: PublishedCursor | null;
  readonly lastDeliveredSequence: number;
  readonly delivery: DeliveryRetryState;
}

export interface LiveLinkState {
  readonly subscriptionId: string;
  readonly changeTriggers: 'either_end';
  readonly source: LiveLinkEndState;
  readonly target: LiveLinkEndState;
}

export interface CopyQuerySpec {
  readonly text?: string;
  readonly kinds?: readonly CatalogItemKind[];
  readonly itemId?: string;
}

export interface CopySnapshot {
  readonly copiedWikiId: string;
  readonly query: CopyQuerySpec;
  readonly items: readonly CatalogItemView[];
  readonly capturedAt: string;
  readonly hasMore: boolean;
  readonly nextSourceCursor: CatalogCursor | null;
  readonly complete: boolean;
  readonly livenessChannel: 'none';
  readonly notificationDelivery: 'not_applicable';
}

export interface TombstoneRecord {
  readonly reason: 'publication_gate_closed';
  readonly at: string;
  readonly end?: LiveLinkEnd;
  readonly retentionWindowDays: number;
  readonly purgeAfter: string;
}

export interface ReferenceRecord {
  readonly referenceId: string;
  readonly tenantId: string;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly kind: ReferenceKind;
  readonly direction: ReferenceDirection;
  readonly state: ReferenceState;
  readonly createdByAccountId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly leakDisclosure: ReferenceLeakDisclosure;
  readonly liveLink?: LiveLinkState;
  readonly copy?: CopySnapshot;
  readonly tombstone?: TombstoneRecord;
}

export type CapabilityLinkState = 'active' | 'revoked';

export interface CapabilityLinkBinding {
  readonly ownership: 'source_owned';
  readonly bindingId: string;
  readonly referenceId: string;
  readonly sharedWikiId: string;
  readonly grantId: string;
  readonly scope: CapabilityScope;
  readonly state: CapabilityLinkState;
  readonly issuedByAccountId: string;
  readonly issuedAt: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
  readonly revokedByAccountId?: string;
}

export interface CrossTenantCapabilityLinkProjection {
  readonly ownership: 'cross_tenant';
  readonly bindingId: string;
  readonly referenceId: string;
  readonly sharedWikiId: string;
  readonly targetTenantId: string;
  readonly targetReference: string;
  readonly scope: CapabilityBindingScope;
  readonly state: CapabilityLinkState;
  readonly issuedAt: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
}

export type CapabilityLinkBindingView =
  | CapabilityLinkBinding
  | CrossTenantCapabilityLinkProjection;

export type CapabilityLinkIssued =
  | {
      readonly ownership: 'source_owned';
      readonly binding: CapabilityLinkBinding;
      readonly token: string;
    }
  | {
      readonly ownership: 'cross_tenant';
      readonly binding: CrossTenantCapabilityBindingRecord;
      readonly projection: CrossTenantCapabilityLinkProjection;
      readonly token: string;
    };

export type ResolvedCapabilityLink =
  | {
      readonly ownership: 'source_owned';
      readonly reference: ReferenceRecord;
      readonly grantId: string;
      readonly sharedWikiId: string;
      readonly scope: CapabilityScope;
      readonly role: CapabilityGrantResolved['role'];
      readonly expiresAt?: string;
      readonly leakDisclosure: ReferenceLeakDisclosure;
    }
  | {
      readonly ownership: 'cross_tenant';
      readonly reference: ReferenceRecord;
      readonly binding: CrossTenantCapabilityBindingRecord;
      readonly sharedWikiId: string;
      readonly scope: CapabilityBindingScope;
      readonly expiresAt?: string;
      readonly leakDisclosure: ReferenceLeakDisclosure;
    };

export type TargetEndAccess =
  | { readonly mode: 'authority'; readonly authority: ResolvedAuthority }
  | { readonly mode: 'capability'; readonly capabilityToken: string };

export interface LiveUpdateDelivery {
  readonly deliveryId: string;
  readonly referenceId: string;
  readonly end: LiveLinkEnd;
  readonly wikiId: string;
  readonly event: PublishedChangeEvent;
  readonly deliveredAt: string;
}

export interface PullLiveUpdateResult {
  readonly referenceId: string;
  readonly end: LiveLinkEnd;
  readonly deliveries: readonly LiveUpdateDelivery[];
  readonly nextCursor: PublishedCursor | null;
  readonly hasMore: boolean;
  readonly delivery: DeliveryRetryState;
  readonly liveLink: LiveLinkState;
}

export interface RevalidationItem {
  readonly referenceId: string;
  readonly state: ReferenceState | 'purged';
  readonly tombstone?: TombstoneRecord;
}

export interface RevalidateReferencesResult {
  readonly wikiId: string;
  readonly items: readonly RevalidationItem[];
  readonly nextCursor?: InterlinkCursor;
}

export interface ReferenceSummary {
  readonly referenceId: string;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly kind: ReferenceKind;
  readonly direction: ReferenceDirection;
  readonly state: ReferenceState;
  readonly leakDisclosure: ReferenceLeakDisclosure;
  readonly tombstone?: TombstoneRecord;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ListReferencesResult {
  readonly wikiId: string;
  readonly items: readonly ReferenceSummary[];
  readonly nextCursor?: InterlinkCursor;
}

export interface ListCapabilityLinkGrantsResult {
  readonly wikiId: string;
  readonly items: readonly CapabilityLinkBindingView[];
  readonly nextCursor?: InterlinkCursor;
}

export interface CreateLiveLinkInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly direction: ReferenceDirectionInput;
  readonly targetAccess?: TargetEndAccess;
}

export interface CreateCopyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly direction: ReferenceDirectionInput;
  readonly query: CopyQuerySpec;
  readonly limit?: number;
  readonly targetAccess?: TargetEndAccess;
}

export interface ContinueCopyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly limit?: number;
  readonly targetAccess?: TargetEndAccess;
}

export interface ResolveReferenceInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly targetAccess?: TargetEndAccess;
}

export interface ResolveCapabilityLinkInput {
  readonly ctx: OperationContext;
  readonly sharedWikiId: string;
  readonly referenceId: string;
  readonly capabilityToken: string;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
}

export interface PullLiveUpdateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly end: LiveLinkEnd;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
  readonly limit?: number;
}

export interface ResyncLiveLinkInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
}

export interface RevokeLiveLinkInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly referenceId: string;
}

export interface RevalidateReferencesInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly limit?: number;
  readonly cursor?: InterlinkCursor;
}

export interface IssueCapabilityLinkGrantInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly referenceId: string;
  readonly expiresAt?: string;
  readonly targetTenantId?: string;
  readonly targetWikiId?: string;
  readonly targetReference?: string;
  readonly bindingScope?: CapabilityBindingScope;
}

export interface RevokeCapabilityLinkGrantInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly bindingId: string;
}

export interface ListReferencesInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly kind?: ReferenceKind;
  readonly state?: ReferenceState;
  readonly limit?: number;
  readonly cursor?: InterlinkCursor;
}

export interface ListCapabilityLinkGrantsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly referenceId?: string;
  readonly limit?: number;
  readonly cursor?: InterlinkCursor;
}

export interface InterlinkPort {
  createLiveLink(input: CreateLiveLinkInput): Promise<Outcome<ReferenceRecord>>;
  createCopy(input: CreateCopyInput): Promise<Outcome<ReferenceRecord>>;
  continueCopy(input: ContinueCopyInput): Promise<Outcome<ReferenceRecord>>;
  resolveReference(input: ResolveReferenceInput): Promise<Outcome<ReferenceRecord>>;
  resolveCapabilityLink(
    input: ResolveCapabilityLinkInput,
  ): Promise<Outcome<ResolvedCapabilityLink>>;
  pullLiveUpdate(input: PullLiveUpdateInput): Promise<Outcome<PullLiveUpdateResult>>;
  resyncLiveLink(input: ResyncLiveLinkInput): Promise<Outcome<ReferenceRecord>>;
  revokeLiveLink(input: RevokeLiveLinkInput): Promise<Outcome<ReferenceRecord>>;
  revalidateReferences(
    input: RevalidateReferencesInput,
  ): Promise<Outcome<RevalidateReferencesResult>>;
  issueCapabilityLinkGrant(
    input: IssueCapabilityLinkGrantInput,
  ): Promise<Outcome<CapabilityLinkIssued>>;
  revokeCapabilityLinkGrant(
    input: RevokeCapabilityLinkGrantInput,
  ): Promise<Outcome<CapabilityLinkBindingView>>;
  listReferences(input: ListReferencesInput): Promise<Outcome<ListReferencesResult>>;
  listCapabilityLinkGrants(
    input: ListCapabilityLinkGrantsInput,
  ): Promise<Outcome<ListCapabilityLinkGrantsResult>>;
}
