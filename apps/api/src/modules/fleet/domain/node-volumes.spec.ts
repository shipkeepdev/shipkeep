import { namesEveryVolume, type NodeVolume, nodeHoldsVolumes } from './node-volumes';

const volume = (id: string, name: string, owner: string | null = 'files'): NodeVolume => ({
  id,
  name,
  owner,
});

describe('the volumes a server holds when it is removed (ADR 0038, section 8)', () => {
  it('wants every one of them named, once, and no other', () => {
    const held = [volume('v1', 'uploads'), volume('v2', 'cache')];
    expect(namesEveryVolume(held, ['v2', 'v1'])).toBe(true);
    for (const named of [[], ['v1'], ['v1', 'v2', 'v3'], ['v1', 'v1'], ['v1', 'v3']])
      expect(namesEveryVolume(held, named)).toBe(false);
    expect(namesEveryVolume([], [])).toBe(true);
    expect(namesEveryVolume([], ['v1'])).toBe(false);
  });

  it('refuses the removal with their names, up to ten', () => {
    expect(
      nodeHoldsVolumes('edge-1', [volume('v1', 'uploads'), volume('v2', 'old', null)]),
    ).toEqual(
      expect.objectContaining({
        code: 'node_holds_volumes',
        message:
          'The server edge-1 stores the volumes files/uploads, old. Their data would stay on its disk, out of reach of Shipkeep. To remove the server, name each of them, and only them, under "volumes".',
      }),
    );
    const many = Array.from({ length: 12 }, (_, i) => volume(`v${String(i)}`, `data-${String(i)}`));
    expect(nodeHoldsVolumes('edge-1', many).message).toContain('files/data-9 and 2 more. Their');
    expect(nodeHoldsVolumes('edge-1', []).message).toBe(
      'The server edge-1 stores none of the volumes this request names. Read them again before removing it.',
    );
  });
});
