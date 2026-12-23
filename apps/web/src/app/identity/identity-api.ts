import { PLACEMENT_REJECTIONS, type PlacementRejection } from '@shipkeep/domain';
import { DOCUMENT } from '@angular/common';
import { inject, Injectable, InjectionToken, untracked } from '@angular/core';
import { type components, createShipkeepClient } from '@shipkeep/api-client';

import { LegalGate } from './legal-gate';
import { SHOWN_ACCOUNT_HEADER, ShownAccount } from './shown-account';
import {
  accountSuspendedText,
  isSuspensionReason,
  organizationSuspendedText,
  type SuspensionReason,
} from './suspension';

export type IdentitySchema<T extends keyof components['schemas']> = components['schemas'][T];
export type SessionProfile = IdentitySchema<'SessionDto'>;
/** The session with what the account must accept before anything else (ADR 0037, section 9). */
export type CurrentSession = IdentitySchema<'CurrentSessionDto'>;
export const IDENTITY_FETCH = new InjectionToken<(input: Request) => Promise<Response>>(
  'IdentityFetch',
  {
    providedIn: 'root',
    factory: () => (input) => fetch(input),
  },
);
type Result<T> = { data?: T; error?: unknown; response: Response };

/**
 * The stable part of a refusal a form may act on: the problem code and, for list inputs, the
 * position of the first bad value. Bounded and validated, never server text.
 */
export interface RequestProblem {
  /** Those that would lose their database, in full: none when every one of them can follow. */
  readonly apart?: readonly ApartApplication[];
  readonly code: string;
  readonly index?: number;
  /** A GitHub App's page, when GitHub created an App the control plane could not keep. */
  readonly appUrl?: string;
  /** Why the operator suspended the account or the organization, one of a closed list. */
  readonly reason?: SuspensionReason;
  /** When an account or organization being deleted is purged (ADR 0037, section 8). */
  readonly purgeAt?: string;
  /** The organizations an account alone owns, which keep it from being deleted. */
  readonly organizations?: readonly OwnedOrganization[];
  /** The servers still enrolled, which keep an organization from being deleted. */
  readonly servers?: number;
  /** The quota a refusal names (ADR 0037): `quota_exceeded` or `rate_limited`. */
  readonly quota?: QuotaName;
  /** Why each server cannot run a database (ADR 0038). */
  readonly refusals?: readonly ServerRefusal[];
  /** The applications that keep a database from being deleted: their id and name, checked. */
  readonly applications?: readonly NamedApplication[];
  /** The variables a refusal names: the secrets that are missing, or those already set. */
  readonly variables?: readonly string[];
}

/** Why a server cannot run a database, one of a closed list. */
const DATABASE_REFUSALS = ['processor', 'kernel', 'agent_too_old'] as const;
export type RefusalReason = PlacementRejection | (typeof DATABASE_REFUSALS)[number];
export interface ServerRefusal {
  readonly name: string;
  readonly reason: RefusalReason;
}
const REASONS: ReadonlySet<unknown> = new Set([...PLACEMENT_REJECTIONS, ...DATABASE_REFUSALS]);
const SERVER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function serverRefusals(value: unknown): ServerRefusal[] | undefined {
  if (!Array.isArray(value) || value.length > 1000) return undefined;
  const refusals = value.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return [];
    const { name, reason } = item as { name?: unknown; reason?: unknown };
    return typeof name === 'string' && SERVER_NAME.test(name) && REASONS.has(reason)
      ? [{ name, reason: reason as RefusalReason }]
      : [];
  });
  return refusals.length === value.length ? refusals : undefined;
}

