import { ConflictError } from '@shipkeep/domain';

import type { NodeImages } from '../../fleet/application/node-images';
import type { NodeView } from '../domain/placement';

import type { DeploymentTransaction, ImageNeedsStore } from './ports';
import { ServerImages } from './server-images';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NOW = new Date('2026-12-20T12:00:00Z');
const image = (n: number) => `acme/api@sha256:${String(n).padStart(64, '0')}`;

const server = (id: string, over: Partial<NodeView> = {}): NodeView => ({
  id,
  name: id,
  status: 'ready',
  lastHeartbeatAt: NOW,
  labels: {},
  facts: { agent_version: '0.1.0' },
  wireguardIp: null,
  wireguardPublicKey: null,
  privateNetworkUnready: null,
  ...over,
});

function world(options: {
  servers: NodeView[];
  held: Record<string, string[]>;
  /** The images something needs, read again at each call. */
  needed?: () => string[];
  remove?: (nodeId: string) => Promise<void>;
}) {
  const removed: string[] = [];
  const calls: string[] = [];
  let depth = 0;
  const transaction: DeploymentTransaction = {
    runTenant: async (_org, work) => {
      depth++;
      try {
        return await work();
      } finally {
        depth--;
      }
    },
  };
  const inside = () => {
    if (depth === 0) throw new Error('outside the tenant transaction');
  };
  const images = {
    held: (_org: string, nodeIds: readonly string[]) => {
      inside();
      calls.push(`held:${nodeIds.join(',')}`);
      return Promise.resolve(
        new Map(
          nodeIds.flatMap((id) => {
            const left = (options.held[id] ?? []).filter(
              (one) => !removed.includes(`${id}:${one}`),
            );
            return left.length ? [[id, left] as const] : [];
          }),
        ),
      );
    },
    lock: (_org: string, nodeId: string) => {
      inside();
      calls.push(`lock:${nodeId}`);
      return Promise.resolve(nodeId !== 'gone');
    },
    remove: async (_org: string, nodeId: string, reference: string) => {
      inside();
      await options.remove?.(nodeId);
      removed.push(`${nodeId}:${reference}`);
    },
  } as unknown as NodeImages;
  const needs: ImageNeedsStore = {
    of: () => {
      inside();
      return Promise.resolve({
        releases: (options.needed?.() ?? []).map((reference, index) => ({
          applicationId: 'api',
          number: index,
          image: 'acme/api',
          digest: reference.slice(reference.indexOf('@') + 1),
          keepImages: null,
          ranAt: NOW,
          needed: true,
        })),
        databases: [],
      });
    },
  };
  return {
    removed,
    calls,
    subject: new ServerImages(
      images,
      needs,
      { nodes: () => Promise.resolve(options.servers) },
      transaction,
    ),
  };
}

describe('ServerImages (#217)', () => {
  it('asks nothing of a server that is away, leaving, or whose agent does not know the action', async () => {
    const held = [image(1)];
    const servers = [
      server('ready'),
      server('older', { facts: { agent_version: '0.1.0-beta.3' } }),
      server('silent', { facts: {} }),
      server('away', { lastHeartbeatAt: new Date(NOW.getTime() - 600_000) }),
      server('draining', { status: 'draining' }),
    ];
    const w = world({ servers, held: Object.fromEntries(servers.map(({ id }) => [id, held])) });
    expect(await w.subject.clean(ORG, NOW)).toBe(false);
    expect(w.removed).toEqual([`ready:${image(1)}`]);
  });

  it('locks only the servers with something to remove, and reads who needs it again once it holds them', async () => {
    let reads = 0;
    const w = world({
      servers: [server('a'), server('b')],
      held: { a: [image(1), image(2)], b: [image(2)] },
      // A rollback to image 1 was asked between the two reads.
      needed: () => (++reads === 1 ? [image(2)] : [image(1), image(2)]),
    });
    expect(await w.subject.clean(ORG, NOW)).toBe(false);
    expect(w.calls).toEqual(['held:a,b', 'lock:a', 'held:a']);
    expect(w.removed).toEqual([]);
  });

  it('asks a server for ten at a time, the longest there first, and says there is more', async () => {
    const held = Array.from({ length: 12 }, (_, index) => image(index + 1));
    const w = world({ servers: [server('a')], held: { a: held } });
    expect(await w.subject.clean(ORG, NOW)).toBe(true);
    expect(w.removed).toEqual(held.slice(0, 10).map((one) => `a:${one}`));
    expect(await w.subject.clean(ORG, NOW)).toBe(false);
    expect(w.removed).toHaveLength(12);
  });

  it('goes on with the other servers when one was removed or may be asked nothing', async () => {
    const held = { gone: [image(1)], refused: [image(1)], last: [image(1)] };
    const w = world({
      servers: Object.keys(held).map((id) => server(id)),
      held,
      remove: (nodeId) =>
        nodeId === 'refused'
          ? Promise.reject(new ConflictError('organization_suspended', 'Suspended.'))
          : Promise.resolve(),
    });
    expect(await w.subject.clean(ORG, NOW)).toBe(false);
    expect(w.removed).toEqual([`last:${image(1)}`]);
  });

  it('leaves any other failure to whoever runs it again', async () => {
    const w = world({
      servers: [server('a')],
      held: { a: [image(1)] },
      remove: () => Promise.reject(new Error('connection lost')),
    });
    await expect(w.subject.clean(ORG, NOW)).rejects.toThrow('connection lost');
  });
});
