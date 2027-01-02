import { TestBed } from '@angular/core/testing';

import { MapPositions } from './map-positions';

describe('how someone looks at environments', () => {
  const positions = () => TestBed.inject(MapPositions);
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('keeps the view, and where the cards of each environment were moved', () => {
    expect(positions().view()).toBe('map');
    positions().keepView('list');
    expect(positions().view()).toBe('list');
    const moved = new Map([['a', { x: 12, y: 80 }]]);
    positions().keep('e1', moved);
    expect(positions().of('e1')).toEqual(moved);
    // Under the names that the next test writes to.
    expect(localStorage.getItem('shipkeep-map:e1')).toContain('80');
    expect(localStorage.getItem('shipkeep-resources-view')).toContain('list');
    expect(positions().of('e2').size).toBe(0);
    positions().keep('e1', new Map());
    expect(localStorage.getItem('shipkeep-map:e1')).toBeNull();
  });

  it.each([
    'not json',
    'null',
    '[]',
    '"text"',
    '{"a":[1]}',
    '{"a":["1","2"]}',
    '{"a":{"x":1}}',
    '{"a":[1e999,2]}',
  ])('takes %s as never moved', (kept) => {
    localStorage.setItem('shipkeep-map:e1', kept);
    localStorage.setItem('shipkeep-resources-view', kept);
    expect(positions().of('e1').size).toBe(0);
    expect(positions().view()).toBe('map');
  });

  it('bears a browser that refuses to keep anything', () => {
    for (const method of ['getItem', 'setItem', 'removeItem'] as const)
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });
    expect(() => {
      positions().keepView('list');
      positions().keep('e1', new Map([['a', { x: 1, y: 1 }]]));
      positions().keep('e1', new Map());
    }).not.toThrow();
    expect(positions().view()).toBe('map');
    expect(positions().of('e1').size).toBe(0);
  });
});
