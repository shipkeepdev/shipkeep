import type { Secret } from '@shipkeep/domain';
import type {
  Application,
  ApplicationConfig,
  ApplicationHost,
  ApplicationRepository,
  ApplicationTarget,
  PendingConfigFile,
} from '../domain/application';
import type {
  CertificateChange,
  CertificateDomain,
  DomainCertificate,
  StoredCertificate,
} from '../domain/certificates';

/** A repository's shipkeep.yml at a commit, as GitHub returned it (ADR 0031). */
export interface RepositoryConfig {
  /** The repository's current `owner/name`: GitHub's identifier stays, its name may change. */
  readonly fullName: string;
  readonly commitSha: string;
  /** The file's text, at most the largest shipkeep.yml. */
  readonly text: string;
}

/** The file a change from the interface replaces (#214), with the blob a write must name. */
export interface RepositoryConfigFile extends RepositoryConfig {
  readonly blobSha: string;
}

/** How a change of the file goes into the repository: the project's `gitWriteMode`. */
export type GitWriteMode = 'commit' | 'pull_request';

/** A change of the file, written against the blob it was made from (#214). */
export interface RepositoryConfigChange {
  /**
   * The change's own name: a digest of where it goes, the blob it was made against and the
   * document asked for. Its commits carry it, and its pull request's branch is named after it, so
   * an attempt that repeats an earlier one finds what that one wrote (#214).
   */
  readonly changeId: string;
  /** Null for a file that does not exist yet (ADR 0039): one that appeared since is not replaced. */
  readonly blobSha: string | null;
  readonly text: string;
  /** The commit's first line, and the pull request's title. */
  readonly title: string;
  /** The rest of the commit message, and the pull request's text. */
  readonly body: string;
  readonly mode: GitWriteMode;
}

/** Where a change went: a commit on the branch, or a pull request into it. */
export type WrittenConfigChange =
  | { readonly via: 'commit'; readonly commitSha: string; readonly url: string }
  | {
      readonly via: 'pull_request';
      readonly commitSha: string;
      readonly url: string;
      readonly number: number;
      readonly branch: string;
    };

/**
 * Whether a write for an operation's attempt may still start (ADR 0036): none does once `inTime`
 * answers false, since another attempt may take the operation over.
 */
export interface WriteFence {
  inTime(): boolean;
}

/** Where a Git application's configuration is read, without its name, which GitHub gives. */
export type RepositoryLocation = Omit<ApplicationRepository, 'fullName' | 'commitSha' | 'pending'>;

/** What a repository without a configuration is looked at through (ADR 0039). */
export interface RepositoryLook {
  readonly fullName: string;
  readonly branch: string;
  /** The branch's head: everything is read at this commit. */
  readonly commitSha: string;
  /** Its regular files, never a link or a submodule. */
  readonly files: Iterable<string>;
  /** False when the repository is too large to be listed: `files` are those at its root alone. */
  readonly whole: boolean;
  /**
   * The text of one of `files`; undefined when it is not one, or is larger than 64 KiB. Asked more
   * than 20 times, or more than 20 seconds after the look began, this throws.
   */
  text(path: string): Promise<string | undefined>;
}

/** The state of a deployment, as GitHub shows it on its commit (#845). */
export interface ShownStatus {
  readonly commitSha: string;
  readonly state: 'pending' | 'success' | 'failure' | 'error';
  /** GitHub shows the last status it received for each of these names. */
  readonly context: string;
  readonly description: string;
  readonly url: string;
}

/** A pull request a change opened, as GitHub has it now. */
export interface ChangePullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: 'open' | 'merged' | 'closed';
}

export const REPOSITORY_SOURCE = Symbol('RepositorySource');
/**
 * Reads a Git application's configuration from its repository, through the organization's
 * GitHub App (the `git` module). It checks no permission: callers do. It runs no transaction of
 * its own around GitHub's answers, so callers call it outside theirs.
 */
