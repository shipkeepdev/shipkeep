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
import { I18n, T } from '../ui/i18n';
import { instanceIds } from '../ui/instance-ids';

import { type Engine } from './database-api';
import { type DatabaseForm, leastDiskGib, NAME_LENGTH, type Place } from './database-form';
import { exampleName, SIZES } from './database-view';

/** What a new database is: its name, its place and its size, created empty or from a backup. */
@Component({
  selector: 'sk-database-fields',
  imports: [ReactiveFormsModule, T],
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
          <select [id]="ids + '-place'" class="input" formControlName="place">
            @for (place of places(); track place.key) {
              <option [value]="place.key">{{ place.label }}</option>
            }
          </select>
        </div>
        <div class="flex flex-col gap-1.5">
          <label [attr.for]="ids + '-version'" class="text-[12px] text-fg3">{{
            'Version' | t
          }}</label>
          <select [id]="ids + '-version'" class="input" formControlName="major">
            @for (version of versions(); track version) {
              <option [value]="version">{{ version }}</option>
            }
          </select>
        </div>
      </div>

      <div class="flex flex-col gap-1.5">
        <label [attr.for]="ids + '-server'" class="text-[12px] text-fg3">{{ 'Server' | t }}</label>
        <select
          [id]="ids + '-server'"
          class="input"
          formControlName="serverId"
          [attr.aria-describedby]="ids + '-server-hint'"
        >
          <option value="">{{ 'Chosen automatically' | t }}</option>
          @for (server of servers(); track server.id) {
            <option [value]="server.id">{{ server.name }}</option>
          }
        </select>
        <span [id]="ids + '-server-hint'" class="field-hint mt-0">{{
          'It keeps the data, and the database stays on it.' | t
        }}</span>
      </div>

      <div class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,150px),1fr))] gap-2.5">
        @for (f of sizes(); track f.name) {
          <div class="flex flex-col gap-1.5">
            <label [attr.for]="ids + '-' + f.name" class="text-[12px] text-fg3">{{
              f.label | t
            }}</label>
            <input
              [id]="ids + '-' + f.name"
              class="input font-mono"
              type="number"
              inputmode="decimal"
              [formControlName]="f.name"
              [min]="least(f)"
              [max]="f.limits.max"
              [step]="f.limits.step"
              [attr.aria-invalid]="invalid(f.name)"
              [attr.aria-describedby]="ids + '-' + f.name + '-hint'"
            />
            <span
              [id]="ids + '-' + f.name + '-hint'"
              class="field-hint mt-0"
              [class.text-rose]="invalid(f.name)"
              >{{
                'From {min} to {max}' | t: { min: number(least(f)), max: number(f.limits.max) }
              }}</span
            >
          </div>
        }
      </div>
      @if (room(); as bytes) {
        <p class="field-hint mt-0" aria-live="polite">
          {{
            '{engine} keeps its data in memory: {size} of this is for it. Once that is full, it refuses writes and still reads.'
              | t: { engine: kind()?.name ?? '', size: { bytes } }
          }}
        </p>
      }
    </div>
  `,
})
export class DatabaseFields {
  private readonly i18n = inject(I18n);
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
  protected readonly sizes = computed(
    () =>
      [
        { name: 'cores', label: 'CPU (cores)', limits: SIZES.cores },
        {
          name: 'memoryGib',
          label: 'Memory (GiB)',
          limits: { ...SIZES.memoryGib, min: this.minMemoryGib() },
        },
        { name: 'diskGib', label: 'Disk (GiB)', limits: SIZES.diskGib },
      ] as const,
  );

  /** The first field, for someone who is to change it. */
  focusName(): void {
    this.name().nativeElement.focus();
  }

  /** What its data may fill of the memory chosen, where that is its limit. */
  protected room(): number | null {
    const percent = this.kind()?.dataMemoryPercent;
    const memory = this.form().controls.memoryGib.value;
    return percent && memory ? Math.floor((memory * 2 ** 30 * percent) / 100) : null;
  }
  /** The disk follows the memory for an engine that keeps its data there. */
  protected least(field: {
    readonly name: string;
    readonly limits: { readonly min: number };
  }): number {
    return field.name === 'diskGib'
      ? leastDiskGib(this.kind(), this.form().controls.memoryGib.value)
      : field.limits.min;
  }

  /** 0.25 in English, 0,25 in French. */
  protected number(value: number): string {
    return value.toLocaleString(this.i18n.language() === 'fr' ? 'fr-FR' : 'en-US', {
      useGrouping: false,
    });
  }

  /** A field someone left with something the control plane would refuse. */
  protected invalid(name: 'name' | 'cores' | 'memoryGib' | 'diskGib'): boolean {
    const control = this.form().controls[name];
    return control.invalid && control.touched;
  }
}
