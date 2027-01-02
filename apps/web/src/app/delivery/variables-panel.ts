import { CdkMenu, CdkMenuItem, CdkMenuTrigger } from '@angular/cdk/menu';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  Injector,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { type ShipkeepConfig } from '@shipkeep/config-schema';

import { ago } from '../data/backup-view';
import { engineLogo } from '../data/database-view';
import { MutationRunner } from '../identity/mutation-runner';
import { inputText } from '../launch/field-text';
import { type BrandName } from '../shell/brands';
import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { ShellContext } from '../shell/shell-context';
import { Brand } from '../ui/brand';
import { I18n, T } from '../ui/i18n';
import { instanceIds } from '../ui/instance-ids';
import { Reveal } from '../ui/reveal';
import { SecretText } from '../ui/secret-text';
import { SELECT_PARTS } from '../ui/select';

import { ConfigurationEditorStore } from './configuration-editor-store';
import { type Application, type EnvironmentRef, type SecretMetadata } from './delivery-api';
import { RepositoryConfigStore } from './repository-config-store';
import { SecretJourney } from './secret-journey';
import {
  addedRow,
  type DraftRow,
  editedRow,
  isChange,
  type RowProblem,
  type Variable,
  type VariableKind,
} from './variables-draft';
import { VariablesPaste } from './variables-paste';
import { VariablesSteps, type Writing } from './variables-steps';
import { VariablesStore } from './variables-store';

/** One line of the list: a variable the application has, one being added, or a change to one. */
interface Item {
  readonly id: string;
  readonly name: string;
  readonly variable: Variable | null;
  readonly row: DraftRow | undefined;
  readonly problem: RowProblem | undefined;
  readonly secret: SecretMetadata | undefined;
  /** The file names a secret that the environment does not have. */
  readonly missing: boolean;
  readonly logo: BrandName | null;
}

/**
 * What an application receives when it starts, in one list: its secrets, its plain values and what
 * its databases give, each with where it is kept. They change together, and come into service with
 * the next deployment, which is asked for here too.
 */
