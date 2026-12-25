import type { PublicationPort } from '../../publication/ports/publication-port.ts';
import type {
  CitationGateDecision,
  FeedBaseline,
  NotificationBatchPage,
  PublicFactSheet,
  PublicationGateDecision,
  PublicationRecord,
  PublishedChangeBatch,
} from '../../publication/ports/publication-port.ts';
import type {
  ComposeCheckPublicationGateInput,
  ComposeCheckPublicPublicationGateInput,
  ComposeGateCitationInput,
  ComposeGetPublicationStateInput,
  ComposePublicFactSheetInput,
  ComposePullNotificationBatchesInput,
  ComposePullPublishedChangesInput,
  ComposeReprojectPublishedInput,
  ComposeResyncPublishedFeedInput,
  ComposeTransitionPublicationInput,
} from '../ports/composition-operations.ts';
import type { Outcome, ParsedServiceRequest, ServiceRefusalName } from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  enrichPublicOutcome,
  enrichRefusal,
  normalizeCursorOutcome,
  normalizePort,
  optionalString,
  refuse,
  requiredString,
  resolvedPageLimit,
  safeRecord,
  validateAuthContext,
  validateContext,
  validatePageLimit,
} from './shared.ts';

const PUBLICATION_GATE_PATHS = [
  'searchability',
  'discoverability',
  'citability',
  'citation',
  'vector_egress',
  'reference',
] as const;

export class PublicationOrchestrator {
  readonly publication: PublicationPort;
  readonly authz: AuthorizationGate;
  readonly log: RedactedLogEmitter;
  readonly limits: LimitsAdapter;

  constructor(
    publication: PublicationPort,
    authz: AuthorizationGate,
    log: RedactedLogEmitter,
    limits: LimitsAdapter = new LimitsAdapter(),
  ) {
    this.publication = publication;
    this.authz = authz;
    this.log = log;
    this.limits = limits;
  }

  async getState(input: ComposeGetPublicationStateInput): Promise<Outcome<PublicationRecord>> {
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
    return normalizePort<PublicationRecord>(
      await this.publication.getPublicationState({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
      }),
    );
  }

  async transition(input: ComposeTransitionPublicationInput): Promise<Outcome<PublicationRecord>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'to', 'step', 'transitionId']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    if (r.to !== 'private' && r.to !== 'published') {
      return refuse('validation_error', { field: 'to' });
    }
    if (r.step !== 'request' && r.step !== 'confirm' && r.step !== 'cancel' && r.step !== 'complete') {
      return refuse('validation_error', { field: 'step' });
    }
    const transitionId = optionalString(r, 'transitionId');
    if (!transitionId.ok) return transitionId;
    if (r.step !== 'request' && transitionId.value === undefined) {
      return refuse('validation_error', { field: 'transitionId' });
    }
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.publish',
    });
    if (!authz.ok) return authz;
    if (
      r.to === 'published' &&
      auth.value.authority.encryptionLevel !== 'public' &&
      (r.step === 'request' || r.step === 'confirm' || r.step === 'complete')
    ) {
      return refuse('encryption_lift_required', { field: 'encryptionLevel' });
    }
    const outcome = normalizePort<PublicationRecord>(
      await this.publication.transitionPublication({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        to: r.to,
        step: r.step,
        ...(transitionId.value !== undefined ? { transitionId: transitionId.value } : {}),
      }),
    );
    if (outcome.ok) return outcome;
    return enrichPublicOutcome(outcome);
  }

  async reproject(input: ComposeReprojectPublishedInput): Promise<Outcome<PublicationRecord>> {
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
      action: 'wiki.publish',
    });
    if (!authz.ok) return authz;
    if (auth.value.authority.encryptionLevel !== 'public') {
      return refuse('encryption_lift_required', { field: 'encryptionLevel' });
    }
    return enrichPublicOutcome(
      normalizePort<PublicationRecord>(
        await this.publication.reprojectPublishedWiki({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
        }),
      ),
    );
  }

  async checkGate(input: ComposeCheckPublicationGateInput): Promise<Outcome<PublicationGateDecision>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'path']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    if (typeof r.path !== 'string' || !(PUBLICATION_GATE_PATHS as readonly string[]).includes(r.path)) {
      return refuse('validation_error', { field: 'path' });
    }
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    return enrichPublicOutcome(
      normalizePort<PublicationGateDecision>(
        await this.publication.checkPublicationGate({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          path: r.path as never,
        }),
      ),
    );
  }

  async checkPublicGate(input: ComposeCheckPublicPublicationGateInput): Promise<Outcome<PublicationGateDecision>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'wikiId', 'path']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    if (
      r.path !== 'searchability' &&
      r.path !== 'reference' &&
      r.path !== 'citation' &&
      r.path !== 'vector_egress'
    ) {
      return refuse('validation_error', { field: 'path' });
    }
    return enrichPublicOutcome(
      normalizePort<PublicationGateDecision>(
        await this.publication.checkPublicPublicationGate({
          ctx: ctx.value,
          wikiId: wikiId.value,
          path: r.path,
        }),
      ),
    );
  }

  async getPublicFactSheet(input: ComposePublicFactSheetInput): Promise<Outcome<PublicFactSheet>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'wikiId']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    return enrichPublicOutcome(
      normalizePort<PublicFactSheet>(
        await this.publication.getPublicFactSheet({
          ctx: ctx.value,
          wikiId: wikiId.value,
        }),
      ),
    );
  }

  async gateCitation(input: ComposeGateCitationInput): Promise<Outcome<CitationGateDecision>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'wikiId']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    return enrichPublicOutcome(
      normalizePort<CitationGateDecision>(
        await this.publication.gateCitation({
          ctx: ctx.value,
          wikiId: wikiId.value,
        }),
      ),
    );
  }

  async pullChanges(input: ComposePullPublishedChangesInput): Promise<Outcome<PublishedChangeBatch>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'since', 'limit']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const since = optionalString(r, 'since');
    if (!since.ok) return since;
    const limit = validatePageLimit(this.limits, r.limit);
    if (!limit.ok) return limit;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    return normalizeCursorOutcome<PublishedChangeBatch>(
      await this.publication.pullPublishedChanges({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        ...(since.value !== undefined ? { since: since.value as never } : {}),
        limit: resolvedPageLimit(this.limits, limit.value),
      }),
    );
  }

  async resyncFeed(input: ComposeResyncPublishedFeedInput): Promise<Outcome<FeedBaseline>> {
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
    return normalizeCursorOutcome<FeedBaseline>(
      await this.publication.resyncPublishedFeed({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
      }),
    );
  }

  async pullNotifications(input: ComposePullNotificationBatchesInput): Promise<Outcome<NotificationBatchPage>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'limit']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const limit = validatePageLimit(this.limits, r.limit);
    if (!limit.ok) return limit;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    return normalizeCursorOutcome<NotificationBatchPage>(
      await this.publication.pullNotificationBatches({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        limit: resolvedPageLimit(this.limits, limit.value),
      }),
    );
  }
}

export type { ParsedServiceRequest, ServiceRefusalName };
