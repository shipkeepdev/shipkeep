import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { ReactiveFormsModule } from '@angular/forms';

import { I18n, T } from '../ui/i18n';

import { type Engine } from './database-api';
import { leastDiskGib, type SizeControls } from './database-form';
import { SIZES } from './database-view';

/** How large a database is: its CPU, its memory and what its server keeps of the disk for it. */
@Component({
  selector: 'sk-database-sizes',
  imports: [ReactiveFormsModule, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col gap-3.5' },
  template: `
    <div class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,150px),1fr))] gap-2.5">
      @for (f of sizes(); track f.name) {
        <div class="flex flex-col gap-1.5">
          <label [attr.for]="ids() + '-' + f.name" class="text-[12px] text-fg3">{{
            f.label | t
          }}</label>
          <input
            [id]="ids() + '-' + f.name"
            class="input font-mono"
            type="number"
            inputmode="decimal"
            [formControl]="controls()[f.name]"
            [min]="least(f)"
            [max]="f.limits.max"
            [step]="f.limits.step"
            [attr.aria-invalid]="invalid(f.name)"
            [attr.aria-describedby]="ids() + '-' + f.name + '-hint'"
          />
          <span
            [id]="ids() + '-' + f.name + '-hint'"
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
  `,
})
export class DatabaseSizes {
  private readonly i18n = inject(I18n);
  /** What the ids of its fields start with. */
  readonly ids = input.required<string>();
  readonly controls = input.required<SizeControls>();
  /** What the control plane says of its engine. */
  readonly kind = input<Engine>();
  /** The least its engine runs with. */
  readonly minMemoryGib = input<number>(SIZES.memoryGib.min);
  /** What its data already takes of the disk. */
  readonly heldGib = input(0);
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

  /** What its data may fill of the memory chosen, where that is its limit. */
  protected room(): number | null {
    const percent = this.kind()?.dataMemoryPercent;
    const memory = this.controls().memoryGib.value;
    return percent && memory ? Math.floor((memory * 2 ** 30 * percent) / 100) : null;
  }
  /** The disk follows the memory for an engine that keeps its data there. */
  protected least(field: {
    readonly name: string;
    readonly limits: { readonly min: number };
  }): number {
    return field.name === 'diskGib'
      ? Math.max(leastDiskGib(this.kind(), this.controls().memoryGib.value), this.heldGib())
      : field.limits.min;
  }

  /** 0.25 in English, 0,25 in French. */
  protected number(value: number): string {
    return value.toLocaleString(this.i18n.language() === 'fr' ? 'fr-FR' : 'en-US', {
      useGrouping: false,
    });
  }

  /** A field someone left with something the control plane would refuse. */
  protected invalid(name: keyof SizeControls): boolean {
    const control = this.controls()[name];
    return control.invalid && control.touched;
  }
}
