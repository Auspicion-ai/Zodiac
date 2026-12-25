import type { DiscoveryPort } from '../../publication/ports/discovery-port.ts';
import type { DiscoveryAdvertisementRecord } from '../../publication/ports/publication-port.ts';
import type {
  ComposeAdvertiseWikiInput,
  ComposeGetDiscoveryRecordInput,
  ComposeWithdrawWikiInput,
} from '../ports/composition-operations.ts';
import type { Outcome } from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  enrichPublicOutcome,
  normalizePort,
  refuse,
  requiredBoolean,
  requiredString,
  safeRecord,
  validateAuthContext,
  validateContext,
} from './shared.ts';

export class DiscoveryOrchestrator {
  readonly discovery: DiscoveryPort;
  readonly authz: AuthorizationGate;
  readonly log: RedactedLogEmitter;

  constructor(discovery: DiscoveryPort, authz: AuthorizationGate, log: RedactedLogEmitter) {
    this.discovery = discovery;
    this.authz = authz;
    this.log = log;
  }

  async advertise(input: ComposeAdvertiseWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'advertiseVectors']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const advertiseVectors = requiredBoolean(r, 'advertiseVectors');
    if (!advertiseVectors.ok) return advertiseVectors;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.publish',
    });
    if (!authz.ok) return authz;
    if (auth.value.authority.encryptionLevel !== 'public') {
      return refuse('encryption_lift_required', { field: 'encryptionLevel' });
    }
    return enrichPublicOutcome(
      normalizePort<DiscoveryAdvertisementRecord>(
        await this.discovery.advertiseWiki({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          advertiseVectors: advertiseVectors.value,
        }),
      ),
    );
  }

  async withdraw(input: ComposeWithdrawWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>> {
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
      action: 'wiki.delete',
    });
    if (!authz.ok) return authz;
    return enrichPublicOutcome(
      normalizePort<DiscoveryAdvertisementRecord>(
        await this.discovery.withdrawWiki({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
        }),
      ),
    );
  }

  async getRecord(input: ComposeGetDiscoveryRecordInput): Promise<Outcome<DiscoveryAdvertisementRecord>> {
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
    return enrichPublicOutcome(
      normalizePort<DiscoveryAdvertisementRecord>(
        await this.discovery.getDiscoveryRecord({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
        }),
      ),
    );
  }
}
