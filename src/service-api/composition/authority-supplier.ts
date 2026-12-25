import type { AuthContext, Outcome } from '../ports/service-surface-port.ts';
import type { ResolvedAuthority } from '../../identity-tenancy/ports/identity-port.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { refuse, ok } from './shared.ts';

export interface FreshAuthorityRequirement {
  readonly auth: AuthContext;
  readonly requiredWikiId?: string;
  readonly requiredRole?: 'owner' | 'editor' | 'viewer';
}

/**
 * Caller/scheduler-driven fresh-authority seam. service-api never stores or
 * reuses an authority across calls; this helper validates that a freshly
 * derived AuthContext is structurally usable for an invocation.
 */
export class AuthoritySupplier {
  requireFresh(input: unknown): Outcome<AuthContext> {
    if (!isPlainObject(input)) return refuse('validation_error', { field: 'auth' });
    const rec = input as Record<string, unknown>;
    const auth = rec.auth;
    if (!isPlainObject(auth) || !isPlainObject((auth as Record<string, unknown>).authority)) {
      return refuse('unauthenticated', { field: 'credential' });
    }
    const a = auth as unknown as AuthContext;
    if (typeof a.authority.wikiId !== 'string' || typeof a.authority.authorityRef !== 'string') {
      return refuse('validation_error', { field: 'auth' });
    }
    if (typeof rec.requiredWikiId === 'string' && a.authority.wikiId !== rec.requiredWikiId) {
      return refuse('wiki_not_found', { subject: 'wikiId' });
    }
    if (rec.requiredRole !== undefined && a.authority.role !== rec.requiredRole) {
      return refuse('forbidden', { subject: 'wikiId' });
    }
    return ok(a);
  }

  forAuthority(authority: ResolvedAuthority): Outcome<ResolvedAuthority> {
    if (!isPlainObject(authority) || typeof authority.wikiId !== 'string') {
      return refuse('validation_error', { field: 'auth' });
    }
    return ok(authority);
  }
}
