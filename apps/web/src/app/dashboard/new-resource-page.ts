import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import { type BrandName } from '../shell/brands';
import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { ShellContext } from '../shell/shell-context';
import { Brand } from '../ui/brand';
import { T } from '../ui/i18n';
import { Notice } from '../ui/notice';
import { SELECT_PARTS } from '../ui/select';
import { type Environment, WorkspaceApi } from '../workspace/workspace-api';

interface Item {
  readonly name: string;
  readonly sub: string;
  readonly desc: string;
  readonly logo: BrandName;
  readonly cta: string;
  /** Or it has a page of its own, under `new`. */
  readonly page?: string;
  /** Or the engine it opens the page of a new database with. */
  readonly engine?: string;
}

const APPS: readonly Item[] = [
  {
    logo: 'github',
    name: 'GitHub repository',
    sub: 'GitHub App',
    desc: 'Shipkeep reads it, proposes its shipkeep.yml and deploys it. Public or private, through the organization’s GitHub App.',
    cta: 'Choose a repository',
    page: 'repository',
  },
  {
    logo: 'docker',
    name: 'Docker image',
    sub: 'Registry',
    desc: 'An already built image, from any registry.',
    cta: 'Configure',
  },
];
const DATABASES: readonly Item[] = (
  [
    ['postgresql', 'PostgreSQL', 'Relational, SQL standard and extensible.'],
    ['mysql', 'MySQL', 'Relational database for the web and everyday use.'],
    ['mariadb', 'MariaDB', 'Drop-in MySQL replacement.'],
    ['redis', 'Redis', 'In-memory key-value store: cache, queue, sessions.'],
    ['mongodb', 'MongoDB', 'JSON documents, flexible schema.'],
  ] as const
).map(([engine, name, desc]) => ({
  logo: engine,
  name,
  desc,
  engine,
  sub: 'Managed database · encrypted backups',
  cta: 'Create',
}));