export interface RepositorySource {
  /** At `commit`, or at the branch's head when no commit is given. */
  read(
    organizationId: string,
    location: RepositoryLocation,
    commit?: string,
  ): Promise<RepositoryConfig>;
  /**
   * The file at the branch's head, with its blob (#214): what a change from the interface is made
   * against. Read with a token that reads that repository's contents only.
   */
  readForChange(
    organizationId: string,
    location: RepositoryLocation,
  ): Promise<RepositoryConfigFile>;
  /**
   * Opens a repository to look at what it holds (ADR 0039), at the head of `branch`, its default
   * one when none is given, for as long as `reader` runs. Read through GitHub's API, with a token
   * that reads that repository's contents only, revoked at the end: nothing is cloned or run.
   */
  look<T>(
    organizationId: string,
    location: Pick<RepositoryLocation, 'installationId' | 'repositoryId'> & {
      readonly branch?: string;
    },
    reader: (look: RepositoryLook) => Promise<T>,
  ): Promise<T>;
  /**
   * Writes a change of the file (#214, ADR 0031): a commit on the branch in `commit` mode, or a
   * pull request from a branch of its own. A commit that GitHub refuses on an unchanged file, as a
   * protected branch does, becomes a pull request. A file whose blob is no longer `change.blobSha`
   * answers `config_file_changed`, or `config_file_exists` for a file to create that is there
   * already, and nothing is written. Uses a token that writes that one
   * repository's contents and pull requests, revoked once used. With a fence, no write starts once
   * it closes: this throws instead.
   */
  writeConfig(
    organizationId: string,
    location: RepositoryLocation,
    change: RepositoryConfigChange,
    fence?: WriteFence,
  ): Promise<WrittenConfigChange>;
  /**
   * What an earlier attempt of the change `changeId` wrote, if anything: its pull request, from the
   * branch named after it, whatever became of it since (its branch deleted included), whose head
   * commit carries the change's whole name; or its commit, which carries its name, among
   * the branch's commits since `base` (at most 250; past them, it throws, since nobody can tell
   * yet), or the branch's head alone without `base`. With `since`, when the operation looking
   * began, a pull request closed without being merged and opened before then is not one: it was an
   * earlier, deliberate write. Read with a token that reads that repository's contents and pull
   * requests only.
   */
  writtenChange(
    organizationId: string,
    location: RepositoryLocation,
    changeId: string,
    base?: string,
    since?: Date,
  ): Promise<WrittenConfigChange | undefined>;
  /**
   * What became of the latest pull request of the change `changeId` (ADR 0039); undefined when
   * there is none. Read with the token `writtenChange` uses.
   */
  changePullRequest(
    organizationId: string,
    location: RepositoryLocation,
    changeId: string,
  ): Promise<ChangePullRequest | undefined>;
  /**
   * What a build fetches the repository with (ADR 0030): its HTTPS URL, under its current name,
   * and a token that reads that repository's contents and nothing else, until it expires. The
   * build carries the token; `revoke` ends it once the build has.
   */
  buildAccess(
    organizationId: string,
    location: Pick<RepositoryLocation, 'installationId' | 'repositoryId'>,
  ): Promise<{ url: string; token: Secret; expiresAt: Date }>;
  /**
   * Revokes a token `buildAccess` minted: true once GitHub no longer honours it, false when GitHub
   * could not be asked. A token not revoked still expires within the hour.
   */
  revoke(token: Secret): Promise<boolean>;
  /**
   * Shows a status on a commit, with a token that writes that repository's statuses and nothing
   * else, revoked once used (#845). False when GitHub does not take it, whatever is sent: the App
   * may not write statuses there, or GitHub does not have the commit. Refused when the installation
   * is gone; throws when GitHub cannot be reached.
   */
  showStatus(
    organizationId: string,
    location: Pick<RepositoryLocation, 'installationId' | 'repositoryId'>,
    status: ShownStatus,
  ): Promise<boolean>;
  /**
   * The installations of the organization's App in place now, not suspended, oldest first: an
   * application reached through another one is not connected any more (#844).
   */
  installations(organizationId: string): Promise<number[]>;
  /**
   * The installation that reaches a repository now, as GitHub answers for each, with the
   * repository's current name. Refused when none does.
   */
  locate(
    organizationId: string,
    repositoryId: number,
  ): Promise<{ readonly installationId: number; readonly fullName: string }>;
}

