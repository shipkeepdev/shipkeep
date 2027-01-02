/**
 * Where the cards of the map are, and the links between them (ADR 0045): three columns, always
 * the same for the same environment, without measuring anything in the page. Distances are CSS
 * pixels from the top left corner of the map.
 */
export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Box extends Point {
  readonly w: number;
  readonly h: number;
}

export const CARD = {
  address: { w: 210 },
  application: { w: 268, h: 122 },
  database: { w: 252, h: 134 },
} as const;
/** The width the three columns take when there is room, and the least they fit in. */
export const WIDTH = { full: 1086, least: 862 } as const;
/** Room for the titles of the columns. */
const TOP = 56;
const BOTTOM = 20;
const GAP = 20;
/** The least between two cards, wherever they were moved. */
const APART = 14;
/** The names of an address card that are written, before "and n more". */
export const NAMES = 3;

/** What the layout needs to know of a service. */
export interface Placed {
  readonly id: string;
  readonly kind: 'application' | 'database';
  readonly name: string;
  readonly addresses: readonly unknown[];
  readonly uses: readonly { readonly id: string }[];
  readonly usedBy: readonly { readonly id: string }[];
}

/** The card of the addresses of an application is its own: it moves apart. */
export const addressId = (applicationId: string): string => `@${applicationId}`;

const byName = (a: Placed, b: Placed): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1;

/**
 * Applications in an order that keeps linked ones together: each comes before those it calls, and
 * those that share something follow each other. The largest group comes first, then by name: two
 * services of the same name cannot move it, as their identifiers decide.
 */
export function ordered(all: readonly Placed[]): readonly (readonly Placed[])[] {
  const byId = new Map(all.map((one) => [one.id, one]));
  const sorted = [...all].sort(byName);
  const near = (one: Placed) => [...one.uses, ...one.usedBy];
  const seen = new Set<string>();
  const groups: Placed[][] = [];
  const visit = (one: Placed, group: Placed[]) => {
    if (seen.has(one.id)) return;
    seen.add(one.id);
    group.push(one);
    for (const next of one.uses.flatMap(({ id }) => byId.get(id) ?? []).sort(byName))
      if (next.kind === 'application') visit(next, group);
  };
  const reach = (start: Placed): ReadonlySet<string> => {
    const found = new Set([start.id]);
    for (const id of found) for (const next of near(byId.get(id) ?? start)) found.add(next.id);
    return found;
  };
  for (const start of sorted) {
    if (seen.has(start.id)) continue;
    const together = reach(start);
    const members = sorted.filter(({ id }) => together.has(id));
    const applications = members.filter(({ kind }) => kind === 'application');
    const group: Placed[] = [];
    // Those that nobody calls first; what is left calls itself in a circle.
    const isCalled = ({ usedBy }: Placed) => usedBy.length > 0;
    for (const one of applications.filter((each) => !isCalled(each))) visit(one, group);
    for (const one of applications) visit(one, group);
    for (const one of members) visit(one, group);
    groups.push(group);
  }
  // The largest first: what the environment is about is at the top, and what stands alone last.
  return groups.sort((a, b) => b.length - a.length);
}

const addressHeight = (names: number): number =>
  41 + 17 * (Math.min(names, NAMES) + (names > NAMES ? 1 : 0));

/** Columns show what goes to what: without any of it, one kind of card fills rows instead. */
function rows(all: readonly Placed[], width: number): ReadonlyMap<string, Box> {
  const boxes = new Map<string, Box>();
  all.forEach(({ id, kind }, index) => {
    const { w, h } = CARD[kind];
    const fit = Math.floor((width + GAP) / (w + GAP));
    const [x, y] = [(index % fit) * (w + GAP), TOP + Math.floor(index / fit) * (h + GAP)];
    boxes.set(id, { x, y, w, h });
  });
  return boxes;
}

