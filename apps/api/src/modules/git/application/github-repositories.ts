import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConflictError, type Secret } from '@shipkeep/domain';

import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import { type ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { type GithubRepository, MAX_LISTED_REPOSITORIES } from '../domain/github-api';

import {
  GIT_TRANSACTION,
  GITHUB_API,
  GITHUB_APP_STORE,
  type GitTransaction,
  type GithubApi,
  type GithubAppStore,
} from './ports';

/** How long an organization's list is reused: each listing costs GitHub several calls. */
const CACHE_MS = 60_000;

/** The repositories an organization's Apps reach, and what the listing could not reach. */
export interface RepositoryListing {
  readonly repositories: GithubRepository[];
  /** True when the listing stopped at its bound with pages or installations left. */
  readonly truncated: boolean;
  /** Installations GitHub did not answer for, removed or suspended there meanwhile. */
  readonly unreachable: number[];
}

/**
 * The repositories an organization's Apps can reach, for choosing an application's source
 * (ADR 0031). Each installation is asked with a token of its own App that reads metadata only,
 * revoked once read. An installation GitHub does not answer for, or whose App can no longer be
 * used, is reported, not fatal, unless none answers. A repository that several installations reach
 * is listed once, through the first.
 * A listing is reused for a minute while the installations stay the same. Nothing changes here,
 * so nothing is audited.
 */
@Injectable()
export class GithubRepositories {
  private readonly cache = new Map<string, { at: number; listing: RepositoryListing }>();

  constructor(
    @Inject(GITHUB_APP_STORE) private readonly store: GithubAppStore,
    @Inject(GITHUB_API) private readonly github: GithubApi,
    @Inject(GIT_TRANSACTION) private readonly transaction: GitTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
  ) {}

  /** The installations or their repositories changed: the next listing asks GitHub again. */
  forget(organizationId: string): void {
    for (const key of this.cache.keys())
      if (key.startsWith(`${organizationId}:`)) this.cache.delete(key);
  }

  async list(
    context: SecurityContext,
    organizationId: string,
    now = new Date(),
  ): Promise<RepositoryListing> {
    const scope = { organizationId };
    const found = await this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'organization.read', scope);
        return this.transaction.runTenant(organizationId, async () => {
          const installations = (await this.store.installations(organizationId)).filter(
            ({ suspended }) => !suspended,
          );
          return { installations, keys: await this.keys(organizationId, installations) };
        });
      },
      { permission: 'organization.read', target: scope },
    );
    // An installation added or removed since is a new listing.
    const key = `${organizationId}:${found.installations.map((each) => each.installationId).join(',')}`;
    const cached = this.cache.get(key);
    if (cached && now.getTime() - cached.at < CACHE_MS) return cached.listing;
    // GitHub is asked outside any transaction: the answers take their time.
    const repositories = new Map<number, GithubRepository>();
    const unreachable: number[] = [];
    let unusable: ConflictError | undefined;
    let truncated = false;
    for (const { installationId, appId } of found.installations) {
      const room = MAX_LISTED_REPOSITORIES - repositories.size;
      if (room <= 0) {
        truncated = true;
        break;
      }
      const privateKey = found.keys.get(appId);
      if (!privateKey || privateKey instanceof ConflictError) {
        unusable ??= privateKey;
        unreachable.push(installationId);
        continue;
      }
      try {
        // A JWT for each installation: it lasts nine minutes, a long listing may not.
        const jwt = this.github.appJwt(appId, privateKey, new Date());
        const minted = await this.github.installationToken(jwt, installationId, {
          permissions: { metadata: 'read' },
        });
        // Asked for no repository, GitHub never refuses one; an empty answer is unreachable.
        if (!minted) throw new ServiceUnavailableException();
        const { token } = minted;
        try {
          const page = await this.github.repositories(token, installationId, room);
          for (const repository of page.repositories)
            if (!repositories.has(repository.id)) repositories.set(repository.id, repository);
          truncated ||= page.truncated;
        } finally {
          await this.github.revoke(token);
        }
      } catch (error: unknown) {
        // An installation removed on GitHub whose delivery was lost must not hide the others.
        if (!(error instanceof ServiceUnavailableException)) throw error;
        unreachable.push(installationId);
      }
    }
    if (found.installations.length > 0 && unreachable.length === found.installations.length)
      throw (
        unusable ??
        new ServiceUnavailableException('GitHub could not be reached. Try again in a moment.')
      );
    const listing = {
      repositories: [...repositories.values()].sort((a, b) => a.fullName.localeCompare(b.fullName)),
      truncated,
      unreachable,
    };
    for (const [stale, entry] of this.cache)
      if (now.getTime() - entry.at >= CACHE_MS) this.cache.delete(stale);
    this.cache.set(key, { at: now.getTime(), listing });
    return listing;
  }

  /** Each App's private key, or why it cannot be used: one of them never hides the others. */
  private async keys(
    organizationId: string,
    installations: readonly { readonly appId: number }[],
  ): Promise<Map<number, Secret | ConflictError>> {
    const keys = new Map<number, Secret | ConflictError>();
    for (const appId of new Set(installations.map((each) => each.appId)))
      try {
        const app = await this.store.credentials(organizationId, appId);
        if (app) keys.set(appId, app.privateKey);
      } catch (error: unknown) {
        if (!(error instanceof ConflictError)) throw error;
        keys.set(appId, error);
      }
    return keys;
  }
}
