import {
  ChangeDetectionStrategy,
  Component,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';

import { T } from '../ui/i18n';

import { FleetApi, type SuggestedAddresses } from './fleet-api';

/**
 * The public address to suggest for a server that has none declared (ADR 0039, section 3): it is
 * observed, so an administrator confirms it. Nothing shows when there is nothing to suggest.
 */
@Component({
  selector: 'sk-suggested-addresses',
  imports: [T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (suggestion(); as found) {
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2 text-[12.5px] text-fg2" role="status">
        <span class="min-w-0"
          ><span class="font-mono break-all">{{ found.addresses.join(', ') }}</span> ·
          <span class="text-mute2">{{
            (found.source === 'connection'
              ? 'where its agent connects from'
              : 'where the name of the control plane leads'
            ) | t
          }}</span></span
        >
        <button
          type="button"
          class="btn btn-xs"
          [disabled]="disabled()"
          (click)="chosen.emit(found.addresses)"
        >
          {{ 'Use this address' | t }}
        </button>
      </div>
    }
  `,
})
export class SuggestedAddressesNote {
  private readonly api = inject(FleetApi);
  readonly organizationId = input.required<string>();
  readonly nodeId = input.required<string>();
  readonly disabled = input(false);
  readonly chosen = output<readonly string[]>();
  protected readonly suggestion = signal<SuggestedAddresses | null>(null);

  constructor() {
    effect((onCleanup) => {
      const organizationId = this.organizationId();
      const nodeId = this.nodeId();
      let stale = false;
      onCleanup(() => {
        stale = true;
      });
      untracked(() => {
        this.suggestion.set(null);
      });
      this.api
        .suggestedAddresses(organizationId, nodeId)
        .then((found) => {
          if (!stale && found.addresses.length) this.suggestion.set(found);
        })
        .catch(() => {
          // A suggestion is a convenience: without it, the address is typed.
        });
    });
  }
}
