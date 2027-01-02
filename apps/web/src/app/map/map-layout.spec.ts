import {
  addressId,
  arrange,
  type Box,
  CARD,
  columns,
  curve,
  curves,
  LANES,
  nudge,
  ordered,
  type Placed,
  ports,
  rails,
  settle,
  WIDTH,
} from './map-layout';
import { services } from './map-model';
import { NOW, REF, shop } from './map.spec-helpers';

const all = services(shop(), REF, NOW);
const names = (groups: readonly (readonly Placed[])[]) =>
  groups.map((group) => group.map(({ name }) => name));
const overlap = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const anyOverlap = (boxes: Iterable<Box>) => {
  const list = [...boxes];
  return list.some((a, i) => list.some((b, j) => i < j && overlap(a, b)));
};
const placed = (name: string, kind: Placed['kind'], over: Partial<Placed> = {}): Placed => ({
  id: name,
  kind,
  name,
  addresses: [],
  uses: [],
  usedBy: [],
  ...over,
});
const at = (boxes: ReadonlyMap<string, Box>, id: string) => boxes.get(id) as Box;

describe('the order of the services', () => {
  it('keeps what is linked together, each application before those it calls', () => {
    expect(names(ordered(all))).toEqual([
      ['web', 'api', 'worker', 'cache', 'orders'],
      ['admin', 'search', 'catalog'],
    ]);
  });

  it('is the same whatever the order of the answer', () => {
    expect(names(ordered([...all].reverse()))).toEqual(names(ordered(all)));
  });

  it('puts what nothing links last, and ends on applications that call each other in a circle', () => {
    const a = placed('a', 'application');
    const x = placed('x', 'application', { uses: [{ id: 'y' }], usedBy: [{ id: 'y' }] });
    const y = placed('y', 'application', { uses: [{ id: 'x' }], usedBy: [{ id: 'x' }] });
    expect(names(ordered([a, x, y]))).toEqual([['x', 'y'], ['a']]);
  });
});

describe('the automatic places', () => {
  it.each([WIDTH.full, 950, WIDTH.least])('covers nothing and stays inside at %i px', (width) => {
    const boxes = columns(all, width);
    expect(boxes.size).toBe(all.length + 3);
    expect(anyOverlap(boxes.values())).toBe(false);
    for (const { x, w, y } of boxes.values()) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x + w).toBeLessThanOrEqual(width);
      expect(y).toBeGreaterThan(40);
    }
  });

  it('puts addresses beside their application and a database beside those that use it', () => {
    const boxes = columns(all, WIDTH.full);
    const web = at(boxes, 'a-web');
    const address = at(boxes, addressId('a-web'));
    expect(web.x).toBe(400);
    expect(address.y + address.h / 2).toBe(web.y + web.h / 2);
    const middle = (id: string) => at(boxes, id).y + at(boxes, id).h / 2;
    expect(middle('b-catalog')).toBe((middle('a-admin') + middle('a-search')) / 2);
    // Two databases of the same applications share the place, one on each side of it.
    expect((middle('b-cache') + middle('b-orders')) / 2).toBe(
      (middle('a-api') + middle('a-worker')) / 2,
    );
  });

  it('never makes an address card higher than its application', () => {
    const many = placed('a', 'application', { addresses: Array.from({ length: 50 }) });
    const boxes = columns([many], WIDTH.full);
    expect(at(boxes, addressId('a')).h).toBeLessThanOrEqual(CARD.application.h);
  });

  it('fills rows when nothing leads to anything', () => {
    const databases = ['a', 'b', 'c', 'd', 'e'].map((id) => placed(id, 'database'));
    const wide = columns(databases, WIDTH.full);
    expect(new Set([...wide.values()].slice(0, 4).map(({ y }) => y)).size).toBe(1);
    expect(at(wide, 'e')).toMatchObject({ x: 0, y: at(wide, 'a').y + CARD.database.h + 20 });
    const narrow = columns(databases, WIDTH.least);
    expect(anyOverlap(narrow.values())).toBe(false);
    expect(Math.max(...[...narrow.values()].map(({ x, w }) => x + w))).toBeLessThanOrEqual(
      WIDTH.least,
    );
    expect(columns([], WIDTH.full).size).toBe(0);
  });
});

describe('moving a card', () => {
  const home = columns(all, WIDTH.full);

  it('leaves everything where it goes by itself when nothing was moved', () => {
    expect(arrange(home, new Map(), WIDTH.full)).toBe(home);
  });

  it('keeps a card where it was dropped when the place is free', () => {
    const to = { x: 0, y: 900 };
    expect(at(arrange(home, new Map([['b-cache', to]]), WIDTH.full), 'b-cache')).toMatchObject(to);
  });

  it('never lets a card cover another, wherever it is dropped', () => {
    for (let x = -100; x < 1200; x += 170)
      for (let y = -100; y < 1000; y += 130) {
        const boxes = arrange(home, new Map([['b-cache', { x, y }]]), WIDTH.full);
        expect(anyOverlap(boxes.values())).toBe(false);
        const { x: left, w } = at(boxes, 'b-cache');
        expect(left >= 0 && left + w <= WIDTH.full).toBe(true);
      }
  });

  it('makes room for a card that was moved before another service came', () => {
    const taken = at(home, 'a-web');
    const boxes = arrange(home, new Map([['b-cache', { x: taken.x, y: taken.y }]]), WIDTH.full);
    expect(at(boxes, 'b-cache')).toMatchObject({ x: taken.x, y: taken.y });
    expect(anyOverlap(boxes.values())).toBe(false);
  });

  it('forgets the place of what is no longer there, and bears a narrower map', () => {
    const moved = new Map([
      ['gone', { x: 1, y: 1 }],
      ['a-web', { x: 800, y: 700 }],
    ]);
    const boxes = arrange(columns(all, WIDTH.least), moved, WIDTH.least);
    expect(boxes.has('gone')).toBe(false);
    expect(at(boxes, 'a-web').x).toBe(WIDTH.least - CARD.application.w);
  });

  it('takes the nearest free place', () => {
    const wall = { x: 300, y: 100, w: 100, h: 100 };
    expect(settle({ x: 290, y: 110, w: 50, h: 50 }, [wall], 1000)).toMatchObject({
      x: 234,
      y: 110,
    });
  });
});

