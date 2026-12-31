import {
  awaitedServers,
  describeRejection,
  DISK_MARGIN_BYTES,
  leftServers,
  type PlacementRequest,
  placeReplica,
  placeReplicas,
  type SchedulableNode,
} from './scheduler.js';

const GiB = 1024 ** 3;
function node(name: string, overrides: Partial<SchedulableNode> = {}): SchedulableNode {
  return {
    name,
    status: 'ready',
    architecture: 'amd64',
    labels: {},
    capacity: { cpuMillis: 4000, memoryBytes: 8 * GiB },
    reserved: { cpuMillis: 0, memoryBytes: 0 },
    usedPorts: [],
    apps: [],
    volumes: [],
    ...overrides,
  };
}
const request: PlacementRequest = {
  app: 'api',
  architectures: ['amd64'],
  resources: { cpuMillis: 500, memoryBytes: 512 * 1024 ** 2 },
  labels: {},
  ports: [],
  spread: 'node',
  nodes: [],
};

describe('describeRejection', () => {
  it.each([
    ['not_ready', 'is not ready'],
    ['architecture', 'has an architecture the image does not support'],
    ['labels', 'does not have the required labels'],
    ['not_allowed', 'is outside the allowed node list'],
    ['volume', "holds none of the workload's volumes"],
    ['volumes_split', "holds only some of the workload's volumes, which must all be on one server"],
    ['databases', 'does not reach the databases the workload refers to'],
    ['cpu', 'does not have enough free CPU'],
    ['memory', 'does not have enough free memory'],
    ['surge', 'cannot fit both releases alongside the control plane reservation'],
    ['disk', 'does not have enough disk space for the replica and the required margin'],
    [
      'volume_over_size',
      'holds a volume that has grown past its size, and takes nothing new until that size is raised or the volume reduced',
    ],
    ['ports', 'already uses a required host port'],
    [
      'addresses',
      'has no private address left for this environment, counting those the replicas being replaced keep until the switch and those not yet freed',
    ],
    ['private_network', 'runs this environment on its routed network, which it cannot serve now'],
  ] as const)('describes %s for the rejected node', (code, reason) => {
    expect(describeRejection(code, 'edge-2')).toBe(`edge-2 ${reason}`);
  });
});

