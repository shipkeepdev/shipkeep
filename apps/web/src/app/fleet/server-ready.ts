import { ChangeDetectionStrategy, Component, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';

import { T } from '../ui/i18n';

import { ReachCheck } from './reach-check';

/** What to do once a server joined: deploy on it, or open its ports first. */
@Component({
  selector: 'sk-server-ready',
  imports: [RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-wrap items-center gap-2.5 max-sm:flex-col max-sm:items-stretch">
      @if (check.closed()) {
        <button type="button" class="btn btn-primary" (click)="recheck.emit()">
          {{ 'Check again' | t }}
        </button>
      }
      <a
        class="btn"
        [class.btn-primary]="!check.closed()"
        [routerLink]="['/orgs', organizationId(), 'new']"
        >{{ 'Deploy an application' | t }}</a
      >
      @if (!check.closed()) {
        <button type="button" class="btn" (click)="another.emit()">
          {{ 'Add another server' | t }}
        </button>
      }
    </div>
  `,
  host: { class: 'block' },
})
export class ServerReady {
  protected readonly check = inject(ReachCheck);
  readonly organizationId = input.required<string>();
  readonly recheck = output();
  readonly another = output();
}
