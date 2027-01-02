import {
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';

import { Icon } from '../shell/icon';
import { Count, T } from '../ui/i18n';
import { Reveal } from '../ui/reveal';
import { SecretText, secretValue } from '../ui/secret-text';
import { SELECT_PARTS } from '../ui/select';

import { inputText } from './field-text';
import {
  type DraftVariable,
  emptyVariable,
  fillIn,
  readEnvFile,
  unanswered,
  VARIABLE_NAME,
  type VariableSource,
} from './launch-draft';
import { LaunchStore } from './launch-store';

/**
 * The variables of the application, each with where its value comes from. A whole `.env` can be
 * pasted: it is read here, and only the values kept leave the browser, with the confirmation.
 */
@Component({
  selector: 'sk-launch-variables',
  imports: [Count, Icon, Reveal, SecretText, T, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card px-5 pt-4 pb-4" aria-labelledby="variables-title">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id="variables-title" class="card-title">{{ 'Variables' | t }}</h2>
        <button
          #opener
          type="button"
          class="btn btn-xs ml-auto"
          [attr.aria-expanded]="pasting()"
          (click)="pasting.set(!pasting())"
        >
          <sk-icon name="file-import" />{{ 'Paste a .env' | t }}
        </button>
      </div>
      <p class="mt-1.5 text-[12.5px] leading-normal text-mute2">
        {{
          (configured()
            ? 'Its shipkeep.yml names these secrets. Their values are kept encrypted here, never in the repository.'
            : 'A secret is kept encrypted here, never in the repository. A plain value is written in shipkeep.yml, where everybody who reads the file sees it.'
          ) | t
        }}
      </p>

      @if (pasting()) {
        <div class="mt-3 flex flex-col gap-2.5 rounded-xl border border-line p-3.5">
          <label for="launch-env" class="text-[12px] text-fg3">{{
            'The content of your .env. It is read in this page, and sent only when you deploy.' | t
          }}</label>
          <textarea
            #env
            id="launch-env"
            class="input min-h-[110px] resize-y font-mono text-[12px] leading-[1.6]"
            rows="5"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder="STRIPE_KEY=…"
          ></textarea>
          <div class="flex flex-wrap gap-2">
            <button type="button" class="btn btn-sm btn-primary" (click)="paste(env)">
              {{ 'Fill in the variables' | t }}
            </button>
            <button type="button" class="btn btn-sm" (click)="closePaste()">
              {{ 'Cancel' | t }}
            </button>
          </div>
        </div>
      }
      <div role="status">
        @if (pasted(); as p) {
          <p class="mt-3 text-[12.5px] text-fg2">
            {{ p.filled | count: '{n} variable filled in.' : '{n} variables filled in.' }}
            @if (p.refused) {
              {{
                p.refused
                  | count
                    : '{n} name was left out: capital letters, digits and _ only.'
                    : '{n} names were left out: capital letters, digits and _ only.'
              }}
            }
          </p>
        }
      </div>

      @if (variables().length) {
        <ul class="m-0 mt-3 list-none border-t border-line2 p-0">
          @for (variable of variables(); track variable.name) {
            @let id = 'launch-variable-' + variable.name;
            @let stored = isStored(variable);
            <li
              class="grid items-center gap-x-3 gap-y-2 border-b border-line2 py-2.5 last:border-b-0 max-sm:grid-cols-[minmax(0,1fr)_auto]"
              [class]="
                removable()
                  ? 'grid-cols-[minmax(0,1.1fr)_130px_minmax(0,1.5fr)_28px]'
                  : 'grid-cols-[minmax(0,1.1fr)_130px_minmax(0,1.5fr)]'
              "
            >
              <label
                class="min-w-0 font-mono text-[12.5px] break-words"
                [class.text-dim]="variable.source === 'out'"
                [attr.for]="id"
                >{{ variable.name }}</label
              >
              @if (variable.required) {
                <span class="text-[12px] text-mute2">{{ 'Secret' | t }}</span>
              } @else {
                <sk-select
                  compact
                  [ariaLabel]="'Where {name} comes from' | t: { name: variable.name }"
                  [value]="variable.source"
                  (valueChange)="setSource(variable, $event)"
                >
                  <sk-option value="secret" [label]="'Secret' | t" />
                  <sk-option value="plain" [label]="'Plain value' | t" />
                  @if (databases().length) {
                    <sk-option value="database" [label]="'Database' | t" />
                  }
                  <sk-option value="out" [label]="'Left out' | t" />
                </sk-select>
              }
              <div class="min-w-0 max-sm:col-span-2">
                @if (stored) {
                  <p class="flex items-center gap-1.5 text-[12.5px] text-mute2" [id]="id">
                    <sk-icon name="check" class="text-green" />{{
                      'The environment has it already' | t
                    }}
                  </p>
                } @else if (variable.source === 'secret') {
                  <sk-reveal>
                    <textarea
                      skSecretText
                      [id]="id"
                      class="input py-2 font-mono text-[12.5px]"
                      [value]="variable.value"
                      (input)="change(variable, { value: inputText($event) })"
                    ></textarea>
                  </sk-reveal>
                } @else if (variable.source === 'plain') {
                  <input
                    [id]="id"
                    class="input py-2 font-mono text-[12.5px]"
                    autocomplete="off"
                    autocapitalize="none"
                    spellcheck="false"
                    [value]="variable.value"
                    (input)="change(variable, { value: inputText($event) })"
                  />
                } @else if (variable.source === 'database') {
                  <sk-select
                    mono
                    [id]="id"
                    [placeholder]="'Choose a database' | t"
                    [value]="variable.database || null"
                    (valueChange)="setDatabase(variable, $event)"
                  >
                    @for (database of databases(); track database) {
                      <sk-option [value]="database" [label]="database" />
                    }
                  </sk-select>
                } @else {
                  <p class="text-[12.5px] text-dim" [id]="id">
                    {{ 'The application does not get it' | t }}
                  </p>
                }
              </div>
              @if (variable.added) {
                <button
                  type="button"
                  class="grid size-7 place-items-center rounded-md text-dim hover:text-fg max-sm:col-start-2 max-sm:row-start-1 max-sm:hidden"
                  [attr.aria-label]="'Remove {name}' | t: { name: variable.name }"
                  (click)="remove(variable)"
                >
                  <sk-icon name="x" class="text-[15px]" />
                </button>
              }
            </li>
          }
        </ul>
      }
      @if (empty() > 1 && !configured()) {
        <button type="button" class="btn btn-xs mt-3" (click)="leaveOut()">
          {{ empty() | count: 'Leave out the empty one' : 'Leave out the {n} empty ones' }}
        </button>
      }

      @if (!configured()) {
        <form
          class="mt-3 flex flex-wrap items-center gap-2"
          (submit)="$event.preventDefault(); add(name)"
        >
          <label class="sr-only" for="launch-new-variable">{{ 'Name of a variable' | t }}</label>
          <input
            #name
            id="launch-new-variable"
            class="input w-[220px] py-2 font-mono text-[12.5px] max-sm:w-auto max-sm:min-w-0 max-sm:flex-1"
            placeholder="DATABASE_URL"
            maxlength="128"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            [attr.aria-invalid]="refused() ? 'true' : null"
            aria-describedby="launch-new-variable-error"
            (input)="refused.set(null)"
          />
          <button type="submit" class="btn btn-sm">
            <sk-icon name="plus" />{{ 'Add a variable' | t }}
          </button>
          <p id="launch-new-variable-error" class="field-error mt-0 basis-full" role="alert">
            {{ refused() | t }}
          </p>
        </form>
      }
    </section>
  `,
})
export class LaunchVariables {
  private readonly store = inject(LaunchStore);
  /** The repository's own shipkeep.yml names them: only their values are asked. */
  readonly configured = input(false);
  protected readonly inputText = inputText;
  protected readonly variables = computed(() => this.store.draft().variables);
  protected readonly databases = computed(() => this.store.facts().databases);
  protected readonly removable = computed(() => this.variables().some(({ added }) => added));
  protected readonly empty = computed(
    () => this.variables().filter((one) => unanswered(one, this.store.facts())).length,
  );
  protected readonly pasting = signal(false);
  protected readonly pasted = signal<{ filled: number; refused: number } | null>(null);
  protected readonly refused = signal<string | null>(null);

  private readonly opener = viewChild.required<ElementRef<HTMLElement>>('opener');
  private readonly newName = viewChild<ElementRef<HTMLElement>>('name');

  /** What had the focus goes with the form: it is back on the button that opened it. */
  protected closePaste(): void {
    this.pasting.set(false);
    this.opener().nativeElement.focus();
  }

  protected isStored({ name, source }: DraftVariable): boolean {
    return source === 'secret' && this.store.facts().secrets.has(name);
  }

  protected change({ name }: DraftVariable, change: Partial<DraftVariable>): void {
    this.store.answer({
      variables: this.variables().map((one) => (one.name === name ? { ...one, ...change } : one)),
    });
  }

  protected setSource(variable: DraftVariable, chosen: unknown): void {
    const source = chosen as VariableSource;
    const databases = this.databases();
    this.change(variable, {
      source,
      // Only a secret's field shows the line break that its value may end with.
      ...(source === 'plain' ? { value: secretValue(variable.value) } : {}),
      // The only one there is, once a person says that it comes from a database.
      ...(source === 'database' && databases.length === 1 ? { database: databases[0] } : {}),
    });
  }

  protected setDatabase(variable: DraftVariable, database: unknown): void {
    if (typeof database === 'string') this.change(variable, { database });
  }

  protected remove({ name }: DraftVariable): void {
    this.store.answer({ variables: this.variables().filter((one) => one.name !== name) });
    this.newName()?.nativeElement.focus();
  }

  protected leaveOut(): void {
    const facts = this.store.facts();
    this.store.answer({
      variables: this.variables().map((one) =>
        unanswered(one, facts) ? { ...one, source: 'out' } : one,
      ),
    });
  }

  protected add(field: HTMLInputElement): void {
    const name = field.value.trim();
    const problem = !VARIABLE_NAME.test(name)
      ? 'A variable has a name in capital letters, digits and _, not starting with a digit.'
      : this.variables().some((one) => one.name === name)
        ? 'This variable is in the list already.'
        : name === 'PORT' && this.store.proposal()?.portVariable
          ? 'PORT follows the port above.'
          : null;
    this.refused.set(problem);
    if (problem) return;
    this.store.answer({
      variables: [...this.variables(), { ...emptyVariable(name), added: true }],
    });
    field.value = '';
  }

  protected paste(field: HTMLTextAreaElement): void {
    const { values, refused } = readEnvFile(field.value);
    const own = new Map(values);
    if (this.store.proposal()?.portVariable) own.delete('PORT');
    const before = new Map(this.variables().map((one) => [one.name, one]));
    const variables = fillIn(this.variables(), own, !this.configured());
    this.store.answer({ variables });
    this.pasted.set({
      filled: variables.filter((one) => before.get(one.name) !== one).length,
      refused,
    });
    field.value = '';
    this.closePaste();
  }
}
