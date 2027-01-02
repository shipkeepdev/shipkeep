import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  Injector,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { Icon } from '../shell/icon';
import { Count, T } from '../ui/i18n';
import { SELECT_PARTS } from '../ui/select';

import { type Finding, type PastedLine, readPasted, takePasted } from './variables-draft';
import { VariablesStore } from './variables-store';

const FINDINGS: Readonly<Record<Finding, string>> = {
  new: 'New',
  replaces: 'Replaces the current value',
  same: 'The same: nothing to change',
  database: 'Given by the database {database} already',
  empty: 'Empty: nothing to take',
};

/**
 * A pasted `.env`: it is read in this page, and what each line would do is said before any of it
 * joins the draft. The values are not shown again, and nothing is sent from here.
 */
@Component({
  selector: 'sk-variables-paste',
  imports: [Count, Icon, T, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card overflow-hidden" [attr.aria-label]="'Paste a .env' | t">
      @if (read(); as result) {
        <div
          class="flex flex-wrap items-center justify-between gap-3 border-b border-line2 px-[18px] py-[15px]"
        >
          <div #heading tabindex="-1" class="outline-none">
            <p class="m-0 text-[13px]" role="status">
              {{
                lines().length
                  | count: '{n} variable read in your .env' : '{n} variables read in your .env'
              }}
            </p>
            <p class="m-0 mt-0.5 text-[12px] text-mute2">
              {{ 'Read in this page. Nothing is sent yet.' | t }}
              @if (result.refused) {
                {{
                  result.refused
                    | count
                      : '{n} name was left out: capital letters, digits and _ only.'
                      : '{n} names were left out: capital letters, digits and _ only.'
                }}
              }
            </p>
          </div>
          <button type="button" class="btn btn-xs" (click)="again()">
            {{ 'Paste another text' | t }}
          </button>
        </div>
        <ul class="m-0 list-none p-0" role="list">
          @for (line of lines(); track line.name) {
            <li
              class="grid grid-cols-[minmax(0,1fr)] items-center gap-x-[18px] gap-y-1.5 border-t border-line2 px-[18px] py-[11px] text-[12.5px] first:border-t-0 @[700px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1.6fr)_170px]"
            >
              <span
                class="min-w-0 font-mono break-words"
                [class]="line.kind ? 'text-fg2' : 'text-dim'"
                >{{ line.name }}</span
              >
              <span [class.text-dim]="!line.kind">{{
                findings[line.finding] | t: { database: line.database ?? '' }
              }}</span>
              @if (choosable(line)) {
                <sk-select
                  [ariaLabel]="'What {name} becomes' | t: { name: line.name }"
                  [value]="line.kind ?? 'out'"
                  (valueChange)="choose(line, $event)"
                >
                  <sk-option value="secret" [label]="'Secret' | t" />
                  @if (!line.secret) {
                    <sk-option value="plain" [label]="'Plain value' | t" />
                  }
                  <sk-option value="out" [label]="'Left out' | t" />
                </sk-select>
              } @else {
                <span class="text-dim">{{ 'Left as it is' | t }}</span>
              }
            </li>
          }
        </ul>
        <div class="flex flex-wrap justify-end gap-2 border-t border-line2 px-[18px] py-3.5">
          <button type="button" class="btn btn-sm" (click)="closed.emit()">
            {{ 'Cancel' | t }}
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            [disabled]="!taken() || busy()"
            (click)="take()"
          >
            {{ taken() | count: 'Take {n} variable' : 'Take {n} variables' }}
          </button>
        </div>
      } @else {
        <div class="flex flex-col gap-2.5 p-[18px]">
          <label for="variables-env" class="text-[12.5px] text-fg3">{{
            'The content of your .env. It is read in this page, and nothing is sent before you save.'
              | t
          }}</label>
          <textarea
            #text
            id="variables-env"
            class="input min-h-[130px] resize-y font-mono text-[12px] leading-[1.6]"
            rows="6"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder="STRIPE_KEY=…"
            aria-describedby="variables-env-problem"
          ></textarea>
          <p id="variables-env-problem" class="field-error m-0" role="alert">
            {{
              (nothing() ? 'No variable was found in this text. Write one NAME=value a line.' : '')
                | t
            }}
          </p>
          <div class="flex flex-wrap justify-end gap-2">
            <button type="button" class="btn btn-sm" (click)="closed.emit()">
              {{ 'Cancel' | t }}
            </button>
            <button type="button" class="btn btn-sm btn-primary" (click)="look(text)">
              <sk-icon name="file-import" />{{ 'Read the variables' | t }}
            </button>
          </div>
        </div>
      }
    </section>
  `,
})
export class VariablesPaste {
  private readonly store = inject(VariablesStore);
  private readonly injector = inject(Injector);
  readonly closed = output();
  protected readonly findings = FINDINGS;
  /** A draft being saved takes nothing: the lines wait here. */
  protected readonly busy = this.store.busy;
  protected readonly read = signal<{ readonly refused: number } | null>(null);
  protected readonly lines = signal<readonly PastedLine[]>([]);
  protected readonly nothing = signal(false);
  protected readonly taken = computed(() => this.lines().filter(({ kind }) => kind).length);
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly field = viewChild<ElementRef<HTMLElement>>('text');

  constructor() {
    this.focus(this.field);
  }

  protected choosable({ finding }: PastedLine): boolean {
    return finding === 'new' || finding === 'replaces';
  }

  protected look(field: HTMLTextAreaElement): void {
    const { lines, refused } = readPasted(field.value, this.store.variables(), this.store.rows());
    this.nothing.set(!lines.length);
    if (!lines.length) return;
    field.value = '';
    this.lines.set(lines);
    this.read.set({ refused });
    this.focus(this.heading);
  }

  protected again(): void {
    this.read.set(null);
    this.lines.set([]);
    this.focus(this.field);
  }

  protected choose(line: PastedLine, chosen: unknown): void {
    const kind = chosen === 'secret' || chosen === 'plain' ? chosen : null;
    this.lines.update((lines) =>
      lines.map((one) => (one.name === line.name ? { ...one, kind } : one)),
    );
  }

  protected take(): void {
    if (this.busy()) return;
    this.store.take(
      takePasted(this.store.variables(), this.store.rows(), this.lines(), () => this.store.newId()),
    );
    this.closed.emit();
  }

  private focus(target: () => ElementRef<HTMLElement> | undefined): void {
    afterNextRender(() => target()?.nativeElement.focus(), { injector: this.injector });
  }
}
