import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { Router } from '@angular/router';
import { CPU_OVERCOMMIT } from '@shipkeep/domain';

import { AccessApi } from '../access/access-api';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { type Text } from '../delivery/deployment-view';
import { type ApartApplication, IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { runsApplications } from '../fleet/fleet-api';
import { ShellContext } from '../shell/shell-context';
import { I18n, T } from '../ui/i18n';
import { SELECT_PARTS } from '../ui/select';

import { ago } from './backup-view';
import { type Backup, type Database, DatabaseApi } from './database-api';
import { type CreationRefusal, creationRefusal } from './database-form';
import { DatabaseRefusal } from './database-refusal';
import { coresText, databaseLink, databaseState, refusalOf } from './database-view';
import { apartText, isUnrestored } from './restore-view';

/**
 * Restores a backup in place of its database (ADR 0038, section 7). What it costs is said first; then
 * it is asked on the typed name of the database, which the control plane checks before it issues the
 * confirmation. Nothing is overwritten: what the database has now stays on a volume of its own.
 */
@Component({
  selector: 'sk-restore-in-place',
  imports: [DatabaseRefusal, Icon, T, ...SELECT_PARTS],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (blocked(); as why) {
      <p class="text-[12.5px] leading-[1.55] text-pretty text-fg3">{{ why | t }}</p>
    } @else if (administers() === false) {
      <p class="text-[12.5px] leading-[1.55] text-pretty text-fg3">
        {{
          'Restoring in place replaces the data of this database. An administrator of this environment can do it.'
            | t
        }}
      </p>
    } @else if (administers()) {
      <form (submit)="restore($event)" class="flex flex-col gap-3">
        <div
          id="restore-cost"
          class="flex flex-col gap-2 text-[12.5px] leading-[1.55] text-pretty text-fg3"
        >
          <p class="text-[#e0b8b8]">
            {{
              'This backup takes the place of what the database holds now. What was written since is no longer served: it is kept on a detached volume, named with the date, until someone deletes it.'
                | t
            }}
          </p>
          @for (fact of facts(); track fact.t) {
            <p>{{ fact.t | t: fact.values }}</p>
          }
        </div>
        @if (source() === 'away') {
          <div class="note note-warn" role="status">
            <sk-icon name="alert-triangle" class="text-amber" />
            <span>{{
              '{server} does not answer, so it can take nothing: choose another server. Until it is back, apps there may still write to its old data.'
                | t: { server: database().server.name }
            }}</span>
          </div>
        } @else if (source() === 'removed') {
          <div class="note" role="status">
            <sk-icon name="info-circle" class="text-mute" />
            <span>{{
              '{server} was removed from Shipkeep: the backup is restored on another server.'
                | t: { server: database().server.name }
            }}</span>
          </div>
        }
        <div class="flex flex-wrap items-center gap-2.5 text-[12.5px] text-fg3" role="status">
          @if (database().backup.underway) {
            <span>{{
              'A backup is under way. The restore can be asked once it has ended.' | t
            }}</span>
          } @else {
            @if (last(); as l) {
              <span class="min-w-[180px] flex-1">{{
                'Its last good backup: {age}.' | t: { age: (l.t | t: l.values) }
              }}</span>
            }
            @if (canBackUp()) {
              <button type="button" class="btn btn-xs" [disabled]="busy()" (click)="backUp()">
                {{ 'Back it up first' | t }}
              </button>
            }
          }
        </div>
        @if (servers().length) {
          <div class="flex flex-col gap-1.5">
            <label for="restore-server" class="text-[12px] text-fg3">{{ 'Server' | t }}</label>
            <sk-select id="restore-server" [value]="serverId()" (valueChange)="choose($event)">
              <sk-option value="" [disabled]="source() === 'away'" [label]="first()" />
              @for (server of servers(); track server.id) {
                <sk-option [value]="server.id" [label]="server.name" />
              }
            </sk-select>
          </div>
        }
        <div class="flex flex-col gap-1.5">
          <label for="restore-name" class="text-[12px] text-fg3"
            >{{ 'Type this name to confirm:' | t }}
            <span class="font-mono text-fg">{{ database().name }}</span></label
          >
          <input
            id="restore-name"
            class="input font-mono"
            [value]="typed()"
            (input)="typed.set($any($event.target).value)"
            aria-describedby="restore-cost"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
          />
        </div>
        @if (apart().length) {
          <div class="alert" role="alert">
            <div class="flex min-w-0 flex-1 flex-col gap-1.5">
              <span>{{
                'These apps cannot follow the database there, and would not reach it:' | t
              }}</span>
              <ul class="m-0 flex list-none flex-col gap-1 p-0">
                @for (one of apart(); track one.id) {
                  <li>
                    <span class="font-mono text-[12px] text-fg">{{ one.name }}</span>
                    <span class="ml-1.5">{{ why(one.reason) | t }}</span>
                  </li>
                }
              </ul>
            </div>
          </div>
        } @else if (refusal(); as r) {
          <sk-database-refusal [refusal]="r" [organizationId]="environment().organizationId" />
        } @else if (runner.problem(); as problem) {
          <div class="alert" role="alert">{{ problem | t }}</div>
        }
        <div class="flex flex-wrap gap-2.5">
          <button
            type="submit"
            [class]="
              'btn btn-sm font-medium' +
              (ready() ? ' border-transparent bg-[oklch(0.68_0.17_25)] text-[#0B0B0D]' : '')
            "
            [disabled]="!ready()"
          >
            {{
              (runner.busy()
                ? 'Asking…'
                : apart().length
                  ? 'Restore without them'
                  : 'Restore in place'
              ) | t
            }}
          </button>
          <button
            type="button"
            class="btn btn-sm"
            [disabled]="runner.busy()"
            (click)="closed.emit()"
          >
            {{ 'Cancel' | t }}
          </button>
        </div>
      </form>
    } @else {
      <p role="status" class="text-[12.5px] text-mute2">{{ 'Loading…' | t }}</p>
    }
  `,
})
export class RestoreInPlace {
  private readonly api = inject(DatabaseApi);
  private readonly access = inject(AccessApi);
  private readonly shell = inject(ShellContext);
  private readonly router = inject(Router);
  private readonly i18n = inject(I18n);
  protected readonly runner = inject(MutationRunner);
  readonly environment = input.required<EnvironmentRef>();
  readonly backup = input.required<Backup>();
  /** The one it comes from, and whose place it takes. */
  readonly database = input.required<Database>();
  readonly closed = output();
  /** A backup or the restore was asked: the database says where it stands. */
  readonly changed = output();

  /** Null until it is known. */
  protected readonly administers = signal<boolean | null>(null);
  protected readonly typed = signal('');
  protected readonly serverId = signal('');
  /** The applications that cannot follow to that server, as the control plane named them. */
  protected readonly apart = signal<readonly ApartApplication[]>([]);
  protected readonly refusal = signal<CreationRefusal | null>(null);
  protected readonly why = apartText;

  private readonly state = computed(() => databaseState(this.database()));
  /** What has to end, or be done, before this can be asked. */
  protected readonly blocked = computed(() => {
    if (isUnrestored(this.database())) return refusalOf('database_unrestored');
    return this.state().underway ? refusalOf('database_busy') : null;
  });
  protected readonly last = computed(() => {
    const at = this.database().backup.lastSucceededAt;
    return at === null ? null : ago(at);
  });
  private readonly nodes = computed(
    () =>
      this.shell.nodes()?.filter((node) => node.status !== 'removed' && runsApplications(node)) ??
      null,
  );
  /** How its server is: without the right to see the servers, as if it answered. */
  protected readonly source = computed((): 'answers' | 'away' | 'removed' => {
    const nodes = this.nodes();
    if (!nodes) return 'answers';
    const own = nodes.find(({ id }) => id === this.database().server.id);
    if (!own) return 'removed';
    // One whose last sign is a few seconds late is not lost: a refusal says so if it cannot take it.
    return own.status === 'down' ? 'away' : 'answers';
  });
  /** A server that does not answer copies nothing. */
  protected readonly canBackUp = computed(
    () => this.source() === 'answers' && this.state().actions.includes('backup'),
  );
  /** The other servers. */
  protected readonly servers = computed(() =>
    (this.nodes() ?? []).filter(({ id }) => id !== this.database().server.id),
  );
  protected readonly first = computed(() => {
    const server = this.database().server.name;
    switch (this.source()) {
      case 'away':
        return this.i18n.t('Choose a server');
      case 'removed':
        return this.i18n.t('Chosen automatically');
      case 'answers':
        return this.i18n.t('{server}, where it is now', { server });
    }
  });
  protected readonly facts = computed((): readonly Text[] => {
    const database = this.database();
    const chosen = this.servers().find(({ id }) => id === this.serverId());
    const stays = !chosen && this.source() === 'answers';
    const values = {
      server: chosen?.name ?? database.server.name,
      // What the server keeps for it, which is a quarter of its limit (ADR 0041).
      cores: coresText(this.i18n, database.cpuMillis / CPU_OVERCOMMIT),
      memory: { bytes: database.memoryBytes },
      disk: { bytes: database.diskBytes },
    };
    return [
      {
        t:
          this.source() !== 'answers'
            ? 'The backup is restored on another server, then the database starts there.'
            : database.state === 'running'
              ? 'It goes on while the backup is restored beside it, then stops for the time of a restart.'
              : 'The backup is restored beside it, then the database starts on that data.',
      },
      ...(stays
        ? [
            {
              t: '{server} needs room for both: {cores}, {memory} of memory and {disk} of disk more.',
              values,
            },
          ]
        : chosen
          ? [
              {
                t: '{server} needs room for it: {cores}, {memory} of memory and {disk} of disk.',
                values,
              },
              {
                t: 'Apps that no longer reach it are deployed again, beside it. Those that cannot follow are named before anything starts.',
              },
            ]
          : []),
    ];
  });
  protected readonly busy = computed(() => this.runner.busy() || !!this.runner.cooldown());
  /** Exact: no trimming or case folding, so a lookalike never confirms. */
  protected readonly ready = computed(
    () =>
      !this.busy() &&
      !this.database().backup.underway &&
      this.typed() === this.database().name &&
      (this.source() !== 'away' || this.serverId() !== ''),
  );

  constructor() {
    effect(() => {
      const environment = this.environment();
      untracked(() => {
        this.administers.set(null);
        void this.access.administers(environment).then((administers) => {
          if (environment === this.environment()) this.administers.set(administers);
        });
      });
    });
  }

  /** Who can follow depends on the server. */
  protected choose(serverId: unknown): void {
    this.serverId.set(String(serverId));
    this.forget();
  }

  protected async backUp(): Promise<void> {
    const { id } = this.database();
    this.forget();
    const outcome = await this.runner.run({ backUp: id }, () =>
      this.api.backUp(this.environment(), id),
    );
    if (!outcome.ok) this.explain();
    this.changed.emit();
  }

  protected async restore(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.ready()) return;
    const [environment, database, backup] = [this.environment(), this.database(), this.backup()];
    const [serverId, leavingBehind] = [this.serverId(), this.apart().map(({ id }) => id)];
    const choice = {
      ...(serverId ? { serverId } : {}),
      ...(leavingBehind.length ? { leavingBehind } : {}),
    };
    this.forget();
    const outcome = await this.runner.run({ restore: backup.id, choice }, async () => {
      try {
        return await this.api.restoreInPlace(
          environment,
          database.id,
          backup.id,
          this.typed(),
          choice,
        );
      } catch (error: unknown) {
        this.refused(error);
        throw error;
      }
    });
    this.changed.emit();
    if (outcome.ok) {
      this.closed.emit();
      await this.router.navigate(databaseLink(environment, database.id));
    } else this.explain();
  }

  private forget(): void {
    this.apart.set([]);
    this.refusal.set(null);
    this.runner.reset();
  }

  private refused(error: unknown): void {
    const problem = error instanceof IdentityRequestError ? error.problem : undefined;
    if (problem?.code === 'applications_left_behind') {
      this.apart.set(problem.apart ?? []);
      if (problem.apart?.length === 0) this.say('Every app can follow now. Ask for it again.');
      return;
    }
    const placement = creationRefusal(error);
    if (placement)
      this.refusal.set({
        ...placement,
        text:
          this.source() === 'answers' && problem?.code === 'database_not_placed'
            ? 'What the database has now stays until the restored one serves, so both need their room:'
            : placement.text,
      });
  }

  /** Nothing was changed, and no confirmation spent: the next try is a new one. */
  private explain(): void {
    const known = refusalOf(this.runner.problemCode());
    if (known && !this.refusal()) this.say(known);
    if (known || this.refusal() || this.apart().length) this.runner.reset();
  }
  private say(text: string): void {
    this.refusal.set({ text, servers: [], aboutServers: false });
  }
}
