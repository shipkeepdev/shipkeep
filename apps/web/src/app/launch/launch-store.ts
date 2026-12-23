import { computed, inject, Injectable, signal, untracked } from '@angular/core';
import { validateShipkeepConfig } from '@shipkeep/config-schema';

import { DatabaseApi } from '../data/database-api';
import { configYaml } from '../delivery/config-diff';
import { DeliveryApi } from '../delivery/delivery-api';
import { MutationRunner } from '../identity/mutation-runner';
import {
  type GithubApp,
  GithubApi,
  type GithubRepositories,
  type GithubRepository,
} from '../integrations/github-api';
import { ShellContext } from '../shell/shell-context';
import { type Environment } from '../workspace/workspace-api';

import {
  LaunchApi,
  type LaunchedApplication,
  type RepositoryCandidate,
  type RepositoryProposals,
} from './launch-api';
import {
  configOf,
  configuredDraft,
  keepAnswers,
  type LaunchDraft,
  type LaunchPlace,
  launchRequest,
  newDraft,
  NOTHING_THERE,
  openQuestions,
  type PlaceFacts,
} from './launch-draft';
import { launchRefusal, readingRefusal, type Refusal } from './launch-refusals';

/** What is read: a repository, at a branch, in one of its directories. */
export interface Reading {
  readonly repository: string;
  readonly branch?: string;
  readonly directory?: string;
  readonly dockerfile?: string;
}

/** A repository's name in the page's address: its installation and its id. */
export const repositoryKey = (repository: GithubRepository): string =>
  `${String(repository.installationId)}:${String(repository.id)}`;

/**
 * One-click deployment (ADR 0039): the repositories the GitHub App reaches, what one of them holds,
 * the answers to what was not recognised, and the one request that deploys it. Component-scoped.
 */
@Injectable()
export class LaunchStore {
  private readonly api = inject(LaunchApi);
  private readonly github = inject(GithubApi);
  private readonly delivery = inject(DeliveryApi);
  private readonly databaseApi = inject(DatabaseApi);
  private readonly shell = inject(ShellContext);
  readonly runner = inject(MutationRunner);

  private readonly organizationId = signal('');
  readonly sources = signal<'loading' | 'unread' | 'no-app' | 'ready'>('loading');
  readonly app = signal<GithubApp | null>(null);
  readonly listing = signal<GithubRepositories | null>(null);

  readonly asked = signal<Reading | null>(null);
  readonly reading = signal<'idle' | 'reading' | 'read' | 'failed'>('idle');
  readonly problem = signal<string | null>(null);
  readonly found = signal<RepositoryProposals | null>(null);
  readonly repository = computed(() => {
    const key = this.asked()?.repository;
    return this.listing()?.repositories.find((one) => repositoryKey(one) === key) ?? null;
  });
  /** The application read: the one asked for, or the only one of the repository. */
  readonly candidate = computed((): RepositoryCandidate | null => {
    const candidates = this.found()?.candidates ?? [];
    const directory = this.asked()?.directory;
    if (directory === undefined) return candidates.length === 1 ? (candidates.at(0) ?? null) : null;
    return candidates.find((one) => one.directory === directory) ?? null;
  });
  readonly proposal = computed(() => this.found()?.proposal ?? null);
  /** Its directory has a shipkeep.yml, which is used as it is. */
  readonly configured = computed(() => !this.proposal() && !!this.candidate()?.configured);
  /** There is something to deploy, or to answer first. */
  readonly deployable = computed(() => {
    const proposal = this.proposal();
    return this.configured() || (!!proposal && (!!proposal.build || !!proposal.dockerfiles.length));
  });

  readonly draft = signal<LaunchDraft>(configuredDraft());
  readonly place = signal<LaunchPlace>({
    projectId: null,
    projectName: '',
    environmentId: null,
    environmentName: 'production',
    deployEachPush: true,
    writeMode: 'pull_request',
  });
  /** Whether someone named the new project: until then it takes the repository's name. */
  private projectNamed = false;
  readonly environments = signal<readonly Environment[] | null>([]);
  readonly facts = signal<PlaceFacts>(NOTHING_THERE);
  readonly refusal = signal<Refusal | null>(null);
  /** Moves with each answer: a retry of the same ones is the same request, others are not. */
  private edits = 0;

