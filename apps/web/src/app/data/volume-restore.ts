import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DOCUMENT,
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
import { Router, RouterLink } from '@angular/router';

import { AccessApi } from '../access/access-api';
import { shortDate } from '../dashboard/format';
import { type EnvironmentRef, type EnvironmentVolume } from '../delivery/delivery-api';
import { type Text } from '../delivery/deployment-view';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { runsApplications } from '../fleet/fleet-api';
import { ShellContext } from '../shell/shell-context';
import { I18n, T } from '../ui/i18n';

import { ago, backupState } from './backup-view';
import { isRestorable } from './restore-view';
import { type VolumeBackup, VolumeApi } from './volume-api';
import { restoreRequest, volumeRefusalOf } from './volume-backup-view';

/** How often the backups are read again while one is under way. */
const UNDERWAY_MS = 3_000;

/** The application whose volumes are restored, as its page knows it. */
export interface RestoredApplication {
  readonly id: string;
  readonly name: string;
  readonly running: boolean;
  readonly domains: readonly string[];
}

/**
 * Restores volumes of an application in place, or moves it to another server with them (ADR 0038,
 * section 7): a backup for each, the server, and the typed name of the application. Nothing is
 * overwritten: what its volumes hold now stays, detached. A deployment does it.
 */
@Component({
  selector: 'sk-volume-restore',
  imports: [Icon, RouterLink, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.escape)': 'close()' },
  template: `
    <section class="card flex min-w-0 flex-col gap-3 p-5" aria-labelledby="volume-restore-title">
      <h3
        #heading
        id="volume-restore-title"
        tabindex="-1"
        class="text-[14px] font-medium outline-none"
      >
        {{ (moves() ? 'Move to another server' : 'Restoring') | t }}
      </h3>
      @if (source() === 'away') {
        <div class="note note-warn flex-wrap items-center" role="status">
          <sk-icon name="alert-triangle" class="text-amber" />
          <span class="min-w-[200px] flex-1">{{
            '{server} does not answer, and still holds this app: a restore would wait for it. Bring it back, or remove it on the Servers page, then restore on another server.'
              | t: { server: server().name }
          }}</span>
          <a class="btn btn-xs" [routerLink]="['/orgs', environment().organizationId, 'servers']">{{
            'Servers' | t
          }}</a>
        </div>
        <button type="button" class="btn btn-sm self-start" (click)="close()">
          {{ 'Cancel' | t }}
        </button>
      } @else if (administers() === false) {
        <p class="text-[12.5px] leading-[1.55] text-pretty text-fg3">
          {{
            'Restoring replaces the data of this app. An administrator of this environment can do it.'
              | t
          }}
        </p>
        <button type="button" class="btn btn-sm self-start" (click)="close()">
          {{ 'Cancel' | t }}
        </button>
      } @else if (administers() && choices()) {
        <form (submit)="restore($event)" class="flex flex-col gap-3">
          <div
            id="volume-restore-cost"
            class="flex flex-col gap-2 text-[12.5px] leading-[1.55] text-pretty text-fg3"
          >
            <p class="text-[#e0b8b8]">
              {{
                'Each backup takes the place of what its volume holds now. What the app wrote since is no longer used: it is kept on a detached volume, named with the date, until someone deletes it.'
                  | t
              }}
            </p>
            @for (fact of facts(); track fact.t) {
              <p>{{ fact.t | t: fact.values }}</p>
            }
          </div>
          @if (source() === 'removed') {
            <div class="note" role="status">
              <sk-icon name="info-circle" class="text-mute" />
              <span>{{
                '{server} was removed from Shipkeep: the app comes back on another server, from a backup of each volume.'
                  | t: { server: server().name }
              }}</span>
            </div>
          }
          @for (c of choices(); track c.name) {
            <div class="flex flex-col gap-1.5">
              <label [for]="'restore-of-' + c.name" class="text-[12px] text-fg3"
                >{{ 'Volume' | t }} <span class="font-mono text-fg">{{ c.name }}</span></label
              >
              <select
                [id]="'restore-of-' + c.name"
                class="input"
                (change)="choose(c.name, $any($event.target).value)"
              >
                <option value="" [selected]="!chosen().get(c.name)" [disabled]="moves()">
                  {{
                    (moves()
                      ? c.own.length || c.left.length
                        ? 'Choose a backup'
                        : 'No backup yet'
                      : c.own.length || c.left.length
                        ? 'Leave it as it is'
                        : 'Left as it is: no backup yet'
                    ) | t
                  }}
                </option>
                @for (b of c.own; track b.id) {
                  <option [value]="b.id" [selected]="chosen().get(c.name) === b.id">
                    {{ b.text }}
                  </option>
                }
                @if (c.left.length) {
                  <optgroup [label]="'From deleted volumes' | t">
                    @for (b of c.left; track b.id) {
                      <option [value]="b.id" [selected]="chosen().get(c.name) === b.id">
                        {{ b.text }}
                      </option>
                    }
                  </optgroup>
                }
              </select>
            </div>
          }
          @if (others().length) {
            <div class="flex flex-col gap-1.5">
              <label for="volume-restore-server" class="text-[12px] text-fg3">{{
                'Server' | t
              }}</label>
              <select
                id="volume-restore-server"
                class="input"
                (change)="serverId.set($any($event.target).value)"
              >
                <option value="" [selected]="!serverId()" [disabled]="leaves()">
                  {{
                    (leaves() ? 'Choose a server' : '{server}, where it is now')
                      | t: { server: server().name }
                  }}
                </option>
                @for (one of others(); track one.id) {
                  <option [value]="one.id" [selected]="serverId() === one.id">
                    {{ one.name }}
                  </option>
                }
              </select>
            </div>
          }
          @if (missing(); as m) {
            <div class="note note-warn flex-wrap items-center" role="status">
              <sk-icon name="alert-triangle" class="text-amber" />
              <span class="min-w-[200px] flex-1">{{ m.t | t: m.values }}</span>
              @if (m.backUp.length) {
                <button
                  type="button"
                  class="btn btn-xs"
                  [disabled]="busy()"
                  (click)="backUp(m.backUp)"
                >
                  {{ 'Back up now' | t }}
                </button>
              }
            </div>
          }
          @if (last(); as l) {
            <div
              class="flex flex-wrap items-center gap-2.5 text-[12.5px] text-pretty text-fg3"
              role="status"
            >
              @if (l.waits; as why) {
                <span>{{ why.t | t: why.values }}</span>
              } @else {
                <ul class="m-0 flex min-w-[180px] flex-1 list-none flex-col gap-1 p-0">
                  @for (text of l.texts; track $index) {
                    <li>{{ text.t | t: text.values }}</li>
                  }
                </ul>
                <button
                  type="button"
                  class="btn btn-xs"
                  [disabled]="busy()"
                  (click)="backUp(l.names)"
                >
                  {{ (l.names.length === 1 ? 'Back it up first' : 'Back them up first') | t }}
                </button>
              }
            </div>
          }
          @if (moves() && application().domains.length) {
            <div class="note note-warn" role="status">
              <sk-icon name="world" class="text-amber" />
              <span>{{
                'Afterwards, point these domains at the new server: {domains}. Until then, nobody reaches the app. Shipkeep changes no DNS record.'
                  | t: { domains: application().domains.join(', ') }
              }}</span>
            </div>
          }
          <div class="flex flex-col gap-1.5">
            <label for="volume-restore-name" class="text-[12px] text-fg3"
              >{{ 'Type this name to confirm:' | t }}
              <span class="font-mono text-fg">{{ application().name }}</span></label
            >
            <input
              id="volume-restore-name"
              class="input font-mono"
              [value]="typed()"
              (input)="typed.set($any($event.target).value)"
              aria-describedby="volume-restore-cost"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
            />
          </div>
          @if (refusal() ?? runner.problem(); as problem) {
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
              {{ (runner.busy() ? 'Asking…' : moves() ? 'Move the app' : 'Restore in place') | t }}
            </button>
            <button type="button" class="btn btn-sm" [disabled]="runner.busy()" (click)="close()">
              {{ 'Cancel' | t }}
            </button>
          </div>
        </form>
      } @else if (unread()) {
        <div class="alert flex-wrap items-center justify-between" role="alert">
          <span>{{ 'The backups could not be read.' | t }}</span>
          <button type="button" class="btn btn-sm" (click)="read()">{{ 'Try again' | t }}</button>
        </div>
      } @else {
        <p role="status" class="text-[12.5px] text-mute2">{{ 'Loading…' | t }}</p>
      }
    </section>
  `,
})
export class VolumeRestore {
  private readonly api = inject(VolumeApi);
  private readonly access = inject(AccessApi);
  private readonly shell = inject(ShellContext);
  private readonly router = inject(Router);
  private readonly i18n = inject(I18n);
  private readonly document = inject(DOCUMENT);
  protected readonly runner = inject(MutationRunner);
  readonly environment = input.required<EnvironmentRef>();
  readonly application = input.required<RestoredApplication>();
  /** Those the application uses, all on one server. */
  readonly volumes = input.required<readonly EnvironmentVolume[]>();
  /** The backup it was opened from; null when it was opened to move the application. */
  readonly backup = input<VolumeBackup | null>(null);
  readonly closed = output();
  /** The restore was asked: a deployment does it. */
  readonly asked = output();

