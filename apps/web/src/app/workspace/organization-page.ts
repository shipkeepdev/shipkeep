import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  input,
  signal,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { map } from 'rxjs';

import { IdentityRequestError } from '../identity/identity-api';
import { organizationSuspendedText } from '../identity/suspension';
import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { ShellContext } from '../shell/shell-context';
import { Count, I18n, T } from '../ui/i18n';
import { OrganizationDanger } from './organization-danger';
import { OrganizationSettings } from './organization-settings';
import { OrganizationUsage } from './organization-usage';
import { RegistryCredentials } from './registry-credentials';
import { type Organization, WorkspaceApi } from './workspace-api';

interface OrgSection {
  readonly k: string;
  readonly label: string;
  readonly icon: IconName;
}
const SECTIONS: readonly OrgSection[] = [
  { k: 'general', label: 'General', icon: 'building' },
  { k: 'usage', label: 'Usage', icon: 'gauge' },
  { k: 'members', label: 'Members', icon: 'users' },
  { k: 'invites', label: 'Invitations', icon: 'mail-forward' },
  { k: 'registries', label: 'Registries', icon: 'packages' },
  { k: 'audit', label: 'Audit log', icon: 'history' },
  { k: 'danger', label: 'Danger zone', icon: 'alert-triangle' },
];
/** 20 Organization: its name and identifier, its usage of quotas, members, and what can end it. */
@Component({
  selector: 'sk-organization-page',
  imports: [
    Count,
    Icon,
    OrganizationDanger,
    OrganizationSettings,
    OrganizationUsage,
    RegistryCredentials,
    RouterLink,
    T,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-[18px]">
      <div class="page-head">
        <div class="min-w-0">
          <h1 class="page-title">{{ organization()?.name ?? '…' }}</h1>
          <div class="mt-1.5 text-[13px] text-mute2">
            {{ summary() }}
          </div>
        </div>
      </div>
      @if (missing()) {
        <div class="alert" role="alert">{{ missing() | t }}</div>
      }
      @if (suspended(); as notice) {
        <div class="note note-warn" role="status">
          <sk-icon name="alert-triangle" class="text-amber" />
          <span>{{ notice | t }}</span>
        </div>
      }
      <div class="grid items-start gap-7 md:grid-cols-[210px_minmax(0,1fr)]">
        <nav
          class="flex flex-col gap-0.5 max-md:flex-row max-md:overflow-x-auto md:sticky md:top-3"
          [attr.aria-label]="'Organization' | t"
        >
          @for (x of sections; track x.k) {
            <a
              class="sidenav-item max-md:whitespace-nowrap"
              [class.danger]="x.k === 'danger'"
              [routerLink]="[]"
              [queryParams]="{ section: x.k }"
              [attr.aria-current]="x.k === section() ? 'page' : null"
            >
              <sk-icon [name]="x.icon" /><span class="flex-1">{{ x.label | t }}</span>
            </a>
          }
        </nav>
        <div class="flex min-w-0 flex-col gap-4">
          <span class="sec-title">{{ current().label | t }}</span>
          @switch (section()) {
            @case ('general') {
              @if (organization(); as org) {
                <div class="card legacy-form p-5">
                  <sk-organization-settings [current]="org" (updated)="organization.set($event)" />
                </div>
              }
            }
            @case ('usage') {
              <sk-organization-usage [organizationId]="organizationId()" />
            }
            @case ('members') {
              <div class="note">
                <sk-icon name="users" class="text-mute" />
                <span>{{
                  shell.members()
                    | count
                      : '{n} member. Add people, change roles and see project roles under Members & access.'
                      : '{n} members. Add people, change roles and see project roles under Members & access.'
                }}</span>
              </div>
              <div>
                <a class="btn btn-sm" [routerLink]="['/orgs', organizationId(), 'members']">{{
                  'Open Members & access' | t
                }}</a>
              </div>
            }
            @case ('invites') {
              <div class="note note-warn">
                <sk-icon name="info-circle" class="text-amber" />
                <span>{{
                  'Email invitations are not built yet. For now, add people who already have an account, under Members & access.'
                    | t
                }}</span>
              </div>
            }
            @case ('registries') {
              <sk-registry-credentials [organizationId]="organizationId()" />
            }
            @case ('audit') {
              <div class="note">
                <sk-icon name="info-circle" class="text-mute" />
                <span>{{ 'The full journal is on the Audit log screen.' | t }}</span>
              </div>
              <div>
                <a class="btn btn-sm" [routerLink]="['/orgs', organizationId(), 'audit']">{{
                  'Open the audit log' | t
                }}</a>
              </div>
            }
            @case ('danger') {
              <sk-organization-danger [organizationId]="organizationId()" />
            }
          }
        </div>
      </div>
    </div>
  `,
})
export class OrganizationPage {
  private readonly api = inject(WorkspaceApi);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly shell = inject(ShellContext);
  private readonly i18n = inject(I18n);
  /** "Organization · 1 member · 3 projects", each count with the form its language gives it. */
  protected readonly summary = computed(() =>
    [
      this.i18n.t('Organization'),
      this.i18n.count(this.shell.members(), '{n} member', '{n} members'),
      this.i18n.count(this.shell.projects().length, '{n} project', '{n} projects'),
    ].join(' · '),
  );
  readonly organizationId = input.required<string>();
  protected readonly sections = SECTIONS;
  protected readonly organization = signal<Organization | null>(null);
  protected readonly missing = signal<string | null>(null);
  /** The operator's suspension (ADR 0037): what the organization can still do, and why. */
  protected readonly suspended = computed(() => {
    const reason = this.organization()?.suspensionReason;
    return reason ? organizationSuspendedText(reason) : null;
  });
  private readonly query = toSignal(
    inject(ActivatedRoute).queryParamMap.pipe(map((q) => q.get('section'))),
  );
  protected readonly section = computed(() =>
    SECTIONS.some((s) => s.k === this.query()) ? (this.query() as string) : 'general',
  );
  protected readonly current = computed(
    () => SECTIONS.find((s) => s.k === this.section()) ?? SECTIONS[0],
  );

  constructor() {
    effect(() => {
      void this.load(this.organizationId());
    });
    // On a phone the sections scroll sideways: the current one must not stay cut off.
    afterRenderEffect(() => {
      this.section();
      const current = this.host.nativeElement.querySelector<HTMLElement>(
        'nav [aria-current="page"]',
      );
      // Not every environment that renders this page can scroll (the unit tests cannot).
      if (typeof current?.scrollIntoView === 'function')
        current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  private async load(id: string): Promise<void> {
    this.missing.set(null);
    try {
      this.organization.set(await this.api.organization(id));
    } catch (error: unknown) {
      this.organization.set(null);
      this.missing.set(
        error instanceof IdentityRequestError
          ? error.message
          : 'This organization could not be loaded.',
      );
    }
  }
}
