import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { T } from '../ui/i18n';

import { type CreationRefusal } from './database-form';
import { refusalText } from './database-view';

/** Why a database was not placed or created: the problem, then each server's own reason. */
@Component({
  selector: 'sk-database-refusal',
  imports: [RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="alert" role="alert">
      <div class="flex min-w-0 flex-1 flex-col gap-1.5">
        <span>{{ refusal().text | t }}</span>
        @if (refusal().servers.length) {
          <ul class="m-0 flex list-none flex-col gap-1 p-0">
            @for (r of refusal().servers; track r.name) {
              <li>
                <span class="font-mono text-[12px] text-fg">{{ r.name }}</span>
                <span class="ml-1.5">{{ why(r.reason) | t }}</span>
              </li>
            }
          </ul>
        }
        @if (refusal().aboutServers) {
          <a
            class="btn btn-xs mt-1 self-start"
            [routerLink]="['/orgs', organizationId(), 'servers']"
            >{{ 'See the servers' | t }}</a
          >
        }
      </div>
    </div>
  `,
})
export class DatabaseRefusal {
  readonly refusal = input.required<CreationRefusal>();
  readonly organizationId = input.required<string>();
  protected readonly why = refusalText;
}
