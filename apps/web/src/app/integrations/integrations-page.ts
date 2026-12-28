import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';

import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { CurrentInSight } from '../ui/current-in-sight';
import { T } from '../ui/i18n';

import { BackupTargets } from './backup-targets';
import { GithubSection } from './github-section';

/** The mockup's sections that are built; the others are planned. */
const SECTIONS: readonly { readonly k: string; readonly label: string; readonly icon: IconName }[] =
  [
    { k: 'git', label: 'Git sources', icon: 'git-branch' },
    { k: 's3', label: 'S3 storage', icon: 'bucket' },
  ];

/**
 * 16 Integrations: the Git sources an organization deploys from (ADR 0031) and the S3 storages its
 * backups go to (ADR 0038), each a section of the side menu. The open one is in the URL.
 */
@Component({
  selector: 'sk-integrations-page',
  imports: [BackupTargets, CurrentInSight, GithubSection, Icon, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-[18px]">
      <div class="page-head">
        <div>
          <h1 class="page-title">{{ 'Integrations' | t }}</h1>
          <div class="page-sub">
            {{ 'Git sources and S3 storage shared by the organization.' | t }}
          </div>
        </div>
      </div>
      <div class="grid items-start gap-7 md:grid-cols-[210px_minmax(0,1fr)]">
        <nav
          class="flex flex-col gap-0.5 max-md:flex-row max-md:overflow-x-auto md:sticky md:top-3"
          [skCurrentInSight]="section()"
          [attr.aria-label]="'Integrations' | t"
        >
          @for (x of sections; track x.k) {
            <a
              class="sidenav-item max-md:w-auto max-md:whitespace-nowrap"
              [routerLink]="[]"
              [queryParams]="{ section: x.k }"
              [attr.aria-current]="x.k === section() ? 'page' : null"
            >
              <sk-icon [name]="x.icon" /><span class="flex-1">{{ x.label | t }}</span>
            </a>
          }
        </nav>
        <div class="flex min-w-0 flex-col gap-4">
          @if (section() === 's3') {
            <h2 class="sec-title">{{ 'S3 storage' | t }}</h2>
            <sk-backup-targets [organizationId]="organizationId()" />
          } @else {
            <sk-github-section [organizationId]="organizationId()" [first]="app()" />
          }
        </div>
      </div>
    </div>
  `,
})
export class IntegrationsPage {
  readonly organizationId = input.required<string>();
  protected readonly sections = SECTIONS;
  private readonly query = toSignal(inject(ActivatedRoute).queryParamMap);
  protected readonly section = computed(() =>
    this.query()?.get('section') === 's3' ? 's3' : 'git',
  );
  /** The App just connected, which the page opens. */
  protected readonly app = computed(() => Number(this.query()?.get('app')) || null);
}
