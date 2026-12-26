import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  type ElementRef,
  inject,
  input,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { ageSeconds, bytes, nodeStatus, percent } from '../dashboard/format';
import { MutationRunner } from '../identity/mutation-runner';
import { ShellContext } from '../shell/shell-context';
import { I18n, T } from '../ui/i18n';
import { Collection } from '../workspace/collection';

import { AgentUpgrades } from './agent-upgrades';
import { FleetApi, type FleetNode, runsApplications, runsControlPlane } from './fleet-api';
import { JoinTokenCard } from './join-token-card';
import { NodeMetricsPanel } from './node-metrics';
import { NodeReadoptions } from './node-readoptions';
import { OpenOrders } from './open-orders';
import { OpenPairings, type Place, type WantedServer } from './open-pairings';
import { OrderedServer } from './ordered-server';
import { PublicAddressesEditor } from './public-addresses-editor';
import type { ServerOrder } from './server-orders-api';
import { ServerPairing } from './server-pairing';
import { ServerRemoval } from './server-removal';

const COLUMNS =
  'grid-cols-[minmax(0,1.1fr)_minmax(0,0.8fr)_minmax(130px,1.4fr)_minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,0.8fr)_84px]';

/**
 * 03 Servers: status of every agent, the public addresses domains are checked against, adding one
 * (ADR 0043), confirmed removal.
 */
