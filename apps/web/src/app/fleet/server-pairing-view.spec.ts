import type { NodeReachability, Pairing, PairingServer } from './fleet-api';
import { installationRows, overReason, pairingView, reachRow } from './server-pairing-view';

const server: PairingServer = {
  id: 's1',
  state: 'waiting',
  sourceAddress: '203.0.113.24',
  facts: {
    hostname: 'ubuntu-noble-latest',
    system: 'Ubuntu 24.04.4 LTS',
    architecture: 'x86_64',
    processors: 8,
    memoryBytes: 31 * 2 ** 30,
    diskFreeBytes: 214 * 2 ** 30,
    diskTotalBytes: 240 * 2 ** 30,
  },
  suggestedName: 'ubuntu-noble-latest',
  suggestedPublicAddress: '203.0.113.24',
  name: null,
  publicAddress: null,
  presentedAt: '2026-12-24T18:24:00Z',
  step: null,
  stopped: false,
  nodeId: null,
};
const accepted: PairingServer = { ...server, state: 'confirmed', name: 'web-1' };
const pairing = (over: Partial<Pairing>): Pairing => ({
  id: 'p1',
  state: 'open',
  expiresAt: '2026-12-24T19:24:00Z',
  attemptsLeft: 5,
  servers: [],
  ...over,
});
const stageOf = (value: Pairing | null) => {
  const { stage, title } = pairingView(value);
  return [stage, title.t];
};

describe('the card that adds a server', () => {
  it('follows the pairing from its command to the server that joined', () => {
    expect(stageOf(null)).toEqual(['command', 'Add a server']);
    expect(stageOf(pairing({}))).toEqual(['command', 'Add a server']);
    expect(stageOf(pairing({ servers: [server] }))).toEqual([
      'presents',
      'A server presents itself',
    ]);
    expect(stageOf(pairing({ servers: [server, { ...server, id: 's2' }] }))).toEqual([
      'presents',
      'Two servers present themselves',
    ]);
    const refused = { ...server, id: 's2', state: 'refused' as const };
    const confirmed = pairing({ state: 'confirmed', servers: [refused, accepted] });
    expect(stageOf(confirmed)).toEqual(['installing', 'Installing {name}']);
    expect(pairingView(confirmed).accepted?.name).toBe('web-1');
    // It joined: its hour can end without changing that.
    expect(
      stageOf(pairing({ state: 'expired', servers: [{ ...accepted, nodeId: 'n1' }] })),
    ).toEqual(['joined', '{name} is ready']);
    expect(stageOf(pairing({ state: 'expired', servers: [accepted] }))[0]).toBe('over');
    expect(stageOf(pairing({ state: 'ended', servers: [refused] }))[0]).toBe('over');
  });

  it('says why a command is over, and whether something was installed', () => {
    const refused = { ...accepted, state: 'refused' as const, name: null };
    expect(overReason(pairing({ state: 'expired' })).t).toMatch(/hour is over\. Nothing/);
    expect(overReason(pairing({ state: 'expired', servers: [server] })).t).toMatch(/Nothing/);
    expect(
      overReason(pairing({ state: 'expired', servers: [{ ...accepted, step: 'caddy' }] })),
    ).toEqual({
      t: 'The hour to install {name} is over. What is already installed stays, and another command goes on from there.',
      values: { name: 'web-1' },
    });
    expect(overReason(pairing({ state: 'ended', servers: [refused] })).t).toMatch(
      /You refused what answered it\. Nothing/,
    );
    expect(
      overReason(pairing({ state: 'ended', servers: [{ ...refused, step: 'docker' }] })),
    ).toEqual({
      t: 'You refused {name}. Its installation stops, and what is already installed stays.',
      values: { name: 'ubuntu-noble-latest' },
    });
    expect(overReason(pairing({ state: 'ended', attemptsLeft: 0 })).t).toMatch(/Five codes/);
  });

  it('shows the steps of the installation, and where it stopped', () => {
    const states = (step: PairingServer['step'], stopped = false) =>
      installationRows({ ...accepted, step, stopped }).map(({ state }) => state);
    expect(states(null)).toEqual(['done', 'now', 'todo', 'todo', 'todo']);
    expect(states('docker')).toEqual(['done', 'now', 'todo', 'todo', 'todo']);
    expect(states('builds')).toEqual(['done', 'done', 'done', 'now', 'todo']);
    expect(states('agent', true)).toEqual(['done', 'done', 'done', 'done', 'stopped']);
    const [, docker] = installationRows({ ...accepted, step: 'docker', stopped: true });
    expect(docker.text.t).toBe('The installation stopped at Docker');
    expect(docker.detail?.t).toMatch(/run the same command again/);
  });

  it('says whether visitors reach the server', () => {
    const answer = (state: NodeReachability['state'], http: string, https: string) =>
      ({ state, reason: null, addresses: [{ address: '203.0.113.24', http, https }] }) as never;
    expect(reachRow(undefined, null).state).toBe('now');
    expect(reachRow(answer('reached', 'answered', 'answered'), '203.0.113.24')).toEqual({
      state: 'done',
      text: { t: 'Reached from the internet, on ports 80 and 443' },
      detail: { t: '203.0.113.24' },
    });
    expect(reachRow(answer('closed', 'silent', 'silent'), null)).toMatchObject({
      state: 'warning',
      text: { t: 'Nothing answers from the internet on ports 80 and 443' },
    });
    expect(
      reachRow({ state: 'not_asked', reason: null, addresses: [] } as never, null),
    ).toMatchObject({
      state: 'todo',
      detail: { t: 'It has no public address. Its page takes one.' },
    });
    expect(reachRow(null, null).state).toBe('todo');
  });
});