const APPLICATION_NAME = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
/** An application that cannot follow its database to another server, and why (ADR 0038). */
export interface ApartApplication {
  readonly id: string;
  readonly name: string;
  readonly reason: string;
}
const CODE = /^[a-z_]{1,32}$/;
function apartApplications(value: unknown): ApartApplication[] | undefined {
  if (!Array.isArray(value) || value.length > 1000) return undefined;
  const apart = value.flatMap((item: unknown) => {
    const { id, name, reason } = (item ?? {}) as Record<string, unknown>;
    return typeof id === 'string' &&
      UUID.test(id) &&
      typeof name === 'string' &&
      APPLICATION_NAME.test(name) &&
      typeof reason === 'string' &&
      CODE.test(reason)
      ? [{ id, name, reason }]
      : [];
  });
  return apart.length === value.length ? apart : undefined;
}

/** An application a refusal names. */
export interface NamedApplication {
  readonly id: string;
  readonly name: string;
}

function applicationNames(value: unknown): NamedApplication[] | undefined {
  if (!Array.isArray(value) || value.length > 1000) return undefined;
  const named = value.flatMap((item: unknown) => {
    const { id, name } = (item ?? {}) as { id?: unknown; name?: unknown };
    return typeof id === 'string' &&
      UUID.test(id) &&
      typeof name === 'string' &&
      APPLICATION_NAME.test(name)
      ? [{ id, name }]
      : [];
  });
  return named.length === value.length ? named : undefined;
}

/** An organization named by a refusal: its id, name and slug, checked. */
export interface OwnedOrganization {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
function variableNames(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 256 &&
    value.every((name): name is string => typeof name === 'string' && VARIABLE_NAME.test(name))
    ? value
    : undefined;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG = /^[a-z][a-z0-9-]{0,39}$/;

function ownedOrganizations(value: unknown): OwnedOrganization[] | undefined {
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const organizations = value.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return [];
    const { id, name, slug } = item as { id?: unknown; name?: unknown; slug?: unknown };
    return typeof id === 'string' &&
      UUID.test(id) &&
      typeof name === 'string' &&
      name.length > 0 &&
      name.length <= 80 &&
      typeof slug === 'string' &&
      SLUG.test(slug)
      ? [{ id, name, slug }]
      : [];
  });
  return organizations.length === value.length ? organizations : undefined;
}

/** The quotas and limits a refusal may name (ADR 0037, sections 6 and 7). */
export const QUOTA_NAMES = [
  'servers',
  'registry',
  'logs',
  'deployments',
  'api_requests',
  'organizations_owned',
  'organizations_per_network',
] as const;
export type QuotaName = (typeof QUOTA_NAMES)[number];
const QUOTAS: ReadonlySet<string> = new Set(QUOTA_NAMES);

const GITHUB_APP_PAGE = /^https:\/\/github\.com\/apps\/[a-z0-9-]{1,64}$/;

/** Reads `{ code, details: { index, appUrl, reason, quota } }` from an RFC 9457 body, or undefined. */
export function requestProblem(body: unknown): RequestProblem | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { code, details } = body as { code?: unknown; details?: unknown };
  if (typeof code !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(code)) return undefined;
  const fields =
    typeof details === 'object' && details !== null
      ? (details as {
          index?: unknown;
          appUrl?: unknown;
          reason?: unknown;
          quota?: unknown;
          purgeAt?: unknown;
          organizations?: unknown;
          servers?: unknown;
          applications?: unknown;
          missing?: unknown;
          names?: unknown;
        })
      : {};
  const index = fields.index;
  const appUrl = fields.appUrl;
  const reason = fields.reason;
  const quota = fields.quota;
  const purgeAt = fields.purgeAt;
  const servers = fields.servers;
  const organizations = ownedOrganizations(fields.organizations);
  const refusals = serverRefusals(fields.servers);
  const applications = applicationNames(fields.applications);
  const variables = variableNames(fields.missing ?? fields.names);
  const apart =
    code === 'applications_left_behind' ? apartApplications(fields.applications) : undefined;
  return {
    ...(typeof purgeAt === 'string' && ISO_TIME.test(purgeAt) ? { purgeAt } : {}),
    ...(organizations ? { organizations } : {}),
    ...(refusals ? { refusals } : {}),
    ...(typeof servers === 'number' &&
    Number.isInteger(servers) &&
    servers > 0 &&
    servers <= 100_000
      ? { servers }
      : {}),
    code,
    ...(typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < 1000
      ? { index }
      : {}),
    // Only a GitHub App page is ever linked from a refusal.
    ...(typeof appUrl === 'string' && GITHUB_APP_PAGE.test(appUrl) ? { appUrl } : {}),
    ...(isSuspensionReason(reason) ? { reason } : {}),
    ...(applications ? { applications } : {}),
    ...(variables ? { variables } : {}),
    ...(apart ? { apart } : {}),
    ...(typeof quota === 'string' && QUOTAS.has(quota) ? { quota: quota as QuotaName } : {}),
  };
}

