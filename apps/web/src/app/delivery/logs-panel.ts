import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import { GREEN, GREY } from '../dashboard/format';
import { Icon } from '../shell/icon';
import { LocalDate, T } from '../ui/i18n';
import { PulseTrace, type Traced } from '../ui/pulse';

import { DeliveryApi, type EnvironmentRef, type LogLine, type LogOwner } from './delivery-api';
import {
  clock,
  type ForwardCursor,
  leveled,
  lineKey,
  mergeLines,
  overlapFrom,
  readForward,
} from './logs-view';

type Filter = 'all' | 'stdout' | 'stderr';

/** How often the live view asks for newer lines. */
const LIVE_MS = 3000;
/** Lines one request asks for. */
const LIMIT = 200;

/**
 * The logs of an application, its replicas' output, or of a managed database (ADR 0029, 0038),
 * newest first, with a search and a live view that asks for newer lines while the tab is shown.
 * Secret values arrive already redacted. An application's lines show their stream and replica; a
 * database's show their level, as its engine writes them all to one stream from one container.
 */
@Component({
  selector: 'sk-application-logs',
  imports: [Icon, LocalDate, T, PulseTrace],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-3' },
  template: `
    @if (failed()) {
      <div class="alert flex flex-wrap items-center justify-between gap-3" role="alert">
        <span>{{ 'The logs could not be loaded.' | t }}</span>
        <button class="btn btn-sm" type="button" (click)="reload()">{{ 'Retry' | t }}</button>
      </div>
    }
    @if (notKept(); as gap) {
      <p class="note note-warn" role="status">
        <sk-icon name="alert-triangle" class="text-amber" />{{
          'This organization reached its log volume for today at {time}: newer lines are not kept until the day ends (UTC).'
            | t: { time: (gap.from | localDate: 'shortTime') }
        }}
      </p>
    }
    @if (kept() === false) {
      <p class="note">
        <sk-icon name="info-circle" class="text-mute" />{{
          'This installation keeps no logs: its control plane has no log store.' | t
        }}
      </p>
    } @else {
      <div class="card overflow-hidden">
        <div class="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          @for (f of replicas() ? filters : []; track f.k) {
            <button
              type="button"
              class="rounded-lg border px-2.5 py-[5px] text-[12px]"
              [class.border-fg]="filter() === f.k"
              [class.text-fg]="filter() === f.k"
              [class.border-line]="filter() !== f.k"
              [class.text-mute]="filter() !== f.k"
              [attr.aria-pressed]="filter() === f.k"
              (click)="choose(f.k)"
            >
              {{ f.label | t }}
            </button>
          }
          <form
            class="min-w-[160px] flex-1"
            role="search"
            (submit)="$event.preventDefault(); search()"
          >
            <input
              #query
              type="search"
              class="w-full rounded-lg border border-line bg-transparent px-2.5 py-[5px] font-mono text-[12px] text-fg"
              maxlength="256"
              [attr.aria-label]="'Search the logs' | t"
              [placeholder]="'Search the logs' | t"
              (input)="text.set(query.value)"
            />
          </form>
          <button
            type="button"
            class="flex items-center gap-1.5 text-[12px]"
            [class.text-mute]="!live()"
            [attr.aria-pressed]="live()"
            (click)="live.set(!live())"
          >
            <sk-pulse [status]="live() ? flowing : paused" />{{ (live() ? 'live' : 'paused') | t }}
          </button>
        </div>
        <div
          class="max-h-[440px] overflow-auto px-4 py-3 font-mono text-[12px] leading-[1.85]"
          role="log"
          tabindex="0"
          aria-live="off"
          [attr.aria-label]="'Logs' | t"
        >
          @for (l of lines(); track key(l)) {
            <div
              [class]="
                'grid gap-x-2.5 max-sm:pb-1.5 ' +
                (replicas()
                  ? 'grid-cols-[70px_34px_52px_minmax(0,1fr)] max-sm:grid-cols-[auto_auto_minmax(0,1fr)]'
                  : 'grid-cols-[70px_66px_minmax(0,1fr)] max-sm:grid-cols-[auto_minmax(0,1fr)]')
              "
            >
              @let read = replicas() ? null : leveled(l.line);
              @let tone = read ? TONES[read.tone] : null;
              <time class="text-dim3" [attr.datetime]="l.time">{{ clock(l.time) }}</time>
              @if (replicas()) {
                <span class="text-dim">r{{ l.instance }}</span>
                <span
                  [class.text-rose]="l.stream === 'stderr'"
                  [class.text-mute]="l.stream === 'stdout'"
                  >{{ l.stream }}</span
                >
              } @else {
                <span [class]="tone ?? 'text-mute'">{{ read?.level }}</span>
              }
              <span
                [class]="
                  'whitespace-pre-wrap max-sm:col-span-full ' +
                  (read ? 'wrap-anywhere ' : 'break-all ') +
                  (tone ?? 'text-fg2')
                "
                >{{ read ? read.text : l.line }}
                @if (l.truncated) {
                  <span class="text-dim"> …</span>
                }
              </span>
            </div>
          } @empty {
            <p class="text-[13px] text-mute2" [attr.role]="loading() ? 'status' : null">
              {{
                (loading()
                  ? 'Loading…'
                  : shownFiltered()
                    ? 'Nothing matches.'
                    : 'No line in the last hour.'
                ) | t
              }}
            </p>
          }
        </div>
      </div>
    }
  `,
})
export class LogsPanel {
  protected readonly flowing: Traced = { color: GREEN, pulse: 'beats' };
  protected readonly paused: Traced = { color: GREY, pulse: 'flat' };
  private readonly api = inject(DeliveryApi);
  readonly environment = input.required<EnvironmentRef>();
  readonly owner = input.required<LogOwner>();
  /** Only an application has replicas, and lines worth telling apart by their stream. */
  protected readonly replicas = computed(() => 'applicationId' in this.owner());
  /** True while the tab is shown: the live view asks only then. */
  readonly active = input(false);
  protected readonly filters: readonly { k: Filter; label: string }[] = [
    { k: 'all', label: 'All' },
    { k: 'stdout', label: 'stdout' },
    { k: 'stderr', label: 'stderr' },
  ];
  protected readonly filter = signal<Filter>('all');
  protected readonly text = signal('');
  /** The text of the last search submitted: typing alone changes nothing shown. */
  private readonly searched = signal('');
  protected readonly live = signal(true);
  protected readonly lines = signal<LogLine[]>([]);
  protected readonly kept = signal<boolean | null>(null);
  /** Lines its organization's log volume of the day did not keep (ADR 0037), when shown. */
  protected readonly notKept = signal<{ readonly from: string; readonly until: string } | null>(
    null,
  );
  protected readonly loading = signal(false);
  protected readonly failed = signal(false);
  /** Whether the lines shown answer a submitted search or a stream filter. Typing alone and a
   * failed read leave it as it was, so the empty message only follows a successful read. */
  protected readonly shownFiltered = signal(false);
  protected readonly clock = clock;
  protected readonly key = lineKey;
  protected readonly leveled = leveled;
  protected readonly TONES = { plain: null, warn: 'text-amber', bad: 'text-rose' } as const;
  /** The search the lines shown answer; a newer one replaces them. */
  private generation = 0;
  /** The read under way, if any: the next tick waits for it instead of reading the same lines. */
  private reading: symbol | undefined;
  /** The filter and search the lines shown answer: a tick for another one loads afresh. */
  private shown: string | undefined;
  /** Where a live read that stopped on a full page goes on; otherwise a tick starts a little
   * before the newest line. */
  private resume: ForwardCursor | undefined;