describe('SPEC 6 scheduler examples', () => {
  it('filters on status, architecture, labels, allow-list, capacity, ports and volume', () => {
    const decision = placeReplica(
      {
        ...request,
        labels: { region: 'eu' },
        ports: [443],
        nodes: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      },
      [
        node('a', { status: 'suspect', labels: { region: 'eu' } }),
        node('b', { architecture: 'arm64', labels: { region: 'eu' } }),
        node('c', { labels: { region: 'us' } }),
        node('d', { labels: { region: 'eu' }, reserved: { cpuMillis: 15_800, memoryBytes: 0 } }),
        node('e', { labels: { region: 'eu' }, reserved: { cpuMillis: 0, memoryBytes: 8 * GiB } }),
        node('f', { labels: { region: 'eu' }, usedPorts: [443] }),
        node('h', { labels: { region: 'eu' } }),
      ],
    );
    expect(decision).toEqual({
      placed: false,
      rejections: {
        a: 'not_ready',
        b: 'architecture',
        c: 'labels',
        d: 'cpu',
        e: 'memory',
        f: 'ports',
        h: 'not_allowed',
      },
    });
  });

  it('ranks memory ratio first, then CPU ratio and name, for a workload that runs nowhere', () => {
    expect(
      placeReplica(request, [
        node('busy', { reserved: { cpuMillis: 0, memoryBytes: 1 * GiB } }),
        node('idle', { apps: ['another'] }),
      ]),
    ).toEqual({ placed: true, node: 'idle' });
    expect(
      placeReplica(request, [
        node('b', { reserved: { cpuMillis: 1000, memoryBytes: 0 } }),
        node('a', { reserved: { cpuMillis: 2000, memoryBytes: 0 } }),
      ]),
    ).toEqual({ placed: true, node: 'b' });
    expect(placeReplica(request, [node('zeta'), node('alpha')])).toEqual({
      placed: true,
      node: 'alpha',
    });
  });

  // Each query crosses the network between two servers, which may be on two continents.
  it('ranks the server of its databases before a less busy one, after spread and the servers that run it', () => {
    const busy = { reserved: { cpuMillis: 3000, memoryBytes: 6 * GiB } };
    expect(placeReplica(request, [node('near', { ...busy, databases: 1 }), node('idle')])).toEqual({
      placed: true,
      node: 'near',
    });
    // The server that stores the most of them.
    expect(
      placeReplica(request, [
        node('one', { databases: 1 }),
        node('two', { ...busy, databases: 2 }),
        node('none'),
      ]),
    ).toEqual({ placed: true, node: 'two' });
    // A preference: without room there, the workload runs on another server that reaches them.
    expect(
      placeReplica(request, [
        node('full', { databases: 1, reserved: { cpuMillis: 0, memoryBytes: 8 * GiB } }),
        node('idle'),
      ]),
    ).toEqual({ placed: true, node: 'idle' });
    // Replicas of one application still go to different servers, the first one near its data.
    const nodes = [node('near', { ...busy, databases: 1 }), node('idle')];
    expect(placeReplicas(request, 2, nodes).nodes).toEqual(['near', 'idle']);
    expect(placeReplicas({ ...request, spread: 'none' }, 2, nodes).nodes).toEqual(['near', 'near']);
    // One that runs stays where its domains point, even when its database moved.
    expect(
      placeReplica(request, [
        node('here', { ...busy, apps: ['api'] }),
        node('near', { databases: 1 }),
      ]),
    ).toEqual({ placed: true, node: 'here' });
  });

  it.each(['node', 'none'] as const)(
    'replaces a workload on the servers that run it, whatever the others offer (spread: %s)',
    (spread) => {
      const wanted = { ...request, spread };
      const here = node('here', {
        reserved: { cpuMillis: 0, memoryBytes: 1 * GiB },
        apps: ['api'],
      });
      // One replica stays, or a domain that points at its server would stop answering.
      expect(placeReplica(wanted, [here, node('idle')])).toEqual({ placed: true, node: 'here' });
      expect(placeReplicas(wanted, 1, [here, node('idle')]).nodes).toEqual(['here']);
      // Each server that runs it keeps one, before any other server gets one.
      const there = node('there', {
        reserved: { cpuMillis: 0, memoryBytes: 1 * GiB },
        apps: ['api'],
      });
      expect(placeReplicas(wanted, 3, [here, node('idle'), there]).nodes).toEqual([
        'here',
        'there',
        'idle',
      ]);
      // It moves when its server cannot take it.
      expect(placeReplica(wanted, [{ ...here, status: 'down' }, node('idle')])).toEqual({
        placed: true,
        node: 'idle',
      });
    },
  );

  it('starts a stopped workload again on the servers that served it last', () => {
    const last = node('last', { reserved: { cpuMillis: 0, memoryBytes: GiB }, servedLast: true });
    expect(placeReplicas(request, 2, [node('idle'), last]).nodes).toEqual(['last', 'idle']);
    expect(placeReplica(request, [node('idle'), { ...last, status: 'down' }])).toEqual({
      placed: true,
      node: 'idle',
    });
  });

  describe('awaitedServers', () => {
    const here = node('here', {
      status: 'suspect',
      reserved: { cpuMillis: 0, memoryBytes: 1.5 * GiB },
      apps: ['api'],
    });

    it('waits for a quiet server that runs the workload, or ran it last', () => {
      expect(awaitedServers(request, 1, [here, node('idle')])).toEqual(['here']);
      const stopped = { ...here, apps: [], servedLast: true };
      expect(awaitedServers(request, 1, [stopped, node('idle')])).toEqual(['here']);
      const there = node('there', { apps: ['api'] });
      expect(awaitedServers(request, 2, [here, there, node('idle')])).toEqual(['here']);
    });

    it('waits for any quiet server when no other can take the workload', () => {
      const quiet = node('quiet', { status: 'suspect' });
      expect(awaitedServers(request, 1, [quiet])).toEqual(['quiet']);
      expect(awaitedServers(request, 1, [quiet, node('idle')])).toEqual([]);
      expect(awaitedServers(request, 1, [quiet, node('gone', { status: 'down' })])).toEqual([
        'quiet',
      ]);
    });

    it('waits for none that would not take it, nor for one that is down', () => {
      const ready = node('idle');
      expect(awaitedServers(request, 1, [ready])).toEqual([]);
      expect(awaitedServers(request, 1, [{ ...here, status: 'down' }, ready])).toEqual([]);
      expect(awaitedServers({ ...request, nodes: ['idle'] }, 1, [here, ready])).toEqual([]);
      const full = { ...here, reserved: { cpuMillis: 0, memoryBytes: 8 * GiB } };
      expect(awaitedServers(request, 1, [full, ready])).toEqual([]);
      expect(awaitedServers(request, 1, [full])).toEqual([]);
    });

    it('waits for a quiet server only when it can fit the last replica for a bound host port', () => {
      const wanted = { ...request, ports: [8080] };
      const ready = node('idle');
      const quiet = node('quiet', { status: 'suspect' });

      for (const nodes of [
        [ready, quiet],
        [quiet, ready],
      ]) {
        expect(awaitedServers(wanted, 1, nodes)).toEqual([]);
        expect(awaitedServers(wanted, 2, nodes)).toEqual(['quiet']);
        expect(awaitedServers(wanted, 3, nodes)).toEqual([]);
      }
    });
  });

  it('says why a server that ran the workload could not keep it', () => {
    const here = node('here', { apps: ['api'], diskFreeBytes: 0 });
    const wanted = { ...request, diskBytes: GiB };
    expect(leftServers(wanted, [here, node('idle')], ['idle'])).toEqual({ here: 'disk' });
    expect(
      leftServers(wanted, [{ ...here, apps: [], servedLast: true }, node('idle')], ['idle']),
    ).toEqual({ here: 'disk' });
    // One that keeps a replica, or that the workload no longer needs, was not left for a reason.
    expect(leftServers(wanted, [here], ['here'])).toEqual({});
    expect(leftServers(request, [here, node('there', { apps: ['api'] })], ['there'])).toEqual({});
  });

  it('spreads the replicas a workload gains, or packs them where there is most room', () => {
    const nodes = [
      node('here', { apps: ['api'] }),
      node('busy', { reserved: { cpuMillis: 0, memoryBytes: 1.5 * GiB } }),
    ];
    expect(placeReplicas(request, 2, nodes).nodes).toEqual(['here', 'busy']);
    expect(placeReplicas({ ...request, spread: 'none' }, 2, nodes).nodes).toEqual(['here', 'here']);
  });

  it('spreads replicas, accounts for each placement and reports what does not fit', () => {
    const result = placeReplicas({ ...request, ports: [8080] }, 3, [node('a'), node('b')]);
    // The third replica is refused for the port its two siblings took, in that state.
    expect(result).toEqual({
      nodes: ['a', 'b'],
      unplaced: 1,
      rejections: { a: 'ports', b: 'ports' },
    });
    expect(placeReplicas(request, 3, [node('a'), node('b')]).nodes).toEqual(['a', 'b', 'a']);
  });

  it('rejects malformed requests and node states', () => {
    for (const bad of [
      { ...request, app: '' },
      { ...request, architectures: [] },
      { ...request, resources: { cpuMillis: -1, memoryBytes: 0 } },
      { ...request, resources: { cpuMillis: 0.5, memoryBytes: 0 } },
      { ...request, ports: [0] },
      { ...request, ports: [70000] },
      { ...request, ports: [80, 80] },
    ])
      expect(() => placeReplica(bad, [node('a')])).toThrow('Invalid placement request.');
    expect(() => placeReplica(request, [node('a'), node('a')])).toThrow('unique');
    expect(() =>
      placeReplica(request, [node('a', { capacity: { cpuMillis: -1, memoryBytes: GiB } })]),
    ).toThrow('Invalid scheduling state');
    expect(() => placeReplicas(request, -1, [])).toThrow('Replicas must be');
  });

  it('rejects a node without capacity instead of failing the whole placement', () => {
    // A node that has not reported its CPU count or its memory has no room: that is a reason
    // to skip it, never a reason to refuse the other nodes (issue #314).
    const nodes = [
      node('no-cpu', { capacity: { cpuMillis: 0, memoryBytes: GiB } }),
      node('no-memory', { capacity: { cpuMillis: 4000, memoryBytes: 0 } }),
      node('ready'),
    ];
    expect(placeReplica(request, nodes)).toEqual({ placed: true, node: 'ready' });
    expect(placeReplicas(request, 2, nodes)).toEqual({ nodes: ['ready', 'ready'], unplaced: 0 });
    expect(placeReplica(request, nodes.slice(0, 2))).toEqual({
      placed: false,
      rejections: { 'no-cpu': 'cpu', 'no-memory': 'memory' },
    });
    // Even a replica that reserves nothing does not run where the capacity is unknown.
    const unreserved = { ...request, resources: { cpuMillis: 0, memoryBytes: 0 } };
    expect(placeReplica(unreserved, nodes.slice(0, 2))).toEqual({
      placed: false,
      rejections: { 'no-cpu': 'cpu', 'no-memory': 'memory' },
    });
    expect(placeReplica(unreserved, nodes)).toEqual({ placed: true, node: 'ready' });
  });
});

