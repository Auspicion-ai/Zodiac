import type {
  Outcome,
  OperationContext,
  ResolvedAuthority,
  DiscoveryAdvertisementRecord,
} from './publication-port.ts';

export interface AdvertiseWikiInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly advertiseVectors: boolean;
}

export interface WithdrawWikiInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface GetDiscoveryRecordInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface DiscoveryPort {
  advertiseWiki(input: AdvertiseWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  withdrawWiki(input: WithdrawWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  getDiscoveryRecord(input: GetDiscoveryRecordInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
}
