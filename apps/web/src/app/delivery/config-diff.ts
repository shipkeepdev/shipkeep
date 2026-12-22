import { shipkeepSchema } from '@shipkeep/config-schema';
import { type DiffLine, lineDiff } from '@shipkeep/domain';
import { stringify } from 'yaml';

const KEY_ORDER: readonly string[] = Object.keys(shipkeepSchema.properties);

/**
 * YAML in the order `shipkeep.yml` is documented. The database does not keep key order, which
 * would otherwise show `run` before `name` and `version`, and diff unrelated lines.
 */
export function configYaml(config: object): string {
  const entries = Object.entries(config);
  const rank = (key: string): number => {
    const index = KEY_ORDER.indexOf(key);
    return index < 0 ? KEY_ORDER.length : index;
  };
  return stringify(Object.fromEntries(entries.sort(([left], [right]) => rank(left) - rank(right))));
}

/** The YAML lines that differ between two configurations, with three unchanged ones around each. */
export function configDiff(previous: object, next: object): DiffLine[] {
  return lineDiff(configYaml(previous), configYaml(next));
}
