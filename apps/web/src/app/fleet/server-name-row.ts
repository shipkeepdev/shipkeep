import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  Injector,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import { MutationRunner } from '../identity/mutation-runner';
import { I18n, T } from '../ui/i18n';
import { recoverOnEdit } from '../workspace/form-recovery';

import { FleetApi, type FleetNode } from './fleet-api';
import { MAX_SERVER_NAME, NAME_RULE, nameProblem, SERVER_NAME } from './server-name';
import type { Text } from './server-view';

/**
 * The name of a server and, in its place, the field that changes it. Only Shipkeep knows this name:
 * the machine keeps its host name, and nothing that runs on it changes.
 */
@Component({
  selector: 'sk-server-name-row',
  imports: [ReactiveFormsModule, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (editing()) {
      <label for="server-name" class="field-label sm:self-start sm:pt-2">{{ 'Name' | t }}</label>
      <form
        class="flex min-w-0 flex-col gap-1.5"
        novalidate
        (submit)="save($event)"
        (keydown.escape)="cancel()"
      >
        <div class="flex min-w-0 items-center gap-2 max-sm:flex-wrap">
          <input
            #field
            id="server-name"
            class="input min-w-0 flex-1 font-mono max-sm:basis-full"
            [formControl]="name"
            [attr.maxlength]="max"
            [attr.aria-invalid]="message() ? 'true' : null"
            aria-describedby="server-name-hint server-name-error"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
          />
          <button
            type="submit"
            class="btn btn-primary btn-sm shrink-0"
            [disabled]="runner.busy() || !!runner.cooldown()"
          >
            {{ (runner.busy() ? 'Saving…' : 'Save') | t }}
          </button>
          <button type="button" class="btn btn-sm shrink-0" (click)="cancel()">
            {{ 'Cancel' | t }}
          </button>
        </div>
        <span id="server-name-hint" class="field-hint mt-0">{{
          'The name shown in Shipkeep. Nothing changes on the server: its applications keep running.'
            | t
        }}</span>
        <p id="server-name-error" class="field-error mt-0" role="alert">
          @if (message(); as m) {
            {{ said(m) }}
          } @else if (runner.problem(); as problem) {
            {{ problem | t }}
          }
        </p>
      </form>
    } @else {
      <div class="field-label">{{ 'Name' | t }}</div>
      <div class="flex min-w-0 items-center gap-3">
        <div class="min-w-0 flex-1 truncate font-mono text-[13px]">{{ node().name }}</div>
        @if (renamable()) {
          <button
            #opener
            type="button"
            class="btn btn-xs shrink-0"
            [attr.aria-label]="'Change the name of {name}' | t: { name: node().name }"
            (click)="edit()"
          >
            {{ 'Change' | t }}
          </button>
        }
      </div>
    }
  `,
  // A row of the card, so that the lines between its rows stay.
  host: { class: 'field-row' },
})
export class ServerNameRow {
  private readonly api = inject(FleetApi);
  private readonly i18n = inject(I18n);
  private readonly injector = inject(Injector);
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');
  private readonly opener = viewChild<ElementRef<HTMLButtonElement>>('opener');
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  readonly node = input.required<FleetNode>();
  readonly saved = output<FleetNode>();
  protected readonly max = MAX_SERVER_NAME;
  protected readonly editing = signal(false);
  /** A removed server keeps the name it left with. */
  protected readonly renamable = computed(() => this.node().status !== 'removed');
  protected readonly message = signal<Text | null>(null);
  protected readonly name = new FormControl('', { nonNullable: true });

  constructor() {
    recoverOnEdit(this.name, this.runner);
    this.name.valueChanges.pipe(takeUntilDestroyed()).subscribe(() => {
      this.message.set(null);
    });
  }

  /** The page reads the server again while this is open: what is typed stays. */
  protected edit(): void {
    this.name.setValue(this.node().name);
    this.editing.set(true);
    this.afterRender(() => {
      const field = this.field()?.nativeElement;
      field?.focus();
      field?.select();
    });
  }

  protected async save(event: Event): Promise<void> {
    event.preventDefault();
    const name = this.name.value.trim();
    if (!SERVER_NAME.test(name)) {
      this.message.set(NAME_RULE);
      return;
    }
    if (name === this.node().name) {
      this.close();
      return;
    }
    const outcome = await this.runner.run({ node: this.node().id, name }, () =>
      this.api.renameNode(this.organizationId(), this.node().id, name),
    );
    if (outcome.ok) {
      this.saved.emit(outcome.value);
      this.close();
      return;
    }
    this.message.set(nameProblem(this.runner.problemCode()) ?? null);
  }

  protected cancel(): void {
    if (!this.runner.busy()) this.close();
  }

  protected said(text: Text): string {
    return this.i18n.t(text.t, text.values);
  }

  private close(): void {
    this.message.set(null);
    this.runner.reset();
    this.editing.set(false);
    this.afterRender(() => this.opener()?.nativeElement.focus());
  }

  private afterRender(work: () => void): void {
    afterNextRender({ write: work }, { injector: this.injector });
  }
}
