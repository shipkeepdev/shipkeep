import type { Secret } from '@shipkeep/domain';

import type { ShownStatus } from '../../apps/application/ports';
import type {
  GithubRepository,
  ListedCommit,
  ListedPullRequest,
  OpenedPullRequest,
  RepositoryFile,
  RepositoryTree,
  TokenScope,
  WrittenCommit,
} from '../domain/github-api';
import type { CreatedGithubApp, GithubAppMetadata } from '../domain/github-app';
import type {
  DeliveryHeaders,
  InstallationChange,
  InstallationRead,
  PushEvent,
  RecordedInstallation,
} from '../domain/github-webhook';

/** A manifest flow under way: the hashed state GitHub brings back, and who started it. */
export interface GithubAppFlow {
  readonly stateHash: Uint8Array;
  readonly userId: string;
  readonly expiresAt: Date;
  /** The App it replaces, whose name the owner typed; null for a first App. */
  readonly replacesAppId: number | null;
}

/** The App a flow stored, and what it replaced. */
export interface StoredGithubApp {
  readonly app: GithubAppMetadata;
  /** The App replaced, whose credentials are gone, and its installations in place until then. */
  readonly replaced: (GithubAppMetadata & { readonly installations: readonly number[] }) | null;
}

export const GITHUB_APP_STORE = Symbol('GithubAppStore');
/** Every method runs inside `runTenant` for the organization. */
export interface GithubAppStore {
  organizationSlug(organizationId: string): Promise<string>;
  find(organizationId: string): Promise<GithubAppMetadata | undefined>;
  /** Starts a flow, replacing one under way. */
  startFlow(organizationId: string, flow: GithubAppFlow): Promise<void>;
  flow(organizationId: string): Promise<GithubAppFlow | undefined>;
  /** The App's identifier and decrypted private key, or undefined without an App. */
  credentials(organizationId: string): Promise<{ appId: number; privateKey: Secret } | undefined>;
  /** The installations GitHub reported and did not suspend, oldest first. */
  activeInstallations(organizationId: string): Promise<number[]>;
  /**
   * Stores the App and ends its flow, if that flow is still the one whose state hashes to
   * `stateHash`; undefined otherwise. The store encrypts the App's secrets. A flow that replaces
   * an App deletes it first, its encrypted credentials with it, and marks its installations
   * removed: GitHub gives the new App installations of its own.
   */
  create(
    organizationId: string,
    stateHash: Uint8Array,
    app: CreatedGithubApp,
    createdBy: string,
    now: Date,
  ): Promise<StoredGithubApp | undefined>;
}

export const GITHUB_WEBHOOK_STORE = Symbol('GithubWebhookStore');
/** Every method runs inside `runTenant` for the organization. */
export interface GithubWebhookStore {
  /** The App's identifier and decrypted webhook secret, or undefined without an App. */
  webhookSecret(organizationId: string): Promise<{ appId: number; secret: Secret } | undefined>;
  /**
   * Records a delivery; false when its identifier or its body was recorded before. Deliveries
   * older than the retention are forgotten on the way.
   */
  recordDelivery(
    organizationId: string,
    delivery: DeliveryHeaders,
    bodySha256: Uint8Array,
    now: Date,
  ): Promise<boolean>;
  /**
   * The identifier of the organization's App, which stays its App until the transaction ends: a
   * replacement waits. What an App sent or was asked is then never recorded under another (#844).
   */
  holdApp(organizationId: string): Promise<number | undefined>;
  /**
   * What is recorded of an installation, under the lock `applyInstallation` takes, until the
   * transaction ends.
   */
  lockInstallation(
    organizationId: string,
    installationId: number,
  ): Promise<RecordedInstallation | undefined>;
  /**
   * Applies an installation change under a lock per installation, inside the delivery's
   * transaction, recording an installation it did not know; a removal leaves a tombstone, even of
   * one never recorded. False when `changeApplies` refuses the change: older, the same time and
   * not more restrictive, or aimed at a tombstone.
   */
  applyInstallation(
    organizationId: string,
    change: InstallationChange,
    now: Date,
  ): Promise<boolean>;
}

export const GITHUB_PUSHES = Symbol('GithubPushes');
/**
 * Hands a verified push over to the deployments context (`GITHUB_PUSH_QUEUE`), in the transaction
 * that records its delivery: the push and its record commit together, or neither does.
 */
export interface GithubPushes {
  enqueue(push: PushEvent): Promise<void>;
}

