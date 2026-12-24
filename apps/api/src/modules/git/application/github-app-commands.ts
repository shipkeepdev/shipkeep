import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  createEvent,
  DomainError,
  NotFoundError,
  type Permission,
  type Secret,
} from '@shipkeep/domain';

import { AppConfig } from '../../../platform/config/app-config';
import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import {
  appLimit,
  appNotConnected,
  type CreatedGithubApp,
  createdGithubApp,
  flowInvalid,
  GITHUB_APP_FLOW_MS,
  githubAppCreationUrl,
  githubAppManifest,
  type GithubAppMetadata,
  githubAppName,
  githubManifestCode,
  MAX_GITHUB_APPS,
} from '../domain/github-app';

import {
  GIT_TRANSACTION,
  GITHUB_APP_STORE,
  GITHUB_MANIFESTS,
  type GithubAppInstallation,
  type GitTransaction,
  type GithubAppStore,
  type GithubManifests,
  type StoredGithubApp,
} from './ports';

/** Only an owner connects a Git provider: the App can write to the organization's repositories. */
const MANAGE: Exclude<Permission, 'profile.read'> = 'integration.manage';
const READ: Exclude<Permission, 'profile.read'> = 'organization.read';
const SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Where the owner's browser posts the manifest, and the manifest itself. */
export interface GithubAppCreation {
  readonly url: string;
  readonly manifest: string;
}

/** An App with the installations in place that GitHub reported of it. */
export interface ListedGithubApp extends GithubAppMetadata {
  readonly installations: readonly GithubAppInstallation[];
}

/**
 * The GitHub Apps of an organization, one for each GitHub account it deploys from (ADR 0042), made
 * with GitHub's manifest flow (ADR 0031). An owner starts the flow; GitHub creates the App and
 * sends the owner back with a code, which the control plane exchanges for the App and its secrets.
 * The state that ties the two halves is random, stored hashed, bound to the owner and valid for an
 * hour.
 *
 * Replacing an App is the same flow, started with a confirmation of its typed name (#844). The App
 * in place stays, and works, until GitHub has made the other one: the transaction that stores the
 * new App deletes the old one's credentials, so an owner who turns back on GitHub loses nothing.
 */
@Injectable()
export class GithubAppCommands {
  private readonly logger = new Logger(GithubAppCommands.name);

  constructor(
    @Inject(GITHUB_APP_STORE) private readonly store: GithubAppStore,
    @Inject(GITHUB_MANIFESTS) private readonly manifests: GithubManifests,
    @Inject(GIT_TRANSACTION) private readonly transaction: GitTransaction,
    private readonly config: AppConfig,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
    private readonly confirmations: ConfirmationVerifier,
  ) {}

  /** The Apps connected to the organization, oldest first. */
  list(context: SecurityContext, organizationId: string): Promise<ListedGithubApp[]> {
    return this.scoped(context, organizationId, READ, async () => {
      const apps = await this.store.apps(organizationId);
      const installations = await this.store.installations(organizationId);
      return apps.map((app) => ({
        ...app,
        installations: installations.filter(({ appId }) => appId === app.appId),
      }));
    });
  }

  /**
   * Starts the flow: GitHub then creates the App on the owner's account or GitHub organization. It
   * comes beside those in place, or takes the place of the one a confirmation names.
   */
  start(
    context: SecurityContext,
    organizationId: string,
    input: {
      readonly githubOrganization?: string | undefined;
      /** The App it replaces, and the confirmation given for that App: both, or neither. */
      readonly replaces?: { readonly appId: number; readonly confirmation: Secret } | undefined;
    },
    now = new Date(),
  ): Promise<GithubAppCreation> {
    const state = randomBytes(32).toString('base64url');
    const url = githubAppCreationUrl(state, input.githubOrganization);
    return this.scoped(context, organizationId, MANAGE, async () => {
      const apps = await this.store.apps(organizationId);
      const { replaces } = input;
      if (!replaces && apps.length >= MAX_GITHUB_APPS) throw appLimit();
      // Bound to an App in place: a confirmation given for an earlier one replaces nothing.
      const replaced = replaces && apps.find(({ appId }) => appId === replaces.appId);
      const confirmationId =
        replaces &&
        (await this.confirmations.consume(
          replaces.confirmation,
          {
            organizationId,
            action: 'github_app.replace',
            target: replaced ? String(replaced.appId) : 'none',
          },
          context.userId,
          now,
        ));
      const name = githubAppName(await this.store.organizationSlug(organizationId), suffix());
      const manifest = githubAppManifest({
        name,
        publicUrl: this.config.get('API_PUBLIC_URL'),
        organizationId,
      });
      await this.store.startFlow(organizationId, {
        stateHash: hash(state),
        userId: context.userId,
        expiresAt: new Date(now.getTime() + GITHUB_APP_FLOW_MS),
        replacesAppId: replaced?.appId ?? null,
      });
      await this.events.publish([
        createEvent({
          type: 'github.app_flow_started',
          organizationId,
          actor: resourceActor(context),
          target: { type: 'organization', id: organizationId },
          payload: {
            name,
            githubOrganization: input.githubOrganization ?? null,
            ...(replaced ? { replacesAppId: replaced.appId, confirmationId } : {}),
          },
          occurredAt: now,
        }),
      ]);
      return { url, manifest: JSON.stringify(manifest) };
    });
  }

