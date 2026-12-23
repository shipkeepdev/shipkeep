import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { type ShipkeepConfig } from '@shipkeep/config-schema';

import { BlockView } from '../dashboard/block-view';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { IssueText } from '../ui/config-issue';
import { Count, I18n, T } from '../ui/i18n';
import { instanceIds } from '../ui/instance-ids';
import { Select, SelectOption } from '../ui/select';

import { APP_SECTIONS, type SectionCopy } from './application-design';
import {
  type ConfigField,
  type FieldIssue,
  type FieldValue,
  type Pair,
  type PlacedField,
  sectionFields,
} from './config-form';
import { ConfigFormsStore } from './config-forms-store';
import { ConfigurationEditorStore } from './configuration-editor-store';
import { type Application, type EnvironmentRef } from './delivery-api';
import { DiffView } from './diff-view';
import { RepositoryConfigStore } from './repository-config-store';

/**
 * A configuration section of an application: what its shipkeep.yml says, and, on Edit, a form of it.
 * One draft goes through every section, and is reviewed as the lines it changes in the file before
 * it is saved, committed or proposed: the file stays the only source of truth. It stays in the page
 * while the section changes, and the sections with a content of their own are projected into it.
 */
@Component({
  selector: 'sk-config-forms',
  imports: [BlockView, Count, DiffView, Icon, IssueText, RouterLink, Select, SelectOption, T],
  providers: [MutationRunner, ConfigurationEditorStore, RepositoryConfigStore, ConfigFormsStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-3.5' },
  template: `
    <div class="flex flex-wrap items-end justify-between gap-4">
      <div>
        <div class="flex flex-wrap items-center gap-2.5">
          <span class="sec-title">{{ copy().title | t }}</span>
        </div>
        <div class="sec-desc max-w-[620px]">{{ copy().desc | t }}</div>
      </div>
      @if (!own() && !forms.editing()) {
        <div class="flex flex-wrap gap-2">
          <a
            class="btn btn-sm"
            [class.btn-primary]="!editable()"
            [routerLink]="[]"
            [queryParams]="{ tab: 'config', section: 'yml' }"
            >{{ 'Edit shipkeep.yml' | t }}</a
          >
          @if (editable()) {
            <button #edit class="btn btn-sm btn-primary" type="button" (click)="start()">
              {{ 'Edit settings' | t }}
            </button>
          }
        </div>
      }
    </div>

    @if (!forms.editing() && savedIn() === section()) {
      @if (forms.written(); as written) {
        <div
          #result
          class="alert alert-ok flex-wrap items-center justify-between"
          role="status"
          tabindex="-1"
        >
          <span>
            @if (written.via === 'pull_request') {
              {{
                'Pull request #{number} opened. Merging it into {branch} deploys the change, unless the environment is protected.'
                  | t: { number: written.number ?? 0, branch: branch() }
              }}
            } @else {
              {{
                'Committed to {branch}. Its push deploys the change, unless the environment is protected.'
                  | t: { branch: branch() }
              }}
            }
          </span>
          <a class="btn btn-sm" [href]="written.url" rel="noopener"
            ><sk-icon name="external-link" />{{ 'Open on GitHub' | t }}</a
          >
        </div>
      } @else {
        <div #result class="alert alert-ok" role="status" tabindex="-1">
          {{ 'Configuration saved. Deploy when you are ready to apply it.' | t }}
        </div>
      }
    }

    @if (forms.editing()) {
      @if (forms.unread()) {
        <div class="alert flex-wrap items-center justify-between" role="alert">
          <span>{{ 'The file could not be read from the repository.' | t }}</span>
          <button class="btn btn-sm" type="button" (click)="forms.readAgain()">
            {{ 'Try again' | t }}
          </button>
        </div>
      } @else if (forms.invalid()) {
        <div class="note note-ours flex-wrap items-center" role="status">
          <span class="min-w-[200px] flex-1">{{
            'The file in the repository is not a valid configuration, so no form can start from it.'
              | t
          }}</span>
          <a
            class="btn btn-xs"
            [routerLink]="[]"
            [queryParams]="{ tab: 'config', section: 'yml' }"
            >{{ 'Correct shipkeep.yml' | t }}</a
          >
        </div>
      } @else if (!forms.base()) {
        <p class="note m-0" role="status">{{ 'Reading the file in the repository…' | t }}</p>
      }
    }

    @if (fields().length) {
      <form
        class="card px-5 py-1.5"
        [attr.aria-label]="copy().title | t"
        (submit)="$event.preventDefault(); review()"
      >
        @for (field of fields(); track field.path) {
          @let id = idOf(field);
          @let problems = issuesOf(field);
          @let described = describedBy(field, problems);
          <div
            class="field-row"
            [class.items-start]="field.kind === 'list' || field.kind === 'pairs'"
          >
            <div>
              @if (field.kind === 'list' || field.kind === 'pairs') {
                <div class="field-label" [id]="id + '-label'">{{ field.label | t }}</div>
              } @else {
                <label class="field-label block" [id]="id + '-label'" [attr.for]="id">{{
                  field.label | t
                }}</label>
              }
              @if (field.hint; as hint) {
                <div class="field-hint" [id]="id + '-hint'">{{ hint | t }}</div>
              }
            </div>
            <div class="flex min-w-0 flex-col gap-2">
              @switch (field.kind) {
                @case ('toggle') {
                  <button
                    class="toggle"
                    type="button"
                    role="switch"
                    [id]="id"
                    [attr.aria-checked]="forms.value(field) === true"
                    [attr.aria-label]="field.label | t"
                    [attr.aria-describedby]="described"
                    [disabled]="busy()"
                    (click)="forms.set(field, forms.value(field) !== true)"
                  ></button>
                }
                @case ('choice') {
                  <sk-select
                    mono
                    [id]="id"
                    [value]="forms.value(field)"
                    [disabled]="busy()"
                    [ariaDescribedby]="described"
                    [ariaInvalid]="problems.length > 0"
                    (valueChange)="choose(field, $event)"
                  >
                    @for (option of field.options; track option.value) {
                      <sk-option [value]="option.value" [label]="option.label" />
                    }
                  </sk-select>
                }
                @case ('list') {
                  <div
                    class="flex flex-col gap-2"
                    role="group"
                    [attr.aria-labelledby]="id + '-label'"
                    [attr.aria-describedby]="described"
                  >
                    @for (item of items(field); track $index) {
                      <div class="flex items-center gap-2">
                        <input
                          #line
                          class="input font-mono"
                          type="text"
                          spellcheck="false"
                          autocomplete="off"
                          autocapitalize="off"
                          [id]="id + '-' + $index"
                          [value]="item"
                          [readOnly]="busy()"
                          [placeholder]="field.placeholder ?? ''"
                          [attr.aria-label]="
                            '{field}, line {n}' | t: { field: (field.label | t), n: $index + 1 }
                          "
                          [attr.aria-invalid]="atFault(problems, items(field), $index) || null"
                          (input)="setItem(field, $index, line.value)"
                        />
                        <button
                          class="btn btn-xs shrink-0"
                          type="button"
                          [disabled]="busy()"
                          [attr.aria-label]="
                            'Remove {name}'
                              | t: { name: item || ('line {n}' | t: { n: $index + 1 }) }
                          "
                          (click)="removeLine(field, $index)"
                        >
                          <sk-icon name="x" />
                        </button>
                      </div>
                    }
                    <button
                      class="btn btn-xs self-start"
                      type="button"
                      [id]="id + '-add'"
                      [disabled]="busy()"
                      (click)="addItem(field)"
                    >
                      <sk-icon name="plus" />{{ field.add ?? '' | t }}
                    </button>
                  </div>
                }
                @case ('pairs') {
                  <div
                    class="flex flex-col gap-2"
                    role="group"
                    [attr.aria-labelledby]="id + '-label'"
                    [attr.aria-describedby]="described"
                  >
                    @for (pair of pairs(field); track $index) {
                      <div class="flex items-center gap-2">
                        <input
                          #key
                          class="input min-w-0 flex-[2] font-mono"
                          type="text"
                          spellcheck="false"
                          autocomplete="off"
                          autocapitalize="off"
                          [id]="id + '-' + $index"
                          [value]="pair[0]"
                          [readOnly]="busy()"
                          [placeholder]="'Name' | t"
                          [attr.aria-label]="
                            '{field}, name of line {n}'
                              | t: { field: (field.label | t), n: $index + 1 }
                          "
                          [attr.aria-invalid]="atFault(problems, pairs(field), $index) || null"
                          (input)="setPair(field, $index, [key.value, pair[1]])"
                        />
                        <input
                          #entry
                          class="input min-w-0 flex-[3] font-mono"
                          type="text"
                          spellcheck="false"
                          autocomplete="off"
                          autocapitalize="off"
                          [value]="pair[1]"
                          [readOnly]="busy()"
                          [placeholder]="'Value' | t"
                          [attr.aria-label]="
                            '{field}, value of line {n}'
                              | t: { field: (field.label | t), n: $index + 1 }
                          "
                          (input)="setPair(field, $index, [pair[0], entry.value])"
                        />
                        <button
                          class="btn btn-xs shrink-0"
                          type="button"
                          [disabled]="busy()"
                          [attr.aria-label]="
                            'Remove {name}'
                              | t: { name: pair[0] || ('line {n}' | t: { n: $index + 1 }) }
                          "
                          (click)="removeLine(field, $index)"
                        >
                          <sk-icon name="x" />
                        </button>
                      </div>
                    }
                    <button
                      class="btn btn-xs self-start"
                      type="button"
                      [id]="id + '-add'"
                      [disabled]="busy()"
                      (click)="addPair(field)"
                    >
                      <sk-icon name="plus" />{{ field.add ?? '' | t }}
                    </button>
                  </div>
                }
                @default {
                  <input
                    #text
                    class="input font-mono"
                    type="text"
                    spellcheck="false"
                    autocomplete="off"
                    autocapitalize="off"
                    [id]="id"
                    [value]="forms.value(field)"
                    [readOnly]="busy()"
                    [placeholder]="field.placeholder ?? ''"
                    [attr.inputmode]="field.numeric ? 'numeric' : null"
                    [attr.aria-invalid]="problems.length > 0 || null"
                    [attr.aria-describedby]="described"
                    (input)="forms.set(field, text.value)"
                  />
                }
              }
              @if (problems.length) {
                <div
                  class="flex scroll-mb-32 flex-col gap-1 text-[12px] text-danger"
                  data-reason
                  [id]="id + '-error'"
                >
                  @for (problem of problems; track $index) {
                    <span>
                      @if (problem.at) {
                        <span class="font-mono">{{ problem.at }}</span
                        >&nbsp;
                      }
                      {{ problem.message | issue }}</span
                    >
                  }
                </div>
              }
            </div>
          </div>
        }
        <!-- Enter in a field reviews the changes. -->
        <button class="sr-only" type="submit" tabindex="-1" aria-hidden="true"></button>
      </form>
    } @else {
      @for (block of copy().blocks; track $index) {
        <sk-block [block]="block" />
      }
    }

    <ng-content />

    @if (forms.editing()) {
      @if (elsewhere().length) {
        <div class="alert flex-col" role="alert">
          <span>{{ 'Fix these configuration errors:' | t }}</span>
          <ul class="m-0 flex list-disc flex-col gap-1 pl-5">
            @for (issue of elsewhere(); track $index) {
              <li>
                @if (issue.section) {
                  <a
                    class="underline underline-offset-2"
                    [routerLink]="[]"
                    [queryParams]="{ tab: 'config', section: issue.section }"
                    >{{ sectionLabel(issue.section) | t }}, {{ issue.field?.label ?? '' | t }}</a
                  >
                }
                @if (issue.at) {
                  <code class="font-mono">{{ issue.at }}</code>
                }
                {{ issue.message | issue }}
              </li>
            }
          </ul>
        </div>
      }
      @if (forms.conflict()) {
        <div class="alert flex-wrap items-center justify-between" role="alert">
          <span>{{
            (forms.repository()
              ? 'The file changed in the repository since you opened it. Your changes have been kept.'
              : 'The configuration changed since you opened it. Your changes have been kept.'
            ) | t
          }}</span>
          <button
            class="btn btn-sm"
            type="button"
            [disabled]="busy() || !!forms.runner.cooldown()"
            (click)="forms.reload()"
          >
            {{ 'Load latest version' | t }}
          </button>
        </div>
      }
      @if (forms.runner.problem(); as problem) {
        <p class="alert m-0" role="alert">{{ problem | t }}</p>
      }
      @if (forms.reloaded(); as left) {
        <p class="note m-0" role="status">
          @if (left.length) {
            {{
              'Latest version loaded. These changes no longer apply to it and were left out: {names}.'
                | t: { names: namesOf(left) }
            }}
          } @else {
            {{ 'Latest version loaded, with your changes on it. Review them again.' | t }}
          }
        </p>
      } @else if (forms.notice()) {
        <p class="note m-0" role="status">{{ forms.notice() ?? '' | t }}</p>
      }
      @if (forms.lines().length) {
        <div class="card overflow-hidden">
          <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3.5 pt-3 pb-2">
            <span class="text-[12.5px] font-medium">{{
              (forms.repository() ? 'Changes to write' : 'Changes to save') | t
            }}</span>
            <span class="text-[11.5px] text-dim">{{
              (forms.repository()
                ? '− In the repository · + Written'
                : '− Current version · + Your draft'
              ) | t
            }}</span>
          </div>
          <sk-diff [lines]="forms.lines()" [label]="'Configuration changes' | t" />
          <div class="flex flex-wrap items-center gap-2 border-t border-line2 px-3.5 py-3">
            <button
              #save
              class="btn btn-sm btn-primary"
              type="button"
              [disabled]="
                busy() ||
                forms.conflict() ||
                !!forms.runner.cooldown() ||
                forms.runner.restartRequired()
              "
              (click)="confirm()"
            >
              @if (busy()) {
                {{ (forms.repository() ? 'Writing…' : 'Saving…') | t }}
              } @else if (!forms.repository()) {
                {{ 'Save configuration' | t }}
              } @else if (forms.preview()?.writeMode === 'commit') {
                {{ 'Commit to {branch}' | t: { branch: branch() } }}
              } @else {
                {{ 'Open a pull request' | t }}
              }
            </button>
            <button class="btn btn-sm" type="button" [disabled]="busy()" (click)="back()">
              {{ 'Back to editing' | t }}
            </button>
            <span class="min-w-[220px] flex-1 text-[12px] text-mute2">{{
              consequence() | t: { branch: branch() }
            }}</span>
          </div>
        </div>
      } @else {
        <div
          class="sticky bottom-3 z-10 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-ctl2 bg-panel px-4 py-3"
        >
          <span class="text-[12.5px]" role="status">
            @if (forms.changes()) {
              {{
                forms.changes()
                  | count: '{n} change to shipkeep.yml' : '{n} changes to shipkeep.yml'
              }}
            } @else {
              {{ 'No change yet' | t }}
            }
          </span>
          <span class="flex flex-wrap gap-2">
            <button class="btn btn-sm" type="button" [disabled]="busy()" (click)="stop()">
              {{ (forms.changes() ? 'Discard' : 'Close') | t }}
            </button>
            <button
              #reviewing
              class="btn btn-sm btn-primary"
              type="button"
              [disabled]="!forms.changes() || busy() || forms.conflict()"
              (click)="review()"
            >
              {{ 'Review changes' | t }}
            </button>
          </span>
        </div>
      }
      @if (forms.runner.cooldown()) {
        <p role="status" class="m-0 px-1.5 text-[12px] text-mute2">
          {{ 'Try again in {s} seconds.' | t: { s: forms.runner.cooldown() } }}
        </p>
      }
    }
  `,
})
export class ConfigForms {
  protected readonly forms = inject(ConfigFormsStore);
  private readonly i18n = inject(I18n);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly uid = instanceIds('config-form');
  readonly environment = input.required<EnvironmentRef>();
  readonly application = input.required<Application>();
  readonly section = input.required<string>();
  readonly copy = input.required<SectionCopy>();
  /** A section with its own content, which has no link to the file. */
  readonly own = input(false);
  /** The application as the configuration saved here makes it. */
  readonly saved = output<Application>();

  protected readonly busy = this.forms.busy;
  protected readonly branch = computed(() => this.application().repository?.branch ?? '');
  /** A Git application's forms write to its branch's file: there is none to start from yet. */
  protected readonly editable = computed(
    () =>
      !this.application().repository?.pendingFile &&
      sectionFields(this.section(), this.application().config as unknown as ShipkeepConfig).length >
        0,
  );
  protected readonly fields = computed(() =>
    this.forms.editing() ? this.forms.fields(this.section()) : [],
  );
  /** Where the last save was made: its result shows there, until the next edit. */
  protected readonly savedIn = signal<string | null>(null);
  protected readonly elsewhere = computed(() =>
    this.forms.issues().filter((issue) => !issue.field || issue.section !== this.section()),
  );
  protected readonly consequence = computed(() => {
    if (!this.forms.repository())
      return 'Saving deploys nothing: press Deploy when you are ready to apply it.';
    return this.forms.preview()?.writeMode === 'commit'
      ? 'It is committed to {branch}. If {branch} is protected, a pull request is opened instead.'
      : 'It goes to a branch of its own, in a pull request into {branch}.';
  });
  private readonly editButton = viewChild<ElementRef<HTMLElement>>('edit');
  private readonly reviewButton = viewChild<ElementRef<HTMLElement>>('reviewing');
  private readonly saveButton = viewChild<ElementRef<HTMLElement>>('save');
  private readonly result = viewChild<ElementRef<HTMLElement>>('result');

  constructor() {
    // Another application: nothing of the one before stays in the forms.
    const id = computed(() => this.application().id);
    effect(() => {
      id();
      untracked(() => {
        this.forms.stop();
        this.savedIn.set(null);
      });
    });
    // Each step replaces the control that led to it: the focus goes to the next one.
    effect(() => this.saveButton()?.nativeElement.focus());
    effect(() => this.result()?.nativeElement.focus());
  }

  protected idOf(field: ConfigField): string {
    return this.uid + field.path.replaceAll('/', '-');
  }

  protected issuesOf(field: ConfigField): readonly FieldIssue[] {
    return this.forms.issues().filter((issue) => issue.field?.path === field.path);
  }

  protected describedBy(field: ConfigField, problems: readonly FieldIssue[]): string | null {
    const id = this.idOf(field);
    const ids = [
      ...(field.hint ? [`${id}-hint`] : []),
      ...(problems.length ? [`${id}-error`] : []),
    ];
    return ids.join(' ') || null;
  }

  /** A problem that names no line is about the values without a name, or shown on the first line. */
  protected atFault(
    problems: readonly FieldIssue[],
    lines: readonly (string | Pair)[],
    index: number,
  ): boolean {
    const names = lines.map((line) => (typeof line === 'string' ? line : line[0]).trim());
    const nameless = lines.flatMap((line, i) =>
      typeof line !== 'string' && !names[i] && line[1] ? [i] : [],
    );
    return problems.some(({ at }) =>
      at === null ? (nameless.length ? nameless : [0]).includes(index) : names[index] === at,
    );
  }

  protected namesOf(fields: readonly PlacedField[]): string {
    return fields
      .map(({ section, field }) =>
        [this.sectionLabel(section), field.label].map((label) => this.i18n.t(label)).join(', '),
      )
      .join('; ');
  }

  protected sectionLabel(section: string): string {
    return APP_SECTIONS.find((one) => one.k === section)?.label ?? section;
  }

  protected items(field: ConfigField): readonly string[] {
    return this.forms.value(field) as readonly string[];
  }

  protected pairs(field: ConfigField): readonly Pair[] {
    return this.forms.value(field) as readonly Pair[];
  }

  protected choose(field: ConfigField, value: unknown): void {
    if (typeof value === 'string') this.forms.set(field, value);
  }

  protected setItem(field: ConfigField, index: number, value: string): void {
    this.forms.set(
      field,
      this.items(field).map((item, i) => (i === index ? value : item)),
    );
  }

  protected setPair(field: ConfigField, index: number, value: Pair): void {
    this.forms.set(
      field,
      this.pairs(field).map((pair, i) => (i === index ? value : pair)),
    );
  }

  protected addItem(field: ConfigField): void {
    this.add(field, [...this.items(field), '']);
  }

  protected addPair(field: ConfigField): void {
    this.add(field, [...this.pairs(field), ['', '']]);
  }

  protected removeLine(field: ConfigField, index: number): void {
    const lines = this.forms.value(field) as readonly (string | Pair)[];
    this.forms.set(field, lines.filter((_, i) => i !== index) as FieldValue);
    this.focusLater(`${this.idOf(field)}-add`);
  }

  protected start(): void {
    this.savedIn.set(null);
    this.forms.start(this.environment(), this.application());
  }

  protected stop(): void {
    this.forms.stop();
    afterNextRender(() => this.editButton()?.nativeElement.focus(), { injector: this.injector });
  }

  /** A value that is wrong here gets the focus, to be corrected. */
  protected async review(): Promise<void> {
    if (!this.forms.changes()) return;
    await this.forms.review();
    if (this.fields().some((field) => this.issuesOf(field).length))
      afterNextRender(
        () => {
          this.host.querySelector<HTMLElement>('form [aria-invalid="true"]')?.focus();
          // The reason is under the field, where the bar of the changes may cover it.
          this.host.querySelector('form [data-reason]')?.scrollIntoView({ block: 'nearest' });
        },
        { injector: this.injector },
      );
  }

  protected back(): void {
    this.forms.back();
    afterNextRender(() => this.reviewButton()?.nativeElement.focus(), { injector: this.injector });
  }

  protected async confirm(): Promise<void> {
    const saved = await this.forms.save();
    if (this.forms.editing()) return;
    this.savedIn.set(this.section());
    if (saved) this.saved.emit(saved);
  }

  private add(field: ConfigField, lines: FieldValue): void {
    this.forms.set(field, lines);
    this.focusLater(`${this.idOf(field)}-${String((lines as readonly unknown[]).length - 1)}`);
  }

  private focusLater(id: string): void {
    afterNextRender(() => document.getElementById(id)?.focus(), { injector: this.injector });
  }
}