/** A refusal at a quota (ADR 0037): nothing happened, and trying the same again changes nothing. */
export const QUOTA_EXCEEDED = 'quota_exceeded';

/** What each quota's refusal says, in words that tell what to do. */
const QUOTA_REFUSALS: Readonly<Record<QuotaName, string>> = {
  servers:
    'This organization has reached its limit of servers. Remove a server before adding another.',
  registry:
    'The images of this organization fill its registry quota. Deployments that build wait until image retention frees space; rollbacks still work.',
  logs: 'This organization has reached its log volume for today.',
  deployments: 'This organization has reached its deployments for this hour. Rollbacks still work.',
  api_requests: 'This organization made too many requests this minute. Wait before trying again.',
  organizations_owned:
    'This account already owns as many organizations as it may. Ask the operator of this installation for more.',
  organizations_per_network:
    'Too many organizations were created from your network today. Try again later.',
};

/** The refusals of a suspension (ADR 0037): starting again cannot change them. */
export const ACCOUNT_SUSPENDED = 'account_suspended';
export const ORGANIZATION_SUSPENDED = 'organization_suspended';

/** The refusal of an installation without SMTP (ADR 0020): starting again cannot change it. */
export const EMAIL_NOT_CONFIGURED = 'email_not_configured';

/** The refusals about legal documents (ADR 0037, section 9), each with its own explanation. */
const LEGAL_REFUSALS: Readonly<Record<string, string>> = {
  legal_version_changed:
    'The document changed since this page loaded. Read its current version, then accept it again.',
  legal_acceptance_required: 'Accept the updated terms of service to continue.',
  dpa_acceptance_required:
    'This organization does nothing new until an owner accepts the updated data processing agreement.',
};

/** Refusals of a deployment that no reload changes, saying what to do instead. */
const DEPLOYMENT_REFUSALS: Readonly<Record<string, string>> = {
  // #729: a rollback to an image Shipkeep built, which its registry no longer holds.
  release_image_gone:
    "The registry no longer holds this release's image. The next deployment builds a new one.",
};

/** A new token was refused a permission: the API gives no more than its maker's role does there. */
const TOKEN_REFUSED = 'api_token_permission_denied';

function refusalText(status: number, problem?: RequestProblem): string {
  if (problem?.code === EMAIL_NOT_CONFIGURED)
    return 'This installation sends no email: its administrator creates accounts and resets passwords.';
  if (problem?.code === ACCOUNT_SUSPENDED) return accountSuspendedText(problem.reason);
  if (problem?.code === ORGANIZATION_SUSPENDED) return organizationSuspendedText(problem.reason);
  const legal = problem ? LEGAL_REFUSALS[problem.code] : undefined;
  if (legal) return legal;
  const deployment = problem ? DEPLOYMENT_REFUSALS[problem.code] : undefined;
  if (deployment) return deployment;
  if ((problem?.code === QUOTA_EXCEEDED || problem?.code === 'rate_limited') && problem.quota)
    return QUOTA_REFUSALS[problem.quota];
  if (problem?.code === TOKEN_REFUSED)
    return 'Your role does not allow one of these permissions there. Clear those that change something, or ask an administrator.';
  if (status === 0) return 'Connection lost. You can retry this request.';
  if (status === 401) return 'Your credentials could not be verified.';
  if (status === 403) return 'This action is not permitted for your account.';
  if (status === 404) return 'This item is no longer available.';
  if (status === 409)
    return 'This request conflicts with the current account state. Reload the page before trying again.';
  if (status === 429) return 'Too many attempts. Wait before trying again.';
  if (status >= 500) return 'The service is temporarily unavailable. Try again shortly.';
  return 'Check your information and try again.';
}

