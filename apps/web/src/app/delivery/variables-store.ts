import { computed, DestroyRef, inject, Injectable, signal, untracked } from '@angular/core';
import { parseShipkeepConfig, type ShipkeepConfig } from '@shipkeep/config-schema';

import { type Database, DatabaseApi } from '../data/database-api';
import { MutationRunner } from '../identity/mutation-runner';
import { secretValue } from '../ui/secret-text';

import { configYaml } from './config-diff';
import { ConfigurationEditorStore } from './configuration-editor-store';
import {
  type Application,
  DeliveryApi,
  type EnvironmentRef,
  type ListedApplication,
  type SecretMetadata,
} from './delivery-api';
import { type ShownLine } from './diff-view';
import { RepositoryConfigStore } from './repository-config-store';
import {
  applyRows,
  changesFile,
  type DraftRow,
  type EnvironmentFacts,
  holds,
  isChange,
  otherUsers,
  planOf,
  problemsOf,
  rebase,
  storesValue,
  variablesOf,
} from './variables-draft';

/** What is being done of a change, in the order it is done. */
export type Stage = 'checking' | 'storing' | 'writing' | 'waiting' | 'deploying';

/** A sentence of the page, with the names it quotes. */
export interface Message {
  readonly text: string;
  readonly values?: Readonly<Record<string, string | number>>;
}
/** What became of a change that was saved. */
export interface Saved extends Message {
  /** The commit or the pull request, on GitHub. */
  readonly url: string | null;
  /** A deployment was asked for, here or by the push. */
  readonly deploying: boolean;
  /** Applications whose deployment was refused, and why. */
  readonly refused: readonly { readonly name: string; readonly problem: string }[];
}

export interface SaveOptions {
  /** A push that deploys by itself does so whatever this says. */
  readonly deploy: boolean;
  /** A push deploys nothing by itself: the environment is protected, or in maintenance. */
  readonly held: boolean;
  /** The other applications to deploy too, by id. */
  readonly others: readonly string[];
}

/** How often, and how long, a commit made here is awaited from GitHub before it is deployed. */
const PUSH_POLL_MS = 2000;
const PUSH_WAIT_MS = 60_000;

/**
 * The variables of one application being changed: a draft of every source at once, then the steps
 * that bring it into service. The values of the secrets go first, so that no deployment of the file
 * misses one; the file follows, as its repository takes it; the deployment is last. A step that
 * fails keeps the draft, and the next attempt goes on from there. Component-scoped, and the values
 * typed are nowhere else.
 */
@Injectable()
export class VariablesStore {
  private readonly api = inject(DeliveryApi);
  private readonly databaseApi = inject(DatabaseApi);
  private readonly image = inject(ConfigurationEditorStore);
  private readonly git = inject(RepositoryConfigStore);
  readonly runner = inject(MutationRunner);

  private environment: EnvironmentRef | undefined;
  private readonly shown = signal<Application | null>(null);
  /** Moves with the application shown: what an earlier one asked for is dropped. */
  private revision = 0;
  private destroyed = false;
  private added = 0;
  /** The value this draft stored last under each name: a later attempt makes no other version. */
  private readonly stored = new Map<string, string>();

  readonly secrets = signal<readonly SecretMetadata[] | null>(null);
  /** The secrets could not be listed: none is then said to be missing. */
  readonly unlisted = signal(false);
  readonly databases = signal<readonly Database[]>([]);
  private readonly applications = signal<readonly ListedApplication[]>([]);
  readonly rows = signal<readonly DraftRow[]>([]);
  /** The problems show once someone tried to save. */
  private readonly tried = signal(false);
  readonly stage = signal<Stage | null>(null);
  private readonly said = signal<readonly Message[]>([]);
  /** The variables that someone else changed under the draft, until a save writes over them. */
  private readonly moved = signal<ReadonlySet<string>>(new Set());
  readonly saved = signal<Saved | null>(null);
  /** The lines that the changes give the file, once asked for. */
  readonly lines = signal<readonly ShownLine[] | null>(null);
  /** The application as the last save, or the push it made, left it. */
  readonly latest = signal<Application | null>(null);
  /** Counts the deployments asked for here. */
  readonly deployed = signal(0);

