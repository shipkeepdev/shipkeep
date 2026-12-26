import {
  freeName,
  modelParts,
  modelsIn,
  placeName,
  placesOf,
  suggestedModel,
} from './server-offers';
import { offerOf, OFFERS } from './server-orders.spec-helpers';

describe('what a provider sells', () => {
  it('shows the places where something is sold, and what each sells', () => {
    expect(placesOf(OFFERS).map(({ id }) => id)).toEqual(['nbg1', 'sin']);
    expect(modelsIn(OFFERS, 'sin').map(({ type }) => type)).toEqual(['cpx22', 'cx33']);
    expect(modelsIn(OFFERS, 'nil')).toEqual([]);
    expect(placeName(OFFERS, 'sin')).toBe('Singapore');
    expect(placeName(null, 'sin')).toBe('sin');
  });

  it('suggests the cheapest one left that builds applications and runs most images', () => {
    expect(suggestedModel(modelsIn(OFFERS, 'nbg1'))?.type).toBe('cx33');
    const small = offerOf('cx13', 399, { memoryGb: 2 });
    const arm = offerOf('cax11', 649, { architecture: 'arm' });
    expect(suggestedModel([small, arm])?.type).toBe('cax11');
    expect(suggestedModel([small])?.type).toBe('cx13');
    expect(suggestedModel([{ ...small, available: false }])).toBeUndefined();
  });

  it('says what a model is made of, and when it is ARM', () => {
    expect(modelParts(offerOf('cx23', 599))).toEqual({
      processors: { t: '{n} processor', count: { n: 2, other: '{n} processors' } },
      memory: { t: '{memory} GB of memory', values: { memory: 4 } },
      disk: { t: '{disk} GB disk', values: { disk: 40 } },
    });
    expect(modelParts(offerOf('ccx13', 4249, { dedicated: true })).processors.count?.other).toBe(
      '{n} dedicated processors',
    );
    expect(modelParts(offerOf('cax11', 649, { architecture: 'arm' })).processors.t).toBe(
      '{n} ARM processor',
    );
  });

  it('names a server with the first number that is free', () => {
    expect(freeName([])).toBe('web-1');
    expect(freeName(['web-2', 'web-1', 'db-1'])).toBe('web-3');
  });
});
