import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { map } from 'rxjs';

import { PageCrumbs } from '../dashboard/page-crumbs';
import { IdentityRequestError } from '../identity/identity-api';
import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { CurrentInSight } from '../ui/current-in-sight';
import { I18n, LocalDate, T } from '../ui/i18n';
import { Notice } from '../ui/notice';
import { PulseTrace } from '../ui/pulse';

import { ApplicationDomainEditor } from './application-domain-editor';
import { ControlPlaneUpgrades } from './control-plane-upgrades';
import {
  FleetApi,
  type FleetNode,
  type NodeReplicaList,
  runsControlPlane,
  type ServerVolumeList,
} from './fleet-api';
import { NodeMetricsPanel } from './node-metrics';
import { PublicAddressesEditor } from './public-addresses-editor';
import { ServerNameRow } from './server-name-row';
import { ServerDanger } from './server-danger';
import { ServerReach } from './server-reach';
import { ServerVolumes } from './server-volumes';
import { UntrackedContainers } from './untracked-containers';
import { serverView, type Text } from './server-view';

interface ServerSection {
  readonly k: 'general' | 'agent' | 'resources' | 'metrics' | 'danger';
  readonly label: string;
  readonly icon: IconName;
  readonly head?: string;
  readonly ours?: boolean;
}

const SECTIONS: readonly ServerSection[] = [
  { k: 'general', label: 'General', icon: 'adjustments', head: 'Server' },
  { k: 'agent', label: 'Agent', icon: 'plug-connected', ours: true },
  { k: 'resources', label: 'Resources', icon: 'box' },
  { k: 'metrics', label: 'Metrics', icon: 'chart-bar' },
  { k: 'danger', label: 'Danger zone', icon: 'alert-triangle', head: 'Operations' },
];

/** How often the page reads the server again, as the servers list and the charts do. */
const REFRESH_MS = 30_000;

/** On a phone, two lines per application: its name and state, then its place and its limits. */
const COLUMNS =
  'grid-cols-[minmax(0,1.3fr)_minmax(0,1.1fr)_minmax(0,0.5fr)_minmax(0,0.6fr)_minmax(0,1.3fr)] max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-y-1';

