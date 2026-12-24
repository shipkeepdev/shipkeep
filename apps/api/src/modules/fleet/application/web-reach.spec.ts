import type { PortState, WebPort } from '../domain/web-reach';

import { WebReach } from './web-reach';

function reachOf(answer: (address: string, port: WebPort) => Promise<PortState> | PortState) {
  const asked: string[] = [];
  const web = new WebReach({
    probe: (address, port) => {
      asked.push(`${address}|${String(port)}`);
      return Promise.resolve(answer(address, port));
    },
  });
  return { web, asked };
}

describe('WebReach', () => {
  it('asks the two ports of the web, once for each address', async () => {
    const { web, asked } = reachOf((_address, port) => (port === 80 ? 'open' : 'silent'));
    expect(await web.of(['8.8.8.8', '8.8.8.8'])).toEqual([
      { address: '8.8.8.8', http: 'open', https: 'silent' },
    ]);
    expect(asked).toEqual(['8.8.8.8|80', '8.8.8.8|443']);
  });

  it('never connects to an address that is not public, whoever declared it', async () => {
    const { web, asked } = reachOf(() => 'open');
    const inside = [
      '127.0.0.1',
      '10.0.0.5',
      '169.254.169.254',
      '::1',
      '::ffff:10.0.0.5',
      'fd00::1',
    ];
    for (const address of [...inside, 'panel.example.com', '8.8.8.8:22', '8.8.8.8 -oProxy', ''])
      expect(await web.of([address])).toEqual([{ address, http: 'unknown', https: 'unknown' }]);
    expect(asked).toEqual([]);
  });

  it('keeps an answer for a few seconds, then asks again', async () => {
    let state: PortState = 'silent';
    const { web, asked } = reachOf(() => state);
    await web.of(['8.8.8.8'], 1_000);
    state = 'open';
    expect(await web.of(['8.8.8.8'], 5_999)).toMatchObject([{ http: 'silent' }]);
    expect(await web.of(['8.8.8.8'], 6_000)).toMatchObject([{ http: 'open' }]);
    expect(asked).toHaveLength(4);
  });

  it('bounds the connections of the whole control plane, and frees them', async () => {
    const waiting: ((state: PortState) => void)[] = [];
    const { web } = reachOf(() => new Promise((resolve) => waiting.push(resolve)));
    const many = Array.from({ length: 64 }, (_, i) => `8.8.4.${String(i)}`);
    const first = web.of(many);
    expect(await web.of(['1.1.1.1'])).toMatchObject([{ http: 'unknown' }]);
    for (const answer of waiting.splice(0)) answer('open');
    await first;
    const next = web.of(['1.1.1.1']);
    for (const answer of waiting) answer('open');
    expect(await next).toMatchObject([{ http: 'open', https: 'open' }]);
  });
});