/** A Git application a push may deploy, and whether a push may deploy it by itself (SPEC 7). */
/** A page of a push's applications holds at most this many: a job handles one page. */
export const MAX_FOLLOWERS = 20;

/** Which of a push's applications a page holds: those after `after`, or only those named. */
export interface FollowerPage {
  readonly after?: string;
  readonly only?: readonly string[];
}

/** Where a repository's branch head is, as GitHub answered for it. */
export type RepositoryHead = Pick<RepositoryConfig, 'fullName' | 'commitSha'>;

export interface RepositoryFollower {
  readonly application: Application;
  /** In a protected environment, a push changes the configuration and deploys nothing. */
  readonly protectedEnvironment: boolean;
}

/** A Git application with where it lives and the repository it follows (#844). */
export interface ConnectedApplication {
  readonly id: string;
  readonly name: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly environmentId: string;
  readonly environmentName: string;
  readonly repository: string;
  readonly branch: string;
  readonly installationId: number;
}

export const APPLICATION_STORE = Symbol('ApplicationStore');
/** Every method runs inside `runTenant` for the target's organization. */
export interface ApplicationStore {
  /**
   * Returns undefined when the name is already taken in the environment. A Git application comes
   * with its repository.
   */
  create(
    target: ApplicationTarget,
    config: ApplicationConfig,
    configSha: string,
    actorId: string,
    now: Date,
    repository?: ApplicationRepository | null,
  ): Promise<Application | undefined>;
  /**
   * Replaces the configuration if it still has `expectedSha`; undefined when it changed. A Git
   * application's `head` is the repository's name and the commit the configuration was read at: the
   * branch holds the file then, whatever became of the one Shipkeep wrote (ADR 0039).
   */
  replaceConfig(
    application: Application,
    expectedSha: string,
    config: ApplicationConfig,
    configSha: string,
    now: Date,
    head?: RepositoryHead,
  ): Promise<Application | undefined>;
  /**
   * Records where the first shipkeep.yml of a Git application stands (ADR 0039), and the commit that
   * holds it once one does; null once the branch holds it. The caller holds the application's lock.
   */
  placeConfigFile(
    application: Application & { readonly repository: ApplicationRepository },
    pending: PendingConfigFile | null,
    now: Date,
    commitSha?: string,
  ): Promise<Application & { readonly repository: ApplicationRepository }>;
  find(target: ApplicationTarget, applicationId: string): Promise<Application | undefined>;
  /** Whether the organization has somewhere to send backups (ADR 0038, section 6). */
  hasBackupTarget(organizationId: string): Promise<boolean>;
  /** How the target's project writes a change of a repository's file (#214). */
  writeMode(target: ApplicationTarget): Promise<GitWriteMode>;
  /**
   * A page of the Git applications of the organization that follow this branch of this
   * repository through this installation: at most `MAX_FOLLOWERS`, in identifier order, after
   * `page.after` or among `page.only`. A push reaches them all by asking for the page after the
   * last one until a page is not full.
   */
  followers(
    organizationId: string,
    push: { installationId: number; repositoryId: number; branch: string },
    page?: FollowerPage,
  ): Promise<Application[]>;
  /**
   * The organization's Git applications, at most 500: those reached through none of `installations`
   * first, then by project, environment and name.
   */
  connections(
    organizationId: string,
    installations: readonly number[],
  ): Promise<{ items: ConnectedApplication[]; truncated: boolean }>;
  /** Changes the installation a Git application is reached through. The caller holds its lock. */
  connect(
    application: Application & { readonly repository: ApplicationRepository },
    to: { readonly installationId: number; readonly fullName: string },
    now: Date,
  ): Promise<Application>;
  /** A Git application by id, with whether its environment is protected now. */
  follower(organizationId: string, applicationId: string): Promise<RepositoryFollower | undefined>;
  /** The application by id within its organization, wherever it lives (confirmation targets). */
  findById(organizationId: string, applicationId: string): Promise<Application | undefined>;
  /**
   * Locks the application's row until the transaction ends; false when it no longer exists. A
   * deployment queued at the same moment references that row, so it either commits before the
   * lock is granted, and is then seen, or fails once the application is gone.
   */
  lock(application: Pick<Application, 'id' | 'organizationId'>): Promise<boolean>;
  /**
   * Deletes the application and, by cascade, its releases, deployments, stopped allocations and
   * claimed domains. False when it no longer exists. The caller locks it and makes sure nothing
   * runs.
   */
  delete(application: Pick<Application, 'id' | 'organizationId'>): Promise<boolean>;
  /**
   * Makes `hostnames` the application's claimed domains; a dropped domain that a placed release
   * still lists stays reserved until releaseUnservedDomains frees it. `taken` is a hostname
   * another application of the organization already claims, in which case the caller must abort
   * the transaction. `released` lists the reservations freed on the way, which the caller audits.
   */
  syncDomains(
    application: Pick<Application, 'id' | 'organizationId'>,
    hostnames: readonly string[],
    now: Date,
  ): Promise<DomainSync>;
  /**
   * Frees the domains the configuration dropped, and the automatic addresses given no more, that no
   * placed release of the application lists and no route of its placed replicas has (#302). Until then they stay reserved, so no other application can claim a domain
   * that a running route may still serve. Returns the hostnames freed, sorted, which the caller
   * audits (`domainsReleased`).
   */
  releaseUnservedDomains(
    application: Pick<Application, 'id' | 'organizationId'>,
  ): Promise<string[]>;
  /**
   * The application's label in its automatic addresses (ADR 0039), given once: `choose` says it, from
   * whether another application of the organization has the application's name as its label. The
   * caller holds the placement lock, which every label is given under.
   */
  addressLabel(
    application: Pick<Application, 'id' | 'organizationId' | 'name'>,
    choose: (taken: boolean) => string,
  ): Promise<string>;
  /**
   * Makes `hostnames` the automatic addresses of the application, and lets go of those it had: like
   * a domain that the configuration drops, each stays reserved while something may serve it. `mine`
   * leaves out a hostname that another application of the organization has; `claimed` lists the ones
   * the application did not have before, which the caller audits.
   */
  claimAutomatic(
    application: Pick<Application, 'id' | 'organizationId'>,
    hostnames: readonly string[],
    now: Date,
  ): Promise<{ readonly mine: ReadonlySet<string>; readonly claimed: readonly string[] }>;
  /**
   * The automatic addresses its placed replicas are routed at: the hostnames of their routes that
   * the configuration of their release does not list. Sorted.
   */
  automaticAddresses(
    application: Pick<Application, 'id' | 'organizationId'>,
  ): Promise<{ readonly hostname: string; readonly https: boolean }[]>;
  list(target: ApplicationTarget): Promise<Application[]>;
  /**
   * The organization's nodes, not removed, with a placed replica of the application that their
   * agent last saw running. Node addresses never leave the domain check.
   */
  hosts(application: Pick<Application, 'id' | 'organizationId'>): Promise<ApplicationHost[]>;
}

export const APPLICATION_TRANSACTION = Symbol('ApplicationTransaction');
export interface ApplicationTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}

/** The outcome of syncDomains. */
export interface DomainSync {
  readonly taken: string | undefined;
  readonly released: readonly string[];
}

export const DOMAIN_CERTIFICATE_STORE = Symbol('DomainCertificateStore');
/** Readings of the certificates nodes serve for domains. Every method runs inside `runTenant`. */
export interface DomainCertificateStore {
  /** The organization's domains among these host names, with the node's readings for them. */
  onNode(
    organizationId: string,
    nodeId: string,
    hostnames: readonly string[],
  ): Promise<{ domains: CertificateDomain[]; stored: StoredCertificate[] }>;
  apply(
    organizationId: string,
    nodeId: string,
    changes: readonly CertificateChange[],
    now: Date,
  ): Promise<void>;
  /**
   * For each domain of the application, by host name, the reading observed after freshSince
   * that expires first, among every node's.
   */
  forApplication(
    organizationId: string,
    applicationId: string,
    freshSince: Date,
  ): Promise<Map<string, DomainCertificate>>;
}