/** Safe, bounded UI diagnostics. Never forward server details or transport exception strings. */
export class IdentityRequestError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterSeconds = 0,
    readonly problem?: RequestProblem,
  ) {
    super(refusalText(status, problem));
    this.name = 'IdentityRequestError';
  }
}

export function newMutationKey(): string {
  return crypto.randomUUID();
}

/**
 * The routes that act for no account the page shows: finding out or establishing whose session it
 * is, and signing out, which ends the browser's session whoever it belongs to. Every other session
 * request names the account, the account routes under `/auth/` (profile, sessions, second factor)
 * included, so a page that shows one account never changes another's (#692).
 */
const SIGNING_IN: ReadonlySet<string> = new Set(
  [
    'login',
    'account/keep',
    'logout',
    'register',
    'verification/request',
    'verify',
    'reset/request',
    'reset',
    'options',
    'session',
  ].map((path) => `/api/v1/auth/${path}`),
);

/**
 * Cookie credentials never leave this origin, follow redirects, or enter browser storage. A request
 * names the account its page shows, `account`, except the sign-in routes (`SIGNING_IN`).
 */
export function browserRequest(
  input: Request,
  origin: string,
  cookie: string,
  timeoutMs = 20000,
  account: string | null = null,
): Request {
  const url = new URL(input.url);
  if (
    url.origin !== origin ||
    !url.pathname.startsWith('/api/v1/') ||
    input.headers.has('authorization')
  )
    throw new Error('Request could not be sent.');
  const headers = new Headers(input.headers);
  // Browsers set Origin themselves. Generated request types also describe non-browser clients.
  headers.delete('origin');
  headers.delete('x-shipkeep-csrf');
  headers.delete(SHOWN_ACCOUNT_HEADER);
  if (account && !SIGNING_IN.has(url.pathname)) headers.set(SHOWN_ACCOUNT_HEADER, account);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(input.method)) {
    const name = `${url.protocol === 'https:' ? '__Host-' : ''}shipkeep_csrf=`;
    const values = cookie
      .split(';')
      .map((value) => value.trim())
      .filter((value) => value.startsWith(name));
    const value = values.length === 1 ? values.at(0)?.slice(name.length) : undefined;
    if (value && /^[A-Za-z0-9_-]{43}$/.test(value)) headers.set('X-Shipkeep-CSRF', value);
  }
  return new Request(input, {
    headers,
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)]),
  });
}

@Injectable({ providedIn: 'root' })
export class IdentityApi {
  private readonly document = inject(DOCUMENT);
  private readonly send = inject(IDENTITY_FETCH);
  private readonly shown = inject(ShownAccount);
  private readonly legal = inject(LegalGate);
  private readonly origin = this.document.location.origin;
  private readonly client = createShipkeepClient({
    baseUrl: this.origin,
    fetch: async (input: Request) => {
      // Before it is sent: a refusal of a request older than the last acceptance raises nothing.
      const generation = this.legal.generation();
      // Untracked: an effect that sends a request must not send it again once the account is known.
      const account = untracked(this.shown.id);
      return this.legal.observe(
        await this.shown.observe(
          await this.send(
            browserRequest(input, this.origin, this.document.cookie, undefined, account),
          ),
        ),
        generation,
      );
    },
  });

