import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';

import { Icon } from '../shell/icon';
import { Brand } from '../ui/brand';
import { I18n, T } from '../ui/i18n';
import { PulseTrace } from '../ui/pulse';
import { ScrollRegion } from '../ui/scroll-region';
import { type Block, type Cell, type CellInput } from './screen-model';

const cell = (input: CellInput): Cell => (typeof input === 'string' ? { t: input } : input);
/** One block of a section: fields, a table or a note. */
@Component({
  selector: 'sk-block',
  imports: [Icon, Brand, NgTemplateOutlet, ScrollRegion, T, PulseTrace],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-2.5' },
  template: `
    @let b = block();
    @if (b.title) {
      <div class="flex items-baseline justify-between gap-3">
        <span class="text-[14px] font-medium">{{ b.title | t }}</span>
        <span class="text-[12px] text-dim">{{ b.aside | t }}</span>
      </div>
    }
    @switch (b.type) {
      @case ('fields') {
        <div class="card px-5 py-1.5">
          @for (f of b.items; track $index) {
            <div class="field-row">
              <div>
                <div class="field-label">{{ f.l | t }}</div>
                @if (f.h) {
                  <div class="field-hint">{{ f.h | t }}</div>
                }
              </div>
              <div class="flex min-w-0 items-center gap-2">
                <div class="field-box" [class.font-mono]="f.mono !== false">
                  <span class="min-w-0 flex-1 truncate">{{ f.v | t }}</span>
                  @if (f.tag) {
                    <span class="font-sans text-[10.5px] whitespace-nowrap text-mute">{{
                      f.tag | t
                    }}</span>
                  }
                </div>
              </div>
            </div>
          }
        </div>
      }
      @case ('table') {
        <div class="card overflow-x-auto" [skScrollRegion]="name()">
          <div class="min-w-[560px]">
            <div class="grid-table th px-[18px] py-[11px]" [style.grid-template-columns]="b.cols">
              @for (h of b.heads; track $index) {
                <span>{{ h | t }}</span>
              }
            </div>
            @for (r of b.rows; track $index) {
              <div
                class="grid-table border-t border-line2 px-[18px] py-3 text-[12.5px]"
                [style.grid-template-columns]="b.cols"
              >
                <ng-container *ngTemplateOutlet="cells; context: { $implicit: r }" />
              </div>
            }
          </div>
        </div>
      }
      @case ('note') {
        <div
          class="note"
          [class.note-warn]="b.tone === 'warn'"
          [class.note-ours]="b.tone === 'ours'"
        >
          <sk-icon
            [name]="
              b.tone === 'warn'
                ? 'alert-triangle'
                : b.tone === 'ours'
                  ? 'shield-lock'
                  : 'info-circle'
            "
            [style.color]="
              b.tone === 'warn' ? 'oklch(0.80 0.12 80)' : b.tone === 'ours' ? '#FF8A8A' : '#8B8B93'
            "
          />
          <span>{{ b.text | t }}</span>
        </div>
      }
    }
    <ng-template #cells let-list>
      @for (c of list; track $index) {
        @let x = asCell(c);
        <span
          class="flex min-w-0 items-center gap-[7px] truncate"
          [class.font-mono]="x.mono"
          [style.color]="x.fg || (x.dim ? '#7E7E87' : '#C8C8CF')"
        >
          @if (x.dot && x.pulse) {
            <sk-pulse [status]="{ color: x.dot, pulse: x.pulse }" />
          } @else if (x.dot) {
            <span class="dot" [style.background]="x.dot"></span>
          }
          @if (x.logo) {
            <sk-brand [name]="x.logo" class="size-[15px]" />
          }
          @if (x.icon) {
            <sk-icon [name]="x.icon" class="text-[15px] text-mute" />
          }
          <span class="truncate">{{ x.t | t: x.values }}</span>
        </span>
      }
    </ng-template>
  `,
})
export class BlockView {
  readonly block = input.required<Block>();
  protected readonly asCell = cell;
  private readonly i18n = inject(I18n);
  /** What a screen reader calls a table that scrolls: its title, or else its columns. */
  protected readonly name = computed(() => {
    const b = this.block();
    const texts = b.title ? [b.title] : b.type === 'table' ? b.heads.filter(Boolean) : [];
    return texts.map((text) => this.i18n.t(text)).join(', ');
  });
}
