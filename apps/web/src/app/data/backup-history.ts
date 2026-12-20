import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
  type TemplateRef,
} from '@angular/core';

import { duration, shortDate } from '../dashboard/format';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { Icon } from '../shell/icon';
import { I18n, T } from '../ui/i18n';

import { BackupRemoval } from './backup-removal';
import { backupBars, backupState, isLastGood } from './backup-view';
import { type AnyBackup, type Backup } from './database-api';
import { testedState } from './restore-test-view';
import { isRestorable } from './restore-view';

/**
 * The backups of a database, as designed: one bar a day for 14 days, then the latest ones
 * (ADR 0038, section 6). One is restored from the end of its line (section 7).
 */
@Component({
  selector: 'sk-backup-history',
  imports: [BackupRemoval, Icon, NgTemplateOutlet, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-4' },
  template: `
    @if (!backups().length) {
      <p class="text-[12.5px] text-mute2">{{ 'No backup yet.' | t }}</p>
    } @else {
      @if (chart()) {
        <div role="img" [attr.aria-label]="summary()">
          <div class="grid h-[120px] grid-cols-14 items-end gap-1.5 border-b border-line">
            @for (bar of bars(); track $index) {
              <span class="flex h-full items-end" [attr.title]="bar.title">
                <span
                  class="block w-full rounded-t-[3px]"
                  [class.bg-fg]="bar.kind === 'last'"
                  [class.bg-[#5E5E67]]="bar.kind === 'good'"
                  [class.bg-rose]="bar.kind === 'failed'"
                  [style.height.%]="bar.kind === 'failed' ? 18 : bar.height"
                ></span>
              </span>
            }
          </div>
          <div class="mt-2.5 grid grid-cols-14 gap-1.5 text-center font-mono text-[10px] text-dim">
            @for (bar of bars(); track $index) {
              <span>{{ bar.day }}</span>
            }
          </div>
        </div>
      }
      <ul class="m-0 flex list-none flex-col p-0" [attr.aria-label]="'Backups' | t">
        @for (r of rows(); track r.backup.id) {
          <li
            class="grid grid-cols-[minmax(0,1fr)_minmax(0,0.7fr)_minmax(0,0.7fr)_minmax(0,1.2fr)_108px] items-center gap-x-3 gap-y-1 border-t border-line2 py-2.5 text-[12.5px] max-sm:grid-cols-[minmax(0,1fr)_auto]"
          >
            <span class="font-mono text-[11.5px] text-fg2" [attr.title]="r.origin | t">{{
              r.at
            }}</span>
            <span class="text-mute2">{{ r.size }}</span>
            <span class="text-mute2 max-sm:hidden">{{ r.duration }}</span>
            <span class="flex items-center gap-[7px]" [style.color]="r.state.color"
              ><span class="dot shrink-0" [style.background]="r.state.color"></span
              >{{ r.state.label | t }}</span
            >
            @if (r.state.cancel && cancellable()) {
              <button
                type="button"
                class="btn btn-xs justify-self-end"
                [disabled]="busy()"
                [attr.aria-label]="'Cancel the backup of {at}' | t: { at: r.at }"
                (click)="cancelled.emit(r.backup)"
              >
                {{ 'Cancel' | t }}
              </button>
            } @else if (r.restorable || (removableIn() && !r.state.underway)) {
              <span class="flex items-center gap-1.5 justify-self-end">
                @if (r.restorable) {
                  <button
                    type="button"
                    class="btn btn-xs"
                    [disabled]="busy()"
                    [attr.aria-label]="'Restore the backup of {at}' | t: { at: r.at }"
                    (click)="restore(r.backup)"
                  >
                    {{ 'Restore' | t }}
                  </button>
                }
                @if (removableIn()) {
                  <button
                    type="button"
                    class="grid size-7 place-items-center rounded-lg text-mute hover:bg-hover hover:text-rose disabled:cursor-not-allowed"
                    [disabled]="busy()"
                    [attr.aria-label]="'Delete the backup of {at}' | t: { at: r.at }"
                    [attr.title]="'Delete' | t"
                    (click)="remove(r.backup)"
                  >
                    <sk-icon name="trash" class="text-[14px]" /><span class="sr-only">{{
                      'Delete' | t
                    }}</span>
                  </button>
                }
              </span>
            } @else {
              <span class="max-sm:hidden"></span>
            }
            @if (r.state.why) {
              <span class="col-span-full text-[12px] leading-normal text-pretty text-mute2">{{
                r.why
              }}</span>
            }
            @if (r.note) {
              <span class="col-span-full text-[12px] leading-normal text-pretty text-mute2">{{
                r.note | t
              }}</span>
            }
            @if (removableIn(); as environment) {
              @if (deleting() === r.backup.id) {
                <sk-backup-removal
                  class="col-span-full my-1.5"
                  [environment]="environment"
                  [backup]="r.backup"
                  [last]="isLastGood(r.backup, backups())"
                  (removed)="gone()"
                  (closed)="deleting.set(null)"
                />
              }
            }
            @if (restorePanel(); as panel) {
              @if (restoring() === r.backup.id) {
                <div class="col-span-full my-1.5 min-w-0">
                  <ng-container
                    [ngTemplateOutlet]="panel"
                    [ngTemplateOutletContext]="{ $implicit: r.backup, close }"
                  />
                </div>
              }
            }
          </li>
        }
      </ul>
    }
  `,
})
export class BackupHistory<B extends AnyBackup = Backup> {
  protected readonly i18n = inject(I18n);
  readonly backups = input.required<readonly B[]>();
  /** The lines shown, the latest ones; the bars count every backup. */
  readonly limit = input<number>(100);
  readonly cancellable = input(false);
  /** Where they are, for someone who may delete them; null for the others. */
  readonly removableIn = input<EnvironmentRef | null>(null);
  /** What restores one, opened under its line; null when whoever gave the list shows the `chosen`. */
  readonly restorePanel = input<TemplateRef<{ $implicit: B; close: () => void }> | null>(null);
  /** No line offers to restore: nothing here could take what it holds. */
  readonly restores = input(true);
  readonly chosen = output<B>();
  readonly chart = input(true);
  readonly busy = input(false);
  readonly cancelled = output<B>();
  /** One was deleted: whoever gave the list reads it again. */
  readonly removed = output();
  /** The backup whose deletion is being confirmed, right under its line. */
  protected readonly deleting = signal<string | null>(null);
  /** The one being restored, under its line. */
  protected readonly restoring = signal<string | null>(null);
  protected readonly isLastGood = isLastGood;

  protected readonly bars = computed(() =>
    backupBars(this.backups()).map((bar) => ({
      ...bar,
      title:
        bar.sizeBytes !== null
          ? this.i18n.size(bar.sizeBytes)
          : this.i18n.t(bar.kind === 'failed' ? 'failed' : 'no backup'),
    })),
  );
  protected readonly summary = computed(() => {
    const good = this.bars().filter(({ sizeBytes }) => sizeBytes !== null).length;
    return this.i18n.t('Backed up on {n} of the last 14 days', { n: good });
  });
  protected readonly rows = computed(() =>
    this.backups()
      .slice(0, this.limit())
      .map((backup) => {
        // A test says more of a stored backup than its archive does: that it comes back, or not.
        const tested = testedState(backup);
        const state = { ...backupState(backup), ...tested };
        const why = state.why && this.i18n.t(state.why);
        return {
          backup,
          state,
          restorable: this.restores() && isRestorable(backup),
          at: shortDate(backup.createdAt),
          origin: backup.scheduled ? 'automatic' : 'made by hand',
          size: backup.sizeBytes === null ? '—' : this.i18n.size(backup.sizeBytes),
          duration: backup.state === 'succeeded' ? duration(backup.createdAt, backup.endedAt) : '—',
          note: tested?.note ?? null,
          why:
            why && backup.retryAt
              ? `${why} ${this.i18n.t('The next try starts at {at}.', { at: shortDate(backup.retryAt) })}`
              : why,
        };
      }),
  );

  /** One question at a time. */
  protected restore(backup: B): void {
    this.deleting.set(null);
    this.restoring.set(backup.id);
    this.chosen.emit(backup);
  }
  protected remove(backup: B): void {
    this.restoring.set(null);
    this.deleting.set(backup.id);
  }

  protected readonly close = (): void => {
    this.restoring.set(null);
  };

  protected gone(): void {
    this.deleting.set(null);
    this.removed.emit();
  }
}