/** The automatic place of every card, in columns as wide apart as the map allows. */
export function columns(all: readonly Placed[], width: number): ReadonlyMap<string, Box> {
  const boxes = new Map<string, Box>();
  const groups = ordered(all);
  const lone = ({ kind, addresses, uses, usedBy }: Placed) =>
    kind === all[0].kind && !addresses.length && !uses.length && !usedBy.length;
  if (all.every(lone)) return rows(groups.flat(), width);
  const applicationX = Math.round(
    CARD.address.w +
      (width - CARD.address.w - CARD.application.w - CARD.database.w) *
        ((400 - CARD.address.w) /
          (WIDTH.full - CARD.address.w - CARD.application.w - CARD.database.w)),
  );
  const { w, h } = CARD.application;
  let y = TOP;
  for (const one of groups.flat()) {
    if (one.kind !== 'application') continue;
    boxes.set(one.id, { x: applicationX, y, w, h });
    if (one.addresses.length) {
      const height = addressHeight(one.addresses.length);
      boxes.set(addressId(one.id), {
        x: 0,
        y: Math.round(y + (h - height) / 2),
        w: CARD.address.w,
        h: height,
      });
    }
    y += h + GAP;
  }
  // Each database beside the middle of those that use it, those of the same place around it
  // together; the ones that nothing uses come after the others.
  const wanted = groups
    .flat()
    .filter(({ kind }) => kind === 'database')
    .map((one) => {
      const users = one.usedBy.flatMap(({ id }) => boxes.get(id) ?? []);
      const middle = users.reduce((sum, box) => sum + box.y + box.h / 2, 0) / users.length;
      return { one, at: users.length ? middle - CARD.database.h / 2 : Infinity };
    })
    .sort((a, b) => (a.at === b.at ? 0 : a.at - b.at));
  const row = CARD.database.h + GAP;
  const blocks: { at: number; rows: Placed[] }[] = [];
  for (const { one, at } of wanted) {
    const last = blocks.at(-1);
    const below = last ? last.at + last.rows.length * row : TOP;
    blocks.push({ at: Math.max(TOP, at === Infinity ? below : at), rows: [one] });
    // Two blocks that touch become one, where its databases want to be on average.
    for (let b = blocks.at(-1), a = blocks.at(-2); a && b; b = blocks.at(-1), a = blocks.at(-2)) {
      if (a.at + a.rows.length * row <= b.at) break;
      const [m, n] = [a.rows.length, b.rows.length];
      blocks.splice(-2, 2, {
        at: Math.max(TOP, (a.at * m + (b.at - m * row) * n) / (m + n)),
        rows: [...a.rows, ...b.rows],
      });
    }
  }
  for (const { at, rows } of blocks)
    rows.forEach((one, index) => {
      const y = Math.round(at) + index * row;
      boxes.set(one.id, { x: width - CARD.database.w, y, ...CARD.database });
    });
  return boxes;
}

const apart = (a: Box, b: Box): boolean =>
  a.x + a.w + APART <= b.x ||
  b.x + b.w + APART <= a.x ||
  a.y + a.h + APART <= b.y ||
  b.y + b.h + APART <= a.y;

const STEP = 8;
/** The free place nearest to where a card was dropped, so that none ever covers another. */
export function settle(box: Box, others: readonly Box[], width: number): Box {
  const inside = (x: number, y: number): Box => ({
    ...box,
    x: Math.round(Math.max(0, Math.min(width - box.w, x))),
    y: Math.round(Math.max(TOP - 8, y)),
  });
  const wanted = inside(box.x, box.y);
  const free = (at: Box) => others.every((other) => apart(at, other));
  if (free(wanted)) return wanted;
  // Ring by ring around it. Below the lowest card everything is free: the search always ends.
  let best: Box | null = null;
  let distance = Infinity;
  for (let ring = 1; ring * STEP <= distance; ring++)
    for (let i = -ring; i <= ring; i++)
      for (const [dx, dy] of [
        [i, -ring],
        [i, ring],
        [-ring, i],
        [ring, i],
      ]) {
        const at = inside(wanted.x + dx * STEP, wanted.y + dy * STEP);
        const far = Math.hypot(at.x - wanted.x, at.y - wanted.y);
        if (far < distance && free(at)) [best, distance] = [at, far];
      }
  return best ?? wanted;
}