@Component({
  selector: 'sk-servers-page',
  imports: [
    AgentUpgrades,
    JoinTokenCard,
    NodeMetricsPanel,
    NodeReadoptions,
    OpenOrders,
    OrderedServer,
    PublicAddressesEditor,
    RouterLink,
    ServerPairing,
    ServerRemoval,
    T,
  ],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="page">
      <div class="page-head">
        <div>
          <h1 class="page-title">{{ 'Servers' | t }}</h1>
          <div class="page-sub">
            {{
              'Servers run the agent and host your applications. None accepts connections from the panel.'
                | t
            }}
          </div>
        </div>
        @if (!adding() && nodes.state() !== 'loading') {
          <button
            #add
            type="button"
            class="btn btn-primary max-sm:w-full"
            [disabled]="busy()"
            (click)="startAdding()"
          >
            {{ 'Add a server' | t }}
          </button>
        }
      </div>

      @if (adding() === 'pairing') {
        <sk-server-pairing
          [organizationId]="organizationId()"
          [pairingId]="pairing()"
          (opened)="follow({ pairing: $event })"
          (ordered)="follow({ order: $event.id })"
          (joined)="counted(true)"
          (manual)="useToken()"
          (closed)="stopAdding()"
        />
      } @else if (adding() === 'order') {
        <sk-ordered-server
          [organizationId]="organizationId()"
          [orderId]="order()!"
          (joined)="counted(true)"
          (retried)="orderAgain($event)"
          (byHand)="restart('here')"
          (code)="follow({ pairing: $event })"
          (closed)="stopAdding()"
        />
      } @else if (adding() === 'token') {
        <sk-join-token [organizationId]="organizationId()" (closed)="stopAdding()" />
      }

      @if (runner.problem(); as problem) {
        <div class="alert" role="alert">{{ problem | t }}</div>
      }

      <sk-open-orders
        [organizationId]="organizationId()"
        [nodes]="nodes.state() === 'ready' ? nodes.items() : null"
        [shown]="order()"
        (followed)="follow({ order: $event })"
      />

      <sk-agent-upgrades
        [organizationId]="organizationId()"
        [nodes]="nodes.items()"
        (rolloutEnded)="nodes.refresh()"
      />

      <sk-node-readoptions
        [organizationId]="organizationId()"
        [nodes]="nodes.items()"
        (changed)="nodes.refresh()"
      />

      <!-- Nothing to list yet: adding the first one is the whole page. -->
      <div
        class="card overflow-x-auto"
        role="region"
        [attr.aria-label]="'Servers' | t"
        tabindex="0"
        [hidden]="adding() && nodes.state() === 'ready' && !nodes.items().length"
      >
        <div class="min-w-[1000px]">
          <div
            [class]="
              columns + ' grid gap-3 border-b border-line px-5 py-2.5 text-[11.5px] text-dim2'
            "
          >
            <span>{{ 'Name' | t }}</span
            ><span>{{ 'State' | t }}</span
            ><span>{{ 'Capacity' | t }}</span
            ><span>{{ 'Public address' | t }}</span
            ><span>{{ 'System' | t }}</span
            ><span>{{ 'Lease' | t }}</span
            ><span></span>
          </div>
          @switch (nodes.state()) {
            @case ('loading') {
              <p role="status" class="px-5 py-4 text-[13px] text-mute2">{{ 'Loading…' | t }}</p>
            }
            @case ('failed') {
              <p role="alert" class="px-5 py-4 text-[13px] text-rose">{{ nodes.problem() | t }}</p>
            }
            @default {
              @for (n of rows(); track n.node.id) {
                <div
                  [class]="
                    columns +
                    ' grid items-center gap-3 border-b border-line2 px-5 py-[13px] text-[13px]'
                  "
                  [style.background]="
                    removing()?.id === n.node.id ? 'oklch(0.68 0.17 25 / 0.06)' : null
                  "
                >
                  <div class="min-w-0">
                    <a
                      class="block truncate font-mono text-[12.5px] hover:underline"
                      [routerLink]="['/orgs', organizationId(), 'servers', n.node.id]"
                      >{{ n.node.name }}</a
                    >
                    <div class="mt-0.5 truncate text-[11px] text-dim">{{ n.agent }}</div>
                    @if (n.panel) {
                      <div class="mt-0.5 text-[11px] text-mute2">
                        {{ 'Runs the control plane, no application' | t }}
                      </div>
                    }
                  </div>
                  <div>
                    <div
                      class="flex items-center gap-[7px] text-[12.5px]"
                      [style.color]="n.status.color"
                    >
                      <span class="dot" [style.background]="n.status.color"></span
                      >{{ n.status.label | t }}
                    </div>
                    <div class="mt-0.5 text-[11px] text-dim">
                      @if (n.beat !== null) {
                        {{ '{s} s ago' | t: { s: n.beat } }}
                      } @else {
                        {{ 'never' | t }}
                      }
                    </div>
                  </div>
                  <div class="flex flex-col gap-[5px]">
                    <div class="flex flex-col gap-[3px] text-[11px] text-mute2">
                      <span class="whitespace-nowrap">{{ n.spec || '—' }}</span>
                    </div>
                    <div class="flex flex-col gap-[3px] text-[11px] text-mute2">
                      <span class="whitespace-nowrap"
                        >{{ 'Disk' | t }} · {{ n.disk === null ? '—' : n.disk + ' %' }}</span
                      >
                      <div class="bar">
                        <span class="bg-mute2" [style.width.%]="n.disk ?? 0"></span>
                      </div>
                    </div>
                  </div>
                  <div class="flex min-w-0 flex-col items-start gap-1">
                    @if (n.node.publicAddresses.length) {
                      <span class="max-w-full truncate font-mono text-[11.5px] text-fg3">{{
                        n.node.publicAddresses[0]
                      }}</span>
                      @if (n.node.publicAddresses.length > 1) {
                        <span class="text-[11px] text-dim">{{
                          '+{n} more' | t: { n: n.node.publicAddresses.length - 1 }
                        }}</span>
                      }
                    } @else {
                      <span class="text-[11.5px] text-dim">{{ 'not set' | t }}</span>
                    }
                    <button
                      type="button"
                      class="btn btn-xs"
                      [disabled]="busy()"
                      [attr.aria-label]="
                        'Edit the public addresses of {name}' | t: { name: n.node.name }
                      "
                      (click)="edit(n.node)"
                    >
                      {{ (n.node.publicAddresses.length ? 'Change' : 'Set') | t }}
                    </button>
                  </div>
                  <span class="truncate font-mono text-[11.5px] text-fg3">{{ n.os || '—' }}</span>
                  <span class="text-[12px] text-fg3">{{
                    'epoch {n}' | t: { n: n.node.leaseEpoch }
                  }}</span>
                  @if (n.controlPlane) {
                    <!-- Its agent upgrades the control plane: it is not removed from here. -->
                    <span></span>
                  } @else {
                    <button
                      type="button"
                      class="btn btn-sm justify-self-end px-3 py-1.5"
                      [disabled]="busy()"
                      [attr.aria-label]="'Remove {name}' | t: { name: n.node.name }"
                      (click)="startRemoval(n.node)"
                    >
                      {{ 'Remove' | t }}
                    </button>
                  }
                </div>
              } @empty {
                <p class="px-5 py-6 text-[13px] text-mute2">
                  {{ 'No server yet. Add one to deploy your first application.' | t }}
                </p>
              }
            }
          }
        </div>
      </div>

      @if (nodes.items().length) {
        <sk-node-metrics [organizationId]="organizationId()" [nodes]="nodes.items()" />
      }

      @if (removing(); as node) {
        <sk-server-removal
          [organizationId]="organizationId()"
          [node]="node"
          (removed)="removed($event)"
          (cancelled)="keep()"
        />
      }

      @if (editing(); as node) {
        <sk-public-addresses-editor
          [organizationId]="organizationId()"
          [node]="node"
          (saved)="saved()"
          (cancelled)="editing.set(null)"
          (saving)="saving.set($event)"
        />
      }

      <section class="card flex min-w-0 flex-col gap-3 p-5" aria-labelledby="failover-title">
        <h2 id="failover-title" class="text-[14px] font-medium">{{ 'If a server fails' | t }}</h2>
        @for (f of failover; track f.t) {
          <div class="grid grid-cols-[52px_minmax(0,1fr)] gap-3 text-[12.5px] leading-normal">
            <span class="font-mono text-fg">{{ f.t | t }}</span
            ><span class="text-pretty text-fg3">{{ f.d | t }}</span>
          </div>
        }
      </section>
    </div>
  `,
})
export class ServersPage {
  private readonly router = inject(Router);
  private readonly api = inject(FleetApi);
  protected readonly i18n = inject(I18n);
  protected readonly runner = inject(MutationRunner);
  private readonly shell = inject(ShellContext);
  private readonly pairings = inject(OpenPairings);
  protected readonly columns = COLUMNS;
  readonly organizationId = input.required<string>();
  /** The server being added, in the address: a reload comes back to it. */
  readonly pairing = input<string>();
  /** The server that was ordered, in the address too (ADR 0044). */
  readonly order = input<string>();
  private readonly addButton = viewChild<ElementRef<HTMLButtonElement>>('add');
  protected readonly adding = linkedSignal<'pairing' | 'order' | 'token' | null>(() => {
    // Of the organization in the address: another one starts over.
    if (!this.organizationId()) return null;
    return this.order() ? 'order' : this.pairing() ? 'pairing' : null;
  });
  protected readonly nodes = new Collection<FleetNode>(() => this.api.nodes(this.organizationId()));
  protected readonly removing = signal<FleetNode | null>(null);
  protected readonly editing = signal<FleetNode | null>(null);
  /** The address editor's save in flight; with the page's own runner, it holds row actions. */
  protected readonly saving = signal(false);
  protected readonly busy = computed(() => this.runner.busy() || this.saving());
  private readonly now = signal(Date.now());
  protected readonly rows = computed(() =>
    this.nodes.items().map((node) => {
      const facts = node.facts as Record<string, unknown>;
      const text = (key: string) => {
        const value = facts[key];
        return typeof value === 'string' ? value : '';
      };
      const disk = typeof facts['disk_bytes'] === 'number' ? facts['disk_bytes'] : 0;
      const free = typeof facts['disk_free_bytes'] === 'number' ? facts['disk_free_bytes'] : 0;
      const memory = bytes(facts['memory_bytes']);
      const cpu = typeof facts['cpu_count'] === 'number' ? facts['cpu_count'] : null;
      return {
        node,
        status: nodeStatus(node.status),
        panel: !runsApplications(node),
        // Kept while its agent answers: it upgrades the control plane.
        controlPlane: runsControlPlane(node) && node.status !== 'down',
        beat: ageSeconds(node.lastHeartbeatAt, this.now()),
        agent: [text('agent_version') && `agent ${text('agent_version')}`, text('hostname')]
          .filter(Boolean)
          .join(' · '),
        spec: [cpu ? `${String(cpu)} CPU` : '', memory ? this.i18n.size(memory.bytes) : '']
          .filter(Boolean)
          .join(' · '),
        disk: disk ? percent(disk - free, disk) : null,
        os: [text('os'), text('os_version')].filter(Boolean).join(' '),
      };
    }),
  );
  protected readonly failover = [
    { t: '15 s', d: 'Without a heartbeat, the server becomes suspect.' },
    { t: '60 s', d: 'The lease expires: the server is down.' },
    {
      t: '—',
      d: 'Coming soon: its replicas without volumes move to healthy servers by themselves.',
    },
  ];

  constructor() {
    effect(() => {
      this.organizationId();
      void this.nodes.refresh();
    });
    // From the first steps of an organization, whose button says it already.
    if (this.router.currentNavigation()?.extras.state?.['add'])
      afterNextRender(() => {
        this.startAdding();
      });
    const timer = setInterval(() => {
      this.now.set(Date.now());
    }, 1000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
    });
  }

  protected startAdding(): void {
    if (this.busy()) return;
    this.keep();
    this.editing.set(null);
    this.adding.set('pairing');
  }

  /** Puts the server being added in the address, without a new entry in the history. */
  protected async follow(added: { pairing?: string; order?: string }): Promise<void> {
    await this.router.navigate(['/orgs', this.organizationId(), 'servers'], {
      queryParams: added,
      replaceUrl: true,
    });
  }

  /** Back to the first card, once the address no longer names the server it followed. */
  protected async restart(place: Place): Promise<void> {
    await this.follow({});
    this.pairings.place.set(place);
    this.adding.set('pairing');
  }

  protected async orderAgain(wanted: WantedServer | null): Promise<void> {
    this.pairings.wanted.set(this.organizationId(), wanted);
    await this.restart('hetzner');
  }

  protected useToken(): void {
    this.adding.set('token');
  }

  protected stopAdding(): void {
    this.adding.set(null);
    if (this.pairing() || this.order()) void this.follow({});
    void this.nodes.refresh(true);
    setTimeout(() => this.addButton()?.nativeElement.focus());
  }

  /** One panel at a time: editing addresses and removing a server never overlap. */
  protected edit(node: FleetNode): void {
    // A removal or a save in flight keeps its runner until it finishes and refreshes the list.
    if (this.busy()) return;
    this.keep();
    this.editing.set(node);
  }

  protected startRemoval(node: FleetNode): void {
    if (this.busy()) return;
    this.editing.set(null);
    // A refusal left by another server would hold this one back.
    this.runner.reset();
    this.removing.set(node);
  }

  protected async saved(): Promise<void> {
    this.saving.set(false);
    this.editing.set(null);
    await this.nodes.refresh();
  }

  protected keep(): void {
    this.removing.set(null);
    this.runner.reset();
  }

  protected async removed(order: ServerOrder | null): Promise<void> {
    this.removing.set(null);
    // What becomes of it at its provider, which may take a moment or refuse.
    if (order) await this.follow({ order: order.id });
    await this.counted();
  }

  /** A server came or went: the frame counts the connected agents too. */
  protected async counted(quiet = false): Promise<void> {
    await Promise.all([this.nodes.refresh(quiet), this.shell.refresh()]);
  }
}
