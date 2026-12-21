import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  output,
} from '@angular/core';

import { I18n, T } from '../ui/i18n';
import { SELECT_PARTS } from '../ui/select';

import { cronOf, type Plan, planOf, WEEKDAYS } from './backup-view';

/** How many backups a schedule may keep (SPEC 10). */
const KEEP = { min: 1, max: 365, value: 14 };
/** When nobody works yet in most places, and what the design shows. */
const FIRST = '0 2 * * *';

/** Chooses when a database is backed up, in UTC as it is stored, and how many are kept. */
@Component({
  selector: 'sk-backup-schedule-form',
  imports: [T, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form
      class="card flex flex-col gap-3.5 p-5"
      [attr.aria-label]="'Backup schedule' | t"
      (submit)="$event.preventDefault(); save()"
    >
      <div class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,170px),1fr))] gap-2.5">
        <div class="flex flex-col gap-1.5">
          <label class="text-[12px] text-fg3" for="schedule-every">{{ 'How often' | t }}</label>
          <sk-select id="schedule-every" [value]="plan().every" (valueChange)="choose($event)">
            @for (c of choices; track c.k) {
              <sk-option [value]="c.k" [label]="c.label | t" />
            }
          </sk-select>
        </div>
        @if (week(); as w) {
          <div class="flex flex-col gap-1.5">
            <label class="text-[12px] text-fg3" for="schedule-day">{{ 'Day' | t }}</label>
            <sk-select id="schedule-day" [value]="w.day" (valueChange)="day($event)">
              @for (name of weekdays; track name; let i = $index) {
                <sk-option [value]="i" [label]="name | t" />
              }
            </sk-select>
          </div>
        }
        @if (time(); as value) {
          <div class="flex flex-col gap-1.5">
            <label class="text-[12px] text-fg3" for="schedule-time">{{ 'Time (UTC)' | t }}</label>
            <input
              id="schedule-time"
              type="time"
              class="input font-mono"
              required
              [value]="value"
              aria-describedby="schedule-local"
              (input)="set({ time: read($event) })"
            />
            <span id="schedule-local" class="field-hint mt-0">{{ local() }}</span>
          </div>
        }
        @if (other(); as cron) {
          <div class="flex flex-col gap-1.5">
            <label class="text-[12px] text-fg3" for="schedule-cron">{{
              'Five fields, in UTC' | t
            }}</label>
            <input
              id="schedule-cron"
              class="input font-mono"
              maxlength="128"
              required
              autocomplete="off"
              spellcheck="false"
              [value]="cron.value"
              aria-describedby="schedule-fields"
              (input)="set({ cron: read($event) })"
            />
            <span id="schedule-fields" class="field-hint mt-0">{{
              'minute, hour, day of the month, month, day of the week' | t
            }}</span>
          </div>
        }
        <div class="flex flex-col gap-1.5">
          <label class="text-[12px] text-fg3" for="schedule-keep">{{ 'Backups kept' | t }}</label>
          <input
            id="schedule-keep"
            type="number"
            class="input font-mono"
            required
            [min]="limits.min"
            [max]="limits.max"
            [value]="keep()"
            aria-describedby="schedule-kept"
            (input)="keep.set(+read($event))"
          />
          <span id="schedule-kept" class="field-hint mt-0">{{
            (bucket()
              ? 'The bucket removes old backups itself: this number changes nothing.'
              : 'Backups made by hand are never removed.'
            ) | t
          }}</span>
        </div>
      </div>
      <div class="flex items-start gap-2.5">
        <input
          id="schedule-tests"
          type="checkbox"
          class="check"
          [checked]="tests()"
          aria-describedby="schedule-tests-cost"
          (change)="tests.set($any($event.target).checked)"
        />
        <div>
          <label for="schedule-tests" class="check-label">{{
            'Restore one into a scratch database every week, to check that it comes back' | t
          }}</label>
          <span id="schedule-tests-cost" class="field-hint">{{
            'Its whole archive is read from the bucket each time: some storages charge for that. The scratch database is thrown away.'
              | t
          }}</span>
        </div>
      </div>
      <div class="flex flex-wrap gap-2.5">
        <button type="submit" class="btn btn-primary" [disabled]="busy() || !valid()">
          {{ 'Save the schedule' | t }}
        </button>
        <button type="button" class="btn" [disabled]="busy()" (click)="closed.emit()">
          {{ 'Cancel' | t }}
        </button>
      </div>
    </form>
  `,
})
export class BackupScheduleForm {
  private readonly i18n = inject(I18n);
  /** The schedule to change, null for a first one. */
  readonly current = input<{ readonly cron: string; readonly keep: number } | null>(null);
  readonly bucket = input(false);
  /** Whether one of its backups is restored every week already. */
  readonly tested = input(false);
  readonly busy = input(false);
  readonly saved = output<{ cron: string; keep: number; restoreTests: boolean }>();
  readonly closed = output();

  protected readonly limits = KEEP;
  protected readonly weekdays = WEEKDAYS;
  protected readonly choices: readonly { readonly k: Plan['every']; readonly label: string }[] = [
    { k: 'day', label: 'Every day' },
    { k: 'week', label: 'Every week' },
    { k: 'hour', label: 'Every hour' },
    { k: 'other', label: 'Another rhythm' },
  ];
  // By value: the page reads the same schedule again while it is being edited here.
  private readonly cron = computed(() => this.current()?.cron ?? FIRST);
  private readonly kept = computed(() => this.current()?.keep ?? KEEP.value);
  protected readonly plan = linkedSignal<Plan>(() => planOf(this.cron()));
  protected readonly keep = linkedSignal(() => this.kept());
  protected readonly tests = linkedSignal(() => this.tested());
  protected readonly week = computed(() => {
    const plan = this.plan();
    return plan.every === 'week' ? plan : null;
  });
  protected readonly time = computed(() => {
    const plan = this.plan();
    return plan.every === 'day' || plan.every === 'week' ? plan.time : null;
  });
  protected readonly other = computed(() => {
    const plan = this.plan();
    return plan.every === 'other' ? { value: plan.cron } : null;
  });
  protected readonly valid = computed(() => {
    const [plan, keep] = [this.plan(), this.keep()];
    const timed = plan.every === 'other' ? plan.cron.trim() !== '' : /^\d\d:\d\d$/.test(plan.time);
    return timed && Number.isInteger(keep) && keep >= KEEP.min && keep <= KEEP.max;
  });
  /** The time chosen, as a clock of the viewer's shows it today. */
  protected readonly local = computed(() => {
    const [hour, minute] = (this.time() ?? '').split(':').map(Number);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) return '';
    const at = new Date();
    at.setUTCHours(hour, minute, 0, 0);
    const time = at.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    return this.i18n.t('{time} for you', { time });
  });

  protected read(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  protected day(day: unknown): void {
    this.set({ day: Number(day) });
  }

  protected choose(chosen: unknown): void {
    const every = String(chosen);
    const time = this.time() ?? '02:00';
    if (every === 'week') this.plan.set({ every, day: 0, time });
    else if (every === 'day') this.plan.set({ every, time });
    else if (every === 'hour') this.plan.set({ every, time: '00:00' });
    else this.plan.set({ every: 'other', cron: cronOf(this.plan()) });
  }

  protected set(change: { day?: number; time?: string; cron?: string }): void {
    this.plan.update((plan) => ({ ...plan, ...change }));
  }

  protected save(): void {
    if (this.valid() && !this.busy())
      this.saved.emit({
        cron: cronOf(this.plan()),
        keep: this.keep(),
        restoreTests: this.tests(),
      });
  }
}