@Component({
  selector: 'sk-variables-panel',
  imports: [
    Brand,
    CdkMenu,
    CdkMenuItem,
    CdkMenuTrigger,
    Icon,
    Reveal,
    RouterLink,
    SecretJourney,
    SecretText,
    T,
    VariablesPaste,
    VariablesSteps,
    ...SELECT_PARTS,
  ],
  providers: [MutationRunner, ConfigurationEditorStore, RepositoryConfigStore, VariablesStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './variables-panel.html',
  host: { class: '@container flex min-w-0 flex-col gap-3.5' },
})
export class VariablesPanel {
  protected readonly store = inject(VariablesStore);
  protected readonly i18n = inject(I18n);
  private readonly shell = inject(ShellContext);
  private readonly injector = inject(Injector);
  readonly environment = input.required<EnvironmentRef>();
  readonly application = input.required<Application>();
  /** A push deploys nothing by itself: the environment is protected, or in maintenance. */
  readonly held = input(false);
  /** The servers that run the application now. */
  readonly servers = input<readonly string[]>([]);
  /** When the release in service was deployed; null while none is. */
  readonly deployedAt = input<string | null>(null);
  /** When the deployment under way started; null when there is none. */
  readonly deployingAt = input<string | null>(null);
  /** The application as a save here, or the push it made, left it. */
  readonly saved = output<Application>();
  /** A deployment was asked for here. */
  readonly deployed = output();

  protected readonly uid = instanceIds('sk-variables');
  protected readonly inputText = inputText;
  protected readonly places: Readonly<Record<VariableKind, { icon: IconName; label: string }>> = {
    secret: { icon: 'lock', label: 'Encrypted in Shipkeep' },
    plain: { icon: 'file-code', label: 'shipkeep.yml' },
    database: { icon: 'database', label: 'Given by the database' },
  };
  protected readonly verbs: Readonly<Record<VariableKind, { label: string; name: string }>> = {
    secret: { label: 'Replace', name: 'Replace {name}' },
    plain: { label: 'Change', name: 'Change {name}' },
    database: { label: 'Change', name: 'Change {name}' },
  };
  protected readonly pasting = signal(false);
  protected readonly branch = computed(() => this.application().repository?.branch ?? '');
  protected readonly writing = computed((): Writing => {
    if (!this.application().repository) return 'here';
    const { projectId } = this.environment();
    return this.shell.projects().find(({ id }) => id === projectId)?.gitWriteMode ?? 'pull_request';
  });
  /** Why the file cannot change from here; the values of its secrets still can. */
  protected readonly locked = computed((): string | null => {
    if (this.application().repository?.pendingFile)
      return 'Its shipkeep.yml is not on {branch} yet. Until it is, only the values of its secrets change here.';
    return (this.application().config as Partial<ShipkeepConfig>).compose
      ? 'Its variables are declared in its Compose file. Only the values of its secrets change here.'
      : null;
  });
  protected readonly items = computed((): readonly Item[] => {
    const rows = this.store.rows();
    const byId = new Map(rows.map((row) => [row.id, row]));
    const secrets = new Map((this.store.secrets() ?? []).map((one) => [one.name, one]));
    const engines = new Map(this.store.databases().map(({ name, engine }) => [name, engine]));
    const known = this.store.secrets() !== null;
    const variables = this.store.variables();
    const names = new Set(variables.map(({ name }) => name));
    const problems = this.store.problems();
    const item = (id: string, name: string, variable: Variable | null): Item => ({
      id,
      name,
      variable,
      row: byId.get(id),
      problem: problems.get(id),
      secret: secrets.get(name),
      missing: known && variable?.kind === 'secret' && !secrets.has(name),
      logo: variable?.kind === 'database' ? engineLogo(engines.get(variable.value) ?? '') : null,
    });
    return [
      ...rows.filter(({ id }) => !names.has(id)).map(({ id, name }) => item(id, name, null)),
      ...variables.map((variable) => item(variable.name, variable.name, variable)),
    ];
  });

  private readonly addButton = viewChild<ElementRef<HTMLElement>>('add');
  private readonly pasteButton = viewChild<ElementRef<HTMLElement>>('paste');
  private readonly result = viewChild<ElementRef<HTMLElement>>('result');
  private readonly list = viewChild<ElementRef<HTMLElement>>('list');

  constructor() {
    effect(() => {
      const [environment, application] = [this.environment(), this.application()];
      untracked(() => {
        this.store.open(environment, application);
      });
    });
    const id = computed(() => this.application().id);
    effect(() => {
      id();
      untracked(() => {
        this.pasting.set(false);
      });
    });
    effect(() => {
      const latest = this.store.latest();
      if (latest) this.saved.emit(latest);
    });
    effect(() => {
      if (this.store.deployed()) this.deployed.emit();
    });
    effect(() => {
      if (this.store.stopped())
        afterNextRender(
          () =>
            this.list()?.nativeElement.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
          { injector: this.injector },
        );
    });
    // The card that had the focus is gone: what it did says so in its place.
    effect(() => this.result()?.nativeElement.focus());
  }

  protected addVariable(): void {
    const row = addedRow(this.store.newId());
    this.store.edit(row);
    this.focus(`${row.id}-name`);
  }

  protected edit(variable: Variable): void {
    this.store.edit(editedRow(variable));
    this.focus(`${variable.name}-value`);
  }

  /** A plain value kept as a secret from now on, its value filled in to be changed. */
  protected hide(variable: Variable): void {
    this.store.edit({ ...editedRow(variable), kind: 'secret' });
    this.focus(`${variable.name}-value`);
  }

  protected remove(variable: Variable): void {
    this.store.edit({ ...editedRow(variable), removed: true });
  }

  protected undo({ id, was }: DraftRow): void {
    this.store.undo(id);
    if (was) this.focus(`${id}-edit`);
    else this.addButton()?.nativeElement.focus();
  }

  protected change(row: DraftRow, change: Partial<DraftRow>): void {
    this.store.edit({ ...row, ...change });
  }

  protected chooseKind(row: DraftRow, chosen: unknown): void {
    const kind = chosen as VariableKind;
    const databases = this.store.databases();
    // A typed value is no database, and a database no value. The only one there is needs no choice.
    const value =
      kind === 'database'
        ? databases.length === 1
          ? (databases[0]?.name ?? '')
          : ''
        : row.kind === 'database'
          ? ''
          : row.value;
    this.change(row, { kind, value });
  }

  protected chooseDatabase(row: DraftRow, name: unknown): void {
    if (typeof name === 'string') this.change(row, { value: name });
  }

  /** A secret stays one: what it holds would be lost, and written where everybody reads it. */
  protected choosable({ was }: DraftRow): boolean {
    return !was || was.kind === 'plain';
  }

  /** What a row does, once it does something. */
  protected mark(row: DraftRow): string | null {
    const { was, removed, kind } = row;
    if (!was) return 'New';
    if (removed) return 'Removed';
    if (!isChange(row)) return null;
    return kind === 'database' && was.kind === 'database' ? 'Another database' : 'New value';
  }

  protected hint(row: DraftRow): string {
    if (row.kind === 'plain')
      return 'Written in shipkeep.yml, where everybody who reads the file sees it.';
    if (row.kind === 'database') return 'Its address and its password follow the database.';
    const stored = this.store.facts().stored.has(row.name);
    if (row.was?.kind === 'plain')
      return this.application().repository
        ? 'Its old value stays in the history of the repository: give it a new one.'
        : 'Nobody can read it again here, only replace it.';
    if (row.was && stored) return 'The old one stays in service until the deployment.';
    if (stored && !row.value)
      return 'The environment has this secret already: left empty, it keeps its value.';
    return 'Nobody can read it again here, only replace it.';
  }

  protected gone({ was }: DraftRow): string {
    return was?.kind === 'secret'
      ? 'Its value stays encrypted in the environment, where it can be erased.'
      : 'The application no longer gets it from its next deployment.';
  }

  /** "Replaced 2 d ago by Ada": who set a secret's value, and when. */
  protected story({ version, updatedAt, updatedBy }: SecretMetadata): string {
    const age = ago(updatedAt);
    const when = this.i18n.t(age.t, age.values);
    const who = updatedBy ? this.shell.names().get(updatedBy) : undefined;
    if (who)
      return this.i18n.t(version > 1 ? 'Replaced {when} by {who}' : 'Set {when} by {who}', {
        when,
        who,
      });
    return this.i18n.t(version > 1 ? 'Replaced {when}' : 'Set {when}', { when });
  }

  /** Its value is newer than the release in service, which still has the one before. */
  protected waits({ updatedAt }: SecretMetadata): string | null {
    const deployed = this.deployedAt();
    if (deployed === null || Date.parse(updatedAt) <= Date.parse(deployed)) return null;
    const under = this.deployingAt();
    return under !== null && Date.parse(updatedAt) <= Date.parse(under)
      ? 'In service once the deployment under way succeeds'
      : 'In service from the next deployment';
  }

  protected pasted(): void {
    this.pasting.set(false);
    afterNextRender(() => this.pasteButton()?.nativeElement.focus(), { injector: this.injector });
  }

  private focus(id: string): void {
    afterNextRender(() => document.getElementById(`${this.uid}-${id}`)?.focus(), {
      injector: this.injector,
    });
  }
}