  readonly questions = computed(() =>
    this.deployable()
      ? openQuestions(this.proposal(), this.draft(), this.place(), this.facts())
      : [],
  );
  private readonly config = computed(() => {
    const proposal = this.proposal();
    return proposal ? configOf(proposal, this.draft()) : null;
  });
  /** The shipkeep.yml the answers make, as it will be written but for its comments. */
  readonly file = computed(() => {
    const config = this.config();
    return config ? configYaml(config) : null;
  });
  /** What the schema refuses of the answers, once there is no question left. */
  readonly issues = computed(() => {
    const config = this.config();
    if (!config || this.questions().length) return [];
    const checked = validateShipkeepConfig(config);
    return checked.ok ? [] : checked.issues.slice(0, 20);
  });
  readonly ready = computed(
    () => this.deployable() && !this.questions().length && !this.issues().length,
  );
  /** How Shipkeep writes to the repositories of the project chosen. */
  readonly writeMode = computed(() => {
    const { projectId, writeMode } = this.place();
    return (
      this.shell.projects().find((project) => project.id === projectId)?.gitWriteMode ?? writeMode
    );
  });
  /** Whether a push deploys at once in the environment chosen. */
  readonly pushDeploys = computed(() => {
    const { environmentId, deployEachPush } = this.place();
    const environment = this.environments()?.find(({ id }) => id === environmentId);
    return environment ? !environment.protected : deployEachPush;
  });

  /** What was read since the page opened: going back to it asks GitHub for nothing. */
  private readonly kept = new Map<string, RepositoryProposals>();
  private sourcesRead = 0;
  private repositoryRead = 0;
  private placeRead = 0;

  async open(organizationId: string): Promise<void> {
    this.organizationId.set(organizationId);
    const revision = ++this.sourcesRead;
    this.kept.clear();
    this.sources.set('loading');
    try {
      const app = await this.github.app(organizationId);
      const listing = app ? await this.github.repositories(organizationId) : null;
      if (revision !== this.sourcesRead) return;
      this.app.set(app);
      this.listing.set(listing);
      this.sources.set(listing ? 'ready' : 'no-app');
    } catch {
      if (revision === this.sourcesRead) this.sources.set('unread');
    }
  }

  /** Back to the list of repositories. */
  close(): void {
    this.repositoryRead++;
    this.asked.set(null);
    this.found.set(null);
    this.problem.set(null);
    this.refusal.set(null);
    this.reading.set('idle');
    this.draft.set(configuredDraft());
  }

  /** Reads a repository. The answers given so far stay when it is the same application. */
  async read(request: Reading): Promise<void> {
    const before = untracked(this.asked);
    const revision = ++this.repositoryRead;
    this.asked.set(request);
    const repository = untracked(this.repository);
    if (!repository) return;
    const same =
      before?.repository === request.repository && before.directory === request.directory;
    if (!same) {
      this.found.set(null);
      this.draft.set(configuredDraft());
    }
    this.problem.set(null);
    this.refusal.set(null);
    this.reading.set('reading');
    const { projectId, environmentId } = untracked(this.place);
    const { branch, directory, dockerfile } = request;
    const key = JSON.stringify([request.repository, branch, directory, dockerfile]);
    try {
      const found =
        this.kept.get(key) ??
        (await this.api.propose(this.organizationId(), {
          installationId: repository.installationId,
          repositoryId: repository.id,
          ...(branch ? { branch } : {}),
          ...(directory === undefined ? {} : { directory }),
          ...(dockerfile ? { dockerfile } : {}),
          // Who may deploy there and not create a project reads with that right.
          ...(projectId && environmentId ? { projectId, environmentId } : {}),
        }));
      if (revision !== this.repositoryRead) return;
      this.kept.set(key, found);
      const next = found.proposal ? newDraft(found.proposal) : configuredDraft();
      this.draft.update((draft) => (same && found.proposal ? keepAnswers(draft, next) : next));
      this.found.set(found);
      this.reading.set('read');
      if (!this.projectNamed)
        this.place.update((place) => ({
          ...place,
          projectName: repository.fullName.split('/').at(-1) ?? repository.fullName,
        }));
    } catch (error: unknown) {
      if (revision !== this.repositoryRead) return;
      this.problem.set(readingRefusal(error));
      this.reading.set('failed');
    }
  }

