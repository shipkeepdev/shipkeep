import { describe, expect, it } from 'vitest';

import { dearer, hundredths, offerOf, runsShipkeep, type ServerOffer } from './server-offer';

describe('prices of a provider', () => {
  it('adds them exactly, without the errors of floating point', () => {
    expect(hundredths(['3.4900000000000000', '0.5000000000000000'])).toBe(399);
    expect(hundredths(['0.10', '0.20'])).toBe(30);
    expect(hundredths(['8'])).toBe(800);
    expect(hundredths([])).toBe(0);
  });

  it('rounds up, so that nobody pays more than what the page said', () => {
    expect(hundredths(['4.7481000000000000'])).toBe(475);
    expect(hundredths(['0.00000000000000000001'])).toBe(1);
    expect(hundredths(['4.7500000000000000'])).toBe(475);
  });

  it.each([
    [3.49],
    [null],
    [''],
    ['-1.00'],
    ['1e3'],
    ['1,00'],
    ['1.'],
    ['.5'],
    ['1.00 '],
    ['9999999999'],
    [`0.${'1'.repeat(21)}`],
    ['NaN'],
  ])('takes %j for no price', (price) => {
    expect(hundredths(['1.00', price])).toBeUndefined();
  });

  it('is dearer when either price went up', () => {
    const confirmed = { net: 599, gross: 713 };
    expect(dearer(confirmed, confirmed)).toBe(false);
    expect(dearer({ net: 598, gross: 712 }, confirmed)).toBe(false);
    expect(dearer({ net: 600, gross: 713 }, confirmed)).toBe(true);
    // The tax changed, not the price.
    expect(dearer({ net: 599, gross: 720 }, confirmed)).toBe(true);
  });
});

describe('servers that can run Shipkeep', () => {
  it('needs memory for an application and a disk for the builds', () => {
    expect(runsShipkeep({ memoryGb: 2, diskGb: 20 })).toBe(true);
    expect(runsShipkeep({ memoryGb: 1, diskGb: 40 })).toBe(false);
    expect(runsShipkeep({ memoryGb: 4, diskGb: 10 })).toBe(false);
  });
});

describe('the offer an owner chose', () => {
  const offer: ServerOffer = {
    type: 'cx33',
    place: 'nbg1',
    processors: 4,
    dedicated: false,
    architecture: 'x86',
    memoryGb: 8,
    diskGb: 80,
    monthly: { net: 899, gross: 1070 },
    available: true,
  };
  const catalogue = { currency: 'EUR', places: [], offers: [offer] };

  it('is one of its type in its place', () => {
    expect(offerOf(catalogue, 'cx33', 'nbg1')).toBe(offer);
    expect(offerOf(catalogue, 'cx33', 'hel1')).toBeUndefined();
    expect(offerOf(catalogue, 'cx43', 'nbg1')).toBeUndefined();
  });
});