  constructor() {
    effect((onCleanup) => {
      const active = this.active();
      const live = this.live();
      this.environment();
      this.owner();
      if (!active) return;
      untracked(() => {
        void this.load(true);
      });
      if (!live) return;
      const timer = setInterval(() => {
        void this.load(false);
      }, LIVE_MS);
      onCleanup(() => {
        clearInterval(timer);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.generation++;
    });
  }

  protected choose(filter: Filter): void {
    this.filter.set(filter);
    void this.load(true);
  }

  protected search(): void {
    this.searched.set(this.text().trim());
    void this.load(true);
  }

  protected reload(): void {
    void this.load(true);
  }

  /**
   * `fresh` loads the newest lines again. Otherwise the live view reads forward from its newest
   * line, oldest first and page after page, so that a burst between two ticks is not skipped.
   */
  private async load(asked: boolean): Promise<void> {
    // A tick waits for the read under way; an installation that keeps no logs is not asked again.
    if (!asked && (this.reading !== undefined || this.kept() === false)) return;
    const stream = this.filter() === 'all' ? undefined : (this.filter() as 'stdout' | 'stderr');
    const text = this.searched();
    const asking = JSON.stringify([stream ?? null, text]);
    // The lines kept answer another filter or search, whose fresh load failed: load afresh.
    const fresh = asked || asking !== this.shown;
    const newest = fresh ? undefined : this.lines().at(0)?.time;
    const from = this.resume ?? (newest ? { from: overlapFrom(newest) } : undefined);
    const generation = fresh ? ++this.generation : this.generation;
    const query = { ...(text ? { text } : {}), ...(stream ? { stream } : {}), limit: LIMIT };
    if (fresh) this.loading.set(true);
    const read = Symbol('read');
    this.reading = read;
    try {
      let kept = true;
      let notKept: { from: string; until: string } | undefined;
      // From a little before the newest line, a line another server sent late still shows.
      const read =
        !fresh && from
          ? await readForward(async (at) => {
              const answer = await this.api.logs(this.environment(), this.owner(), {
                ...query,
                from: at.from,
                ...(at.key === undefined ? {} : { key: at.key }),
                order: 'oldest',
              });
              kept = answer.kept;
              notKept = answer.notKept ?? notKept;
              return answer;
            }, from)
          : await this.api.logs(this.environment(), this.owner(), query).then((answer) => {
              kept = answer.kept;
              notKept = answer.notKept;
              return { lines: answer.lines, resume: undefined };
            });
      if (generation !== this.generation) return;
      this.kept.set(kept);
      // A fresh read says whether its period has a gap; a live read only adds one.
      if (fresh || notKept) this.notKept.set(notKept ?? null);
      this.lines.set(mergeLines(fresh ? [] : this.lines(), read.lines));
      if (fresh) this.shownFiltered.set(text !== '' || stream !== undefined);
      this.shown = asking;
      this.resume = read.resume;
      this.failed.set(false);
    } catch {
      if (generation === this.generation) this.failed.set(true);
    } finally {
      if (this.reading === read) this.reading = undefined;
      if (generation === this.generation) this.loading.set(false);
    }
  }
}
