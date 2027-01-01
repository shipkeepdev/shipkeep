import { shipkeepSchema } from '@shipkeep/config-schema';
import { type DiffLine, lineDiff } from '@shipkeep/domain';
import { stringify } from 'yaml';

const KEY_ORDER: readonly string[] = Object.keys(shipkeepSchema.properties);

function normalizeEnv(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  );
}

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
  const normalized = entries
    .map(([key, value]): [string, unknown] => [key, key === 'env' ? normalizeEnv(value) : value])
    .sort(([left], [right]) => rank(left) - rank(right));
  return stringify(Object.fromEntries(normalized));
}

/** The YAML lines that differ between two configurations, with three unchanged ones around each. */
export function configDiff(previous: object, next: object): DiffLine[] {
  return lineDiff(configYaml(previous), configYaml(next));
}