  readonly busy = computed(() => this.stage() !== null);
  readonly variables = computed(() => variablesOf(this.shown()?.config ?? {}));
  readonly facts = computed((): EnvironmentFacts => ({
    stored: new Set((this.secrets() ?? []).map(({ name }) => name)),
    databases: this.databases().map(({ name }) => name),
  }));
  private readonly found = computed(() => problemsOf(this.variables(), this.rows(), this.facts()));
  /** Counts the attempts stopped by a problem in the rows. */
  readonly stopped = signal(0);
  readonly problems = computed(() => (this.tried() ? this.found() : new Map<string, never>()));
  readonly plan = computed(() => planOf(this.rows()));
  /** What stands in the way, as the page says it. */
  readonly failure = computed((): readonly Message[] => {
    const moved = this.changes().filter(({ name }) => this.moved().has(name));
    const names = [...new Set(moved.map(({ name }) => name))].join(', ');
    return [
      ...(names
        ? [
            {
              text: 'Changed in shipkeep.yml since you opened this page: {names}. Look at them again, then save.',
              values: { names },
            },
          ]
        : []),
      ...this.said(),
    ];
  });
  /** The applications that keep the old value of a secret until they are deployed too. */
  readonly others = computed(() =>
    otherUsers(this.applications(), this.shown()?.id ?? '', this.rows(), this.facts().stored),
  );

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.revision++;
    });
  }

  /** The application to show. A newer version of the same one keeps the draft. */
  open(environment: EnvironmentRef, application: Application): void {
    const before = untracked(this.shown);
    const other =
      before?.id !== application.id ||
      this.environment?.environmentId !== environment.environmentId;
    this.environment = environment;
    this.shown.set(application);
    if (!other) {
      // While a save runs, its own reading of the file is the one that counts. And the same
      // configuration says nothing new: the draft may be on a later one, from the repository.
      if (!untracked(this.busy) && before.configSha !== application.configSha)
        this.follow(untracked(this.rows), application.config);
      return;
    }
    this.revision++;
    this.stage.set(null);
    this.secrets.set(null);
    this.databases.set([]);
    this.applications.set([]);
    this.saved.set(null);
    this.latest.set(null);
    this.clear();
    void this.read();
  }

  edit(row: DraftRow): void {
    if (this.busy()) return;
    this.saved.set(null);
    this.rows.update((rows) =>
      rows.some(({ id }) => id === row.id)
        ? rows.map((one) => (one.id === row.id ? row : one))
        : [...rows, row],
    );
    this.touched();
  }

  /** The draft as a pasted `.env` leaves it. */
  take(rows: readonly DraftRow[]): void {
    if (this.busy()) return;
    this.saved.set(null);
    this.rows.set(rows);
    this.touched();
  }

  /** Puts a variable back as it is, or drops one that was being added. */
  undo(id: string): void {
    if (this.busy()) return;
    this.rows.update((rows) => rows.filter((row) => row.id !== id));
    if (!this.rows().length) this.clear();
    else this.touched();
  }

  /** Drops every change: nothing was sent. */
  discard(): void {
    if (!this.busy()) this.clear();
  }

  newId(): string {
    return `new-${String(++this.added)}`;
  }

  /** The lines the changes give the file, without writing anything. */
  async showLines(): Promise<void> {
    await this.work(async (current) => {
      if (!(await this.prepare(this.changes(), current)) || !current()) return;
      this.lines.set(
        this.shown()?.repository ? (this.git.preview()?.diff ?? []) : this.image.diff(),
      );
    });
  }

  /** Saves the changes, and brings them into service when `deploy` says so. */
  async save(options: SaveOptions): Promise<void> {
    await this.work(async (current) => {
      // The page said whose change this writes over, and they saved.
      this.moved.set(new Set());
      const rows = this.changes();
      const writes = await this.prepare(rows, current);
      if (!writes || !current()) return;
      if (!(await this.storeValues(rows, current))) return;
      const written = writes === 'file' ? await this.write(current) : writes;
      if (!written || !current()) return;
      await this.finish(rows, written, options, current);
    });
  }

  private changes(): readonly DraftRow[] {
    return this.rows().filter(isChange);
  }

  /** Runs the steps one after the other, for this application only, and only without a problem. */
  private async work(steps: (current: () => boolean) => Promise<void>): Promise<void> {
    if (this.busy() || this.runner.cooldown()) return;
    this.tried.set(true);
    this.said.set([]);
    if (this.found().size) {
      this.stopped.update((count) => count + 1);
      return;
    }
    const revision = this.revision;
    const current = () => !this.destroyed && revision === this.revision;
    this.stage.set('checking');
    this.runner.reset();
    try {
      await steps(current);
    } finally {
      if (current()) this.stage.set(null);
    }
  }

  /**
   * Puts the draft on another version of the file. The page says which of its variables someone else
   * changed, whatever is done next, until a save writes over them.
   */
  private follow(rows: readonly DraftRow[], config: Partial<ShipkeepConfig>): void {
    const { rows: now, moved } = rebase(rows, config);
    this.rows.set(now);
    this.moved.update((names) => new Set([...names, ...moved]));
  }

  /**
   * Reads the file as it is now, and makes the change on it: what someone else changed meanwhile
   * stays. 'file' when there is something to write, 'there' when the file says it all already,
   * 'values' when it is not concerned, null when a problem was said.
   */
  private async prepare(
    rows: readonly DraftRow[],
    current: () => boolean,
  ): Promise<'file' | 'there' | 'values' | null> {
    if (!rows.some(changesFile)) return 'values';
    const base = await this.base(current);
    if (!base || !current()) return null;
    if (rebase(rows, base).moved.length) {
      this.follow(this.rows(), base);
      return null;
    }
    const editor = this.editor();
    editor.edit(configYaml(applyRows(base, rows)));
    await editor.review();
    if (!current()) return null;
    if (editor.issues().length)
      return this.fail(
        ...editor.issues().map(({ path, message }) => ({ text: `${path} ${message}` })),
      );
    if (this.runner.problem() || editor.conflict()) return this.refused(editor.conflict());
    // Someone wrote the same change already, or an attempt whose answer was lost.
    const writes = this.shown()?.repository ? !!this.git.preview() : this.image.diff().length > 0;
    return writes ? 'file' : 'there';
  }

  private editor(): RepositoryConfigStore | ConfigurationEditorStore {
    return this.shown()?.repository ? this.git : this.image;
  }

  /** The configuration to change: the repository's file for a Git application. */
  private async base(current: () => boolean): Promise<ShipkeepConfig | null> {
    const environment = this.environment;
    const application = this.shown();
    if (!environment || !application) return null;
    if (application.repository) {
      await this.git.open(environment, application);
      if (!current()) return null;
      const file = this.git.file();
      if (!file || this.git.unread())
        return this.fail({ text: 'The file could not be read from the repository.' });
      const parsed = file.valid ? parseShipkeepConfig(file.text) : null;
      return parsed?.ok
        ? parsed.config
        : this.fail({
            text: 'The file in the repository is not a valid configuration. Correct it first, under shipkeep.yml.',
          });
    }
    const fresh = await this.runner.run({ read: application.id }, () =>
      this.api.application(environment, application.id),
    );
    if (!current()) return null;
    if (!fresh.ok) return this.refused(false);
    this.image.open(environment, fresh.value);
    return fresh.value.config as unknown as ShipkeepConfig;
  }

  /** The values of the secrets, one request each: none of them enters a retry's fingerprint. */
  private async storeValues(rows: readonly DraftRow[], current: () => boolean): Promise<boolean> {
    const environment = this.environment;
    const values = rows
      .filter(storesValue)
      .map(({ name, value }) => ({ name, value: secretValue(value) }))
      .filter(({ name, value }) => this.stored.get(name) !== value);
    if (!environment || !values.length) return !!environment;
    this.stage.set('storing');
    for (const { name, value } of values) {
      const outcome = await this.runner.run({ set: name }, () =>
        this.api.setSecret(environment, name, value),
      );
      if (!current()) return false;
      if (!outcome.ok) {
        this.refused(false);
        return false;
      }
      this.stored.set(name, value);
      const kept = outcome.value;
      this.secrets.update((secrets) => [
        ...(secrets ?? []).filter(({ name }) => name !== kept.name),
        kept,
      ]);
    }
    return true;
  }

  private async write(
    current: () => boolean,
  ): Promise<{ via: 'commit' | 'pull_request'; url: string; number?: number } | 'saved' | null> {
    this.stage.set('writing');
    if (this.shown()?.repository) {
      await this.git.write();
      if (!current()) return null;
      return this.git.written() ?? this.refused(this.git.conflict());
    }
    const before = this.image.current();
    await this.image.save();
    if (!current()) return null;
    const after = this.image.current();
    if (!after || after === before) return this.refused(this.image.conflict());
    this.publish(after);
    return 'saved';
  }

  /** The application as Shipkeep has it now, for this page and for the one around it. */
  private publish(application: Application): void {
    this.shown.set(application);
    this.latest.set(application);
  }

  /** The last step, and what the page says of it all. The draft is over: everything is saved. */
  private async finish(
    rows: readonly DraftRow[],
    written:
      | { via: 'commit' | 'pull_request'; url: string; number?: number }
      | 'saved'
      | 'there'
      | 'values',
    { deploy, held, others }: SaveOptions,
    current: () => boolean,
  ): Promise<void> {
    const application = this.shown();
    if (!application) return;
    const commit = typeof written === 'object' ? written : null;
    const there = written === 'there';
    const fresh = this.image.current();
    if (there && !application.repository && fresh) this.publish(fresh);
    // The branch has the change, and its push has not reached Shipkeep.
    const coming =
      commit?.via === 'commit' || (there && !!application.repository && !this.git.file()?.applied);
    const branch = application.repository?.branch ?? '';
    const renewed = this.others().filter(({ id }) => others.includes(id));
    const own = { id: application.id, name: application.name };
    let message: Message;
    let asked: readonly { readonly id: string; readonly name: string }[] = renewed;
    let pushed = false;
    if (commit?.via === 'pull_request') {
      message = {
        text: held
          ? 'Pull request #{number} opened. Merge it into {branch}, then press Deploy.'
          : 'Pull request #{number} opened. Merging it into {branch} deploys the change.',
        values: { number: commit.number ?? 0, branch },
      };
    } else if (coming && !held) {
      pushed = true;
      message = { text: 'Committed to {branch}. Its push deploys the change.', values: { branch } };
    } else if (!deploy) {
      asked = [];
      message = coming
        ? {
            text: 'Committed to {branch}. Press Deploy when you are ready to apply it.',
            values: { branch },
          }
        : { text: 'Saved. Press Deploy when you are ready to apply it.' };
    } else if (
      (commit || (there && application.repository)) &&
      !(await this.pushArrived(rows, current))
    ) {
      if (!current()) return;
      message = {
        text: 'Committed to {branch}, and GitHub has not announced it to Shipkeep yet. Press Deploy once it has.',
        values: { branch },
      };
    } else {
      asked = [own, ...renewed];
      message = { text: 'Saved. The deployment has started.' };
    }
    if (!current()) return;
    const refused = await this.deploy(asked, current);
    if (!current()) return;
    const started = asked.some(({ id }) => !refused.some((one) => one.id === id));
    if (asked.includes(own) && refused.some(({ id }) => id === own.id))
      message = { text: 'Saved, and not deployed.' };
    this.clear();
    this.saved.set({ ...message, url: commit?.url ?? null, deploying: pushed || started, refused });
    if (started) this.deployed.update((count) => count + 1);
  }

  /** Whether the branch's file reached Shipkeep: what is deployed is the one it holds. */
  private async pushArrived(rows: readonly DraftRow[], current: () => boolean): Promise<boolean> {
    const environment = this.environment;
    const id = this.shown()?.id;
    if (!environment || !id) return false;
    const read = () => this.api.application(environment, id).catch(() => null);
    const arrived = async () => {
      const seen = await read();
      if (!seen || !holds(seen.config, rows)) return null;
      // An older file may have these values too, and differ elsewhere.
      const file = await this.api.repositoryConfig(environment, id).catch(() => null);
      return file?.applied ? read() : null;
    };
    this.stage.set('waiting');
    for (let waited = 0; waited <= PUSH_WAIT_MS; waited += PUSH_POLL_MS) {
      const now = await arrived();
      if (!current()) return false;
      if (now) {
        this.publish(now);
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, PUSH_POLL_MS));
      if (!current()) return false;
    }
    return false;
  }

  private async deploy(
    asked: readonly { readonly id: string; readonly name: string }[],
    current: () => boolean,
  ): Promise<readonly { id: string; name: string; problem: string }[]> {
    const environment = this.environment;
    const refused: { id: string; name: string; problem: string }[] = [];
    if (!environment || !asked.length) return refused;
    this.stage.set('deploying');
    for (const { id, name } of asked) {
      // One refused says nothing of the next: another deployment may run for it alone.
      this.runner.reset();
      const outcome = await this.runner.run({ deploy: id }, () => this.api.deploy(environment, id));
      if (!current()) return refused;
      if (!outcome.ok) refused.push({ id, name, problem: this.runner.problem() ?? '' });
    }
    this.runner.reset();
    return refused;
  }

  /** Each list on its own: the page works without one that cannot be read. */
  private async read(): Promise<void> {
    const environment = this.environment;
    if (!environment) return;
    const revision = this.revision;
    const current = () => !this.destroyed && revision === this.revision;
    this.unlisted.set(false);
    await Promise.all([
      this.api.secrets(environment).then(
        (secrets) => {
          if (current()) this.secrets.set(secrets);
        },
        () => {
          if (current()) this.unlisted.set(true);
        },
      ),
      this.databaseApi.databases(environment).then(
        (databases) => {
          if (current()) this.databases.set(databases);
        },
        () => undefined,
      ),
      this.api.applications(environment).then(
        (applications) => {
          if (current()) this.applications.set(applications);
        },
        () => undefined,
      ),
    ]);
  }

  /** What was said of the draft is about another one now. */
  private touched(): void {
    this.said.set([]);
    this.lines.set(null);
  }

  private clear(): void {
    this.rows.set([]);
    this.stored.clear();
    this.moved.set(new Set());
    this.tried.set(false);
    this.touched();
  }

  private fail(...messages: readonly Message[]): null {
    this.said.set(messages);
    return null;
  }

  private refused(conflict: boolean): null {
    return this.fail({
      text: conflict
        ? 'The configuration changed at the same moment. Save again: your changes are made on the latest version.'
        : (this.runner.problem() ?? 'This request could not be completed. Try again shortly.'),
    });
  }
}