  /** As GitHub has it now, whatever was read before. */
  readAgain(): void {
    this.kept.clear();
    const asked = this.asked();
    if (asked) void this.read({ ...asked, dockerfile: undefined });
  }

  chooseDockerfile(dockerfile: string): void {
    const asked = this.asked();
    if (asked) void this.read({ ...asked, dockerfile });
  }

  answer(change: Partial<LaunchDraft>): void {
    if (this.runner.busy()) return;
    this.draft.update((draft) => ({ ...draft, ...change }));
    this.changed();
  }

  nameProject(projectName: string): void {
    this.projectNamed = true;
    this.placed({ projectName });
  }

  placed(change: Partial<LaunchPlace>): void {
    if (this.runner.busy()) return;
    this.place.update((place) => ({ ...place, ...change }));
    this.changed();
  }

  /** Another project: its environments are read, and the one asked for, or its first, is chosen. */
  async chooseProject(projectId: string | null, environmentId?: string): Promise<void> {
    if (this.runner.busy()) return;
    const revision = ++this.placeRead;
    this.facts.set(NOTHING_THERE);
    this.placed({ projectId, environmentId: null });
    this.environments.set(projectId ? null : []);
    if (!projectId) return;
    const environments = await this.delivery
      .environments(this.organizationId(), projectId)
      .catch(() => []);
    if (revision !== this.placeRead) return;
    this.environments.set(environments);
    const chosen = environments.find(({ id }) => id === environmentId) ?? environments.at(0);
    await this.chooseEnvironment(chosen?.id ?? null);
  }

  async chooseEnvironment(environmentId: string | null): Promise<void> {
    if (this.runner.busy()) return;
    this.placed({ environmentId });
    await this.readFacts();
  }

  /** What the environment has: a secret of the same name is used, and a database can be named. */
  private async readFacts(): Promise<void> {
    const revision = ++this.placeRead;
    const { projectId, environmentId } = untracked(this.place);
    this.facts.set(NOTHING_THERE);
    if (!projectId || !environmentId) return;
    const environment = { organizationId: this.organizationId(), projectId, environmentId };
    const [secrets, databases] = await Promise.all([
      this.delivery.secrets(environment).catch(() => []),
      this.databaseApi.databases(environment).catch(() => []),
    ]);
    if (revision !== this.placeRead) return;
    this.facts.set({
      secrets: new Set(secrets.map(({ name }) => name)),
      databases: databases.filter(({ state }) => state === 'running').map(({ name }) => name),
    });
  }

  /** Creates what is missing, writes the file and deploys it. Null when it was refused. */
  async launch(): Promise<LaunchedApplication | null> {
    const repository = this.repository();
    const found = this.found();
    const candidate = this.candidate();
    if (!repository || !found || !this.ready()) return null;
    const organizationId = this.organizationId();
    const body = launchRequest(
      {
        installationId: repository.installationId,
        repositoryId: repository.id,
        branch: found.branch,
        directory: this.asked()?.directory ?? candidate?.directory ?? '',
      },
      this.proposal(),
      this.draft(),
      this.place(),
      this.facts(),
    );
    this.refusal.set(null);
    // The values of its secrets are not in what a retry is recognised by: the count of edits is.
    const outcome = await this.runner.run(
      { launch: repositoryKey(repository), edits: this.edits },
      async (key) => {
        try {
          return await this.api.launch(organizationId, body, key);
        } catch (error: unknown) {
          this.refusal.set(launchRefusal(error));
          throw error;
        }
      },
    );
    if (outcome.ok) return outcome.value;
    const refusal = this.refusal();
    if (!refusal) return null;
    // Refused before anything was recorded: the answers stay, for another try at once.
    this.runner.reset();
    const { code, variables = [] } = refusal.problem ?? {};
    if (code === 'secrets_missing' && this.configured())
      this.draft.update((draft) => keepAnswers(draft, configuredDraft(variables)));
    if (code === 'secrets_missing' || code === 'secret_already_set') await this.readFacts();
    return null;
  }

  private changed(): void {
    this.edits++;
    this.refusal.set(null);
    if (this.runner.restartRequired()) this.runner.reset();
  }
}