/** Small deterministic PRNG (mulberry32): property tests replay exactly from their seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function cluster(next: () => number): { request: PlacementRequest; nodes: SchedulableNode[] } {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)];
  const size = 1 + Math.floor(next() * 8);
  // Each volume is on one node, or on none when its server is gone.
  const homes = ['data', 'uploads', 'cache'].map((volume) => ({
    volume,
    home: next() < 0.9 ? Math.floor(next() * Math.min(size, 3)) : undefined,
  }));
  const nodes = Array.from({ length: size }, (_, index) =>
    node(`node-${String(index)}`, {
      status: pick(['ready', 'ready', 'ready', 'suspect', 'down']),
      architecture: pick(['amd64', 'amd64', 'arm64']),
      labels: next() < 0.7 ? { region: pick(['eu', 'us']) } : {},
      capacity: { cpuMillis: pick([1000, 2000, 4000]), memoryBytes: pick([2, 4, 8]) * GiB },
      reserved: {
        cpuMillis: Math.floor(next() * 9) * 1000,
        memoryBytes: Math.floor(next() * 8) * 512 * 1024 ** 2,
      },
      usedPorts: next() < 0.3 ? [443] : [],
      apps: next() < 0.4 ? ['api'] : [],
      volumes: homes.filter(({ home }) => home === index).map(({ volume }) => volume),
      ...(next() < 0.3 ? { databases: Math.floor(next() * 3) } : {}),
    }),
  );
  return {
    nodes,
    request: {
      ...request,
      architectures: next() < 0.8 ? ['amd64'] : ['amd64', 'arm64'],
      labels: next() < 0.5 ? { region: pick(['eu', 'us']) } : {},
      ports: next() < 0.3 ? [443] : [],
      spread: pick(['node', 'none'] as const),
      ...(next() < 0.4
        ? { volumes: homes.map(({ volume }) => volume).filter(() => next() < 0.6) }
        : {}),
    },
  };
}
function shuffled<T>(values: readonly T[], next: () => number): T[] {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(next() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}
function fits(request: PlacementRequest, candidate: SchedulableNode) {
  return (
    candidate.status === 'ready' &&
    request.architectures.includes(candidate.architecture) &&
    Object.entries(request.labels).every(([key, value]) => candidate.labels[key] === value) &&
    (request.volumes ?? []).every((volume) => candidate.volumes.includes(volume)) &&
    request.resources.cpuMillis <= candidate.capacity.cpuMillis &&
    candidate.reserved.cpuMillis + request.resources.cpuMillis <=
      4 * candidate.capacity.cpuMillis &&
    candidate.reserved.memoryBytes + request.resources.memoryBytes <=
      candidate.capacity.memoryBytes &&
    !request.ports.some((port) => candidate.usedPorts.includes(port))
  );
}

describe('SPEC 6 scheduler properties', () => {
  it('is deterministic, honors every constraint and fails only when nothing fits', () => {
    for (let seed = 1; seed <= 500; seed++) {
      const next = random(seed);
      const { request: wanted, nodes } = cluster(next);
      const decision = placeReplica(wanted, nodes);
      expect(placeReplica(wanted, shuffled(nodes, next)), `seed ${String(seed)}`).toEqual(decision);
      const fitting = nodes.filter((candidate) => fits(wanted, candidate));
      if (!decision.placed) {
        expect(fitting, `seed ${String(seed)}`).toEqual([]);
        continue;
      }
      const chosen = nodes.find((candidate) => candidate.name === decision.node);
      expect(chosen && fits(wanted, chosen), `seed ${String(seed)}`).toBe(true);
      if (fitting.some((candidate) => candidate.apps.includes('api')))
        expect(chosen?.apps.includes('api'), `seed ${String(seed)}`).toBe(true);
      const alike = fitting.filter(
        (candidate) => candidate.apps.includes('api') === chosen?.apps.includes('api'),
      );
      expect(chosen?.databases ?? 0, `seed ${String(seed)}`).toBe(
        Math.max(...alike.map((candidate) => candidate.databases ?? 0)),
      );
    }
  });

  it('keeps a workload with its volumes, and blames them only where they are missing', () => {
    let placed = 0;
    let split = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const next = random(seed);
      const { request: wanted, nodes } = cluster(next);
      const volumes = wanted.volumes ?? [];
      const decision = placeReplica(wanted, nodes);
      // In whatever order they are named.
      expect(
        placeReplica({ ...wanted, volumes: shuffled(volumes, next) }, nodes),
        `seed ${String(seed)}`,
      ).toEqual(decision);
      if (volumes.length === 0) continue;
      const held = (candidate: SchedulableNode | undefined) =>
        volumes.filter((volume) => candidate?.volumes.includes(volume)).length;
      if (decision.placed) {
        placed++;
        const chosen = nodes.find((candidate) => candidate.name === decision.node);
        expect(held(chosen), `seed ${String(seed)}`).toBe(volumes.length);
        continue;
      }
      for (const candidate of nodes) {
        const why = decision.rejections[candidate.name];
        const count = held(candidate);
        if (count === 0) expect(why, `seed ${String(seed)}`).toBe('volume');
        else if (count < volumes.length) expect(why, `seed ${String(seed)}`).toBe('volumes_split');
        else expect(['volume', 'volumes_split'], `seed ${String(seed)}`).not.toContain(why);
        split += Number(why === 'volumes_split');
      }
    }
    // The generator reaches both outcomes.
    expect(placed).toBeGreaterThan(10);
    expect(split).toBeGreaterThan(10);
  });

  it('never goes past four times the CPU of a node, nor past its memory, across replicas', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed);
      const { request: wanted, nodes } = cluster(next);
      const result = placeReplicas({ ...wanted, ports: [] }, 1 + Math.floor(next() * 6), nodes);
      for (const candidate of nodes) {
        const count = result.nodes.filter((name) => name === candidate.name).length;
        expect(
          candidate.reserved.cpuMillis + count * wanted.resources.cpuMillis,
          `seed ${String(seed)}`,
        ).toBeLessThanOrEqual(
          Math.max(4 * candidate.capacity.cpuMillis, candidate.reserved.cpuMillis),
        );
        if (count > 0)
          expect(
            candidate.reserved.memoryBytes + count * wanted.resources.memoryBytes,
          ).toBeLessThanOrEqual(candidate.capacity.memoryBytes);
      }
    }
  });
});

describe('CPU limits beyond the CPU of a node (ADR 0041)', () => {
  const small = (overrides: Partial<SchedulableNode> = {}) =>
    node('small', { capacity: { cpuMillis: 1000, memoryBytes: 8 * GiB }, ...overrides });
  const whole = {
    ...request,
    spread: 'none' as const,
    resources: { cpuMillis: 1000, memoryBytes: 512 * 1024 ** 2 },
  };

  it('counts a quarter of each limit, so four containers of one CPU share a node of one CPU', () => {
    expect(placeReplicas(whole, 5, [small()])).toEqual({
      nodes: ['small', 'small', 'small', 'small'],
      unplaced: 1,
      rejections: { small: 'cpu' },
    });
  });

  it('refuses a container limited to more CPU than the node has, which Docker would not create', () => {
    const wide = { ...whole, resources: { ...whole.resources, cpuMillis: 1001 } };
    expect(placeReplica(wide, [small()])).toEqual({
      placed: false,
      rejections: { small: 'cpu' },
    });
    expect(placeReplica(wide, [small(), node('large')])).toEqual({ placed: true, node: 'large' });
  });

  it('counts the release being replaced the same way', () => {
    const beside = (cpuMillis: number) =>
      placeReplica(whole, [small({ surge: { cpuMillis, memoryBytes: GiB } })]);
    expect(beside(3000)).toEqual({ placed: true, node: 'small' });
    expect(beside(3001)).toEqual({ placed: false, rejections: { small: 'surge' } });
  });

  it('never counts less than all of the memory', () => {
    const full = small({ capacity: { cpuMillis: 1000, memoryBytes: GiB } });
    expect(placeReplicas(whole, 3, [full])).toMatchObject({
      unplaced: 1,
      rejections: { small: 'memory' },
    });
  });
});

describe('volumes (ADR 0038)', () => {
  const holder = (overrides: Partial<SchedulableNode> = {}) =>
    node('holder', {
      reserved: { cpuMillis: 3000, memoryBytes: 6 * GiB },
      volumes: ['uploads', 'cache', 'of-another-app'],
      ...overrides,
    });
  const stateful = { ...request, volumes: ['uploads', 'cache'] };

  it('pins a workload to the server that holds all its volumes, wherever ranking would go', () => {
    expect(placeReplica(stateful, [node('fresh'), holder()])).toEqual({
      placed: true,
      node: 'holder',
    });
    // Without a volume that exists already, it is placed like any other.
    for (const volumes of [undefined, []])
      expect(
        placeReplica({ ...request, ...(volumes && { volumes }) }, [node('fresh'), holder()]),
      ).toEqual({ placed: true, node: 'fresh' });
  });

  it('says which server holds the volumes and why it cannot take the workload', () => {
    for (const [overrides, why] of [
      [{ status: 'down' }, 'not_ready'],
      [{ reserved: { cpuMillis: 16_000, memoryBytes: 0 } }, 'cpu'],
      [{ reserved: { cpuMillis: 0, memoryBytes: 8 * GiB } }, 'memory'],
    ] as const)
      // The other server says it lacks the volumes before anything else about it.
      expect(
        placeReplica(stateful, [node('other', { status: 'suspect' }), holder(overrides)]),
      ).toEqual({ placed: false, rejections: { other: 'volume', holder: why } });
  });

  it('places nothing when the volumes are on different servers', () => {
    const nodes = [
      node('edge-1', { volumes: ['uploads'] }),
      node('edge-2', { volumes: ['cache'], status: 'down' }),
      node('edge-3'),
    ];
    expect(placeReplica(stateful, nodes)).toEqual({
      placed: false,
      rejections: { 'edge-1': 'volumes_split', 'edge-2': 'volumes_split', 'edge-3': 'volume' },
    });
    expect(placeReplicas(stateful, 1, nodes)).toMatchObject({ nodes: [], unplaced: 1 });
  });

  it('never starts a workload without a volume whose server is gone', () => {
    // Elsewhere it would start on an empty volume, as if its data had never existed.
    expect(placeReplica(stateful, [node('edge-1'), node('edge-2')])).toEqual({
      placed: false,
      rejections: { 'edge-1': 'volume', 'edge-2': 'volume' },
    });
    expect(placeReplica(stateful, [node('edge-1', { volumes: ['uploads'] })])).toEqual({
      placed: false,
      rejections: { 'edge-1': 'volumes_split' },
    });
  });

  it('refuses volumes without an id or named twice', () => {
    for (const volumes of [[''], ['uploads', 'uploads']])
      expect(() => placeReplica({ ...request, volumes }, [holder()])).toThrow(
        'Invalid placement request.',
      );
  });
});

describe('the databases a workload refers to (ADR 0038)', () => {
  it('keep it where it reaches them, whatever else the other servers offer', () => {
    const far = node('far', { databasesUnreachable: true });
    const near = node('near', { reserved: { cpuMillis: 3000, memoryBytes: 6 * GiB } });
    expect(placeReplica(request, [far, near])).toEqual({ placed: true, node: 'near' });
    // The reason that matters about a server that is out of reach is that one, once its volumes
    // would be there.
    expect(
      placeReplica({ ...request, volumes: ['data'] }, [
        node('far', { databasesUnreachable: true, status: 'down', volumes: ['data'] }),
        near,
      ]),
    ).toEqual({ placed: false, rejections: { far: 'databases', near: 'volume' } });
  });
});

describe('disk budgets (ADR 0022)', () => {
  const withDisk = { ...request, diskBytes: GiB };

  it('needs the budget plus the margin of free disk on the node', () => {
    expect(DISK_MARGIN_BYTES).toBe(2 * GiB);
    expect(placeReplica(withDisk, [node('short', { diskFreeBytes: 3 * GiB - 1 })])).toEqual({
      placed: false,
      rejections: { short: 'disk' },
    });
    expect(placeReplica(withDisk, [node('enough', { diskFreeBytes: 3 * GiB })])).toEqual({
      placed: true,
      node: 'enough',
    });
    // A node that reported no free disk, or a request without a budget, is not checked.
    expect(placeReplica(withDisk, [node('unknown')])).toEqual({ placed: true, node: 'unknown' });
    expect(placeReplica(request, [node('short', { diskFreeBytes: 0 })])).toEqual({
      placed: true,
      node: 'short',
    });
  });

  it('counts the budgets of the replicas it already placed on a node', () => {
    // Room for two budgets beside the margin on `small`, any number on `large`.
    const nodes = [
      node('small', { diskFreeBytes: 4 * GiB }),
      node('large', {
        diskFreeBytes: 100 * GiB,
        capacity: { cpuMillis: 1000, memoryBytes: 8 * GiB },
      }),
    ];
    const placed = placeReplicas({ ...withDisk, spread: 'none' }, 3, [nodes[0]]);
    expect(placed).toEqual({
      nodes: ['small', 'small'],
      unplaced: 1,
      rejections: { small: 'disk' },
    });
    expect(placeReplicas({ ...withDisk, spread: 'node' }, 3, nodes).unplaced).toBe(0);
  });

  it('refuses amounts that are not whole bytes', () => {
    for (const diskBytes of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2])
      expect(() => placeReplica({ ...request, diskBytes }, [node('a')])).toThrow(
        'Invalid placement request.',
      );
    for (const diskFreeBytes of [-1, Number.POSITIVE_INFINITY])
      expect(() => placeReplica(withDisk, [node('a', { diskFreeBytes })])).toThrow(
        'Invalid scheduling state for node a.',
      );
  });
});

describe('volumes on a node (ADR 0038, section 9)', () => {
  // 20 GiB free, of which its volumes may still write 12: 8 are left, 6 above the margin.
  const held = (overrides: Partial<SchedulableNode> = {}) =>
    node('a', { diskFreeBytes: 20 * GiB, diskReservedBytes: 12 * GiB, ...overrides });
  const place = (changes: Partial<PlacementRequest>, on = held()) => {
    const decision = placeReplica({ ...request, diskBytes: GiB, ...changes }, [on]);
    return decision.placed ? 'placed' : decision.rejections['a'];
  };

  it('keeps for each volume what it has not used yet', () => {
    expect(place({ diskBytes: 6 * GiB })).toBe('placed');
    expect(place({ diskBytes: 6 * GiB + 1 })).toBe('disk');
    // A volume it brings needs its whole size, beside its own budget.
    expect(place({ volumeBytes: 5 * GiB })).toBe('placed');
    expect(place({ volumeBytes: 5 * GiB + 1 })).toBe('disk');
    // A database asks for its volume alone.
    expect(place({ diskBytes: undefined, volumeBytes: 6 * GiB + 1 })).toBe('disk');
    // A server that reported no free disk is not checked, as before.
    expect(place({ volumeBytes: 2 ** 44 }, held({ diskFreeBytes: undefined }))).toBe('placed');
  });

  it('never promises the same room twice in one placement', () => {
    const placed = placeReplicas(
      { ...request, diskBytes: GiB, volumeBytes: 2 * GiB, spread: 'none' },
      3,
      [held()],
    );
    expect(placed).toEqual({ nodes: ['a', 'a'], unplaced: 1, rejections: { a: 'disk' } });
  });

  it('counts what was promised to others for each replica of a new workload, not the first alone', () => {
    // 5 GiB free, 2 promised: one budget of 1 leaves the margin, and nothing more.
    const free = { diskFreeBytes: 5 * GiB, diskReservedBytes: 2 * GiB };
    const two = (on: Partial<SchedulableNode>) =>
      placeReplicas({ ...request, diskBytes: GiB, spread: 'none' }, 2, [held({ ...free, ...on })]);
    expect(two({})).toEqual({ nodes: ['a'], unplaced: 1, rejections: { a: 'disk' } });
    // One that ran there before replaces itself, all of it.
    expect(two({ apps: ['api'] })).toEqual({ nodes: ['a', 'a'], unplaced: 0 });
  });

  it('lets a workload that is there already be replaced, whatever was promised to others', () => {
    // 4 GiB are free, all promised: a new workload waits, a new release of one that is there does not.
    const full = { diskFreeBytes: 4 * GiB, diskReservedBytes: 4 * GiB };
    expect(place({}, held(full))).toBe('disk');
    expect(place({}, held({ ...full, apps: ['api'] }))).toBe('placed');
    expect(place({ volumes: ['v1'] }, held({ ...full, volumes: ['v1'] }))).toBe('placed');
    // It still needs room that is really free, and asks like any other for a larger volume.
    expect(place({ diskBytes: 2 * GiB + 1 }, held({ ...full, apps: ['api'] }))).toBe('disk');
    expect(place({ volumes: ['v1'], volumeBytes: 1 }, held({ ...full, volumes: ['v1'] }))).toBe(
      'disk',
    );
  });

  it('takes nothing new beside a volume past its size, and stops nothing that is there', () => {
    const over = held({ volumeOverSize: true });
    expect(place({}, over)).toBe('volume_over_size');
    expect(place({}, { ...over, apps: ['api'] })).toBe('placed');
    expect(place({ volumes: ['v1'] }, { ...over, volumes: ['v1'] })).toBe('placed');
    // Another volume is something new, whoever brings it. A larger size for its own is not.
    const there = { ...over, apps: ['api'], volumes: ['v1'] };
    const more = { volumes: ['v1'], volumeBytes: GiB };
    expect(place({ ...more, newVolumes: true }, there)).toBe('volume_over_size');
    expect(place(more, there)).toBe('placed');
  });

  it('refuses amounts that are not whole bytes', () => {
    for (const amount of [-1, 1.5, Number.NaN]) {
      expect(() => place({ volumeBytes: amount })).toThrow('Invalid placement request.');
      expect(() => place({}, held({ diskReservedBytes: amount }))).toThrow(
        'Invalid scheduling state for node a.',
      );
    }
  });
});

describe('replaced replicas on a node with a reservation (ADR 0021)', () => {
  // 2 CPUs and 3 GiB left beside the reservation; the release being replaced uses 1 CPU and 2 GiB.
  const shared = (overrides: Partial<SchedulableNode> = {}) =>
    node('cp', {
      capacity: { cpuMillis: 2000, memoryBytes: 3 * GiB },
      surge: { cpuMillis: 1000, memoryBytes: 2 * GiB },
      ...overrides,
    });
  const big = { ...request, resources: { cpuMillis: 1000, memoryBytes: 2 * GiB } };

  it('refuses a new release that does not fit beside the one it replaces, and says so', () => {
    expect(placeReplica(big, [shared()])).toEqual({ placed: false, rejections: { cp: 'surge' } });
    // Without the release being replaced, the same replica fits: the reason is the overlap.
    expect(placeReplica(big, [shared({ surge: { cpuMillis: 0, memoryBytes: 0 } })])).toEqual({
      placed: true,
      node: 'cp',
    });
  });

  it('places a new release that fits beside the one it replaces', () => {
    const small = { ...request, resources: { cpuMillis: 1000, memoryBytes: GiB } };
    expect(placeReplica(small, [shared()])).toEqual({ placed: true, node: 'cp' });
    // Each replica placed counts: the second one no longer fits beside the old release.
    // The second is refused for the overlap, not for capacity: the reason names the failing state.
    expect(placeReplicas({ ...small, spread: 'none' }, 2, [shared()])).toEqual({
      nodes: ['cp'],
      unplaced: 1,
      rejections: { cp: 'surge' },
    });
  });

  it('keeps cpu and memory as reasons when the replica does not fit even alone', () => {
    const huge = { ...request, resources: { cpuMillis: 3000, memoryBytes: GiB } };
    expect(placeReplica(huge, [shared()])).toEqual({ placed: false, rejections: { cp: 'cpu' } });
  });

  it('places elsewhere when another node has room', () => {
    expect(placeReplica(big, [shared(), node('edge')])).toEqual({ placed: true, node: 'edge' });
  });

  it('refuses a surge that is not an amount', () => {
    for (const surge of [
      { cpuMillis: -1, memoryBytes: 0 },
      { cpuMillis: 0, memoryBytes: 1.5 },
    ])
      expect(() => placeReplica(request, [shared({ surge })])).toThrow(
        'Invalid scheduling state for node cp.',
      );
  });
});

describe('private addresses (ADR 0034)', () => {
  it('places a replica only where the environment has an address left, and counts each one placed', () => {
    const two = [node('a', { freeAddresses: 1 }), node('b', { freeAddresses: 2 })];
    // b has more addresses but ranks by memory and name like any node: the count only filters.
    expect(placeReplicas({ ...request, spread: 'none' }, 3, two)).toEqual({
      nodes: ['a', 'b', 'b'],
      unplaced: 0,
    });
    expect(placeReplicas({ ...request, spread: 'none' }, 4, two)).toEqual({
      nodes: ['a', 'b', 'b'],
      unplaced: 1,
      rejections: { a: 'addresses', b: 'addresses' },
    });
  });

  it('places elsewhere when a node has none left, and counts nothing on a plain network', () => {
    expect(placeReplica(request, [node('a', { freeAddresses: 0 }), node('b')])).toEqual({
      placed: true,
      node: 'b',
    });
    const tiny = {
      ...request,
      spread: 'none' as const,
      resources: { cpuMillis: 1, memoryBytes: 1 },
    };
    expect(placeReplicas(tiny, 40, [node('plain')]).unplaced).toBe(0);
  });

  it('refuses a node whose routed network the environment runs on but it cannot serve', () => {
    expect(
      placeReplica(request, [node('a', { privateNetworkUnready: true, freeAddresses: 29 })]),
    ).toEqual({ placed: false, rejections: { a: 'private_network' } });
  });

  it('refuses a count that is not a whole number of addresses', () => {
    for (const freeAddresses of [-1, 1.5, Number.NaN])
      expect(() => placeReplica(request, [node('a', { freeAddresses })])).toThrow(
        'Invalid scheduling state for node a.',
      );
  });
});
