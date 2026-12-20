import {
  type AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  input,
  output,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';

import { type EnvironmentRef } from '../delivery/delivery-api';
import { MutationRunner } from '../identity/mutation-runner';
import { T } from '../ui/i18n';

import { type Database, DatabaseApi } from './database-api';
import { keepsConnections, refusalOf, waitsForBackups } from './database-view';

/** The two ways to change a password, each with what the linked apps go through. */
const KEEP = {
  k: 'keep',
  label: 'Without cutting the linked apps',
  hint: 'The old password works until each of them has been deployed again with the new one.',
} as const;
const LEAK = {
  k: 'leak',
  label: 'It leaked',
  hint: 'The old password is refused at once. Linked apps are without the database until they have been deployed again, which starts right after.',
} as const;
/** With an engine that does not say which password opened a connection. */
const KEEP_OPEN = {
  ...KEEP,
  hint: 'The old password works until each of them has been deployed again with the new one. Connections already open with it stay open: after a leak, choose the other way.',
} as const;
/** While the other way is under way, which leaves the old password for a while. */
const LEAK_NOW =
  'A change is under way, and the old password still works. Every password there is gets refused at once, and another one is made. Linked apps are without the database until they have been deployed again, which starts right after.';

/** With an engine that changes no password during a backup, while one is under way. */
const KEEP_WAITS = {
  ...KEEP,
  hint: 'A backup is under way: the change begins once it has ended. The old password then works until each of them has been deployed again with the new one.',
} as const;
const LEAK_CANCELS = {
  ...LEAK,
  hint: 'The backup under way is cancelled first. The old password is then refused, and linked apps are without the database until they have been deployed again, which starts right after.',
} as const;
const LEAK_CANCELS_NOW =
  'The change waits for the end of a backup, and the old password still works. The backup is cancelled instead, then every password there is gets refused, and another one is made. Linked apps are without the database until they have been deployed again, which starts right after.';

/** Changes the password of a database (ADR 0038, section 4). Nothing here ever shows one. */
@Component({
  selector: 'sk-database-password',
  imports: [T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form
      class="flex flex-col gap-3.5 rounded-[14px] border border-line bg-black p-5"
      aria-labelledby="password-title"
      (submit)="$event.preventDefault(); change()"
    >
      <h3 #heading id="password-title" tabindex="-1" class="text-[15px] font-medium outline-none">
        {{ (underway() ? 'The password leaked' : 'Change the password') | t }}
      </h3>
      @if (refusal() ?? runner.problem(); as problem) {
        <div class="alert" role="alert">{{ problem | t }}</div>
      }
      @if (underway()) {
        <p class="text-[13px] leading-[1.55] text-fg3">{{ leakNow() | t }}</p>
      } @else {
        <fieldset class="m-0 flex flex-col gap-3 border-0 p-0">
          <legend class="sr-only">{{ 'How to change it' | t }}</legend>
          @for (one of choices(); track one.k) {
            <label class="flex cursor-pointer items-start gap-2.5" [attr.for]="'password-' + one.k">
              <input
                #option
                type="radio"
                name="password-choice"
                class="mt-[3px]"
                [id]="'password-' + one.k"
                [checked]="way() === one.k"
                [attr.aria-describedby]="'password-' + one.k + '-hint'"
                (change)="choice.set(one.k)"
              />
              <span class="flex min-w-0 flex-col gap-[3px]">
                <span class="text-[13.5px]">{{ one.label | t }}</span>
                <span class="text-[12px] text-mute2" [id]="'password-' + one.k + '-hint'">{{
                  one.hint | t
                }}</span>
              </span>
            </label>
          }
        </fieldset>
      }
      <div class="flex flex-wrap gap-2.5">
        <button
          type="submit"
          class="btn"
          [class.btn-primary]="way() === 'keep'"
          [class.btn-danger]="way() === 'leak'"
          [disabled]="runner.busy() || !!runner.cooldown()"
        >
          {{ (runner.busy() ? 'Changing…' : 'Change the password') | t }}
        </button>
        <button type="button" class="btn" [disabled]="runner.busy()" (click)="closed.emit()">
          {{ (underway() ? 'Let the change go on' : 'Keep the current one') | t }}
        </button>
      </div>
    </form>
  `,
})
export class DatabasePassword implements AfterViewInit {
  private readonly api = inject(DatabaseApi);
  protected readonly runner = inject(MutationRunner);
  readonly environment = input.required<EnvironmentRef>();
  readonly databaseId = input.required<string>();
  readonly engine = input.required<string>();
  /** An ordinary change is under way: all that is left to ask is that it cuts. */
  readonly underway = input(false);
  /** A backup of it is under way, which such a change cannot go on beside. */
  readonly backingUp = input(false);
  /** The database as it is once the change is asked for. */
  readonly changed = output<Database>();
  readonly closed = output();
  private readonly options = viewChildren<ElementRef<HTMLInputElement>>('option');
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  private readonly waits = computed(() => this.backingUp() && waitsForBackups(this.engine()));
  protected readonly leakNow = computed(() => (this.waits() ? LEAK_CANCELS_NOW : LEAK_NOW));
  protected readonly choices = computed(() =>
    this.waits()
      ? [KEEP_WAITS, LEAK_CANCELS]
      : [keepsConnections(this.engine()) ? KEEP_OPEN : KEEP, LEAK],
  );
  protected readonly choice = signal<'keep' | 'leak'>('keep');
  protected readonly way = computed(() => (this.underway() ? 'leak' : this.choice()));
  protected readonly refusal = signal<string | null>(null);

  /** It opens below the fields of the page: the focus brings it into view. */
  ngAfterViewInit(): void {
    (this.options()[0] ?? this.heading()).nativeElement.focus();
  }

  protected async change(): Promise<void> {
    const [id, immediately] = [this.databaseId(), this.way() === 'leak'];
    this.refusal.set(null);
    const outcome = await this.runner.run({ rotate: id, immediately }, () =>
      this.api.rotatePassword(this.environment(), id, immediately),
    );
    if (outcome.ok) {
      this.changed.emit(outcome.value);
      return;
    }
    const known = refusalOf(this.runner.problemCode());
    if (!known) return;
    this.refusal.set(known);
    this.runner.reset();
  }
}
