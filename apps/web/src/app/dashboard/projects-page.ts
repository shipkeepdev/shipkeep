import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { Count, T } from '../ui/i18n';
import { PulseTrace } from '../ui/pulse';
import { OverviewStore } from '../workspace/overview-store';
import { type Environment, WorkspaceApi } from '../workspace/workspace-api';
import { AMBER, GREEN, leftLive } from './format';

/** 09 Projects: one card per project, with its environments and what runs in them. */
@Component({
  selector: 'sk-projects-page',
  imports: [Count, Icon, RouterLink, T, PulseTrace],
  providers: [OverviewStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-[18px]">
      <div class="page-head">
        <div class="min-w-0">
          <h1 class="page-title">{{ 'Projects' | t }}</h1>
          <div class="mt-1.5 max-w-[720px] text-[13px] text-pretty text-mute2">
            {{
              'A project groups the environments of a client or a product. Each environment has its own resources, variables and rights.'
                | t
            }}
          </div>
        </div>
        <a class="btn btn-primary" [routerLink]="['new']"
          ><sk-icon name="plus" />{{ 'New project' | t }}</a
        >
      </div>
      <div class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-3">
        @for (p of cards(); track p.id) {
          <a
            [routerLink]="['/orgs', organizationId(), 'projects', p.id]"
            class="flex flex-col gap-3 rounded-2xl border border-line bg-black p-4 transition-[border-color] duration-200 hover:border-[#3A3A40]"
          >
            <div class="flex items-center gap-3">
              <span
                class="grid size-[38px] shrink-0 place-items-center rounded-[10px] border border-line"
                ><sk-icon name="folder" class="text-[19px] text-fg2"
              /></span>
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-[7px] text-[13.5px] font-medium">
                  <span class="truncate">{{ p.name }}</span>
                  @if (p.badge) {
                    <span
                      class="flex items-center gap-[5px] rounded-full border border-ctl px-2 py-px text-[10.5px] font-normal whitespace-nowrap"
                      [style.color]="p.badgeColor"
                      ><sk-pulse [status]="{ color: p.badgeColor, pulse: p.badgePulse }" />{{
                        p.badge | t: { n: p.failing }
                      }}</span
                    >
                  }
                </div>
                <div class="mt-0.5 truncate text-[11.5px] text-dim">
                  {{ p.environments || ('no environment yet' | t) }}
                </div>
              </div>
            </div>
            <div class="flex-1 font-mono text-[12px] text-mute2">{{ p.slug }}</div>
            <div class="flex flex-wrap gap-3.5 border-t border-line2 pt-3 text-[11.5px] text-mute">
              <span class="flex items-center gap-[5px]"
                ><sk-icon name="apps" class="text-[13px]" />{{
                  p.apps | count: '{n} application' : '{n} applications'
                }}</span
              >
              <span class="flex items-center gap-[5px]"
                ><sk-icon name="stack-2" class="text-[13px]" />{{
                  p.environmentCount | count: '{n} environment' : '{n} environments'
                }}</span
              >
            </div>
          </a>
        } @empty {
          <p class="text-[13px] text-mute2">
            {{ (store.loading() ? 'Loading…' : 'No project yet.') | t }}
          </p>
        }
      </div>
    </div>
  `,
})
export class ProjectsPage {
  private readonly api = inject(WorkspaceApi);
  private readonly shell = inject(ShellContext);
  protected readonly store = inject(OverviewStore);
  protected readonly organizationId = computed(() => this.shell.organizationId() ?? '');
  private readonly environments = signal<ReadonlyMap<string, readonly Environment[]>>(new Map());
  protected readonly cards = computed(() =>
    this.shell.projects().map((project) => {
      const apps = this.store.applications().filter((a) => a.project === project.name);
      const failing = apps.filter((a) => a.deployments.at(0)?.state === 'failed').length;
      const environments = this.environments().get(project.id) ?? [];
      return {
        ...project,
        environments: environments.map((e) => e.name).join(' · '),
        environmentCount: environments.length,
        apps: apps.length,
        failing,
        badge: failing
          ? '{n} failing'
          : apps.some((a) => leftLive(a.deployments.at(0)))
            ? 'live'
            : '',
        badgeColor: failing ? AMBER : GREEN,
        // A failed deployment leaves the release before it running: a dot, which says neither.
        badgePulse: failing ? undefined : ('beats' as const),
      };
    }),
  );

  constructor() {
    effect(() => {
      const id = this.shell.organizationId();
      if (id) void this.store.load(id);
    });
    effect(() => {
      const id = this.organizationId();
      const projects = this.shell.projects();
      void Promise.all(
        projects.map(
          async (p) => [p.id, await this.api.environments(id, p.id).catch(() => [])] as const,
        ),
      ).then((entries) => {
        this.environments.set(new Map(entries));
      });
    });
  }
}
