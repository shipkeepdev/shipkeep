import { create } from '@bufbuild/protobuf';
import { Logger } from '@nestjs/common';
import {
  type MetricsReport,
  type ActionRequest,
  ActionRequestSchema,
  type ActionUpdate,
  type ConnectRequest,
  ConnectRequestSchema,
  OperationState,
  type StateReport,
} from '@shipkeep/proto-ts';

import type { AgentActions } from '../application/agent-actions';
import { AuthenticateNode } from '../application/authenticate-node';
import type { NodeLiveness } from '../application/node-liveness';
import { LogBatches } from '../application/log-batches';
import { MetricsReports } from '../application/metrics-reports';
import { NodeHellos } from '../application/node-hellos';
import type { StateReports } from '../application/state-reports';
import type { MeshPeers } from '../application/mesh-peers';
import type { PrivateNetworkReports } from '../application/private-network-reports';
import type { WireGuardMembership } from '../application/wireguard-membership';
import { HEARTBEAT_EVERY_MS, SUSPECT_AFTER_MS } from '../domain/node';
import { REPORT_BURST, REPORT_EVERY_MS } from '../domain/report-budget';
import { NodeStream } from './node-stream';

const idle = {
  deliverable: () => Promise.resolve([]),
  givenUp: () => Promise.resolve([]),
  record: () => Promise.resolve(),
};
const queue = (fake: object) => fake as unknown as AgentActions;
const delivered: StateReport[] = [];
const reports = {
  deliver: (_identity: unknown, report: StateReport) => {
    delivered.push(report);
    return Promise.resolve();
  },
} as unknown as StateReports;
const heartbeats: string[] = [];
const hellos: [string, string][] = [];
/** When each heartbeat was recorded, and how long writing one takes. */
const recorded: number[] = [];
let writeMs = 0;
const liveness = {
  heartbeat: (node: { nodeId: string }) => {
    heartbeats.push(node.nodeId);
    recorded.push(Date.now());
    return writeMs ? new Promise<void>((done) => setTimeout(done, writeMs)) : Promise.resolve();
  },
  hello: (node: { nodeId: string }, agentVersion: string) => {
    hellos.push([node.nodeId, agentVersion]);
    return Promise.resolve();
  },
} as unknown as NodeLiveness;

const keys: string[] = [];
const reportedNetworks: (readonly string[])[] = [];
let failMembership = false;
const membership = {
  hello: (_node: unknown, key: string, reported: readonly string[]) => {
    keys.push(key);
    reportedNetworks.push(reported);
    return failMembership ? Promise.reject(new Error('range full')) : Promise.resolve();
  },
} as unknown as WireGuardMembership;

const held: bigint[] = [];
const meshPeers = {
  hello: (_node: unknown, version: bigint) => {
    held.push(version);
    return Promise.resolve();
  },
} as unknown as MeshPeers;

const privateReports: [bigint, string][] = [];
let failPrivate = false;
const privateNetworks = {
  record: (_node: unknown, version: bigint, unready: string) => {
    privateReports.push([version, unready]);
    return failPrivate ? Promise.reject(new Error('database down')) : Promise.resolve();
  },
} as unknown as PrivateNetworkReports;

// What other contexts answer to a Hello (ADR 0034), after the fleet recorded it.
const answered: bigint[] = [];
let failHello = false;
const nodeHellos = new NodeHellos();
nodeHellos.register((_node, hello) => {
  answered.push(hello.privateNetworkVersion);
  return failHello ? Promise.reject(new Error('database down')) : Promise.resolve();
});

const identity = { nodeId: 'node', organizationId: 'org', serial: 'serial' };

