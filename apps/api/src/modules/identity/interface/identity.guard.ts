import { createHash } from 'node:crypto';

import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type Actor, ConflictError, type ResourceContext, Secret } from '@shipkeep/domain';
import type { Response } from 'express';

import { AppConfig } from '../../../platform/config/app-config';
import { ANONYMOUS, SIGNED_BODY } from '../../../platform/http/allow-anonymous';
import { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { LEGAL_ACCOUNT_EXEMPT, LEGAL_DPA_EXEMPT } from '../../legal/interface/legal-access';
import { QuotaRefusals } from '../../quotas/application/quota-refusals';
import { RequestRates } from '../../quotas/application/request-rates';
import { QuotaRateLimitedError } from '../../quotas/domain/quota';
import { API_QUOTA_EXEMPT } from '../../quotas/interface/api-quota-exempt';
import { ApiTokenAuthentication } from '../application/api-token-authentication';
import { IDENTITY_THROTTLE, type IdentityThrottle } from '../application/identity-throttle';
import { SessionCommands } from '../application/session-commands';
import { FAILED_SESSION_LIMIT, FailedSessions } from '../domain/failed-sessions';
import { AuthenticationError } from '../domain/identity-policy';

import {
  assertOrigin,
  cookiePolicy,
  headerCredential,
  type IdentityRequest,
  readCredential,
  clientIp,
  statedProgram,
} from './session-http';
import { ANY_TOKEN, API_TOKEN_ACCESS, type TokenAccess } from './api-token-access';
import { enforceThrottle } from './throttle-response';
import { ALLOW_WHILE_SUSPENDED, ROUTE_ACCESS, type RouteAccess, routeTarget } from './route-access';

export { AllowAnonymous } from '../../../platform/http/allow-anonymous';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** The header in which the web UI names the account its page shows (#692). */
export const SHOWN_ACCOUNT = 'shipkeep-account';

function sessionAccountChanged(): ConflictError {
  return new ConflictError(
    'session_account_changed',
    'Another account signed in from this browser since this page loaded. Reload the page.',
  );
}

/** Undeclared routes deny access, including otherwise valid credentials. */
@Injectable()
export class IdentityGuard implements CanActivate {
  private readonly failedSessions = new FailedSessions();

  constructor(
    private readonly reflector: Reflector,
    private readonly config: AppConfig,
    private readonly sessions: SessionCommands,
    private readonly tokens: ApiTokenAuthentication,
    private readonly tenants: TenantAccess,
    private readonly suspensions: OrganizationSuspensions,
    @Inject(IDENTITY_THROTTLE) private readonly throttle: IdentityThrottle,
    private readonly legal: LegalAcceptances,
    private readonly rates: RequestRates,
    private readonly refusals: QuotaRefusals,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<IdentityRequest>();
    const unsafe = !SAFE_METHODS.has(request.method);
    if (
      this.reflector.getAllAndOverride<boolean>(ANONYMOUS, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      const signed = this.reflector.getAllAndOverride<boolean>(SIGNED_BODY, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (unsafe && !signed) assertOrigin(request, this.config.get('API_PUBLIC_URL'));
      return true;
    }
    const access = this.reflector.getAllAndOverride<RouteAccess | undefined>(ROUTE_ACCESS, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!access) throw new AuthenticationError();
    const target = routeTarget(access, request.params);
    if (request.headers.authorization !== undefined) {
      await this.bearer(context, request, access, target, unsafe);
      await this.unlessSuspended(context, unsafe, access, target);
      return true;
    }
    if (unsafe) assertOrigin(request, this.config.get('API_PUBLIC_URL'));
    const policy = cookiePolicy(this.config.get('API_PUBLIC_URL'));
    const token = readCredential(request.headers.cookie, policy.name);
    const csrf = unsafe ? headerCredential(request.headers['x-shipkeep-csrf']) : undefined;
    // Unknown cookies cost a lookup each: a network that keeps sending them is refused before it.
    const ip = clientIp(request);
    const until = this.failedSessions.blockedUntil(ip, Date.now());
    if (until !== undefined)
      enforceThrottle(context.switchToHttp().getResponse<Response>(), {
        allowed: false,
        limit: FAILED_SESSION_LIMIT,
        remaining: 0,
        resetAt: new Date(until),
        retryAfterSeconds: Math.max(1, Math.ceil((until - Date.now()) / 1000)),
      });
    const { user, session } = await this.sessions
      .authenticate(token, csrf)
      .catch((error: unknown) => {
        // A digest of the cookie, never the cookie: the same dead one counts once (an expired
        // session's page sends it with a dozen requests at once).
        if (error instanceof AuthenticationError)
          this.failedSessions.record(
            ip,
            createHash('sha256').update(token.expose()).digest('base64url'),
            Date.now(),
          );
        throw error;
      });
    // The page that sends a request names the account it shows (#692). The session cookie is the
    // browser's, shared by every tab: once another tab signed in as someone else, it neither
    // answers nor acts for this page, which reloads under the account now signed in. Checked
    // before the target is looked up, so the refusal tells nothing of it; only the route's syntax
    // check (routeTarget, above) runs earlier, and its refusal is the same for everyone.
    const shown = request.headers[SHOWN_ACCOUNT];
    if (shown !== undefined && shown !== user.id) throw sessionAccountChanged();
    // Before the target is looked up too: an account that has terms to accept learns nothing of it.
    await this.requireAccountTerms(context, user.id);
    if (access.kind === 'tenant') await this.tenants.require(user.id, access.permission, target);
    // Refused new work, like refused access, costs the organization none of its API quota.
    await this.requireOrganizationDpa(context, access, target, unsafe);
    if (access.kind === 'tenant')
      await this.admitOrganization(context, target, { kind: 'user', id: user.id, ip });
    await this.unlessSuspended(context, unsafe, access, target);
    request.identity = {
      kind: 'session',
      userId: user.id,
      email: user.email,
      displayName: user.displayName ?? null,
      sessionId: session.id,
      securityVersion: user.securityVersion,
      expiresAt: session.expiresAt,
      token,
    };
    return true;
  }

  /**
   * A change to a suspended organization is refused (ADR 0037, section 7), once the caller proved
   * it may act on it: whoever may not learns nothing of the suspension. Reads go on, and so do the
   * routes declared open while it lasts. Checked after the organization's request quota, so a
   * client that loops is held by that quota first.
   */
  private async unlessSuspended(
    context: ExecutionContext,
    unsafe: boolean,
    access: RouteAccess,
    target: ResourceContext,
  ): Promise<void> {
    if (
      !unsafe ||
      access.kind !== 'tenant' ||
      !target.organizationId ||
      this.reflector.getAllAndOverride<boolean>(ALLOW_WHILE_SUSPENDED, [
        context.getHandler(),
        context.getClass(),
      ])
    )
      return;
    await this.suspensions.assertNotSuspended(target.organizationId);
  }

  /**
   * The organization's API requests a minute (ADR 0037, section 6), counted once the request is
   * authenticated and authorized, before its route: a request refused for its credentials or its
   * access costs the organization nothing. Past the limit, `429 rate_limited` with `Retry-After`;
   * the first refusal of the hour is audited. A rollback, and the reads it needs, are never
   * counted nor refused (`@ApiQuotaExempt()`).
   */
  private async admitOrganization(
    context: ExecutionContext,
    target: ResourceContext,
    actor: Actor,
  ): Promise<void> {
    const organizationId = target.organizationId;
    if (organizationId === undefined) return;
    if (
      this.reflector.getAllAndOverride<boolean>(API_QUOTA_EXEMPT, [
        context.getHandler(),
        context.getClass(),
      ])
    )
      return;
    const decision = await this.rates.admit(organizationId);
    if (decision.allowed) return;
    const refused = new QuotaRateLimitedError(
      'api_requests',
      decision.limit,
      decision.retryAfterSeconds,
      { organizationId },
    );
    await this.refusals.record(refused.refusal, actor);
    throw refused;
  }

  private async bearer(
    context: ExecutionContext,
    request: IdentityRequest,
    access: RouteAccess,
    target: ResourceContext,
    unsafe: boolean,
  ): Promise<void> {
    const values = request.rawHeaders.filter(
      (value, index) => index % 2 === 0 && value.toLowerCase() === 'authorization',
    );
    const match =
      values.length === 1
        ? /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')
        : null;
    const value = match?.at(1);
    enforceThrottle(
      context.switchToHttp().getResponse<Response>(),
      await this.throttle.acquire('api', clientIp(request), value),
    );
    const accepted = this.reflector.getAllAndOverride<TokenAccess | undefined>(API_TOKEN_ACCESS, [
      context.getHandler(),
      context.getClass(),
    ]);
    const expected = access.kind === 'tenant' ? access.permission : 'profile.read';
    // A token may ask about itself with any scope. Nothing of a tenant is ever read this way.
    const itself = accepted === ANY_TOKEN && access.kind === 'account';
    if (!value || (!itself && accepted !== expected)) throw new AuthenticationError();
    const credential = new Secret(value);
    // The credential, then the account's terms, then its access to the target: as for a session,
    // an account with terms to accept learns nothing of the target.
    const { user, token } = await this.tokens.authenticate(
      credential,
      itself ? null : expected,
      target,
      new Date(),
      (account) => this.requireAccountTerms(context, account.id),
    );
    await this.requireOrganizationDpa(context, access, target, unsafe);
    const through = statedProgram(request);
    if (access.kind === 'tenant')
      await this.admitOrganization(context, target, {
        kind: 'api_token',
        id: token.id,
        ip: clientIp(request),
        ...(through ? { through } : {}),
      });
    request.identity = {
      kind: 'api_token',
      userId: user.id,
      email: user.email,
      displayName: user.displayName ?? null,
      tokenId: token.id,
      token: credential,
      securityVersion: user.securityVersion,
      expiresAt: token.expiresAt,
    };
  }

  /**
   * After a new version of the terms, the account's requests answer `403 legal_acceptance_required`
   * until it accepts, except the routes marked exempt (ADR 0037, section 9). Nothing is read when
   * the installation asks for no terms.
   */
  private async requireAccountTerms(context: ExecutionContext, userId: string): Promise<void> {
    if (this.marked(context, LEGAL_ACCOUNT_EXEMPT)) return;
    await this.legal.requireAccount(userId);
  }

  /**
   * An organization without the current DPA refuses new work, `409 dpa_acceptance_required`,
   * until an owner accepts it. Reads stay open, and so do the changes marked exempt: accepting it
   * and leaving. Checked after the caller's access to the organization, so that it tells nothing
   * to someone who has none.
   */
  private async requireOrganizationDpa(
    context: ExecutionContext,
    access: RouteAccess,
    target: ResourceContext,
    unsafe: boolean,
  ): Promise<void> {
    if (access.kind !== 'tenant' || !unsafe || this.marked(context, LEGAL_DPA_EXEMPT)) return;
    // routeTarget checked it already: a tenant route always names its organization.
    if (target.organizationId === undefined) throw new AuthenticationError();
    await this.legal.requireOrganization(target.organizationId);
  }

  private marked(context: ExecutionContext, key: string): boolean {
    return (
      this.reflector.getAllAndOverride<boolean | undefined>(key, [
        context.getHandler(),
        context.getClass(),
      ]) === true
    );
  }
}