/** 12 Server (#264): one server's facts, agent and replicas, read from the API. */
@Component({
  selector: 'sk-server-page',
  imports: [
    ApplicationDomainEditor,
    ControlPlaneUpgrades,
    CurrentInSight,
    Icon,
    LocalDate,
    NgTemplateOutlet,
    NodeMetricsPanel,
    PublicAddressesEditor,
    ServerNameRow,
    ServerDanger,
    ServerReach,
    RouterLink,
    ServerVolumes,
    T,
    UntrackedContainers,
    PulseTrace,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @switch (state()) {
      @case ('loading') {
        <p role="status" class="text-[13px] text-mute2">{{ 'Loading…' | t }}</p>
      }
      @case ('missing') {
        <div class="page">
          <h1 class="page-title">{{ 'Server not found' | t }}</h1>
          <p class="text-[13px] text-mute2">
            {{ 'This server does not exist in this organization, or you cannot see it.' | t }}
          </p>
          <a class="btn btn-sm self-start" [routerLink]="['/orgs', organizationId(), 'servers']"
            ><sk-icon name="server-2" />{{ 'Servers' | t }}</a
          >
        </div>
      }
      @case ('failed') {
        <div class="page">
          <p role="alert" class="text-[13px] text-mute2">
            {{ 'This server could not be read.' | t }}
          </p>
          <button type="button" class="btn btn-sm self-start" (click)="load()">
            {{ 'Read again' | t }}
          </button>
        </div>
      }
      @default {
        @if (view(); as v) {
          <div class="flex flex-col gap-[18px]">
            <div class="page-head">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-3">
                  <h1 class="page-title">{{ v.name }}</h1>
                  <span class="pill" [style.color]="v.status.color"
                    ><sk-pulse [status]="v.status" />{{ v.status.label | t }}</span
                  >
                  @if (v.panel) {
                    <span class="pill">{{ 'Runs the control plane, no application' | t }}</span>
                  }
                  @if (v.agentVersion) {
                    <span class="pill">{{
                      'agent {version}' | t: { version: v.agentVersion }
                    }}</span>
                  }
                </div>
                @if (v.sub) {
                  <div class="mt-1.5 max-w-[720px] text-[13px] text-pretty text-mute2">
                    {{ v.sub }}
                  </div>
                }
              </div>
            </div>

            @if (v.warnings.length) {
              <div class="note note-warn items-center" role="status">
                <sk-icon name="alert-triangle" class="text-amber" />
                <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                  @for (warning of v.warnings; track warning.t) {
                    <span>{{ say(warning) }}</span>
                  }
                </div>
              </div>
            }

            <div class="grid items-start gap-7 md:grid-cols-[210px_minmax(0,1fr)]">
              <nav
                class="flex flex-col gap-0.5 max-md:flex-row max-md:overflow-x-auto md:sticky md:top-3"
                [skCurrentInSight]="current()"
                [attr.aria-label]="'Server' | t"
              >
                @for (x of sections; track x.k) {
                  <div class="flex shrink-0 flex-col">
                    @if (x.head) {
                      <div class="sidenav-head max-md:hidden">{{ x.head | t }}</div>
                    }
                    <a
                      class="sidenav-item max-md:whitespace-nowrap"
                      [class.danger]="x.k === 'danger'"
                      [routerLink]="[]"
                      [queryParams]="{ section: x.k }"
                      [attr.aria-current]="x.k === current() ? 'page' : null"
                    >
                      <sk-icon [name]="x.icon" />
                      <span class="flex-1">{{ x.label | t }}</span>
                    </a>
                  </div>
                }
              </nav>

              <div class="flex min-w-0 flex-col gap-4">
                @switch (current()) {
                  @case ('agent') {
                    <div>
                      <div class="flex items-center gap-2.5">
                        <h2 class="sec-title">{{ 'Shipkeep agent' | t }}</h2>
                      </div>
                      <p class="sec-desc">
                        {{
                          'The agent calls the control plane over outbound mTLS. No inbound port, no SSH key.'
                            | t
                        }}
                      </p>
                    </div>
                    <ng-container
                      *ngTemplateOutlet="stats; context: { $implicit: v.agent }"
                    ></ng-container>
                    <div class="note">
                      <sk-icon name="info-circle" class="text-mute" />
                      <span>{{
                        'The agent log is not shown here yet. Each application lists the actions its agent ran.'
                          | t
                      }}</span>
                    </div>
                    <section
                      class="card flex min-w-0 flex-col gap-3 p-5"
                      aria-labelledby="failover-title"
                    >
                      <h3 id="failover-title" class="text-[14px] font-medium">
                        {{ 'If a server fails' | t }}
                      </h3>
                      @for (f of failover; track f.t) {
                        <div
                          class="grid grid-cols-[52px_minmax(0,1fr)] gap-3 text-[12.5px] leading-normal"
                        >
                          <span class="font-mono text-fg">{{ f.t | t }}</span
                          ><span class="text-pretty text-fg3">{{ f.d | t }}</span>
                        </div>
                      }
                    </section>
                  }
                  @case ('resources') {
                    <div>
                      <h2 class="sec-title">{{ 'Resources' | t }}</h2>
                      <p class="sec-desc">
                        {{
                          'The applications with replicas on this server, as its agent last reported them. CPU and memory are the limits of those replicas together.'
                            | t
                        }}
                      </p>
                    </div>
                    <div class="card overflow-x-auto">
                      <div class="md:min-w-[700px]">
                        <div [class]="columns + ' grid-table th px-[18px] py-[11px] max-md:hidden'">
                          <span>{{ 'Resource' | t }}</span
                          ><span>{{ 'Project' | t }}</span
                          ><span>{{ 'CPU' | t }}</span
                          ><span>{{ 'Memory' | t }}</span
                          ><span>{{ 'State' | t }}</span>
                        </div>
                        @for (r of v.rows; track r.id) {
                          <div
                            [class]="
                              columns +
                              ' grid-table relative border-t border-line2 px-[18px] py-3 text-[12.5px] hover:bg-hover'
                            "
                            [attr.title]="r.containers"
                          >
                            <span class="flex min-w-0 items-center gap-2">
                              <sk-icon name="box" class="shrink-0 text-[15px] text-mute" />
                              <a
                                [routerLink]="r.link"
                                class="truncate after:absolute after:inset-0"
                                >{{ r.application }}</a
                              >
                            </span>
                            <span class="truncate text-fg3 max-md:order-1 max-md:pl-[23px]">{{
                              r.place
                            }}</span>
                            <span class="max-md:hidden">{{
                              r.cpu === null ? '—' : decimal(r.cpu)
                            }}</span>
                            <span class="max-md:hidden">{{ r.memory.t | t: r.memory.values }}</span>
                            <span class="order-1 text-right text-fg3 md:hidden"
                              >{{ r.cpu === null ? '—' : decimal(r.cpu) }} CPU ·
                              {{ r.memory.t | t: r.memory.values }}</span
                            >
                            <span
                              class="flex min-w-0 items-baseline gap-[7px] text-[12.5px]"
                              [class.text-dim]="!r.color"
                              [style.color]="r.color"
                            >
                              @if (r.color) {
                                <sk-pulse
                                  class="self-start"
                                  [status]="{ color: r.color, pulse: r.pulse }"
                                />
                              }
                              <span class="flex min-w-0 flex-col">
                                <span>{{ say(r.state) }}</span>
                                @if (r.detail) {
                                  <span class="text-[11.5px] text-mute2">{{ say(r.detail) }}</span>
                                }
                              </span>
                            </span>
                          </div>
                        } @empty {
                          <p class="px-5 py-4 text-[13px] text-mute2">
                            {{ 'No replica runs on this server.' | t }}
                          </p>
                        }
                      </div>
                    </div>
                    @if (v.truncated) {
                      <div class="note note-warn">
                        <sk-icon name="alert-triangle" class="text-amber" />
                        <span>{{ 'Only the first 200 replicas are counted.' | t }}</span>
                      </div>
                    }
                    <sk-server-volumes [organizationId]="organizationId()" [volumes]="volumes()" />
                    <sk-untracked-containers
                      [organizationId]="organizationId()"
                      [nodeId]="nodeId()"
                    />
                  }
                  @case ('metrics') {
                    @if (node(); as n) {
                      <sk-node-metrics [organizationId]="organizationId()" [node]="n" />
                    }
                  }
                  @case ('danger') {
                    <h2 class="sec-title">{{ 'Danger zone' | t }}</h2>
                    @if (node(); as n) {
                      <sk-server-danger [organizationId]="organizationId()" [node]="n" />
                    }
                  }
                  @default {
                    <h2 class="sec-title">{{ 'General' | t }}</h2>
                    @if (controlPlane(); as machine) {
                      <sk-control-plane-upgrades
                        [organizationId]="organizationId()"
                        [node]="machine"
                      />
                    }
                    <ng-container
                      *ngTemplateOutlet="stats; context: { $implicit: v.stats }"
                    ></ng-container>
                    <div class="card px-5 py-1.5">
                      @if (node(); as n) {
                        <sk-server-name-row
                          [organizationId]="organizationId()"
                          [node]="n"
                          (saved)="shown($event)"
                        />
                      }
                      @for (f of v.machine; track f.label) {
                        <div class="field-row">
                          <div class="field-label">{{ f.label | t }}</div>
                          <div class="flex min-w-0 items-center gap-3">
                            <div
                              class="min-w-0 flex-1 text-[13px]"
                              [class.truncate]="f.value"
                              [class.font-mono]="f.mono && f.value"
                              [class.text-dim]="!f.value"
                            >
                              {{ f.value ?? (f.none ?? 'Not reported' | t) }}
                            </div>
                            <!-- The addresses its domains are checked against are set here too, not only in the list. -->
                            @if (f.label === 'Public addresses' && node(); as n) {
                              <button
                                type="button"
                                class="btn btn-xs shrink-0"
                                [disabled]="addressesSaving()"
                                [attr.aria-label]="
                                  'Edit the public addresses of {name}' | t: { name: n.name }
                                "
                                (click)="domainOf.set(null); editing.set(n)"
                              >
                                {{ (n.publicAddresses.length ? 'Change' : 'Set') | t }}
                              </button>
                            }
                            @if (f.label === 'Domain for applications' && node(); as n) {
                              <button
                                type="button"
                                class="btn btn-xs shrink-0"
                                [disabled]="addressesSaving()"
                                [attr.aria-label]="
                                  'Edit the domain for the applications of {name}'
                                    | t: { name: n.name }
                                "
                                (click)="editing.set(null); domainOf.set(n)"
                              >
                                {{ (n.applicationDomain ? 'Change' : 'Set') | t }}
                              </button>
                            }
                          </div>
                        </div>
                        <!-- An address that nobody reaches is said beside it (#973). -->
                        @if (f.label === 'Public addresses' && node(); as n) {
                          <sk-server-reach [organizationId]="organizationId()" [node]="n" />
                        }
                      }
                      <div class="field-row">
                        <div class="field-label">{{ 'Enrolled' | t }}</div>
                        <div class="text-[13px]">
                          {{ node()?.createdAt | localDate: 'mediumDate' }}
                        </div>
                      </div>
                    </div>
                    <!-- The server as it was when the editor opened: a refresh never replaces what is typed. -->
                    @if (editing(); as n) {
                      <sk-public-addresses-editor
                        [organizationId]="organizationId()"
                        [node]="n"
                        (saved)="addressesSaved($event)"
                        (cancelled)="editing.set(null)"
                        (saving)="addressesSaving.set($event)"
                      />
                    }
                    @if (domainOf(); as n) {
                      <sk-application-domain-editor
                        [organizationId]="organizationId()"
                        [node]="n"
                        (saved)="addressesSaved($event)"
                        (declared)="shown($event)"
                        (cancelled)="domainOf.set(null)"
                        (saving)="addressesSaving.set($event)"
                      />
                    }
                  }
                }
              </div>
            </div>
          </div>

          <ng-template #stats let-items>
            <div class="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3">
              @for (k of items; track k.label) {
                <div class="rounded-[14px] border border-line bg-black px-4 py-3.5">
                  <div class="flex items-center gap-[7px] text-[12px] text-mute">
                    <sk-icon [name]="k.icon" class="text-[14px]" />{{ k.label | t }}
                  </div>
                  <div
                    class="mt-2 text-[24px] tracking-[-0.02em]"
                    [style.color]="k.color || '#EDEDEF'"
                  >
                    {{ say(k.value) }}
                  </div>
                  @if (k.sub) {
                    <div class="mt-0.5 text-[11.5px] text-dim">{{ say(k.sub) }}</div>
                  }
                  @if (k.part) {
                    <div class="mt-1.5 text-[11.5px] text-dim">{{ say(k.part) }}</div>
                  }
                </div>
              }
            </div>
          </ng-template>
        }
      }
    }
  `,
})
export class ServerPage {
  readonly organizationId = input.required<string>();
  readonly nodeId = input.required<string>();
  private readonly untracked = viewChild(UntrackedContainers);
  private readonly api = inject(FleetApi);
  private readonly i18n = inject(I18n);
  private readonly crumbs = inject(PageCrumbs);
  protected readonly notice = inject(Notice);
  protected readonly sections = SECTIONS;
  protected readonly columns = COLUMNS;
  protected readonly failover = [
    { t: '15 s', d: 'Without a heartbeat, the server becomes suspect.' },
    { t: '60 s', d: 'The lease expires: the server is down.' },
    {
      t: '—',
      d: 'Coming soon: its replicas without volumes move to healthy servers by themselves.',
    },
  ];
  private readonly section = toSignal(
    inject(ActivatedRoute).queryParamMap.pipe(map((params) => params.get('section'))),
  );
  protected readonly current = computed(
    () => SECTIONS.find((x) => x.k === this.section())?.k ?? 'general',
  );
  protected readonly node = signal<FleetNode | null>(null);
  /** The server whose public addresses are being edited, as it was when the editor opened. */
  protected readonly editing = signal<FleetNode | null>(null);
  /** The server whose domain for applications is being edited; never both editors at once. */
  protected readonly domainOf = signal<FleetNode | null>(null);
  protected readonly addressesSaving = signal(false);
  private readonly replicas = signal<NodeReplicaList | null>(null);
  /** Null when they cannot be read: the rest of the page does not need them. */
  protected readonly volumes = signal<ServerVolumeList | null>(null);
  protected readonly state = signal<'loading' | 'ready' | 'missing' | 'failed'>('loading');
  private readonly now = signal(Date.now());
  /** This server, when the control plane runs on it. */
  protected readonly controlPlane = computed(() => {
    const node = this.node();
    return node && runsControlPlane(node) ? node : null;
  });
  protected readonly view = computed(() => {
    const node = this.node();
    const replicas = this.replicas();
    return node && replicas
      ? serverView(this.organizationId(), node, replicas, this.now(), this.volumes()?.items)
      : null;
  });
  #revision = 0;

  constructor() {
    effect(() => {
      this.organizationId();
      this.nodeId();
      untracked(() => {
        this.node.set(null);
        this.editing.set(null);
        this.domainOf.set(null);
        // A save under way for the server before ends with its editor: nothing would clear it.
        this.addressesSaving.set(false);
        this.replicas.set(null);
        this.volumes.set(null);
        this.state.set('loading');
        void this.load();
      });
    });
    effect(() => {
      const node = this.node();
      if (!node) return;
      untracked(() => {
        this.crumbs.set([
          { label: 'Servers', link: ['/orgs', this.organizationId(), 'servers'] },
          { label: node.name, raw: true },
        ]);
      });
    });
    const refresh = setInterval(() => {
      this.now.set(Date.now());
      if (this.state() !== 'ready') return;
      void this.load();
      this.untracked()?.refresh();
    }, REFRESH_MS);
    const tick = setInterval(() => {
      this.now.set(Date.now());
    }, 5_000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(refresh);
      clearInterval(tick);
    });
  }

  /** Reads the server and what runs on it; a newer read wins over an older one. */
  protected async load(): Promise<void> {
    const revision = ++this.#revision;
    const organizationId = this.organizationId();
    const nodeId = this.nodeId();
    try {
      const [node, replicas, volumes] = await Promise.all([
        this.api.node(organizationId, nodeId),
        this.api.nodeReplicas(organizationId, nodeId),
        this.api.volumes(organizationId, { nodeId }).catch(() => null),
      ]);
      if (revision !== this.#revision) return;
      this.node.set(node);
      this.replicas.set(replicas);
      this.volumes.set(volumes);
      this.state.set('ready');
    } catch (error: unknown) {
      if (revision !== this.#revision) return;
      // A server outside the organization and one the account may not see both answer 404.
      if (error instanceof IdentityRequestError && error.status === 404) this.state.set('missing');
      else if (this.state() !== 'ready') this.state.set('failed');
    }
  }

  protected say(text: Text): string {
    // Fractions, such as reserved cores, take the interface language's decimal mark.
    const values = text.values
      ? Object.fromEntries(
          Object.entries(text.values).map(([key, value]) => [
            key,
            typeof value === 'number' && !Number.isInteger(value) ? this.decimal(value) : value,
          ]),
        )
      : undefined;
    return text.count
      ? this.i18n.count(text.count.n, text.t, text.count.other, values)
      : this.i18n.t(text.t, values);
  }

  /** 0.25 in English, 0,25 in French: at most two decimals. */
  protected decimal(value: number): string {
    return value.toLocaleString(this.i18n.language() === 'fr' ? 'fr-FR' : 'en-US', {
      maximumFractionDigits: 2,
    });
  }

  /** The saved server comes back from the editor: the page shows its addresses at once. */
  protected addressesSaved(node: FleetNode): void {
    this.shown(node);
    this.editing.set(null);
    this.domainOf.set(null);
    this.addressesSaving.set(false);
  }

  protected shown(node: FleetNode): void {
    // A read that began before the save would put the old values back.
    this.#revision++;
    this.node.set(node);
  }
}
