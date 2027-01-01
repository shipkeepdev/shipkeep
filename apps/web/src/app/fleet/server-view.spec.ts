import { DEFAULT_VOLUME } from '../delivery/volume-view.spec-helpers';

import { type FleetNode, type NodeReplica, type ServerVolume } from './fleet-api';
import { serverView } from './server-view';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NOW = Date.parse('2026-11-22T10:00:00Z');
const node: FleetNode = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000bb',
  name: 'edge-1',
  status: 'ready',
  labels: { region: 'par' },
  facts: {
    hostname: 'edge-1.example.com',
    os: 'Ubuntu',
    os_version: '24.04',
    architecture: 'x86_64',
    kernel_version: '6.8.0-48-generic',
    cpu_count: 4,
    memory_bytes: 8 * 2 ** 30,
    disk_bytes: 100 * 2 ** 30,
    disk_free_bytes: 10 * 2 ** 30,
    docker_version: '28.5.1',
    agent_version: '0.1.0-alpha.3',
  },
  publicAddresses: ['203.0.113.10'],
  applicationDomain: null,
  leaseEpoch: 3,
  createdAt: '2026-11-06T09:00:00Z',
  lastHeartbeatAt: '2026-11-22T09:59:58Z',
};
const replica = (id: string, application: string, n = 0): NodeReplica => ({
  id,
  releaseId: '0190f5a8-7b1c-7e2d-8f3a-000000000r01',
  replica: n,
  container: `sk-${application}-0123456789ab-r1-${String(n)}`,
  cpuMillis: 250,
  memoryBytes: 256 * 2 ** 20,
  placedAt: '2026-11-21T09:00:00Z',
  application: { id: `app-${application}`, name: application },
  project: { id: 'p1', name: 'Shop' },
  environment: { id: 'e1', name: 'production' },
  state: 'running',
  stopReason: null,
  observedAt: '2026-11-22T09:59:30Z',
});

