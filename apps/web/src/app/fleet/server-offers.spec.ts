import {
  freeName,
  modelDetail,
  modelPower,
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

  it('describes a model by its power, then by its name', () => {
    expect(modelPower(offerOf('cx23', 599))).toEqual({
      t: '{n} processor, {memory} GB of memory',
      values: { memory: 4 },
      count: { n: 2, other: '{n} processors, {memory} GB of memory' },
    });
    expect(modelPower(offerOf('ccx13', 4249, { dedicated: true })).t).toBe(
      '{n} dedicated processor, {memory} GB of memory',
    );
    expect(modelDetail(offerOf('cax11', 649, { architecture: 'arm' }))).toEqual({
      t: '{model}, ARM, {disk} GB disk',
      values: { model: 'CAX11', disk: 40 },
    });
    expect(modelDetail(offerOf('cpx22', 1999)).t).toBe('{model}, Intel or AMD, {disk} GB disk');
  });

  it('names a server with the first number that is free', () => {
    expect(freeName([])).toBe('web-1');
    expect(freeName(['web-2', 'web-1', 'db-1'])).toBe('web-3');
  });
});