  /**
   * Completes the flow with the code GitHub sent the owner back with. The state is checked before
   * GitHub is asked anything, and again when the App is stored, so that one flow stores one App.
   */
  async complete(
    context: SecurityContext,
    organizationId: string,
    input: { code: string; state: string },
    now = new Date(),
  ): Promise<StoredGithubApp> {
    githubManifestCode(input.code, input.state);
    const stateHash = hash(input.state);
    // GitHub's answer takes its time: the flow is consumed, and its expiry judged, when it is,
    // measured on a monotonic clock from the request's own time.
    const began = performance.now();
    const at = () => new Date(now.getTime() + (performance.now() - began));
    await this.scoped(context, organizationId, MANAGE, async () => {
      const flow = await this.store.flow(organizationId, context.userId);
      if (
        !flow ||
        flow.expiresAt.getTime() <= now.getTime() ||
        !sameHash(flow.stateHash, stateHash)
      )
        throw flowInvalid();
    });
    // GitHub's code is single use and lasts an hour; it is exchanged outside any transaction.
    const raw = await this.manifests.convert(input.code);
    // From here the App exists on GitHub: if it cannot be stored, the owner learns which one to
    // delete there, since its secrets cannot be asked for again.
    try {
      return await this.keep(context, organizationId, stateHash, createdGithubApp(raw), at());
    } catch (error) {
      this.logger.warn(
        { organizationId, reason: error instanceof DomainError ? error.code : 'store_failed' },
        'GitHub App created but not connected',
      );
      throw appNotConnected(raw);
    }
  }

  /**
   * Removes an App with its key, its secrets and its installations (ADR 0042), once an owner typed
   * its name. It stays on GitHub, where its owner deletes it. Applications that follow its
   * repositories keep running, and are connected again as after a replacement.
   */
  remove(
    context: SecurityContext,
    organizationId: string,
    appId: number,
    confirmation: Secret,
    now = new Date(),
  ): Promise<void> {
    return this.scoped(context, organizationId, MANAGE, async () => {
      const apps = await this.store.apps(organizationId);
      if (!apps.some((app) => app.appId === appId)) throw new NotFoundError('github_app');
      const confirmationId = await this.confirmations.consume(
        confirmation,
        { organizationId, action: 'github_app.remove', target: String(appId) },
        context.userId,
        now,
      );
      const removed = await this.store.remove(organizationId, appId, now);
      if (!removed) throw new NotFoundError('github_app');
      await this.events.publish([
        createEvent({
          type: 'github.app_removed',
          organizationId,
          actor: resourceActor(context),
          target: { type: 'github_app', id: String(appId) },
          payload: {
            appId,
            slug: removed.slug,
            name: removed.name,
            ownerLogin: removed.ownerLogin,
            installations: removed.installations,
            confirmationId,
          },
          occurredAt: now,
        }),
      ]);
    });
  }

  private keep(
    context: SecurityContext,
    organizationId: string,
    stateHash: Uint8Array,
    app: CreatedGithubApp,
    now: Date,
  ): Promise<StoredGithubApp> {
    return this.scoped(context, organizationId, MANAGE, async () => {
      const result = await this.store.create(organizationId, stateHash, app, context.userId, now);
      if (!result) throw flowInvalid();
      const { app: stored, replaced } = result;
      await this.events.publish([
        ...(replaced
          ? [
              createEvent({
                type: 'github.app_replaced',
                organizationId,
                actor: resourceActor(context),
                target: { type: 'github_app', id: String(replaced.appId) },
                payload: {
                  appId: replaced.appId,
                  slug: replaced.slug,
                  name: replaced.name,
                  ownerLogin: replaced.ownerLogin,
                  // Removed with it: the new App is installed again.
                  installations: replaced.installations,
                  replacedByAppId: stored.appId,
                },
                occurredAt: now,
              }),
            ]
          : []),
        createEvent({
          type: 'github.app_created',
          organizationId,
          actor: resourceActor(context),
          target: { type: 'github_app', id: String(stored.appId) },
          // Never a secret: the App's identity and where it lives.
          payload: {
            appId: stored.appId,
            slug: stored.slug,
            name: stored.name,
            ownerLogin: stored.ownerLogin,
          },
          occurredAt: now,
        }),
      ]);
      return result;
    });
  }

  private scoped<T>(
    context: SecurityContext,
    organizationId: string,
    permission: Exclude<Permission, 'profile.read'>,
    work: () => Promise<T>,
  ): Promise<T> {
    const scope = { organizationId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, scope);
        return this.transaction.runTenant(organizationId, work);
      },
      { permission, target: scope },
    );
  }
}

function hash(state: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(state, 'utf8').digest());
}

function sameHash(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function suffix(): string {
  let value = '';
  for (let i = 0; i < 6; i++) value += SUFFIX_ALPHABET[randomInt(SUFFIX_ALPHABET.length)];
  return value;
}
