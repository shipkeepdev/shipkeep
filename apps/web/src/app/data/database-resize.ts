import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';

import { type EnvironmentRef } from '../delivery/delivery-api';
import { MutationRunner } from '../identity/mutation-runner';
import { T } from '../ui/i18n';
import { instanceIds } from '../ui/instance-ids';
import { recoverOnEdit } from '../workspace/form-recovery';

import { type Database, DatabaseApi, type Engine } from './database-api';
import {
  type CreationRefusal,
  creationRefusal,
  leastDiskOf,
  offerSize,
  sizeChange,
  sizeForm,
} from './database-form';
import { DatabaseRefusal } from './database-refusal';
import { DatabaseSizes } from './database-sizes';
import { keepsFirstDisk, refusalOf } from './database-view';

const GIB = 2 ** 30;

/** What a change means, said before it is asked. */
const RESTARTS =
  'Linked apps lose their connection while it restarts. If it does not accept connections with this size within 10 minutes, it comes back as it is now.';
const NEXT_START = 'It does not run: it gets this size with its next start.';
const STOPS_NOTHING =
  'Nothing stops for this: the disk is what its server keeps for its data, not a limit.';
const FIRST_DISK =
  'MongoDB keeps its latest changes, which a backup needs, in the room it was created with. For more of it, restore a backup into a new database with a larger disk.';

/** Changes the size of a database, on its server (ADR 0038, sections 2 and 9). */
@Component({
  selector: 'sk-database-resize',
  imports: [DatabaseRefusal, DatabaseSizes, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.escape)': 'close()' },
  template: `
    <form
      class="flex flex-col gap-3.5 rounded-[14px] border border-line bg-black p-5"
      aria-labelledby="resize-title"
      novalidate
      (submit)="$event.preventDefault(); change()"
    >
      <h3 #heading id="resize-title" tabindex="-1" class="text-[15px] font-medium outline-none">
        {{ 'Change the size' | t }}
      </h3>
      @if (unread()) {
        <div class="alert flex-wrap items-center justify-between" role="alert">
          <span>{{ 'The engines could not be read.' | t }}</span>
          <button type="button" class="btn btn-sm" (click)="read()">{{ 'Try again' | t }}</button>
        </div>
      } @else if (engine(); as kind) {
        <sk-database-sizes
          [ids]="ids"
          [controls]="form.controls"
          [kind]="kind"
          [minMemoryGib]="kind.minMemoryBytes / gib"
          [heldGib]="held()"
        />
        @if (facts().length) {
          <div
            class="flex flex-col gap-2 text-[12.5px] leading-[1.55] text-pretty text-fg3"
            aria-live="polite"
          >
            @for (fact of facts(); track fact) {
              <p>{{ fact | t }}</p>
            }
          </div>
        }
      } @else {
        <p role="status" class="text-[12.5px] text-mute2">{{ 'Loading…' | t }}</p>
      }
      @if (refusal(); as r) {
        <sk-database-refusal [refusal]="r" [organizationId]="environment().organizationId" />
      } @else if (runner.problem(); as problem) {
        <div class="alert" role="alert">{{ problem | t }}</div>
      }
      <div class="flex flex-wrap gap-2.5">
        <button type="submit" class="btn btn-primary" [disabled]="!ready()">
          {{ (runner.busy() ? 'Asking…' : 'Change the size') | t }}
        </button>
        <button type="button" class="btn" [disabled]="runner.busy()" (click)="close()">
          {{ 'Cancel' | t }}
        </button>
      </div>
    </form>
  `,
})
export class DatabaseResize {
  private readonly api = inject(DatabaseApi);
  protected readonly runner = inject(MutationRunner);
  readonly environment = input.required<EnvironmentRef>();
  readonly database = input.required<Database>();
  /** The database as it is once the change is asked for. */
  readonly changed = output<Database>();
  readonly closed = output();
  protected readonly gib = GIB;
  protected readonly ids = instanceIds('resize');
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  protected readonly form = sizeForm();
  private readonly value = toSignal(this.form.valueChanges);
  /** What the control plane says of its engine, null until it is read. */
  protected readonly engine = signal<Engine | null>(null);
  protected readonly unread = signal(false);
  protected readonly refusal = signal<CreationRefusal | null>(null);
  private readonly id = computed(() => this.database().id);

  private readonly wanted = computed(() => {
    this.value();
    return this.engine() ? sizeChange(this.form, this.database()) : {};
  });
  /** The least disk that its data leaves, in the steps of the field. */
  protected readonly held = computed(() => {
    const engine = this.engine();
    return engine ? leastDiskOf(this.database(), engine, 0) : 0;
  });
  protected readonly facts = computed((): readonly string[] => {
    const { cpuMillis, memoryBytes, diskBytes } = this.wanted();
    const limits = cpuMillis !== undefined || memoryBytes !== undefined;
    const { state, engine } = this.database();
    if (!limits && diskBytes === undefined) return [];
    return [
      limits ? (state === 'running' ? RESTARTS : NEXT_START) : STOPS_NOTHING,
      ...(diskBytes !== undefined && keepsFirstDisk(engine) ? [FIRST_DISK] : []),
    ];
  });
  protected readonly ready = computed(() => {
    this.value();
    return (
      !this.runner.busy() &&
      !this.runner.cooldown() &&
      this.form.valid &&
      Object.keys(this.wanted()).length > 0
    );
  });

  constructor() {
    recoverOnEdit(this.form, this.runner);
    effect(() => {
      // The page reads its database again meanwhile: what was typed stays.
      this.id();
      untracked(() => void this.read());
    });
    // It opens below the fields of the page: the focus brings it into view.
    afterNextRender(() => {
      this.heading().nativeElement.focus();
    });
  }

  protected close(): void {
    if (!this.runner.busy()) this.closed.emit();
  }

  protected async read(): Promise<void> {
    const id = this.id();
    this.engine.set(null);
    this.unread.set(false);
    this.refusal.set(null);
    const engines = await this.api.engines(this.environment()).catch(() => null);
    if (id !== this.id()) return;
    const engine = engines?.find((one) => one.id === this.database().engine);
    this.unread.set(!engine);
    if (!engine) return;
    offerSize(this.form, this.database(), engine);
    this.engine.set(engine);
  }

  protected async change(): Promise<void> {
    this.form.markAllAsTouched();
    if (!this.ready()) return;
    const [id, size] = [this.id(), this.wanted()];
    this.refusal.set(null);
    const outcome = await this.runner.run({ resize: id, size }, async () => {
      try {
        return await this.api.resize(this.environment(), id, size);
      } catch (error: unknown) {
        this.refusal.set(creationRefusal(error));
        throw error;
      }
    });
    if (outcome.ok) {
      this.changed.emit(outcome.value);
      return;
    }
    const code = this.runner.problemCode();
    const [placement, known] = [this.refusal(), refusalOf(code)];
    if (placement && code === 'database_not_placed')
      this.refusal.set({ ...placement, text: 'Its server has no room for this size:' });
    else if (known) this.refusal.set({ text: known, servers: [], aboutServers: false });
    // Nothing was changed: the next try is a new one.
    if (this.refusal()) this.runner.reset();
  }
}
