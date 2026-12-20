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
import { toSignal } from '@angular/core/rxjs-interop';
import { ReactiveFormsModule } from '@angular/forms';
import { Router } from '@angular/router';

import { shortDate } from '../dashboard/format';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { MutationRunner } from '../identity/mutation-runner';
import { I18n, T } from '../ui/i18n';
import { instanceIds } from '../ui/instance-ids';
import { recoverOnEdit } from '../workspace/form-recovery';

import { type Backup, type Database, DatabaseApi, type Engine } from './database-api';
import { DatabaseFields } from './database-fields';
import {
  type CreationRefusal,
  creationRefusal,
  databaseForm,
  offer,
  type Place,
  requestOf,
  restoredName,
  sizesOf,
} from './database-form';
import { DatabaseRefusal } from './database-refusal';
import {
  coresText,
  databaseLink,
  earlierVersion,
  refusalOf,
  restoresSameMajor,
} from './database-view';
import { RestoreInPlace } from './restore-in-place';

type Mode = 'new' | 'place';
/** The first asks for nothing, since it replaces nothing. */
const MODES: readonly { readonly key: Mode; readonly label: string }[] = [
  { key: 'new', label: 'To a new database' },
  { key: 'place', label: 'In place' },
];

/**
 * Restores the backup chosen, as designed (ADR 0038, section 7). Into a new database unless told
 * otherwise: like the one that was backed up, or changed first, in any environment, on any server.
 * Nothing is replaced, so nothing is confirmed. In place is `RestoreInPlace`.
 */