  protected readonly administers = signal<boolean | null>(null);
  private readonly backups = signal<ReadonlyMap<string, readonly VolumeBackup[]> | null>(null);
  private readonly left = signal<readonly VolumeBackup[]>([]);
  /** The volumes a backup is under way of. */
  private readonly going = signal<ReadonlySet<string>>(new Set());
  protected readonly unread = signal(false);
  /** Volume name → the backup the person chose for it, or opened this from; '' is none. */
  private readonly picked = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly serverId = signal('');
  protected readonly typed = signal('');
  protected readonly refusal = signal<string | null>(null);
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  /** Where the focus goes back to: the button that opened this. */
  private readonly opener = this.document.activeElement;

  protected readonly server = computed(() => {
    const { nodeId: id, nodeName: name } = this.volumes()[0];
    return { id, name };
  });
  private readonly nodes = computed(
    () =>
      this.shell.nodes()?.filter((node) => node.status !== 'removed' && runsApplications(node)) ??
      null,
  );
  /** How its server is: without the right to see the servers, as if it answered. */
  protected readonly source = computed((): 'answers' | 'away' | 'removed' => {
    if (this.volumes()[0].serverRemoved) return 'removed';
    const own = this.nodes()?.find(({ id }) => id === this.server().id);
    return own?.status === 'down' ? 'away' : 'answers';
  });
  protected readonly others = computed(() =>
    (this.nodes() ?? []).filter(({ id }) => id !== this.server().id),
  );
  /** Its own server is no choice: it was opened to move, or that server is gone. */
  protected readonly leaves = computed(() => this.backup() === null || this.source() === 'removed');
  /** It goes to another server, so it takes every volume with it. */
  protected readonly moves = computed(() => this.leaves() || this.serverId() !== '');
  protected readonly choices = computed(() => {
    const backups = this.backups();
    if (!backups) return null;
    const option = (backup: VolumeBackup) => ({
      id: backup.id,
      text: [
        shortDate(backup.createdAt),
        ...(backup.sizeBytes === null ? [] : [this.i18n.size(backup.sizeBytes)]),
      ].join(' · '),
    });
    return this.volumes().map(({ id, name }) => ({
      name,
      own: (backups.get(id) ?? []).map(option),
      left: this.left()
        .filter(({ volumeName }) => volumeName === name)
        .map(option),
    }));
  });
  /**
   * Volume name → the backup that fills it; '' leaves it as it is. A move takes every volume, so the
   * latest backup stands for those nobody chose one for, and leaves with the move: an application
   * that stays gets back what was chosen, and nothing else.
   */
  protected readonly chosen = computed(
    (): ReadonlyMap<string, string> =>
      new Map(
        (this.choices() ?? []).map(({ name, own }) => [
          name,
          this.picked().get(name) || (this.moves() ? (own.at(0)?.id ?? '') : ''),
        ]),
      ),
  );
  private readonly wanted = computed(() =>
    restoreRequest(this.chosen(), this.moves() ? this.serverId() || 'none' : ''),
  );
  /** What an application that moves still lacks: a backup to make first, or to choose. */
  protected readonly missing = computed(
    (): (Text & { readonly backUp: readonly string[] }) | null => {
      const names = this.serverId() ? this.wanted().missing : [];
      if (!names.length) return null;
      const going = names.filter((name) => this.going().has(name));
      if (going.length)
        return {
          t: 'A backup of {volumes} is under way. The app can move once it has ended.',
          values: { volumes: going.join(', ') },
          backUp: [],
        };
      const none = (this.choices() ?? [])
        .filter(({ name, own, left }) => names.includes(name) && !own.length && !left.length)
        .map(({ name }) => name);
      return none.length
        ? {
            t: 'On another server, the app takes a backup of every volume, and there is none yet of: {volumes}. Back up first.',
            values: { volumes: none.join(', ') },
            backUp: none,
          }
        : {
            t: 'On another server, the app takes a backup of every volume. Choose one for: {volumes}.',
            values: { volumes: names.join(', ') },
            backUp: [],
          };
    },
  );
  /**
   * The volumes whose data is replaced, with the age of the last good backup of each: what the app
   * wrote since is in none, so one more is offered first. Null when their server can copy nothing,
   * and while a move lacks a backup, which it asks for itself.
   */
  protected readonly last = computed(() => {
    if (this.source() !== 'answers' || this.missing()) return null;
    const chosen = this.chosen();
    const replaced = this.volumes().filter(({ name }) => chosen.get(name));
    if (!replaced.length) return null;
    const going = replaced.map(({ name }) => name).filter((name) => this.going().has(name));
    const waits: Text = this.moves()
      ? {
          t: 'A backup of {volumes} is under way. The app can move once it has ended.',
          values: { volumes: going.join(', ') },
        }
      : { t: 'A backup is under way. The restore can be asked once it has ended.' };
    return {
      names: replaced.map(({ name }) => name),
      waits: going.length ? waits : null,
      texts: replaced.map(({ id, name: volume }): Text => {
        const good = this.backups()?.get(id)?.at(0);
        if (!good) return { t: '{volume} was never backed up.', values: { volume } };
        const age = ago(good.endedAt ?? good.createdAt);
        return {
          t: 'Last good backup of {volume}: {age}.',
          values: { volume, age: this.i18n.t(age.t, age.values) },
        };
      }),
    };
  });
  protected readonly facts = computed((): readonly Text[] => {
    const { running } = this.application();
    const target = this.others().find(({ id }) => id === this.serverId());
    return [
      {
        t: running
          ? 'The app goes on while the backups are brought back into new volumes. It is then deployed on them, and visitors see its maintenance page meanwhile.'
          : 'The backups are brought back into new volumes, then the app starts on them.',
      },
      {
        t: 'No other deployment of this app runs until then. Cancelling that one gives the restore up, and changes nothing.',
      },
      ...(target
        ? [
            {
              t: '{server} needs room for the app and for its volumes.',
              values: { server: target.name },
            },
          ]
        : []),
      ...(this.moves() && running
        ? [
            {
              t: 'To lose nothing of what it writes: stop the app, back its volumes up, then move it.',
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
      this.typed() === this.application().name &&
      !this.last()?.waits &&
      this.wanted().request !== null &&
      (!this.moves() || this.serverId() !== ''),
  );
  private readonly key = computed(() =>
    [this.backup()?.id, ...this.volumes().map(({ id }) => id)].join(),
  );

  constructor() {
    effect(() => {
      // The volumes are read again every few seconds: what was chosen stays.
      this.key();
      untracked(() => void this.read());
    });
    effect((onCleanup) => {
      if (!this.going().size) return;
      const timer = setInterval(() => void this.read(true), UNDERWAY_MS);
      onCleanup(() => {
        clearInterval(timer);
      });
    });
    effect(() => {
      const environment = this.environment();
      untracked(() => {
        void this.access.administers(environment).then((administers) => {
          if (environment === this.environment()) this.administers.set(administers);
        });
      });
    });
    afterNextRender(
      () => {
        this.heading().nativeElement.focus();
      },
      { injector: inject(Injector) },
    );
  }

  protected close(): void {
    if (this.runner.busy()) return;
    this.closed.emit();
    if (this.opener instanceof HTMLElement && this.opener.isConnected) this.opener.focus();
  }

  protected choose(name: string, backupId: string): void {
    this.picked.update((picked) => new Map(picked).set(name, backupId));
  }

  /**
   * Makes the backups that a move lacks, or the last ones of what is replaced, each as its
   * configuration says. A move takes the latest of those nobody chose one for.
   */
  protected async backUp(names: readonly string[]): Promise<void> {
    const ids = this.volumes().flatMap(({ id, name }) => (names.includes(name) ? [id] : []));
    this.refusal.set(null);
    this.runner.reset();
    const outcome = await this.runner.run({ backUp: ids }, async () => {
      for (const id of ids) await this.api.backUp(this.environment(), id);
    });
    if (!outcome.ok) this.explain();
    this.asked.emit();
    await this.read(true);
  }

  /** Reads the backups; `again` keeps what was chosen. */
  protected async read(again = false): Promise<void> {
    const [key, environment, volumes] = [this.key(), this.environment(), this.volumes()];
    this.unread.set(false);
    try {
      const [left, ...lists] = await Promise.all([
        // Those of a volume that was deleted bring it back too. Without them, the others still do.
        this.api.leftByDeleted(environment).then(
          ({ items }) => items.filter(isRestorable),
          () => [],
        ),
        ...volumes.map(({ id }) => this.api.backups(environment, id)),
      ]);
      if (key !== this.key()) return;
      const usable = lists.map((backups) => backups.filter(isRestorable));
      this.going.set(
        new Set(
          volumes.flatMap(({ name }, index) =>
            lists[index].some((backup) => backupState(backup).underway) ? [name] : [],
          ),
        ),
      );
      this.left.set(left);
      this.backups.set(new Map(volumes.map(({ id }, index) => [id, usable[index]])));
      if (again) return;
      const opened = this.backup();
      const of = volumes.find(({ id }) => id === opened?.volumeId);
      this.picked.set(new Map(opened && of ? [[of.name, opened.id]] : []));
    } catch {
      if (key === this.key()) this.unread.set(true);
    }
  }

  protected async restore(event: Event): Promise<void> {
    event.preventDefault();
    const { request } = this.wanted();
    if (!this.ready() || !request) return;
    const [environment, { id, name }] = [this.environment(), this.application()];
    this.refusal.set(null);
    this.runner.reset();
    const outcome = await this.runner.run({ restore: id, request }, () =>
      this.api.restore(environment, id, name, request),
    );
    if (!outcome.ok) {
      this.explain();
      return;
    }
    this.asked.emit();
    const { organizationId, projectId, environmentId } = environment;
    await this.router.navigate([
      '/orgs',
      organizationId,
      'projects',
      projectId,
      'environments',
      environmentId,
      'applications',
      id,
      'deployments',
      outcome.value.deployment.id,
    ]);
  }

  /** Nothing was recorded, and no confirmation spent: the next try is a new one. */
  private explain(): void {
    const known = volumeRefusalOf(this.runner.problemCode());
    if (!known) return;
    this.refusal.set(known);
    this.runner.reset();
  }
}
