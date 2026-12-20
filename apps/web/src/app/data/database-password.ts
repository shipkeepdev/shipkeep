import {
  type AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  inject,
  input,
  output,
  signal,
  viewChildren,
} from '@angular/core';

import { type EnvironmentRef } from '../delivery/delivery-api';
import { MutationRunner } from '../identity/mutation-runner';
import { T } from '../ui/i18n';

import { type Database, DatabaseApi } from './database-api';
import { refusalOf } from './database-view';

/** The two ways to change a password, each with what the linked apps go through. */
const CHOICES = [
  {
    k: 'keep',
    label: 'Without cutting the linked apps',
    hint: 'The old password works until each of them has been deployed again with the new one.',
  },
  {
    k: 'leak',
    label: 'It leaked',
    hint: 'The old password is refused at once. Linked apps are without the database until they have been deployed again, which starts right after.',
  },
] as const;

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
      <h3 id="password-title" class="text-[15px] font-medium">{{ 'Change the password' | t }}</h3>
      @if (refusal() ?? runner.problem(); as problem) {
        <div class="alert" role="alert">{{ problem | t }}</div>
      }
      <fieldset class="m-0 flex flex-col gap-3 border-0 p-0">
        <legend class="sr-only">{{ 'How to change it' | t }}</legend>
        @for (one of choices; track one.k) {
          <label class="flex cursor-pointer items-start gap-2.5" [attr.for]="'password-' + one.k">
            <input
              #option
              type="radio"
              name="password-choice"
              class="mt-[3px]"
              [id]="'password-' + one.k"
              [checked]="choice() === one.k"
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
      <div class="flex flex-wrap gap-2.5">
        <button
          type="submit"
          class="btn"
          [class.btn-primary]="choice() === 'keep'"
          [class.btn-danger]="choice() === 'leak'"
          [disabled]="runner.busy() || !!runner.cooldown()"
        >
          {{ (runner.busy() ? 'Changing…' : 'Change the password') | t }}
        </button>
        <button type="button" class="btn" [disabled]="runner.busy()" (click)="closed.emit()">
          {{ 'Keep the current one' | t }}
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
  /** The database as it is once the change is asked for. */
  readonly changed = output<Database>();
  readonly closed = output();
  private readonly options = viewChildren<ElementRef<HTMLInputElement>>('option');
  protected readonly choices = CHOICES;
  protected readonly choice = signal<(typeof CHOICES)[number]['k']>('keep');
  protected readonly refusal = signal<string | null>(null);

  /** It opens below the fields of the page: the focus brings it into view. */
  ngAfterViewInit(): void {
    this.options()[0]?.nativeElement.focus();
  }

  protected async change(): Promise<void> {
    const [id, immediately] = [this.databaseId(), this.choice() === 'leak'];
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