export const GITHUB_API = Symbol('GithubApi');
/** GitHub's REST API, as the organization's App (ADR 0031). */
export interface GithubApi {
  appJwt(appId: number, privateKey: Secret, now: Date): Secret;
  /**
   * An installation as GitHub describes it to the App the JWT is for (#844); undefined when it is
   * not one of that App's.
   */
  installation(
    jwt: Secret,
    appId: number,
    installationId: number,
    now: Date,
  ): Promise<InstallationRead | undefined>;
  /**
   * A token for an installation, scoped to what a call needs. Undefined when GitHub refuses the
   * repositories asked for: they are not, or no longer, in the installation.
   */
  installationToken(
    jwt: Secret,
    installationId: number,
    scope: TokenScope,
  ): Promise<{ token: Secret; expiresAt: Date } | undefined>;
  repositories(
    token: Secret,
    installationId: number,
    limit: number,
  ): Promise<{ repositories: GithubRepository[]; truncated: boolean }>;
  /** The commit a branch points to; undefined when the repository or branch is unknown. */
  branchHead(token: Secret, fullName: string, branch: string): Promise<string | undefined>;
  /** A repository by GitHub's identifier; undefined when the token does not reach it. */
  repository(
    token: Secret,
    installationId: number,
    repositoryId: number,
  ): Promise<GithubRepository | undefined>;
  /**
   * A file's text at a commit, at most the largest shipkeep.yml; undefined when the path does not
   * name a file there. A larger file, or any other failure, is GitHub unavailable.
   */
  file(token: Secret, fullName: string, path: string, commit: string): Promise<string | undefined>;
  /**
   * The repository's regular files at a commit (ADR 0039). GitHub cuts a very long list, and a
   * longer one than Shipkeep reads is not read: the files at the root alone are answered then.
   */
  tree(token: Secret, fullName: string, commit: string): Promise<RepositoryTree>;
  /**
   * The text of any file at a commit, at most `maxBytes`; undefined when there is none, or it is
   * larger.
   */
  text(
    token: Secret,
    fullName: string,
    path: string,
    commit: string,
    maxBytes: number,
  ): Promise<string | undefined>;
  /**
   * The file at `ref`, a branch or a commit, with its blob (#214); undefined when there is none.
   */
  fileAt(
    token: Secret,
    fullName: string,
    path: string,
    ref: string,
  ): Promise<RepositoryFile | undefined>;
  /**
   * Creates `branch` at `commit`; false when a branch of that name exists already, `refused` when
   * GitHub refuses it otherwise, as a rule on branch names does.
   */
  createBranch(
    token: Secret,
    fullName: string,
    branch: string,
    commit: string,
  ): Promise<boolean | 'refused'>;
  /** The message of `commit`; undefined when the repository has no such commit. */
  commitMessage(token: Secret, fullName: string, commit: string): Promise<string | undefined>;
  /**
   * Replaces the file on `branch`, whose blob is `blobSha`, in one commit, or creates it when
   * `blobSha` is null. `refused` when GitHub does not take it: the file changed since, or exists
   * already, or a rule protects the branch.
   */
  writeFile(
    token: Secret,
    fullName: string,
    change: {
      readonly branch: string;
      readonly path: string;
      readonly text: string;
      readonly blobSha: string | null;
      readonly message: string;
    },
  ): Promise<WrittenCommit | 'refused'>;
  /**
   * Moves `branch` to `commit` only when that is a fast-forward (no force): true when moved; false
   * when GitHub refuses, as for a branch holding commits `commit` does not have, or no branch.
   */
  fastForwardBranch(
    token: Secret,
    fullName: string,
    branch: string,
    commit: string,
  ): Promise<boolean>;
  /**
   * Shows a status on its commit (#845). `refused` when GitHub does not take it: the App may not
   * write statuses there, or the repository does not have the commit. Being asked to slow down is
   * GitHub unavailable.
   */
  createStatus(token: Secret, fullName: string, status: ShownStatus): Promise<'shown' | 'refused'>;
  /** Opens a pull request of `head` into `base`; `refused` when GitHub does not take it. */
  openPullRequest(
    token: Secret,
    fullName: string,
    request: {
      readonly head: string;
      readonly base: string;
      readonly title: string;
      readonly body: string;
    },
  ): Promise<OpenedPullRequest | 'refused'>;
  /** The open pull request of `head` into `base`, if there is one. */
  openPullRequestFrom(
    token: Secret,
    fullName: string,
    head: string,
    base: string,
  ): Promise<OpenedPullRequest | undefined>;
  /**
   * The latest pull request of `head` into `base`, whatever became of it, merged or closed, its
   * branch deleted included, with the commit at its head (#703).
   */
  pullRequestFrom(
    token: Secret,
    fullName: string,
    head: string,
    base: string,
  ): Promise<ListedPullRequest | undefined>;
  /**
   * A page of the commits reachable from `head`, newest first, 100 a page (#600); undefined when
   * GitHub does not know `head`.
   */
  commits(
    token: Secret,
    fullName: string,
    head: string,
    page: number,
  ): Promise<ListedCommit[] | undefined>;
  /**
   * Whether GitHub no longer honours the token: revoked now, or already invalid (expired or
   * revoked). False when GitHub could not be asked.
   */
  revoke(token: Secret): Promise<boolean>;
}

export const GITHUB_MANIFESTS = Symbol('GithubManifests');
/** GitHub's manifest conversion: the temporary code for the App it created, with its secrets. */
export interface GithubManifests {
  convert(code: string): Promise<unknown>;
}

export const GIT_TRANSACTION = Symbol('GitTransaction');
export interface GitTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}
