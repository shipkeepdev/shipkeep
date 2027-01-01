import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { ageSeconds, bytes, nodeStatus, percent } from '../dashboard/format';
import { I18n, T } from '../ui/i18n';
import { PulseTrace } from '../ui/pulse';
import { Collection } from '../workspace/collection';

import { AgentUpgrades } from './agent-upgrades';
import { FleetApi, type FleetNode, runsApplications } from './fleet-api';
import { NodeReadoptions } from './node-readoptions';
import { OpenOrders } from './open-orders';

/** On a phone: its name, its state and its capacity. The rest is on its page. */
const COLUMNS =
  'grid-cols-[minmax(0,1.5fr)_minmax(0,0.8fr)_minmax(130px,1.3fr)_minmax(0,1fr)_minmax(0,1fr)] max-sm:grid-cols-[minmax(0,1.2fr)_112px_minmax(0,0.8fr)]';

/**
 * 03 Servers: the list, with what waits for an answer about it. A server is added, changed and
 * removed on pages of their own.
 */
@Component({
  selector: 'sk-servers-page',
  imports: [AgentUpgrades, NodeReadoptions, OpenOrders, RouterLink, T, PulseTrace],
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
        <a class="btn btn-primary max-sm:w-full" [routerLink]="['new']">{{ 'Add a server' | t }}</a>
      </div>

      <sk-open-orders
        [organizationId]="organizationId()"
        [nodes]="nodes.state() === 'ready' ? nodes.items() : null"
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

      <div
        class="card overflow-x-auto"
        role="region"
        [attr.aria-label]="'Servers' | t"
        tabindex="0"
      >
        <div class="sm:min-w-[720px]">
          <div
            [class]="
              columns + ' grid gap-3 border-b border-line px-5 py-2.5 text-[11.5px] text-dim2'
            "
          >
            <span>{{ 'Name' | t }}</span
            ><span>{{ 'State' | t }}</span
            ><span>{{ 'Capacity' | t }}</span
            ><span class="max-sm:hidden">{{ 'Public address' | t }}</span
            ><span class="max-sm:hidden">{{ 'System' | t }}</span>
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
                    ' relative grid items-center gap-3 border-b border-line2 px-5 py-[13px] text-[13px] hover:bg-hover'
                  "
                >
                  <div class="min-w-0">
                    <a
                      class="block truncate font-mono text-[12.5px] after:absolute after:inset-0"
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
                      <sk-pulse [status]="n.status" column />{{ n.status.label | t }}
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
                      <span class="sm:whitespace-nowrap">{{ n.spec || '—' }}</span>
                    </div>
                    <div class="flex flex-col gap-[3px] text-[11px] text-mute2">
                      <span class="sm:whitespace-nowrap"
                        >{{ 'Disk' | t }} · {{ n.disk === null ? '—' : n.disk + ' %' }}</span
                      >
                      <div class="bar">
                        <span class="bg-mute2" [style.width.%]="n.disk ?? 0"></span>
                      </div>
                    </div>
                  </div>
                  <div class="flex min-w-0 flex-col items-start gap-1 max-sm:hidden">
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
                  </div>
                  <span class="truncate font-mono text-[11.5px] text-fg3 max-sm:hidden">{{
                    n.os || '—'
                  }}</span>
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
    </div>
  `,
})
export class ServersPage {
  private readonly api = inject(FleetApi);
  private readonly i18n = inject(I18n);
  protected readonly columns = COLUMNS;
  readonly organizationId = input.required<string>();
  protected readonly nodes = new Collection<FleetNode>(() => this.api.nodes(this.organizationId()));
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
        beat: ageSeconds(node.lastHeartbeatAt, this.now()),
        agent: [text('agent_version') && `agent ${text('agent_version')}`, text('hostname')]
          .filter(Boolean)
          .join(' · '),
        spec: [cpu ? `${String(cpu)} CPU` : '', memory ? this.i18n.size(memory.bytes) : '']
          .filter(Boolean)
          // On a phone it takes two lines: a number stays with its unit.
          .map((part) => part.replaceAll(' ', '\u00a0'))
          .join(' · '),
        disk: disk ? percent(disk - free, disk) : null,
        os: [text('os'), text('os_version')].filter(Boolean).join(' '),
      };
    }),
  );

  constructor() {
    effect(() => {
      this.organizationId();
      void this.nodes.refresh();
    });
    const timer = setInterval(() => {
      this.now.set(Date.now());
    }, 1000);
    const refresh = setInterval(() => {
      void this.nodes.refresh(true);
    }, 30_000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
      clearInterval(refresh);
    });
  }
}
