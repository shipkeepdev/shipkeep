import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';

import { Icon } from '../shell/icon';
import { Count, I18n, T, type TextValues } from '../ui/i18n';

import { DiffView } from './diff-view';
import { VariablesPhrase } from './variables-phrase';
import { type Stage, VariablesStore } from './variables-store';

/** How the application's shipkeep.yml is written: in Shipkeep, or in its repository. */
export type Writing = 'here' | 'commit' | 'pull_request';

interface Phrase {
  readonly text: string;
  readonly names: readonly string[];
}
interface Step {
  readonly key: 'values' | 'file' | 'deploy';
  readonly phrases: readonly Phrase[];
  /** How the file is written, after its last sentence. */
  readonly how?: string;
}

const STEP_OF: Readonly<Record<Stage, Step['key'] | null>> = {
  checking: null,
  storing: 'values',
  writing: 'file',
  waiting: 'deploy',
  deploying: 'deploy',
};
const STAGES: Readonly<Record<Stage, string>> = {
  checking: 'Checking the changes…',
  storing: 'Encrypting the values…',
  writing: 'Writing shipkeep.yml…',
  waiting: 'Committed. Waiting for GitHub to announce it…',
  deploying: 'Asking for the deployment…',
};

/** The changes that are not in service yet, and the steps that bring them there. */
@Component({
  selector: 'sk-variables-steps',
  imports: [Count, DiffView, Icon, T, VariablesPhrase],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="card grid gap-x-7 gap-y-4 border-ctl2 px-5 py-[18px] @[700px]:grid-cols-[minmax(0,1fr)_auto] @[700px]:items-end"
      aria-labelledby="variables-steps-title"
    >
      <div>
        <h3 id="variables-steps-title" class="m-0 mb-2.5 text-[14px] font-medium">
          {{
            store.plan().count
              | count: '{n} change, not in service yet' : '{n} changes, not in service yet'
          }}
        </h3>
        @if (store.problems().size) {
          <p class="m-0 text-[12.5px] text-rose" role="alert">
            {{ 'Correct the fields in red first: nothing was sent.' | t }}
          </p>
        } @else {
          <ol class="m-0 grid list-none gap-2 p-0 text-[12.5px] text-fg2" role="list">
            @for (step of steps(); track step.key; let index = $index) {
              <li class="flex items-baseline gap-[9px]">
                <span
                  class="grid size-[18px] flex-none -translate-y-px place-items-center rounded-full border text-[10px]"
                  [class]="
                    index === running()
                      ? 'border-fg text-fg'
                      : index < running()
                        ? 'border-green text-green'
                        : 'border-ctl2 text-mute'
                  "
                  aria-hidden="true"
                >
                  @if (index < running()) {
                    <sk-icon name="check" />
                  } @else {
                    {{ index + 1 }}
                  }
                </span>
                <span class="min-w-0">
                  @for (phrase of step.phrases; track phrase.text; let last = $last) {
                    <sk-variables-phrase
                      [class.block]="step.phrases.length > 1"
                      [text]="phrase.text"
                      [names]="phrase.names"
                      [values]="values()"
                      [after]="last ? (step.how ?? '') : ''"
                    />
                  }
                  @if (step.key === 'file' && !store.lines()) {
                    <button
                      type="button"
                      class="ml-1.5 min-h-6 cursor-pointer text-mute underline underline-offset-2 hover:text-fg disabled:cursor-not-allowed disabled:no-underline"
                      [disabled]="off()"
                      (click)="store.showLines()"
                    >
                      {{ 'See the lines' | t }}
                    </button>
                  }
                </span>
              </li>
            }
          </ol>
        }
      </div>
      <div class="flex flex-wrap justify-end gap-2 max-[520px]:flex-col-reverse">
        <button type="button" class="btn" [disabled]="store.busy()" (click)="store.discard()">
          {{ 'Cancel' | t }}
        </button>
        @if (deploys() && !pushes()) {
          <button type="button" class="btn" [disabled]="off()" (click)="save(false)">
            {{ 'Save only' | t }}
          </button>
        }
        <button type="button" class="btn btn-primary" [disabled]="off()" (click)="save(true)">
          <sk-icon [name]="deploys() ? 'rocket' : 'git-pull-request'" />{{
            (deploys() ? 'Save and deploy' : 'Save and open a pull request') | t
          }}
        </button>
      </div>

      @if (store.lines(); as lines) {
        <div class="min-w-0 overflow-hidden rounded-xl border border-line @[700px]:col-span-full">
          <p
            class="m-0 flex flex-wrap justify-between gap-x-3 border-b border-line2 px-3.5 py-2 text-[11.5px] text-dim"
          >
            <span class="font-mono text-fg2">shipkeep.yml</span>
            <span>{{ 'The values of the secrets are never in it' | t }}</span>
          </p>
          @if (lines.length) {
            <sk-diff [lines]="lines" [label]="'Configuration changes' | t" />
          } @else {
            <p class="m-0 px-3.5 py-3 text-[12.5px] text-mute">
              {{ 'The file says it already: there is nothing to write.' | t }}
            </p>
          }
        </div>
      }

      @if (store.others().length) {
        <fieldset
          class="m-0 grid min-w-0 gap-3 border-0 border-t border-line2 p-0 pt-3.5 @[700px]:col-span-full"
        >
          <legend class="sr-only">{{ 'Other applications to deploy' | t }}</legend>
          @for (other of store.others(); track other.id) {
            <label class="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                class="check mt-px"
                [checked]="!left().has(other.id)"
                [disabled]="store.busy()"
                (change)="toggle(other.id)"
              />
              <span class="text-[12.5px] text-fg2">
                {{ 'Deploy {name} too' | t: { name: other.name } }}
                <span class="mt-0.5 block text-[11.5px] text-mute2">
                  <sk-variables-phrase
                    text="It uses {names}. Otherwise it keeps the old value until its next deployment."
                    [names]="other.secrets"
                  />
                </span>
              </span>
            </label>
          }
        </fieldset>
      }

      <p
        role="status"
        [class]="status() ? 'm-0 text-[12.5px] text-mute @[700px]:col-span-full' : 'sr-only'"
      >
        {{ status() }}
      </p>
      @if (store.failure().length) {
        <div class="alert flex-col @[700px]:col-span-full" role="alert">
          @for (message of store.failure(); track $index) {
            <span>{{ message.text | t: message.values }}</span>
          }
        </div>
      }
    </section>
  `,
})
export class VariablesSteps {
  protected readonly store = inject(VariablesStore);
  private readonly i18n = inject(I18n);
  readonly application = input.required<string>();
  readonly branch = input('');
  readonly writing = input.required<Writing>();
  /** A push deploys nothing by itself: the environment is protected, or in maintenance. */
  readonly held = input(false);

  protected readonly values = computed((): TextValues => ({
    application: this.application(),
    branch: this.branch(),
  }));
  private readonly file = computed(() => {
    const { named, written, removed } = this.store.plan().file;
    return named.length + written.length + removed.length > 0;
  });
  /** What is saved here can be deployed from here: only a pull request waits for someone. */
  protected readonly deploys = computed(() => !this.file() || this.writing() !== 'pull_request');
  /** Writing the file is pushing it, which deploys: there is no saving without it. */
  protected readonly pushes = computed(
    () => this.file() && this.writing() === 'commit' && !this.held(),
  );
  protected readonly steps = computed((): readonly Step[] => {
    const { stored, file } = this.store.plan();
    const several = file.named.length > 1;
    const phrases: readonly Phrase[] = [
      {
        text: several
          ? 'Add the names {names} to shipkeep.yml'
          : 'Add the name {names} to shipkeep.yml',
        names: file.named,
      },
      { text: 'Write {names} in shipkeep.yml', names: file.written },
      { text: 'Remove {names} from shipkeep.yml', names: file.removed },
    ].filter(({ names }) => names.length);
    return [
      ...(stored.length
        ? [
            {
              key: 'values',
              phrases: [{ text: 'Encrypt {names} in Shipkeep', names: stored }],
            } as const,
          ]
        : []),
      ...(phrases.length
        ? [
            {
              key: 'file',
              phrases,
              ...(this.writing() === 'here'
                ? {}
                : {
                    how:
                      this.writing() === 'commit'
                        ? ', by a commit on {branch}'
                        : ', in a pull request into {branch}',
                  }),
            } as const,
          ]
        : []),
      { key: 'deploy', phrases: [{ text: this.deployment(), names: [] }] },
    ];
  });
  protected readonly running = computed(() => {
    const stage = this.store.stage();
    const key = stage && STEP_OF[stage];
    return key ? this.steps().findIndex((step) => step.key === key) : -1;
  });
  protected readonly status = computed(() => {
    const stage = this.store.stage();
    const wait = this.store.runner.cooldown();
    if (stage) return this.i18n.t(STAGES[stage]);
    return wait ? this.i18n.t('Try again in {s} seconds.', { s: wait }) : '';
  });
  protected readonly off = computed(
    () => this.store.busy() || !!this.store.runner.cooldown() || !this.store.plan().count,
  );
  /** The other applications that someone leaves as they are. */
  protected readonly left = signal<ReadonlySet<string>>(new Set());

  protected toggle(id: string): void {
    this.left.update((left) => {
      const next = new Set(left);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  protected save(deploy: boolean): void {
    void this.store.save({
      deploy,
      held: this.held(),
      others: this.store
        .others()
        .map(({ id }) => id)
        .filter((id) => !this.left().has(id)),
    });
  }

  private deployment(): string {
    if (!this.deploys())
      return this.held()
        ? 'Merge it on GitHub, then press Deploy'
        : 'Merging it on GitHub deploys {application} with these values';
    return this.pushes()
      ? 'Its push deploys {application} with these values'
      : 'Deploy {application} with these values';
  }
}
