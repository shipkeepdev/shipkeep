import {
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  input,
  viewChild,
} from '@angular/core';
import { ReactiveFormsModule } from '@angular/forms';

import { runsApplications } from '../fleet/fleet-api';
import { ShellContext } from '../shell/shell-context';
import { T } from '../ui/i18n';
import { instanceIds } from '../ui/instance-ids';
import { SELECT_PARTS } from '../ui/select';

import { type Engine } from './database-api';
import { type DatabaseForm, NAME_LENGTH, type Place } from './database-form';
import { DatabaseSizes } from './database-sizes';
import { exampleName, SIZES } from './database-view';

/** What a new database is: its name, its place and its size, created empty or from a backup. */
@Component({
  selector: 'sk-database-fields',
  imports: [DatabaseSizes, ReactiveFormsModule, T, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div [formGroup]="form()" class="flex flex-col gap-3.5">
      <div class="flex flex-col gap-1.5">
        <label [attr.for]="ids + '-name'" class="text-[12px] text-fg3">{{ 'Name' | t }}</label>
        <input
          #name
          [id]="ids + '-name'"
          class="input font-mono"
          formControlName="name"
          [placeholder]="example()"
          [attr.maxlength]="nameLength"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          [attr.aria-invalid]="invalid('name')"
          [attr.aria-describedby]="ids + '-name-hint'"
        />
        <span
          [id]="ids + '-name-hint'"
          class="field-hint mt-0"
          [class.text-rose]="invalid('name')"
          >{{
            '3 to 40 lowercase letters, digits and hyphens, starting with a letter. It is part of its address, for life.'
              | t
          }}</span
        >
      </div>

      <div class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,200px),1fr))] gap-2.5">
        <div class="flex flex-col gap-1.5">
          <label [attr.for]="ids + '-place'" class="text-[12px] text-fg3">{{
            'Environment' | t
          }}</label>
          <sk-select [id]="ids + '-place'" formControlName="place">
            @for (place of places(); track place.key) {
              <sk-option [value]="place.key" [label]="place.label" />
            }
          </sk-select>
        </div>
        <div class="flex flex-col gap-1.5">
          <label [attr.for]="ids + '-version'" class="text-[12px] text-fg3">{{
            'Version' | t
          }}</label>
          <sk-select [id]="ids + '-version'" formControlName="major">
            @for (version of versions(); track version) {
              <sk-option [value]="version" [label]="version" />
            }
          </sk-select>
        </div>
      </div>

      <div class="flex flex-col gap-1.5">
        <label [attr.for]="ids + '-server'" class="text-[12px] text-fg3">{{ 'Server' | t }}</label>
        <sk-select
          [id]="ids + '-server'"
          formControlName="serverId"
          [ariaDescribedby]="ids + '-server-hint'"
        >
          <sk-option value="" [label]="'Chosen automatically' | t" />
          @for (server of servers(); track server.id) {
            <sk-option [value]="server.id" [label]="server.name" />
          }
        </sk-select>
        <span [id]="ids + '-server-hint'" class="field-hint mt-0">{{
          'It keeps the data, and the database stays on it.' | t
        }}</span>
      </div>

      <sk-database-sizes
        [ids]="ids"
        [controls]="form().controls"
        [kind]="kind()"
        [minMemoryGib]="minMemoryGib()"
      />
    </div>
  `,
})
export class DatabaseFields {
  private readonly shell = inject(ShellContext);
  readonly form = input.required<DatabaseForm>();
  readonly places = input.required<readonly Place[] | null>();
  readonly engine = input.required<string>();
  /** The versions offered, newest first. */
  readonly versions = input.required<readonly string[]>();
  /** What the control plane says of that engine. */
  readonly kind = input<Engine>();
  /** The least its engine runs with. */
  readonly minMemoryGib = input<number>(SIZES.memoryGib.min);
  /** Null for an account that does not see the servers: one is then chosen for it. */
  protected readonly servers = computed(
    () =>
      this.shell.nodes()?.filter((node) => node.status !== 'removed' && runsApplications(node)) ??
      null,
  );
  protected readonly ids = instanceIds('database');
  private readonly name = viewChild.required<ElementRef<HTMLInputElement>>('name');
  protected readonly nameLength = NAME_LENGTH;
  protected readonly example = computed(() => exampleName(this.engine()));

  /** The first field, for someone who is to change it. */
  focusName(): void {
    this.name().nativeElement.focus();
  }

  /** A field someone left with something the control plane would refuse. */
  protected invalid(name: 'name'): boolean {
    const control = this.form().controls[name];
    return control.invalid && control.touched;
  }
}