describe('stream timeouts and failure boundaries', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('expires a silent peer without leaving timers or swallowing stream failures', async () => {
    vi.useFakeTimers();
    const context = new AbortController();
    const authenticate = new AuthenticateNode({
      find: () =>
        Promise.resolve({
          ...identity,
          status: 'enrolling',
          leaseEpoch: 1,
          notBefore: new Date(Date.now() - 1000),
          notAfter: new Date(Date.now() + 60_000),
          revokedAt: null,
        }),
      replace: () => Promise.resolve(false),
    });
    const input: AsyncIterable<ConnectRequest> = {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }),
    };
    const stream = new NodeStream(
      authenticate,
      queue(idle),
      liveness,
      reports,
      new MetricsReports(),
      new LogBatches(),
      membership,
      meshPeers,
      privateNetworks,
      nodeHellos,
    ).connect(input, context, identity);
    const rejected = expect(stream.next()).rejects.toMatchObject({ code: 4 });
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed and sanitizes database errors', async () => {
    const context = new AbortController();
    const authenticate = new AuthenticateNode({
      find: () => Promise.reject(new Error('private database detail')),
      replace: () => Promise.resolve(false),
    });
    const input: AsyncIterable<ConnectRequest> = {
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('socket closed')) }),
    };
    await expect(
      new NodeStream(
        authenticate,
        queue(idle),
        liveness,
        reports,
        new MetricsReports(),
        new LogBatches(),
        membership,
        meshPeers,
        privateNetworks,
        nodeHellos,
      )
        .connect(input, context, identity)
        .next(),
    ).rejects.toMatchObject({ code: 13, rawMessage: 'agent stream failed' });
  });

  it('delivers unfinished actions once per stream and records agent updates', async () => {
    const context = new AbortController();
    const authenticate = new AuthenticateNode({
      find: () =>
        Promise.resolve({
          ...identity,
          status: 'ready',
          leaseEpoch: 1,
          notBefore: new Date(Date.now() - 1000),
          notAfter: new Date(Date.now() + 60_000),
          revokedAt: null,
        }),
      replace: () => Promise.resolve(false),
    });
    const action = create(ActionRequestSchema, {
      actionId: '019d0000-0000-7000-8000-00000000000a',
      idempotencyKey: 'deploy:1',
    });
    const recorded: ActionUpdate[] = [];
    const fake = {
      deliverable: (_identity: unknown, sent: ReadonlySet<string>) =>
        Promise.resolve<ActionRequest[]>(sent.has(action.actionId) ? [] : [action]),
      givenUp: () => Promise.resolve([]),
      record: (_identity: unknown, update: ActionUpdate) => {
        recorded.push(update);
        return Promise.resolve();
      },
    };
    const frames: ConnectRequest[] = [
      create(ConnectRequestSchema, {
        msg: {
          case: 'hello',
          value: {
            nodeId: 'node',
            leaseEpoch: 1n,
            agentVersion: 'test',
            wireguardPublicKey: 'key',
            facts: { privatePrefixes: ['10.210.0.0/16'] },
            peerListVersion: 3n,
            privateNetworkVersion: 7n,
            privateNetworkUnready: 'the agent lacks CAP_NET_BIND_SERVICE',
          },
        },
      }),
      create(ConnectRequestSchema, {
        msg: {
          case: 'actionUpdate',
          value: { actionId: action.actionId, state: OperationState.SUCCEEDED },
        },
      }),
      create(ConnectRequestSchema, { msg: { case: 'stateReport', value: { leaseEpoch: 1n } } }),
    ];
    let index = 0;
    const input: AsyncIterable<ConnectRequest> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          index < frames.length
            ? Promise.resolve({ done: false, value: frames[index++] })
            : Promise.resolve({ done: true, value: undefined }),
      }),
    };
    const responses = [];
    for await (const response of new NodeStream(
      authenticate,
      queue(fake),
      liveness,
      reports,
      new MetricsReports(),
      new LogBatches(),
      membership,
      meshPeers,
      privateNetworks,
      nodeHellos,
    ).connect(input, context, identity))
      responses.push(response.msg.case);
    expect(responses).toEqual(['welcome', 'actionRequest']);
    expect(recorded.map((update) => update.state)).toEqual([OperationState.SUCCEEDED]);
    expect(delivered.map((report) => report.leaseEpoch)).toEqual([1n]);
    // The hello counts as a heartbeat, and carries the agent's version (ADR 0028) and its
    // WireGuard key (ADR 0033).
    expect(hellos).toContainEqual(['node', 'test']);
    expect(keys).toContain('key');
    // With the networks of its facts, which choose its organization's range if it has none
    // (ADR 0037).
    expect(reportedNetworks).toContainEqual(['10.210.0.0/16']);
    expect(held).toContain(3n);
    // And what it says of its private network (ADR 0034).
    expect(privateReports).toContainEqual([7n, 'the agent lacks CAP_NET_BIND_SERVICE']);
    // Then the contexts that answer a Hello see it: the private network set.
    expect(answered).toContain(7n);
  });

  it('keeps a node connected when a context cannot answer its Hello', async () => {
    failHello = true;
    try {
      expect(await run(new MetricsReports(), [])).toHaveLength(1);
    } finally {
      failHello = false;
    }
  });

  it('keeps a node connected when its private network report cannot be recorded', async () => {
    failPrivate = true;
    try {
      expect(await run(new MetricsReports(), [])).toHaveLength(1);
    } finally {
      failPrivate = false;
    }
  });

  it('keeps a node connected when its WireGuard key cannot be recorded', async () => {
    failMembership = true;
    try {
      expect(await run(new MetricsReports(), [])).toHaveLength(1);
    } finally {
      failMembership = false;
    }
  });

  /** A stream of the frames given, after a valid hello, for a ready node of epoch 1. */
  async function run(metrics: MetricsReports, frames: ConnectRequest[]): Promise<string[]> {
    const authenticate = new AuthenticateNode({
      find: () =>
        Promise.resolve({
          ...identity,
          status: 'ready',
          leaseEpoch: 1,
          notBefore: new Date(Date.now() - 1000),
          notAfter: new Date(Date.now() + 60_000),
          revokedAt: null,
        }),
      replace: () => Promise.resolve(false),
    });
    const all = [
      create(ConnectRequestSchema, {
        msg: { case: 'hello', value: { nodeId: 'node', leaseEpoch: 1n, agentVersion: 'test' } },
      }),
      ...frames,
    ];
    let index = 0;
    const input: AsyncIterable<ConnectRequest> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          index < all.length
            ? Promise.resolve({ done: false, value: all[index++] })
            : Promise.resolve({ done: true, value: undefined }),
      }),
    };
    const welcome: string[] = [];
    for await (const response of new NodeStream(
      authenticate,
      queue(idle),
      liveness,
      reports,
      metrics,
      new LogBatches(),
      membership,
      meshPeers,
      privateNetworks,
      nodeHellos,
    ).connect(input, new AbortController(), identity))
      if (response.msg.case === 'welcome') welcome.push(String(response.msg.value.metrics));
    return welcome;
  }
  const metricsFrame = (leaseEpoch: bigint) =>
    create(ConnectRequestSchema, { msg: { case: 'metricsReport', value: { leaseEpoch } } });

  it('announces metrics only when a store takes them, and hands reports over without waiting', async () => {
    const received: MetricsReport[] = [];
    const metrics = new MetricsReports();
    expect(await run(metrics, [])).toEqual(['false']);
    metrics.register((_identity, report) => {
      received.push(report);
    });
    expect(await run(metrics, [metricsFrame(1n)])).toEqual(['true']);
    expect(received.map((report) => report.leaseEpoch)).toEqual([1n]);
  });

  it('refuses a metrics report it did not announce, or of a stale epoch', async () => {
    await expect(run(new MetricsReports(), [metricsFrame(1n)])).rejects.toMatchObject({ code: 9 });
    const metrics = new MetricsReports();
    metrics.register(() => undefined);
    await expect(run(metrics, [metricsFrame(2n)])).rejects.toMatchObject({ code: 9 });
  });

  /** Frames the test pushes as it goes; the stream waits for the next one meanwhile. */
  function feed() {
    const queued: IteratorResult<ConnectRequest>[] = [];
    let waiter: ((frame: IteratorResult<ConnectRequest>) => void) | undefined;
    const give = (frame: IteratorResult<ConnectRequest>) => {
      if (waiter) {
        const resolve = waiter;
        waiter = undefined;
        resolve(frame);
      } else queued.push(frame);
    };
    const input: AsyncIterable<ConnectRequest> = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const frame = queued.shift();
          return frame ? Promise.resolve(frame) : new Promise((resolve) => (waiter = resolve));
        },
      }),
    };
    return {
      input,
      push: (...frames: ConnectRequest[]) => {
        for (const value of frames) give({ done: false, value });
      },
      end: () => {
        give({ done: true, value: undefined });
      },
    };
  }
  const report = (unready: string, leaseEpoch = 1n) =>
    create(ConnectRequestSchema, {
      msg: { case: 'stateReport', value: { leaseEpoch, privateNetworkUnready: unready } },
    });
  const heartbeat = () =>
    create(ConnectRequestSchema, {
      msg: { case: 'heartbeat', value: { leaseEpoch: 1n, sentAt: { seconds: 1n, nanos: 0 } } },
    });

  const streamOf = (authenticate: AuthenticateNode, actions = queue(idle)) =>
    new NodeStream(
      authenticate,
      actions,
      liveness,
      reports,
      new MetricsReports(),
      new LogBatches(),
      membership,
      meshPeers,
      privateNetworks,
      nodeHellos,
    );

  /** A stream of a ready node whose epoch the test can change, past its welcome. */
  async function budgeted(
    epoch: { value: number },
    node?: (authenticate: AuthenticateNode) => NodeStream,
  ) {
    const authenticate = new AuthenticateNode({
      find: () =>
        Promise.resolve({
          ...identity,
          status: 'ready',
          leaseEpoch: epoch.value,
          notBefore: new Date(Date.now() - 1000),
          notAfter: new Date(Date.now() + 3600_000),
          revokedAt: null,
        }),
      replace: () => Promise.resolve(false),
    });
    const frames = feed();
    const stream = (node ?? streamOf)(authenticate).connect(
      frames.input,
      new AbortController(),
      identity,
    );
    frames.push(
      create(ConnectRequestSchema, {
        msg: { case: 'hello', value: { nodeId: 'node', leaseEpoch: 1n, agentVersion: 'test' } },
      }),
    );
    const first = await stream.next();
    expect(first.done ? undefined : first.value.msg.case).toBe('welcome');
    // Idle, the stream yields nothing more: this settles when it ends.
    const ended = stream.next();
    void ended.catch(() => undefined);
    return { frames, stream, ended };
  }

  it('tells a server which copies were given up, again until they end', async () => {
    vi.useFakeTimers();
    const copy = create(ActionRequestSchema, { actionId: '019d0000-0000-7000-8000-00000000000b' });
    let givenUp: string[] = [];
    const actions = queue({
      ...idle,
      deliverable: (_identity: unknown, sent: ReadonlySet<string>) =>
        Promise.resolve(sent.has(copy.actionId) ? [] : [copy]),
      givenUp: () => Promise.resolve(givenUp),
    });
    try {
      const { frames, stream, ended } = await budgeted({ value: 1 }, (authenticate) =>
        streamOf(authenticate, actions),
      );
      const said: string[] = [];
      const reading = (async () => {
        for (let frame = await ended; !frame.done; frame = await stream.next()) {
          const { msg } = frame.value;
          said.push(
            msg.case === 'cancelAction' ? `cancel ${msg.value.actionId}` : String(msg.case),
          );
        }
      })();
      const pass = async (seconds: number) => {
        for (let second = 0; second < seconds; second++) {
          frames.push(heartbeat());
          await vi.advanceTimersByTimeAsync(1000);
        }
        return said.splice(0);
      };
      expect(await pass(6)).toEqual(['actionRequest']);
      givenUp = [copy.actionId];
      // However often the stream looks, and as long as the action lasts.
      expect(await pass(10)).toEqual([`cancel ${copy.actionId}`, `cancel ${copy.actionId}`]);
      givenUp = [];
      expect(await pass(10)).toEqual([]);
      frames.end();
      await vi.advanceTimersByTimeAsync(0);
      await reading;
    } finally {
      vi.useRealTimers();
    }
  });

  it('records a healthy server well before it would read as suspect', async () => {
    vi.useFakeTimers();
    recorded.length = 0;
    writeMs = 8;
    try {
      const { frames, ended } = await budgeted({ value: 1 });
      recorded.push(Date.now());
      // An agent beats every 5 s, a few milliseconds early or late as the network has it.
      for (const jitter of [0, 3, -2, 1, -3, 2, 0, -1, 3, -3, 0, 1]) {
        await vi.advanceTimersByTimeAsync(HEARTBEAT_EVERY_MS + jitter);
        frames.push(heartbeat());
        await vi.advanceTimersByTimeAsync(0);
      }
      const gaps = recorded.slice(1).map((at, index) => at - (recorded[index] ?? 0));
      expect(gaps.length).toBeGreaterThan(4);
      // Every other one: a whole heartbeat may be missed before 15 s have passed.
      expect(Math.max(...gaps)).toBeLessThan(SUSPECT_AFTER_MS - HEARTBEAT_EVERY_MS + 100);
      expect(Math.min(...gaps)).toBeGreaterThan(HEARTBEAT_EVERY_MS + 100);
      frames.end();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await ended).done).toBe(true);
    } finally {
      writeMs = 0;
    }
  });

  it('handles a burst of state reports within its budget, the latest held back for its turn', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    delivered.length = 0;
    try {
      const { frames, ended } = await budgeted({ value: 1 });
      const burst = Array.from({ length: REPORT_BURST + 3 }, (_, i) => report(`r${String(i)}`));
      frames.push(...burst);
      await vi.advanceTimersByTimeAsync(0);
      const handled = () => delivered.map((each) => each.privateNetworkUnready);
      expect(handled()).toEqual(burst.slice(0, REPORT_BURST).map((_, i) => `r${String(i)}`));
      // Held back, said once, and the node stays connected.
      expect(warn).toHaveBeenCalledTimes(1);
      frames.push(heartbeat());
      await vi.advanceTimersByTimeAsync(REPORT_EVERY_MS - 1000);
      expect(handled()).toHaveLength(REPORT_BURST);
      // Its turn comes: only the latest is handled, as it holds the whole state.
      await vi.advanceTimersByTimeAsync(1000);
      expect(handled().slice(REPORT_BURST)).toEqual([`r${String(REPORT_BURST + 2)}`]);
      // Past the burst, the normal 30-second cadence is handled at once.
      for (let second = 5; second < 35; second += 5) {
        frames.push(heartbeat());
        await vi.advanceTimersByTimeAsync(5000);
      }
      frames.push(report('cadence'));
      await vi.advanceTimersByTimeAsync(0);
      expect(handled().at(-1)).toBe('cadence');
      expect(warn).toHaveBeenCalledTimes(1);
      frames.end();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await ended).done).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('drops the report held back once a newer one is handled', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    delivered.length = 0;
    try {
      const { frames, ended } = await budgeted({ value: 1 });
      frames.push(...Array.from({ length: REPORT_BURST + 1 }, (_, i) => report(`r${String(i)}`)));
      await vi.advanceTimersByTimeAsync(REPORT_EVERY_MS - 500);
      // A frame moves the stream's next check past the moment a place is free again...
      frames.push(heartbeat());
      await vi.advanceTimersByTimeAsync(700);
      // ...so a report arriving now takes that place, and the older one must never follow it.
      frames.push(report('newer'));
      for (let turn = 0; turn < 3; turn++) {
        await vi.advanceTimersByTimeAsync(REPORT_EVERY_MS);
        frames.push(heartbeat());
      }
      expect(delivered.slice(REPORT_BURST).map((each) => each.privateNetworkUnready)).toEqual([
        'newer',
      ]);
      frames.end();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await ended).done).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('handles a held report at the close only when the budget has a place for it', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    delivered.length = 0;
    try {
      const { frames, ended } = await budgeted({ value: 1 });
      frames.push(...Array.from({ length: REPORT_BURST + 2 }, (_, i) => report(`r${String(i)}`)));
      await vi.advanceTimersByTimeAsync(0);
      expect(delivered).toHaveLength(REPORT_BURST);
      // Closed before its turn: no place, so it goes rather than pass the budget by.
      frames.end();
      await vi.advanceTimersByTimeAsync(0);
      expect((await ended).done).toBe(true);
      expect(delivered).toHaveLength(REPORT_BURST);
    } finally {
      warn.mockRestore();
    }
  });

  it('handles a held report at the close when a place came free since the last check', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    delivered.length = 0;
    try {
      const { frames, ended } = await budgeted({ value: 1 });
      frames.push(...Array.from({ length: REPORT_BURST + 1 }, (_, i) => report(`r${String(i)}`)));
      await vi.advanceTimersByTimeAsync(REPORT_EVERY_MS - 500);
      // A frame moves the stream's next check past the moment a place comes free...
      frames.push(heartbeat());
      await vi.advanceTimersByTimeAsync(700);
      expect(delivered).toHaveLength(REPORT_BURST);
      // ...and the agent closes before that check: the close takes the free place.
      frames.end();
      await vi.advanceTimersByTimeAsync(0);
      expect((await ended).done).toBe(true);
      expect(delivered.map((each) => each.privateNetworkUnready).slice(REPORT_BURST)).toEqual([
        `r${String(REPORT_BURST)}`,
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps a node budget across its streams: a new stream gets no fresh burst', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    delivered.length = 0;
    try {
      let shared: NodeStream | undefined;
      const same = (authenticate: AuthenticateNode) => (shared ??= streamOf(authenticate));
      const first = await budgeted({ value: 1 }, same);
      first.frames.push(...Array.from({ length: REPORT_BURST }, (_, i) => report(`r${String(i)}`)));
      await vi.advanceTimersByTimeAsync(0);
      first.frames.end();
      await vi.advanceTimersByTimeAsync(0);
      await first.ended;
      expect(delivered).toHaveLength(REPORT_BURST);
      // The node opens another stream at once: its report waits for the budget, as on the first.
      const second = await budgeted({ value: 1 }, same);
      second.frames.push(report('again'));
      await vi.advanceTimersByTimeAsync(0);
      expect(delivered).toHaveLength(REPORT_BURST);
      second.frames.push(heartbeat());
      await vi.advanceTimersByTimeAsync(REPORT_EVERY_MS);
      expect(delivered.at(-1)?.privateNetworkUnready).toBe('again');
      second.frames.end();
      await vi.advanceTimersByTimeAsync(1000);
      await second.ended;
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a held report once its epoch is stale', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    delivered.length = 0;
    try {
      const epoch = { value: 1 };
      const { frames, ended } = await budgeted(epoch);
      frames.push(...Array.from({ length: REPORT_BURST + 1 }, (_, i) => report(`r${String(i)}`)));
      await vi.advanceTimersByTimeAsync(0);
      epoch.value = 2;
      const refused = expect(ended).rejects.toMatchObject({ code: 9 });
      // Refused at the stream's next check, before a place comes free: it takes none.
      await vi.advanceTimersByTimeAsync(REPORT_EVERY_MS - 1000);
      await refused;
      expect(delivered).toHaveLength(REPORT_BURST);
    } finally {
      warn.mockRestore();
    }
  });
});
