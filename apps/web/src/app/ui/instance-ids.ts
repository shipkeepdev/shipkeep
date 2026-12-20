let made = 0;

/**
 * What the ids of one component instance start with: two of them on a page then share none, and a
 * label never names the other's field.
 */
export function instanceIds(name: string): string {
  return `${name}-${String(++made)}`;
}
