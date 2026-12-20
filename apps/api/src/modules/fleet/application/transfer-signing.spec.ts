import { InvalidInputError, Secret } from '@shipkeep/domain';

import type { NodeIdentity } from '../domain/node-identity';

import type { AgentActionStore } from './ports';
import { type CopyToSign, TransferSigning } from './transfer-signing';

const node: NodeIdentity = {
  organizationId: '0190f5a8-7b1c-7e2d-8f3a-000000000001',
  nodeId: '0190f5a8-7b1c-7e2d-8f3a-000000000002',
  serial: 'ab',
};
const ACTION = '0190f5a8-7b1c-7e2d-8f3a-000000000003';
const now = new Date('2026-12-19T12:00:00Z');

/** A node's action of `kind`, or none that the store finds. */
function world(kind: string | null = 'dumpDatabase') {
  const asked: unknown[][] = [];
  const signed: CopyToSign[] = [];
  const store = {
    unfinishedKind: (...args: unknown[]) => {
      asked.push(args);
      return Promise.resolve(kind ?? undefined);
    },
  } as unknown as AgentActionStore;
  const scopes: string[] = [];
  const signing = new TransferSigning(store, {
    runTenant: <T>(organizationId: string, work: () => Promise<T>) => {
      scopes.push(organizationId);
      return work();
    },
  } as never);
  const parts = (copy: CopyToSign) =>
    Array.from({ length: copy.count }, (_, index) => ({
      number: copy.firstPart + index,
      url: new Secret(`https://s3.example.com/b/k?partNumber=${String(copy.firstPart + index)}`),
    }));
  const use = (answer: (copy: CopyToSign) => ReturnType<typeof parts> | null = parts) => {
    signing.use({
      sign: (copy) => {
        signed.push(copy);
        return Promise.resolve(answer(copy));
      },
    });
  };
  return { signing, asked, signed, scopes, use };
}
const request = (change: object = {}) => ({
  actionId: ACTION,
  firstPart: 1,
  count: 32,
  ...change,
});

describe('TransferSigning (ADR 0038, section 6)', () => {
  it('signs the parts of a copy the calling node runs, for fifteen minutes', async () => {
    const { signing, asked, signed, scopes, use } = world();
    use();
    const answer = await signing.sign(node, request({ firstPart: 33 }), now);
    expect(answer?.parts.map((part) => part.number)).toEqual(
      Array.from({ length: 32 }, (_, index) => 33 + index),
    );
    expect(answer?.validForSeconds).toBe(900);
    // Looked for in the node's own organization, among its own actions: never by its id alone.
    expect(scopes).toEqual([node.organizationId]);
    expect(asked).toEqual([[node.organizationId, node.nodeId, ACTION, now]]);
    expect(signed).toEqual([
      {
        organizationId: node.organizationId,
        nodeId: node.nodeId,
        actionId: ACTION,
        kind: 'dumpDatabase',
        firstPart: 33,
        count: 32,
        validForSeconds: 900,
      },
    ]);
  });

  it('answers nothing for an action that is not an unfinished copy of this node', async () => {
    // The store finds none: it is another node's, it ended, or its deadline passed. Then the kinds
    // of the node's own actions that copy nothing.
    for (const kind of [null, 'createContainer', 'runReleaseTask', 'execSession', 'ensureVolume']) {
      const { signing, signed, use } = world(kind);
      use();
      expect(await signing.sign(node, request(), now)).toBeUndefined();
      expect(signed).toEqual([]);
    }
  });

  it('answers nothing while nothing can run a copy, or for a copy its owner does not know', async () => {
    const alone = world();
    expect(await alone.signing.sign(node, request(), now)).toBeUndefined();
    expect(alone.asked).toEqual([]);
    const unknown = world();
    unknown.use(() => null);
    expect(await unknown.signing.sign(node, request(), now)).toBeUndefined();
  });

  it('refuses a part out of range, or an identifier that is none, before any database work', async () => {
    const { signing, asked, use } = world();
    use();
    for (const bad of [
      { firstPart: 0 },
      { firstPart: 10_001 },
      { firstPart: 9_970, count: 32 },
      { firstPart: 4_294_967_295 },
      { firstPart: 1.5 },
      { firstPart: -1 },
      { firstPart: Number.NaN },
      { count: 0 },
      { count: 33 },
      { count: 4_294_967_295 },
      { actionId: '' },
      { actionId: '../backups' },
      { actionId: `${ACTION}' OR '1'='1` },
      { actionId: ACTION.toUpperCase() },
      { actionId: '0190f5a8-7b1c-4e2d-8f3a-000000000003' },
    ])
      await expect(signing.sign(node, request(bad), now), JSON.stringify(bad)).rejects.toThrow(
        InvalidInputError,
      );
    expect(asked).toEqual([]);
    // The last part there is.
    expect(
      (await signing.sign(node, request({ firstPart: 10_000, count: 1 }), now))?.parts,
    ).toHaveLength(1);
  });

  it('takes one signer, and refuses an answer that is not what was asked', async () => {
    const { use } = world();
    use();
    expect(() => {
      use();
    }).toThrow('already');
    const wrong = world();
    wrong.use(() => [{ number: 7, url: new Secret('https://s3.example.com/other') }]);
    await expect(wrong.signing.sign(node, request(), now)).rejects.toThrow('parts');
  });
});