/** How far one press moves a card, when it is not dragged. */
const STRIDE = 40;
/** The next free place in a direction, past the cards in the way; the same one at the border. */
export function nudge(
  box: Box,
  [dx, dy]: readonly [number, number],
  others: readonly Box[],
  width: number,
): Box {
  const end = Math.max(0, ...others.map(({ y, h }) => y + h)) + box.h + 2 * STRIDE;
  for (let n = 1; n * STRIDE <= Math.max(width, end); n++) {
    const at = { ...box, x: box.x + dx * n * STRIDE, y: box.y + dy * n * STRIDE };
    if (at.x < 0 || at.x + at.w > width || at.y < TOP - 8 || at.y > end) return box;
    if (others.every((other) => apart(at, other))) return at;
  }
  return box;
}

/** The cards where someone moved them, and the others where they go by themselves. */
export function arrange(
  home: ReadonlyMap<string, Box>,
  moved: ReadonlyMap<string, Point>,
  width: number,
): ReadonlyMap<string, Box> {
  const placed = new Map<string, Box>();
  const put = (id: string, box: Box) => placed.set(id, settle(box, [...placed.values()], width));
  for (const [id, at] of moved) {
    const box = home.get(id);
    if (box) put(id, { ...box, ...at });
  }
  if (placed.size === 0) return home;
  for (const [id, box] of home) if (!placed.has(id)) put(id, box);
  return placed;
}

export const bottomOf = (boxes: Iterable<Box>): number =>
  Math.max(TOP + CARD.application.h, ...[...boxes].map(({ y, h }) => y + h)) + BOTTOM;

/** A link as it is drawn: its curve, its two ends, and the middle where its label goes. */
export interface Curve {
  readonly path: string;
  readonly ends: readonly [Point, Point];
  readonly middle: Point;
  /** How much room a label has in the middle. */
  readonly room: number;
  /** It goes around the right side of its cards: a label starts at `middle`, beside it. */
  readonly loop: boolean;
}

/** From one card to another, on the sides that face each other, each end moved by its offset. */
export function curve(from: Box, to: Box, offset: readonly [number, number] = [0, 0]): Curve {
  const a = { left: from.x, right: from.x + from.w, y: from.y + from.h / 2 + offset[0] };
  const b = { left: to.x, right: to.x + to.w, y: to.y + to.h / 2 + offset[1] };
  const draw = (x1: number, x2: number, c1: number, c2: number) =>
    `M${String(x1)} ${String(a.y)} C${String(c1)} ${String(a.y)} ${String(c2)} ${String(b.y)} ${String(x2)} ${String(b.y)}`;
  const right = b.left >= a.right + 8;
  if (right || b.right + 8 <= a.left) {
    const [x1, x2] = right ? [a.right, b.left] : [a.left, b.right];
    const middle = (x1 + x2) / 2;
    return {
      path: draw(x1, x2, middle, middle),
      ends: [
        { x: x1, y: a.y },
        { x: x2, y: b.y },
      ],
      middle: { x: middle, y: (a.y + b.y) / 2 },
      room: Math.abs(x2 - x1),
      loop: false,
    };
  }
  // One above the other: around their right side.
  const out = Math.max(a.right, b.right) + 38;
  return {
    path: draw(a.right, b.right, out, out),
    ends: [
      { x: a.right, y: a.y },
      { x: b.right, y: b.y },
    ],
    middle: { x: out - 2, y: (a.y + b.y) / 2 },
    room: Infinity,
    loop: true,
  };
}

const PORT = 20;
/** The offsets of `n` ends on one side of a card, around its middle. */
export const ports = (n: number, height: number): readonly number[] => {
  const step = Math.min(PORT, (height - 36) / Math.max(1, n - 1));
  return Array.from({ length: n }, (_, index) => (index - (n - 1) / 2) * step);
};

