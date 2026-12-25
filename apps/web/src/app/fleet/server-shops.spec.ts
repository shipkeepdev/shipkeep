import { suggestedModel } from './server-offers';
import { cheapest, GUIDED, isGuided, isHost, reduced, SHOPS, total } from './server-shops';

describe('the price lists that Shipkeep carries', () => {
  it('knows its providers, and nothing that only looks like one', () => {
    expect(['hetzner', 'enzonic', 'ishosting'].every(isHost)).toBe(true);
    expect(isGuided('hetzner')).toBe(false);
    for (const other of ['here', 'first-boot', 'toString', '__proto__'])
      expect([isHost(other), isGuided(other)]).toEqual([false, false]);
  });

  it.each(Object.entries(SHOPS))('shows servers of %s that run Shipkeep', (_, { plans }) => {
    expect(plans.every(({ memoryGb }) => memoryGb >= 2)).toBe(true);
    expect(new Set(plans.map(({ id }) => id)).size).toBe(plans.length);
    // The cheapest first, as a person reads them.
    expect(plans.map(total)).toEqual(plans.map(total).sort((a, b) => a - b));
    expect(suggestedModel(plans)).toMatchObject({ architecture: 'x86', memoryGb: 4 });
  });

  it('counts the address that visitors need, when its price is known', () => {
    const [small] = GUIDED.enzonic.plans;
    expect(total(small)).toBe(small.monthly + 100);
    expect(cheapest(GUIDED.enzonic.plans)).toBe(293);
    expect(total(GUIDED.ishosting.plans[0])).toBe(1918);
  });

  it('takes the discount of a sponsor off the server, not off its address', () => {
    const { enzonic, ishosting } = GUIDED;
    expect(reduced(enzonic.plans[1], enzonic.offer)).toBe(387 - 155 + 100);
    expect(reduced(ishosting.plans[1], ishosting.offer)).toBe(3998 - 800);
  });

  it('opens the order page on the server that was chosen', () => {
    expect(GUIDED.enzonic.order('79', 'united_states')).toBe(
      'https://vps.panel.enzonic.com/new?plan_id=79&region=united_states',
    );
    expect(GUIDED.ishosting.order('158', '')).toBe('https://ishosting.com/en/vps/158_1m');
    expect(new URL(GUIDED.enzonic.order('7&x=1', 'a#b')).searchParams.get('plan_id')).toBe('7&x=1');
  });
});