@Component({
  selector: 'sk-restore-panel',
  imports: [DatabaseFields, DatabaseRefusal, ReactiveFormsModule, RestoreInPlace, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card flex min-w-0 flex-col gap-3 p-5" [attr.aria-labelledby]="title">
      <h3 #heading [id]="title" tabindex="-1" class="text-[14px] font-medium outline-none">
        {{ 'Restoring' | t }}
      </h3>
      @if (backup(); as b) {
        <p class="text-[13px] leading-[1.55] text-fg3">
          {{ 'Backup of' | t }} <span class="font-mono text-fg">{{ at() }}</span>
        </p>
        @if (database()) {
          <div class="seg" role="group" [attr.aria-label]="'Where to restore it' | t">
            @for (m of modes; track m.key) {
              <button
                type="button"
                class="flex-1 text-[12px]!"
                [attr.aria-pressed]="mode() === m.key"
                (click)="mode.set(m.key)"
              >
                {{ m.label | t }}
              </button>
            }
          </div>
        }
        @if (place(); as of) {
          <sk-restore-in-place
            [environment]="environment()"
            [backup]="b"
            [database]="of"
            (changed)="changed.emit()"
            (closed)="close()"
          />
        } @else {
          <form [formGroup]="form" (ngSubmit)="create()" class="flex flex-col gap-3">
            <p class="text-[12.5px] leading-[1.55] text-pretty text-fg3">
              {{
                (b.databaseId
                  ? 'A new database {name} is created beside it. Nothing is overwritten.'
                  : 'A new database {name} is created with its data. Nothing is overwritten.'
                ) | t: { name: name() }
              }}
            </p>
            @if (editing()) {
              <sk-database-fields
                [form]="form"
                [places]="places()"
                [engine]="b.engine"
                [versions]="versions()"
                [kind]="engine()"
                [minMemoryGib]="minMemoryGib()"
              />
            } @else {
              <p class="text-[12px] leading-[1.55] text-mute2">
                @for (part of summary(); track $index) {
                  @if ($index) {
                    ·
                  }
                  <span class="whitespace-nowrap">{{ part }}</span>
                }
              </p>
              <button type="button" class="btn btn-xs self-start" (click)="editing.set(true)">
                {{ 'Change its name, place or size' | t }}
              </button>
            }
            @if (refusal(); as r) {
              <sk-database-refusal [refusal]="r" [organizationId]="environment().organizationId" />
            } @else if (runner.problem(); as problem) {
              <div class="alert" role="alert">{{ problem | t }}</div>
            }
            <div class="flex flex-wrap gap-2.5">
              <button
                type="submit"
                class="btn btn-sm btn-primary"
                [disabled]="runner.busy() || !!runner.cooldown()"
              >
                <span class="max-w-[240px] truncate">{{
                  (runner.busy()
                    ? 'Creating…'
                    : form.controls.name.valid
                      ? 'Create {name}'
                      : 'Create the database'
                  ) | t: { name: name() }
                }}</span>
              </button>
              <button type="button" class="btn btn-sm" [disabled]="runner.busy()" (click)="close()">
                {{ 'Cancel' | t }}
              </button>
            </div>
          </form>
        }
      } @else {
        <p class="text-[13px] leading-[1.55] text-pretty text-mute2">
          {{
            'Choose a backup. Restoring to a new database is safe; restoring in place requires confirmation.'
              | t
          }}
        </p>
      }
    </section>
  `,
})
export class RestorePanel {
  private readonly api = inject(DatabaseApi);
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly i18n = inject(I18n);
  protected readonly runner = inject(MutationRunner);
  /** The environment the backup belongs to. */
  readonly environment = input.required<EnvironmentRef>();
  /** The one chosen; without it, the panel says what it is for. */
  readonly backup = input.required<Backup | null>();
  /** The one it comes from, whose place it can take; null once that one is deleted. */
  readonly database = input<Database | null>(null);
  readonly closed = output();
  /** A backup or a restore in place was asked: the database says where it stands. */
  readonly changed = output();

  protected readonly title = instanceIds('restore-title');
  protected readonly modes = MODES;
  protected readonly mode = signal<Mode>('new');
  protected readonly place = computed(() => (this.mode() === 'place' ? this.database() : null));

  protected readonly form = databaseForm();
  protected readonly editing = signal(false);
  protected readonly places = signal<readonly Place[] | null>(null);
  /** The engine of the backup as it is offered now; without it, the backup's own version is. */
  private readonly engines = signal<readonly Engine[]>([]);
  protected readonly engine = computed(() =>
    this.engines().find(({ id }) => id === this.backup()?.engine),
  );
  protected readonly minMemoryGib = computed(
    () => (this.engine()?.minMemoryBytes ?? 2 ** 28) / 2 ** 30,
  );
  protected readonly refusal = signal<CreationRefusal | null>(null);
  private readonly value = toSignal(this.form.valueChanges, {
    initialValue: this.form.getRawValue(),
  });
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  private readonly fields = viewChild(DatabaseFields);
  private readonly chosen = computed(() => this.backup()?.id);
  /** The button that chose the backup: the focus goes back to it. */
  #opener: Element | null = null;

  protected readonly at = computed(() => shortDate(this.backup()?.createdAt ?? ''));
  protected readonly name = computed(() => this.value().name ?? '');
  /** Its own major, or a later one, unless its engine takes none: an archive does not go back. */
  protected readonly versions = computed(() => {
    const { major: own = '', engine = '' } = this.backup() ?? {};
    if (restoresSameMajor(engine)) return [own];
    const later = this.engine()
      ?.versions.map(({ major }) => major)
      .filter((major) => !earlierVersion(major, own));
    return later?.length ? later : [own];
  });
  /** Where it goes and with how much, until someone changes it. */
  protected readonly summary = computed(() => {
    const backup = this.backup();
    if (!backup) return [];
    const { place } = this.value();
    return [
      this.places()?.find(({ key }) => key === place)?.label,
      this.i18n.t('server chosen automatically'),
      coresText(this.i18n, backup.cpuMillis),
      this.i18n.t('{size} of memory', { size: { bytes: backup.memoryBytes } }),
      this.i18n.t('{size} of disk', { size: { bytes: backup.diskBytes } }),
    ].filter(Boolean);
  });

  constructor() {
    recoverOnEdit(this.form, this.runner);
    effect(() => {
      // Read again with its list, it is still the one chosen: what was typed stays.
      this.chosen();
      untracked(() => {
        this.start(this.backup());
      });
    });
    effect(() => {
      const { organizationId } = this.environment();
      untracked(() => void this.read(organizationId));
    });
    effect(() => {
      const engine = this.engine();
      if (!engine) return;
      untracked(() => {
        // Not one of an engine that went back since: those the backup goes into.
        const into = new Set(this.versions());
        const versions = engine.versions.filter(({ major }) => into.has(major));
        offer(this.form, { ...engine, versions });
      });
    });
  }

  protected close(): void {
    this.closed.emit();
    if (this.#opener instanceof HTMLElement && this.#opener.isConnected) this.#opener.focus();
  }

  protected async create(): Promise<void> {
    const backup = this.backup();
    this.form.markAllAsTouched();
    if (!backup || this.form.invalid) {
      this.edit();
      return;
    }
    this.refusal.set(null);
    const environment = this.environment();
    const { place, body } = requestOf(this.form);
    // False once another backup was chosen, even when this one was chosen again since.
    let isCurrent = () => false;
    const outcome = await this.runner.run({ backup: backup.id, place, body }, async (_key, is) => {
      isCurrent = is;
      try {
        return await this.api.restore(environment, backup.id, { ...body, ...place });
      } catch (error: unknown) {
        if (isCurrent()) this.refusal.set(creationRefusal(error));
        throw error;
      }
    });
    if (outcome.ok) {
      const { organizationId } = environment;
      await this.router.navigate(databaseLink({ organizationId, ...place }, outcome.value.id));
      return;
    }
    if (!isCurrent()) return;
    const known = refusalOf(this.runner.problemCode());
    if (!this.refusal() && known)
      this.refusal.set({ text: known, servers: [], aboutServers: false });
    // Refused before anything was recorded: the next try is a new one.
    if (this.refusal()) this.runner.reset();
    if (this.refusal()?.aboutName) this.edit();
  }

  /** The fields show, from the first: its name. */
  private edit(): void {
    this.editing.set(true);
    afterNextRender(() => this.fields()?.focusName(), { injector: this.injector });
  }

  private start(backup: Backup | null): void {
    this.mode.set('new');
    this.editing.set(false);
    this.refusal.set(null);
    this.runner.reset();
    if (!backup) return;
    const { projectId, environmentId } = this.environment();
    this.form.reset({
      place: `${projectId}/${environmentId}`,
      name: restoredName(backup.databaseName),
      major: this.versions().includes(backup.major) ? backup.major : (this.versions()[0] ?? ''),
      serverId: '',
      ...sizesOf(backup),
    });
    this.#opener = this.document.activeElement;
    afterNextRender(
      () => {
        this.heading().nativeElement.focus();
      },
      { injector: this.injector },
    );
  }

  private async read(organizationId: string): Promise<void> {
    // Without their names, the backup's own environment is still the one it goes to.
    const [places, engines] = await Promise.all([
      this.api.databasePlaces(organizationId).catch(() => null),
      this.api.engines(this.environment()).catch(() => []),
    ]);
    if (organizationId !== this.environment().organizationId) return;
    this.places.set(places);
    this.engines.set(engines);
  }
}