describe('moving a card without dragging it', () => {
  const home = columns(all, WIDTH.full);
  const others = (id: string) => [...home].filter(([one]) => one !== id).map(([, box]) => box);

  it('goes past the cards in the way, and covers none', () => {
    const cache = at(home, 'b-cache');
    const below = nudge(cache, [0, 1], others('b-cache'), WIDTH.full);
    expect(below.x).toBe(cache.x);
    expect(below.y).toBeGreaterThan(at(home, 'b-orders').y);
    expect(others('b-cache').some((other) => overlap(other, below))).toBe(false);
  });

  it('stays where it is at the border', () => {
    const cache = at(home, 'b-cache');
    expect(nudge(cache, [1, 0], others('b-cache'), WIDTH.full)).toBe(cache);
    const first = { x: 0, y: 56, w: 100, h: 100 };
    expect(nudge(first, [0, -1], [], WIDTH.full)).toBe(first);
  });
});

describe('the links', () => {
  const from = { x: 0, y: 0, w: 100, h: 100 };

  it('leave by the sides that face each other, and go around cards above each other', () => {
    expect(curve(from, { x: 300, y: 50, w: 100, h: 100 })).toMatchObject({
      ends: [
        { x: 100, y: 50 },
        { x: 300, y: 100 },
      ],
      room: 200,
      loop: false,
    });
    expect(curve({ x: 300, y: 0, w: 100, h: 100 }, from).ends).toMatchObject([
      { x: 300 },
      { x: 100 },
    ]);
    expect(curve(from, { x: 0, y: 200, w: 100, h: 100 })).toMatchObject({
      ends: [{ x: 100 }, { x: 100 }],
      loop: true,
    });
  });

  it('spread over the side of a card, in the order of what they lead to', () => {
    const boxes = columns(all, WIDTH.full);
    const [cache, orders] = curves(
      [
        { from: 'a-api', to: 'b-cache' },
        { from: 'a-api', to: 'b-orders' },
      ],
      boxes,
    );
    const above = at(boxes, 'b-cache').y < at(boxes, 'b-orders').y;
    const gap = (orders?.ends[0].y ?? 0) - (cache?.ends[0].y ?? 0);
    expect(Math.sign(gap)).toBe(above ? 1 : -1);
  });

  it('keeps every end on its card, however many there are', () => {
    const spread = ports(40, CARD.application.h);
    expect(Math.max(...spread)).toBeLessThan(CARD.application.h / 2);
    expect(ports(1, 100)).toEqual([0]);
  });

  it('draws nothing to what is not there', () => {
    expect(curves([{ from: 'a-api', to: 'gone' }], columns(all, WIDTH.full))).toEqual([null]);
  });
});

describe('the lines of a phone', () => {
  const order = ordered(all).flat();

  it('joins each service to all those that use it, the shortest next to the cards', () => {
    const drawn = rails(order);
    expect(drawn.map(({ id }) => id).sort()).toEqual(['a-api', 'b-cache', 'b-catalog', 'b-orders']);
    expect(drawn.find(({ id }) => id === 'b-orders')?.ends.map(({ id }) => id)).toEqual([
      'b-orders',
      'a-api',
      'a-worker',
    ]);
    expect(drawn.find(({ id }) => id === 'a-api')?.lane).toBe(0);
  });

  it('never has two lines one over the other in a lane, ever', () => {
    const drawn = rails(order);
    const row = (id: string) => order.findIndex((one) => one.id === id);
    for (const a of drawn)
      for (const b of drawn) {
        if (a === b || a.lane !== b.lane) continue;
        const [x, y] = [a, b].map(({ ends }) => ends.map(({ id }) => row(id)));
        expect(Math.max(...x) < Math.min(...y) || Math.max(...y) < Math.min(...x)).toBe(true);
      }
    expect(Math.max(...drawn.map(({ lane }) => lane))).toBeLessThan(LANES);
  });

  it('gives each line its own lane and its own ends, however many there are', () => {
    // Seven databases that the same two applications use: every line is beside every other.
    const shared = Array.from({ length: 7 }, (_, index) => `db-${String(index)}`);
    const by = ['one', 'two'].map((id) => ({ id, name: id, variables: [] }));
    const drawn = rails([
      ...by.map(({ id }) => placed(id, 'application')),
      ...shared.map((id) => placed(id, 'database', { usedBy: by })),
    ]);
    expect(new Set(drawn.map(({ lane }) => lane)).size).toBe(7);
    const onOne = drawn.flatMap(({ ends }) => ends.filter(({ id }) => id === 'one'));
    const offsets = onOne.map(({ offset }) => offset).sort((a, b) => a - b);
    expect(new Set(offsets).size).toBe(7);
    // They stay on the card, and as far from each other.
    expect(Math.max(...offsets.map(Math.abs))).toBeLessThanOrEqual(30);
    expect(offsets[1] - offsets[0]).toBeGreaterThan(6);
  });
});
