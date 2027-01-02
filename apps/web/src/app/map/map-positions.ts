import { Injectable } from '@angular/core';

import { type Point } from './map-layout';

const KEY = 'shipkeep-map';
const VIEW = 'shipkeep-resources-view';
export const VIEWS = ['map', 'cards', 'list'] as const;
export type View = (typeof VIEWS)[number];

const coordinate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * How this person looks at environments, kept in this browser alone (ADR 0045): the view they
 * chose, and where they moved the cards of each map. What cannot be read counts as never chosen.
 */
@Injectable({ providedIn: 'root' })
export class MapPositions {
  view(): View {
    const value = read(VIEW);
    return VIEWS.find((view) => view === value) ?? 'map';
  }
  keepView(view: View): void {
    write(VIEW, view);
  }

  of(environmentId: string): ReadonlyMap<string, Point> {
    try {
      const kept = JSON.parse(read(`${KEY}:${environmentId}`) ?? '{}') as unknown;
      if (typeof kept !== 'object' || kept === null) return new Map();
      return new Map(
        Object.entries(kept).flatMap(([id, at]) => {
          const [x, y] = Array.isArray(at) ? (at as unknown[]) : [];
          return coordinate(x) && coordinate(y) ? [[id, { x, y }] as const] : [];
        }),
      );
    } catch {
      return new Map();
    }
  }
  keep(environmentId: string, moved: ReadonlyMap<string, Point>): void {
    const key = `${KEY}:${environmentId}`;
    if (moved.size === 0) write(key, null);
    else
      write(
        key,
        JSON.stringify(Object.fromEntries([...moved].map(([id, { x, y }]) => [id, [x, y]]))),
      );
  }
}

function read(key: string): string | null {
  try {
    return globalThis.localStorage.getItem(key);
  } catch {
    return null;
  }
}
/** Private windows may refuse storage: the choice then lasts as long as the page. */
function write(key: string, value: string | null): void {
  try {
    if (value === null) globalThis.localStorage.removeItem(key);
    else globalThis.localStorage.setItem(key, value);
  } catch {
    // Nothing is lost that cannot be done again.
  }
}