describe('server view (#264)', () => {
  const GIB = 2 ** 30;
  const withDisk = (free: number | undefined) =>
    serverView(
      ORG,
      { ...node, facts: { ...node.facts, disk_bytes: 100 * GIB, disk_free_bytes: free } },
      { items: [], truncated: false },
      NOW,
    );
  it('warns from 80 % of its disk (ADR 0038, section 9)', () => {
    expect(withDisk(21 * GIB).warnings).toEqual([]);
    expect(withDisk(21 * GIB).stats[2]?.color).toBeUndefined();
    expect(withDisk(20 * GIB).warnings).toEqual([
      {
        t: expect.stringContaining("{percent} % of this server's disk is used") as string,
        values: { percent: 80, free: { bytes: 20 * 2 ** 30 } },
      },
    ]);
    // A full disk reports 0 free, which is not the same as an agent that reports nothing.
    expect(withDisk(0).warnings[0]?.values).toEqual({ percent: 100, free: { bytes: 0 } });
    expect(withDisk(undefined).warnings).toEqual([]);
  });

  it('names the volumes past their size, which close the server to anything new', () => {
    const volume = (name: string, over: Partial<ServerVolume> = {}): ServerVolume => ({
      ...DEFAULT_VOLUME,
      id: name,
      name,
      usage: 'over',
      usedBytes: 6 * GIB,
      application: { id: 'a1', name: 'files' },
      database: null,
      restore: null,
      project: { id: 'p1', name: 'Shop' },
      environment: { id: 'e1', name: 'production' },
      backup: null,
      ...over,
    });
    const warnings = (items: readonly ServerVolume[]) =>
      serverView(ORG, node, { items: [], truncated: false }, NOW, items).warnings.slice(1);
    expect(warnings([volume('uploads', { usage: 'high' })])).toEqual([]);
    expect(warnings([volume('uploads', { detachedAt: '2026-12-18T10:00:00Z' })])).toEqual([]);
    expect(warnings([volume('uploads')])).toEqual([
      {
        t: expect.stringContaining('{names} has grown past its size') as string,
        values: { names: 'files · uploads' },
        count: { n: 1, other: expect.stringContaining('{names} have grown') as string },
      },
    ]);
    const many = ['a1', 'a2', 'a3', 'a4', 'a5'].map((name) => volume(name));
    expect(warnings(many)[0]).toMatchObject({
      values: { names: 'files · a1, files · a2, files · a3, +2' },
      count: { n: 5 },
    });
  });

  it('reads capacity, the machine and what runs on it', () => {
    const view = serverView(
      ORG,
      node,
      {
        items: [replica('r1', 'web'), replica('r2', 'web', 1), replica('r3', 'worker')],
        truncated: false,
      },
      NOW,
    );
    expect(view.sub).toBe('edge-1.example.com · Ubuntu 24.04 · x86_64');
    expect(view.stats[0]?.value).toEqual({ t: '{n} core', count: { n: 4, other: '{n} cores' } });
    expect(view.stats.slice(1).map((s) => [s.label, s.value.values?.['v']])).toEqual([
      ['Memory', { bytes: 8 * 2 ** 30 }],
      ['Disk', { bytes: 90 * 2 ** 30 }],
      ['Replicas', '3'],
    ]);
    // 90 % of the disk used is a warning.
    expect(view.stats[2]?.color).toBe('oklch(0.80 0.12 80)');
    expect(view.stats[3]?.sub).toEqual({
      t: '{n} application',
      count: { n: 2, other: '{n} applications' },
    });
    expect(view.machine.find((f) => f.label === 'Caddy')?.value).toBeNull();
    expect(view.agent[0]?.value).toEqual({ t: '{s} s ago', values: { s: 2 } });
    expect(view.stats[2]?.sub).toEqual({
      t: 'of {total} · {percent} %',
      values: { total: { bytes: 100 * 2 ** 30 }, percent: 90 },
    });
    // One line for the two replicas of web, with their limits together.
    expect(view.rows.map((row) => row.application)).toEqual(['web', 'worker']);
    expect(view.rows[1]?.state).toEqual({ t: 'running' });
    expect(view.rows[0]).toEqual({
      id: 'app-web',
      application: 'web',
      place: 'Shop · production',
      link: ['/orgs', ORG, 'projects', 'p1', 'environments', 'e1', 'applications', 'app-web'],
      containers: 'sk-web-0123456789ab-r1-0\nsk-web-0123456789ab-r1-1',
      cpu: 0.5,
      memory: { t: '{v}', values: { v: { bytes: 512 * 2 ** 20 } } },
      state: {
        t: '{running} of {n} replica running',
        count: { n: 2, other: '{running} of {n} replicas running' },
        values: { running: 2 },
      },
      color: 'oklch(0.78 0.13 155)',
      pulse: 'beats',
      detail: null,
    });
  });

  it('gives an application the state of its worst replica', () => {
    const row = (...states: NodeReplica['state'][]) => {
      const items = states.map((state, i) => ({
        ...replica(`r${String(i)}`, 'web', i),
        state,
        cpuMillis: 0,
        memoryBytes: 0,
      }));
      const { rows } = serverView(ORG, node, { items, truncated: false }, NOW);
      return rows.map((one) => [
        one.state.values?.['running'],
        one.detail?.t,
        one.color,
        one.cpu,
        one.memory.values?.['v'],
      ])[0];
    };
    const [red, amber] = ['oklch(0.68 0.17 25)', 'oklch(0.80 0.12 80)'];
    expect(row('running', 'exited', 'restarting')).toEqual([1, 'exited', red, null, '—']);
    expect(row('restarting', 'running')).toEqual([1, 'restarting', amber, null, '—']);
    expect(row('running', null)).toEqual([1, 'not reported yet', null, null, '—']);
  });

  it('never says that all of an application runs when the list is cut inside it', () => {
    const items = [replica('r1', 'api'), replica('r2', 'web', 0), replica('r3', 'web', 1)];
    const rows = (truncated: boolean) =>
      serverView(ORG, node, { items, truncated }, NOW).rows.map((row) => [row.state.t, row.color]);
    const green = 'oklch(0.78 0.13 155)';
    expect(rows(false)).toEqual([
      ['running', green],
      ['{running} of {n} replica running', green],
    ]);
    expect(rows(true)).toEqual([
      ['running', green],
      ['{running} of at least {n} replica running', null],
    ]);
    // Two environments can each have a "web": their replicas come together.
    const other = replica('r4', 'web', 0);
    items.push({ ...other, application: { ...other.application, id: 'app-web-2' } });
    expect(rows(true).map(([, color]) => color)).toEqual([green, null, null]);
  });

  it('says what a single machine keeps for the control plane', () => {
    const view = serverView(
      ORG,
      {
        ...node,
        facts: { ...node.facts, reserved_cpu_millis: 500, reserved_memory_bytes: 2 ** 30 },
      },
      { items: [], truncated: false },
      NOW,
    );
    expect(view.stats[0]?.sub).toEqual({
      t: '{cpu} reserved for the control plane',
      values: { cpu: 0.5 },
    });
    expect(view.stats[1]?.sub).toEqual({
      t: '{memory} reserved for the control plane',
      values: { memory: { bytes: 2 ** 30 } },
    });
  });

  it('never invents what the agent did not report', () => {
    const view = serverView(
      ORG,
      { ...node, facts: {}, labels: {}, publicAddresses: [], lastHeartbeatAt: null },
      { items: [replica('r1', 'web')], truncated: true },
      NOW,
    );
    expect(view.sub).toBe('');
    expect(view.agentVersion).toBeNull();
    expect(view.stats.map((s) => s.value.values?.['v'])).toEqual(['—', '—', '—', '1+']);
    expect(view.stats[2]?.color).toBeUndefined();
    expect(view.machine.find((f) => f.label === 'Hostname')?.value).toBeNull();
    expect(view.machine.find((f) => f.label === 'Public addresses')).toMatchObject({
      value: null,
      none: 'None declared',
    });
    expect(view.agent[0]?.value).toEqual({ t: 'never' });
    expect(view.truncated).toBe(true);
  });

  it('shows the replica the agent stopped for its disk budget, and one not seen yet', () => {
    const view = serverView(
      ORG,
      node,
      {
        items: [
          { ...replica('r1', 'web'), state: 'exited', stopReason: 'disk_limit' },
          { ...replica('r2', 'api'), state: null, observedAt: null },
        ],
        truncated: false,
      },
      NOW,
    );
    expect(view.rows.map((row) => [row.state, row.detail])).toEqual([
      [{ t: 'stopped: disk limit' }, null],
      [{ t: 'not reported yet' }, null],
    ]);
  });

  it('reads a full disk from a reported zero, and an unreported free space as unknown', () => {
    const disk = (facts: Record<string, unknown>) =>
      serverView(
        ORG,
        { ...node, facts: { disk_bytes: 100 * 2 ** 30, ...facts } },
        {
          items: [],
          truncated: false,
        },
        NOW,
      ).stats[2];
    expect(disk({ disk_free_bytes: 0 })).toMatchObject({
      value: { values: { v: { bytes: 100 * 2 ** 30 } } },
      sub: {
        t: 'of {total} · {percent} %',
        values: { total: { bytes: 100 * 2 ** 30 }, percent: 100 },
      },
      color: 'oklch(0.80 0.12 80)',
    });
    // What builds take of it (ADR 0030), once the agent says it, with the most they may take.
    expect(disk({ disk_free_bytes: 0 }).part).toBeUndefined();
    const builds = { build_disk_bytes: 20 * 2 ** 30, build_disk_used_bytes: 3 * 2 ** 30 };
    expect(disk({ disk_free_bytes: 0, ...builds }).part).toEqual({
      t: 'Builds: {used}, max {most}',
      values: { used: { bytes: 3 * 2 ** 30 }, most: { bytes: 20 * 2 ** 30 } },
    });
    const unknown = disk({});
    expect(unknown.value).toEqual({ t: '{v}', values: { v: '—' } });
    expect(unknown.sub).toEqual({ t: 'of {total}', values: { total: { bytes: 100 * 2 ** 30 } } });
    expect(unknown.color).toBeUndefined();
  });
});