/** 08 New resource: what can be deployed into an environment. */
@Component({
  selector: 'sk-new-resource-page',
  imports: [Brand, Icon, RouterLink, T, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-[18px]">
      <div class="page-head">
        <div>
          <div class="flex flex-wrap items-center gap-3">
            <h1 class="page-title">{{ 'New resource' | t }}</h1>
          </div>
          <div class="mt-1.5 flex flex-wrap items-center gap-2 text-[13px] text-mute2">
            <label for="target" class="sr-only">{{ 'Environment' | t }}</label>
            <sk-select
              id="target"
              compact
              [placeholder]="'No environment yet' | t"
              [disabled]="!targets().length"
              [value]="targetKey()"
              (valueChange)="choose($event)"
            >
              @for (t of targets(); track t.key) {
                <sk-option [value]="t.key" [label]="t.label" />
              }
            </sk-select>
            <span>{{ 'is where it will run.' | t }}</span>
          </div>
        </div>
        <a class="btn" [routerLink]="['/orgs', organizationId()]"
          ><sk-icon name="x" />{{ 'Cancel' | t }}</a
        >
      </div>

      <div
        class="flex flex-wrap items-center gap-3.5 rounded-2xl border border-[rgba(255,92,92,0.35)] bg-black px-[18px] py-4"
      >
        <span class="grid size-10 shrink-0 place-items-center rounded-[11px] border border-ctl"
          ><sk-icon name="file-code" class="text-[20px] text-fg"
        /></span>
        <div class="min-w-0 flex-[1_1_200px]">
          <div class="flex flex-wrap items-center gap-2 text-[14px] font-medium">
            {{ 'From a shipkeep.yml' | t }}<span class="tag-ours">Shipkeep</span>
          </div>
          <div class="mt-[3px] text-[12.5px] leading-[1.45] text-mute2">
            {{
              'Paste the file: Shipkeep creates the application with its domains and secrets.' | t
            }}
          </div>
        </div>
        <button type="button" class="btn btn-sm btn-primary" (click)="openForm()">
          {{ 'Paste the file' | t }}<sk-icon name="arrow-right" />
        </button>
      </div>

      @for (g of groups; track g.title) {
        <div class="flex flex-col gap-3">
          <div class="flex items-baseline justify-between gap-3 pt-1.5">
            <span class="flex items-center gap-2 text-[15px] font-medium"
              ><sk-icon [name]="g.icon" class="text-[16px] text-mute" />{{ g.title | t
              }}<span class="text-[12px] text-dim2">{{ g.items.length }}</span></span
            >
            <span class="text-[11.5px] text-dim2">{{ g.note | t }}</span>
          </div>
          <div class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,270px),1fr))] gap-3">
            @for (r of g.items; track r.name) {
              <div
                class="flex flex-col gap-3 rounded-2xl border border-line bg-black p-4 transition-[border-color] duration-200 hover:border-[#3A3A40]"
              >
                <div class="flex items-center gap-3">
                  <span
                    class="grid size-[38px] shrink-0 place-items-center rounded-[10px] border border-line"
                  >
                    <sk-brand [name]="r.logo" class="size-5 text-fg2" />
                  </span>
                  <div class="min-w-0">
                    <div class="text-[13.5px] font-medium">{{ r.name | t }}</div>
                    <div class="mt-0.5 text-[11.5px] text-dim">{{ r.sub | t }}</div>
                  </div>
                </div>
                <div class="flex-1 text-[12.5px] leading-normal text-fg3">{{ r.desc | t }}</div>
                <div class="flex justify-end border-t border-line2 pt-3">
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    [attr.aria-label]="(r.cta | t) + ' ' + (r.name | t)"
                    (click)="open(r)"
                  >
                    {{ r.cta | t }}<sk-icon name="arrow-right" />
                  </button>
                </div>
              </div>
            }
          </div>
        </div>
      }
      <p class="text-[12.5px] leading-[1.6] text-mute2">
        <span class="text-fg3">{{ 'Coming soon' | t }}</span> ·
        {{
          'GitLab and Gitea repositories, Docker Compose, one-click services and the import from Coolify.'
            | t
        }}
      </p>
    </div>
  `,
})
export class NewResourcePage {
  private readonly api = inject(WorkspaceApi);
  private readonly shell = inject(ShellContext);
  private readonly router = inject(Router);
  private readonly notice = inject(Notice);
  protected readonly organizationId = computed(() => this.shell.organizationId() ?? '');
  protected readonly groups = [
    {
      title: 'Applications',
      icon: 'apps' as IconName,
      note: 'From a source',
      items: APPS,
    },
    {
      title: 'Databases',
      icon: 'database' as IconName,
      note: 'Backups to your S3, confirmed restore',
      items: DATABASES,
    },
  ];
  private readonly params = toSignal(inject(ActivatedRoute).queryParamMap, { requireSync: true });
  private readonly environments = signal<readonly (Environment & { readonly project: string })[]>(
    [],
  );
  protected readonly targets = computed(() =>
    this.environments().map((e) => ({
      key: `${e.projectId}/${e.id}`,
      label: `${e.project} · ${e.name}`,
    })),
  );
  protected readonly targetKey = computed(() => {
    const project = this.params().get('project');
    const environment = this.params().get('environment');
    const wanted = project && environment ? `${project}/${environment}` : null;
    return this.targets().find((t) => t.key === wanted)?.key ?? this.targets().at(0)?.key ?? '';
  });
  constructor() {
    effect(() => {
      const id = this.organizationId();
      const projects = this.shell.projects();
      if (!id) return;
      void Promise.all(
        projects.map(async (p) =>
          (await this.api.environments(id, p.id).catch(() => [])).map((e) => ({
            ...e,
            project: p.name,
          })),
        ),
      ).then((lists) => {
        this.environments.set(lists.flat());
      });
    });
  }

  protected choose(key: unknown): void {
    const [project, environment] = String(key).split('/');
    void this.router.navigate([], { queryParams: { project, environment }, replaceUrl: true });
  }

  /** A repository and a database have pages of their own, for the environment chosen here. */
  protected open({ page, engine }: Item): void {
    if (!page && !engine) {
      this.openForm();
      return;
    }
    const [project, environment] = this.targetKey().split('/');
    void this.router.navigate(
      ['/orgs', this.organizationId(), ...(page ? ['new', page] : ['databases', 'new'])],
      {
        queryParams: {
          ...(project && environment ? { project, environment } : {}),
          ...(engine ? { engine } : {}),
        },
      },
    );
  }

  /**
   * Image applications and shipkeep.yml files are created on the environment's Resources tab, which
   * then shows that one form alone (`create`).
   */
  protected openForm(): void {
    const [project, environment] = this.targetKey().split('/');
    if (!project || !environment) {
      this.notice.show('Create a project and an environment first.');
      return;
    }
    void this.router.navigate(
      ['/orgs', this.organizationId(), 'projects', project, 'environments', environment],
      { queryParams: { create: 'file' } },
    );
  }
}
