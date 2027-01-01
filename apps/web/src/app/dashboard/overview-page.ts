import { ChangeDetectionStrategy, Component, computed, effect, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { actorName } from '../audit/actor';
import { type AuditEvent } from '../audit/audit-api';
import { ago, backupSummary } from '../data/backup-view';
import { type EnvironmentVolume } from '../delivery/delivery-api';
import { size, volumeTitle, WARN_PERCENT } from '../delivery/volume-view';
import { runsApplications } from '../fleet/fleet-api';
import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { ShellContext } from '../shell/shell-context';
import { Count, I18n, T, type TextValues } from '../ui/i18n';
import { PulseTrace } from '../ui/pulse';
import { ScrollRegion } from '../ui/scroll-region';
import { type DeploymentRow, OverviewStore } from '../workspace/overview-store';
import {
  ageSeconds,
  AMBER,
  bytes,
  clock,
  diskUse,
  duration,
  GREEN,
  leftLive,
  nodeStatus,
  pastDeployment,
  servingDeployment,
  type Status,
  percent,
  RED,
  shortDate,
} from './format';
import { RequestsChart } from './requests-chart';

interface Kpi {
  readonly icon: IconName;
  readonly label: string;
  readonly value: string;
  readonly unit: string;
  readonly delta: string;
  readonly deltaValues?: TextValues;
  readonly deltaColor: string;
  readonly sub: string;
  readonly subValues?: TextValues;
}

interface Alert {
  readonly title: string;
  readonly titleValues: TextValues;
  readonly sub: string;
  readonly subValues?: TextValues;
  readonly color: string;
  readonly at: string;
}

/** Volumes named one by one; the others are counted. */
const NAMED_VOLUMES = 5;
/** The same for the databases, and for the volumes, whose backup is late. */
const NAMED_LATE = 5;
const DAY = 24 * 60 * 60 * 1000;

/** 01 Overview: what runs, what is wrong and what happened, for the whole organization. */
@Component({
  selector: 'sk-overview-page',
  imports: [Count, Icon, RequestsChart, RouterLink, ScrollRegion, T, PulseTrace],
  providers: [OverviewStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './overview-page.html',
})
export class OverviewPage {
  protected readonly store = inject(OverviewStore);
  protected readonly shell = inject(ShellContext);
  private readonly i18n = inject(I18n);
  protected readonly organizationId = computed(() => this.shell.organizationId() ?? '');
  protected rowStatus({ application, deployment }: DeploymentRow): Status {
    return pastDeployment(
      deployment,
      servingDeployment(application.deployments)?.id === deployment.id,
    );
  }
  protected readonly nodeStatus = nodeStatus;
  protected readonly duration = duration;

  protected readonly kpis = computed((): readonly Kpi[] => {
    const apps = this.store.applications();
    const live = apps.filter((a) => leftLive(a.deployments.at(0))).length;
    const failing = apps.filter((a) => a.deployments.at(0)?.state === 'failed');
    const visible = this.store.nodes() !== null || this.store.loading();
    const all = this.store.nodes() ?? [];
    const nodes = all.filter(runsApplications);
    const ready = nodes.filter((n) => n.status === 'ready').length;
    const unwell = all.filter((n) => n.status === 'suspect' || n.status === 'down');
    const firstUnwell = unwell.at(0);
    const since = Date.now() - DAY;
    const today = apps
      .flatMap((a) => a.deployments)
      .filter((d) => Date.parse(d.startedAt) >= since);
    const finished = today
      .filter((d) => d.finishedAt)
      .map((d) => (Date.parse(d.finishedAt ?? d.startedAt) - Date.parse(d.startedAt)) / 1000)
      .sort((a, b) => a - b);
    const median = finished.length
      ? Math.round(finished[Math.floor(finished.length / 2)] ?? 0)
      : null;
    const count = (state: string) => today.filter((d) => d.state === state).length;
    return [
      {
        icon: 'apps',
        label: 'Apps live',
        value: String(live),
        unit: `/ ${String(apps.length)}`,
        delta: failing.length ? '{n} failing' : '',
        deltaValues: { n: failing.length },
        deltaColor: RED,
        sub: failing.length
          ? '{names}'
          : !apps.length
            ? 'No application yet'
            : live === apps.length
              ? 'Every application runs its last release'
              : '{n} not live',
        subValues: {
          names: failing.map((a) => `${a.name} · ${a.project}`).join(', '),
          n: apps.length - live,
        },
      },
      {
        icon: 'server-2',
        label: 'Servers ready',
        value: visible ? String(ready) : '—',
        unit: visible ? `/ ${String(nodes.length)}` : '',
        delta: unwell.length ? '{n} suspect' : '',
        deltaValues: { n: unwell.length },
        deltaColor: AMBER,
        sub: !visible
          ? 'Visible to administrators'
          : firstUnwell
            ? '{name} no heartbeat for {s} s'
            : nodes.length
              ? 'Every server sends heartbeats'
              : all.length
                ? 'None for applications yet'
                : 'No server connected yet',
        subValues: firstUnwell
          ? { name: firstUnwell.name, s: ageSeconds(firstUnwell.lastHeartbeatAt) ?? '—' }
          : undefined,
      },
      {
        icon: 'rocket',
        label: 'Deployments · 24 h',
        value: String(today.length),
        unit: '',
        delta: median === null ? '' : 'median {s} s',
        deltaValues: { s: median ?? 0 },
        deltaColor: '#8B8B93',
        sub: '{live} live · {failed} failed · {cancelled}',
        subValues: {
          live: today.filter((d) => leftLive(d)).length,
          failed: count('failed'),
          cancelled: this.i18n.count(count('cancelled'), '1 cancelled', '{n} cancelled'),
        },
      },
      this.backups(),
    ];
  });

  /** "4 / 4 · on time · the last one 8 h ago", from the level the control plane gives each. */
  private backups(): Kpi {
    const tile = { icon: 'database', label: 'Backups' } as const;
    const none = { ...tile, value: '—', unit: '', delta: '', deltaColor: GREEN };
    const [databases, volumes] = [this.store.databases(), this.store.volumes()];
    if (!databases || !volumes)
      return {
        ...none,
        sub: this.store.loading()
          ? ''
          : databases
            ? 'The volumes could not be read'
            : 'The databases could not be read',
      };
    const backups = [...databases.items, ...volumes.items].flatMap(({ backup }) => backup ?? []);
    if (!backups.length) return { ...none, sub: 'Nothing to back up yet' };
    const truncated = databases.truncated || volumes.truncated;
    const { good, late, unplanned, awaited, latest } = backupSummary(backups);
    const age = latest === null ? null : ago(latest);
    const [delta, n, deltaColor] = late
      ? (['{n} late', late, RED] as const)
      : unplanned
        ? (['{n} to schedule', unplanned, AMBER] as const)
        : awaited
          ? (['{n} to come', awaited, '#8B8B93'] as const)
          : (['on time', 0, GREEN] as const);
    return {
      ...tile,
      value: String(good),
      unit: `/ ${String(backups.length)}${truncated ? '+' : ''}`,
      delta,
      deltaValues: { n },
      deltaColor,
      sub: age ? 'the last one {age}' : 'No backup yet.',
      subValues: { age: age ? this.i18n.t(age.t, age.values) : '' },
    };
  }

  protected readonly tiles = computed(() =>
    (this.store.nodes() ?? []).slice(0, 6).map((node) => {
      const facts = node.facts as Record<string, unknown>;
      const disk = diskUse(facts);
      const memory = bytes(facts['memory_bytes']);
      const cpus = typeof facts['cpu_count'] === 'number' ? facts['cpu_count'] : null;
      return {
        node,
        status: nodeStatus(node.status),
        disk: disk?.percent ?? null,
        diskHigh: !!disk && disk.percent >= WARN_PERCENT,
        panel: !runsApplications(node),
        spec: [cpus ? `${String(cpus)} CPU` : null, memory && this.i18n.size(memory.bytes)]
          .filter(Boolean)
          .join(' · '),
      };
    }),
  );

  /** Enrolled machines, and none that an application can go to. */
  protected readonly nowhere = computed(() => {
    const nodes = (this.store.nodes() ?? []).filter((node) => node.status !== 'removed');
    return nodes.length > 0 && !nodes.some(runsApplications);
  });

  protected readonly alerts = computed((): readonly Alert[] => {
    const failed = this.store
      .applications()
      .filter((a) => a.deployments.at(0)?.state === 'failed')
      .map((a) => {
        const d = a.deployments.at(0);
        return {
          title: '{name}: deployment failed',
          titleValues: { name: a.name },
          sub: d?.error ? '{error}' : 'The previous release keeps serving',
          subValues: { error: d?.error ?? '' },
          color: RED,
          at: d ? clock(d.finishedAt ?? d.startedAt) : '',
        };
      });
    const nodes = (this.store.nodes() ?? [])
      .filter((n) => n.status === 'suspect' || n.status === 'down')
      .map((n) => ({
        title: n.status === 'down' ? '{name} down' : '{name} suspect',
        titleValues: { name: n.name },
        sub: 'No heartbeat for {s} s',
        subValues: { s: ageSeconds(n.lastHeartbeatAt) ?? '—' },
        color: n.status === 'down' ? RED : AMBER,
        at: n.lastHeartbeatAt ? clock(n.lastHeartbeatAt) : '',
      }));
    // A removed server's last disk concerns nobody any more.
    const disks = (this.store.nodes() ?? []).flatMap((n): Alert[] => {
      const disk = n.status === 'removed' ? null : diskUse(n.facts);
      if (!disk || disk.percent < WARN_PERCENT) return [];
      return [
        {
          title: '{name}: disk {percent} % full',
          titleValues: { name: n.name, percent: disk.percent },
          sub: '{free} left of {total}',
          subValues: { free: size(disk.free), total: size(disk.total) },
          color: AMBER,
          at: '',
        },
      ];
    });
    const full = this.store.fullVolumes();
    const volumes = full.slice(0, NAMED_VOLUMES).map((v): Alert => {
      const over = v.usage === 'over';
      const used = v.usedBytes ?? 0;
      return {
        title: over ? '{name}: volume past its size' : '{name}: volume {percent} % full',
        titleValues: {
          name: volumeTitle(v),
          percent: percent(used, v.sizeBytes),
        },
        sub: over ? '{used} of {size} · {server} takes nothing new' : '{used} of {size} · {server}',
        subValues: { used: size(used), size: size(v.sizeBytes), server: v.nodeName },
        color: over ? RED : AMBER,
        at: v.measuredAt ? clock(v.measuredAt) : '',
      };
    });
    if (full.length > NAMED_VOLUMES)
      volumes.push({
        title: '{n} more volumes from 80 % of their size',
        titleValues: { n: full.length - NAMED_VOLUMES },
        sub: 'Each server lists its own under Resources',
        color: AMBER,
        at: '',
      });
    const unprotected = [
      ...this.late(
        (this.store.databases()?.items ?? []).map((database) => ({
          ...database,
          title: database.name,
        })),
        {
          title: 'Other databases with a late backup: {n}',
          sub: 'The Databases page shows the age of each',
        },
      ),
      ...this.late(
        (this.store.volumes()?.items ?? []).map((volume) => ({
          ...volume,
          title: volumeTitle(volume),
        })),
        {
          title: 'Other volumes with a late backup: {n}',
          sub: 'Each app shows the age of its own under Persistent storage',
        },
      ),
    ];
    return [...failed, ...nodes, ...unprotected, ...volumes, ...disks, ...this.unread()];
  });

  /** Those whose backup is late, the first ones by name and the others counted. */
  private late(
    items: readonly (Pick<EnvironmentVolume, 'project' | 'environment' | 'backup'> & {
      readonly title: string;
    })[],
    others: Pick<Alert, 'title' | 'sub'>,
  ): readonly Alert[] {
    const late = items.filter(({ backup }) => backup?.level === 'late');
    const named = late.slice(0, NAMED_LATE).map(({ title, project, environment, backup }) => {
      const at = backup?.lastSucceededAt ?? null;
      const age = at === null ? null : ago(at);
      return {
        title: '{name}: backup late',
        titleValues: { name: title },
        sub: age ? '{place} · the last one {age}' : '{place} · not backed up',
        subValues: {
          place: `${project.name} · ${environment.name}`,
          age: age ? this.i18n.t(age.t, age.values) : '',
        },
        color: RED,
        at: '',
      };
    });
    const more = late.length - named.length;
    return more ? [...named, { ...others, titleValues: { n: more }, color: RED, at: '' }] : named;
  }

  /** What could not be read may hide an alert: it is said, so that silence means that all is well. */
  private unread(): readonly Alert[] {
    if (this.store.loading()) return [];
    const alert = (title: string): Alert => ({
      title,
      titleValues: {},
      sub: 'Their alerts are unknown. Reload the page to try again.',
      color: AMBER,
      at: '',
    });
    return [
      ...(this.store.applicationsFailed() ? [alert('The apps could not be read')] : []),
      ...(this.store.databases() === null ? [alert('The databases could not be read')] : []),
      ...(this.store.volumes() === null ? [alert('The volumes could not be read')] : []),
    ];
  }

  /** "1 project · 2 environments · 0 servers", each count with the form its language gives it. */
  protected readonly summary = computed(() =>
    [
      this.i18n.count(this.store.projectCount(), '{n} project', '{n} projects'),
      this.i18n.count(this.store.environmentCount(), '{n} environment', '{n} environments'),
      this.i18n.count(this.store.nodes()?.length ?? 0, '{n} server', '{n} servers'),
    ].join(' · '),
  );

  constructor() {
    effect(() => {
      const id = this.shell.organizationId();
      if (id) void this.store.load(id);
    });
  }

  protected actor(event: AuditEvent): string {
    return actorName(event, this.shell.names(), this.i18n);
  }

  protected when(at: string): string {
    return shortDate(at).slice(6);
  }
}