  /** Public: the control plane version, shown in the dashboard frame. */
  health(): Promise<IdentitySchema<'HealthDto'>> {
    return this.required(() => this.client.GET('/api/v1/health'));
  }
  /** Public: what the sign-in screens may offer on this installation. */
  options(): Promise<IdentitySchema<'AuthOptionsDto'>> {
    return this.required(() => this.client.GET('/api/v1/auth/options'));
  }
  session(): Promise<CurrentSession> {
    return this.required(() => this.client.GET('/api/v1/auth/session'));
  }
  /** Accepts the current version of the terms, as `options()` gave it (ADR 0037, section 9). */
  async acceptTerms(version: string): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/auth/legal/accept', {
        body: { document: 'terms', version },
        params: { header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' } },
      }),
    );
  }
  login(body: IdentitySchema<'LoginCredentialsDto'>, key: string): Promise<SessionProfile> {
    return this.required(() =>
      this.client.POST('/api/v1/auth/login', { body, params: this.params(key) }),
    );
  }
  /** Keeps an account whose deletion was asked, and signs it in (ADR 0037, section 8). */
  keepAccount(body: IdentitySchema<'LoginCredentialsDto'>, key: string): Promise<SessionProfile> {
    return this.required(() =>
      this.client.POST('/api/v1/auth/account/keep', { body, params: this.params(key) }),
    );
  }
  /**
   * A single-use confirmation of the account's deletion, for the address typed (SPEC 3.6). The
   * server issues it only when the address is the account's own, exactly.
   */
  async confirmAccountDeletion(userId: string, typed: string): Promise<string> {
    return (
      await this.required(() =>
        this.client.POST('/api/v1/auth/confirmations', {
          body: { action: 'account.delete', target: userId, name: typed },
          params: { header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' } },
        }),
      )
    ).token;
  }
  /** Asks for the account's deletion; answers when it will be purged. Its sessions end. */
  deleteAccount(body: IdentitySchema<'DeletionRequestDto'>): Promise<{ purgeAt: string }> {
    return this.required(() =>
      this.client.POST('/api/v1/auth/account/delete', {
        body,
        params: { header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' } },
      }),
    );
  }
  /** The account's own data, as the JSON document the server streams (one an hour). */
  exportAccount(body: IdentitySchema<'ExportRequestDto'>): Promise<string> {
    return this.required(() =>
      this.client.POST('/api/v1/auth/account/export', {
        body,
        params: { header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' } },
        parseAs: 'text',
      }),
    );
  }
  async register(body: IdentitySchema<'RegisterDto'>, key: string): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/auth/register', { body, params: this.params(key) }),
    );
  }
  async requestVerification(email: string, key: string): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/auth/verification/request', {
        body: { email },
        params: this.params(key),
      }),
    );
  }
  async verifyEmail(body: IdentitySchema<'VerifyEmailDto'>, key: string): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/auth/verify', { body, params: this.params(key) }),
    );
  }
  async requestPasswordReset(email: string, key: string): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/auth/reset/request', { body: { email }, params: this.params(key) }),
    );
  }
  async resetPassword(body: IdentitySchema<'ResetPasswordDto'>, key: string): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/auth/reset', { body, params: this.params(key) }),
    );
  }
  async logout(key: string): Promise<void> {
    await this.execute(() => this.client.POST('/api/v1/auth/logout', { params: this.params(key) }));
  }
  mfaStatus(): Promise<IdentitySchema<'MfaStatusDto'>> {
    return this.required(() => this.client.GET('/api/v1/auth/mfa'));
  }
  setupMfa(
    body: IdentitySchema<'MfaPasswordDto'>,
    key: string,
  ): Promise<IdentitySchema<'MfaSetupDto'>> {
    return this.required(() =>
      this.client.POST('/api/v1/auth/mfa/setup', { body, params: this.params(key) }),
    );
  }
  enableMfa(
    body: IdentitySchema<'EnableMfaDto'>,
    key: string,
  ): Promise<IdentitySchema<'MfaRecoveryDto'>> {
    return this.required(() =>
      this.client.POST('/api/v1/auth/mfa/enable', { body, params: this.params(key) }),
    );
  }
  disableMfa(body: IdentitySchema<'ReauthenticateMfaDto'>, key: string): Promise<SessionProfile> {
    return this.required(() =>
      this.client.POST('/api/v1/auth/mfa/disable', { body, params: this.params(key) }),
    );
  }
  regenerateRecovery(
    body: IdentitySchema<'ReauthenticateMfaDto'>,
    key: string,
  ): Promise<IdentitySchema<'MfaRecoveryDto'>> {
    return this.required(() =>
      this.client.POST('/api/v1/auth/mfa/recovery', { body, params: this.params(key) }),
    );
  }
  listTokens(cursor?: string): Promise<IdentitySchema<'ApiTokenPageDto'>> {
    return this.required(() =>
      this.client.GET('/api/v1/api-tokens', {
        params: { query: { ...(cursor ? { cursor } : {}), limit: 100 } },
      }),
    );
  }
  createToken(
    body: IdentitySchema<'CreateApiTokenDto'>,
    key: string,
  ): Promise<IdentitySchema<'ApiTokenCreatedDto'>> {
    return this.required(() =>
      this.client.POST('/api/v1/api-tokens', { body, params: this.params(key) }),
    );
  }
  async revokeToken(
    id: string,
    body: IdentitySchema<'ReauthenticateMfaDto'>,
    key: string,
  ): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/api-tokens/{id}/revoke', {
        body,
        params: { ...this.params(key), path: { id } },
      }),
    );
  }
  /** Sets or removes (null) the name the account shows (issue #251); answers the new session. */
  setDisplayName(displayName: string | null): Promise<SessionProfile> {
    return this.required(() =>
      this.client.POST('/api/v1/auth/profile', {
        body: { displayName },
        params: { header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' } },
      }),
    );
  }
  /** The account's sessions that still sign requests in, the current one marked (issue #253). */
  sessions(): Promise<IdentitySchema<'AccountSessionListDto'>> {
    return this.required(() => this.client.GET('/api/v1/auth/sessions'));
  }
  /** Ends every other session of the account, listed or not; answers how many. */
  async revokeOtherSessions(): Promise<number> {
    return (
      await this.required(() =>
        this.client.POST('/api/v1/auth/sessions/revoke-others', {
          params: { header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' } },
        }),
      )
    ).revoked;
  }
  /**
   * Ends another session of the account; it then answers 401. No idempotency key: a retry finds
   * the session already ended (404), which changes nothing.
   */
  async revokeSession(sessionId: string): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/auth/sessions/{sessionId}/revoke', {
        params: {
          header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' },
          path: { sessionId },
        },
      }),
    );
  }
  private params(key: string) {
    return { header: { Origin: this.origin, 'X-Shipkeep-CSRF': '', 'Idempotency-Key': key } };
  }
  private async required<T>(call: () => Promise<Result<T>>): Promise<T> {
    const data = await this.execute(call);
    if (data === undefined) throw new IdentityRequestError(503);
    return data;
  }
  private async execute<T>(call: () => Promise<Result<T>>): Promise<T | undefined> {
    try {
      const result = await call();
      if (!result.response.ok) {
        const seconds = Number(result.response.headers.get('retry-after'));
        throw new IdentityRequestError(
          result.response.status,
          Number.isFinite(seconds) ? Math.max(0, Math.min(3600, Math.ceil(seconds))) : 0,
          requestProblem(result.error),
        );
      }
      return result.data;
    } catch (error: unknown) {
      if (error instanceof IdentityRequestError) throw error;
      throw new IdentityRequestError(0);
    }
  }
}