/** A link between two cards, by their identifiers. */
export interface Ends {
  readonly from: string;
  readonly to: string;
}

/**
 * The curve of each link, in the order given. The ends on one side of a card are spread, and
 * follow the height of what they lead to, so that two links cross only when their cards do.
 */
export function curves(
  links: readonly Ends[],
  boxes: ReadonlyMap<string, Box>,
): readonly (Curve | null)[] {
  const sides = new Map<string, { link: number; end: 0 | 1; towards: number }[]>();
  const offsets = links.map((): [number, number] => [0, 0]);
  const pairs = links.map(({ from, to }) => [boxes.get(from), boxes.get(to)] as const);
  const center = ({ y, h }: Box) => y + h / 2;
  pairs.forEach(([from, to], link) => {
    if (!from || !to) return;
    const facing = to.x >= from.x + from.w + 8 ? 1 : to.x + to.w + 8 <= from.x ? -1 : 0;
    const sidesOf: readonly [string, Box, Box, 0 | 1][] = [
      [`${links[link].from} ${facing < 0 ? 'left' : 'right'}`, from, to, 0],
      [`${links[link].to} ${facing > 0 ? 'left' : 'right'}`, to, from, 1],
    ];
    for (const [side, own, other, end] of sidesOf) {
      // A loop leaves by the side it goes to, before or after every other link of that side.
      const loops = facing === 0 ? (center(other) < center(own) ? -1e6 : 1e6) : 0;
      const ends = sides.get(side) ?? [];
      ends.push({ link, end, towards: center(other) + loops });
      sides.set(side, ends);
    }
  });
  for (const [side, ends] of sides) {
    const box = boxes.get(side.slice(0, side.lastIndexOf(' ')));
    if (!box) continue;
    const spread = ports(ends.length, box.h);
    ends
      .sort((a, b) => a.towards - b.towards || a.link - b.link)
      .forEach(({ link, end }, index) => {
        offsets[link][end] = spread[index];
      });
  }
  return pairs.map(([from, to], link) => (from && to ? curve(from, to, offsets[link]) : null));
}

/** On a phone: the vertical line that joins a service to all those that use it. */
export interface Rail {
  readonly id: string;
  /** Which of the lines beside the cards, 0 next to them. */
  readonly lane: number;
  readonly ends: readonly { readonly id: string; readonly offset: number }[];
}
/** How many lanes have their full width; with more of them, they come closer to each other. */
export const LANES = 4;

/** The lines beside one column of cards, the shortest next to them; the cards come in `order`. */
export function rails(order: readonly Placed[]): readonly Rail[] {
  const at = new Map(order.map(({ id }, index) => [id, index]));
  const spans = order
    .filter(({ usedBy }) => usedBy.length > 0)
    .map(({ id, usedBy }) => {
      const members = [id, ...usedBy.map((one) => one.id)].filter((one) => at.has(one));
      const rows = members.map((one) => at.get(one) ?? 0);
      return { id, members, top: Math.min(...rows), bottom: Math.max(...rows) };
    })
    .sort((a, b) => a.bottom - a.top - (b.bottom - b.top) || a.top - b.top);
  const lanes: { top: number; bottom: number }[][] = [];
  const drawn = spans.map((span) => {
    const free = lanes.findIndex((lane) =>
      lane.every(({ top, bottom }) => span.top > bottom || span.bottom < top),
    );
    const lane = free === -1 ? lanes.length : free;
    (lanes[lane] ??= []).push(span);
    return { ...span, lane };
  });
  // One height per lane on each card: two lines never share an end.
  const count = Math.max(LANES, lanes.length);
  const offset = (lane: number) => (lane - (count - 1) / 2) * ((14 * LANES) / count);
  return drawn.map(({ id, members, lane }) => ({
    id,
    lane,
    ends: members.map((one) => ({ id: one, offset: offset(lane) })),
  }));
}
