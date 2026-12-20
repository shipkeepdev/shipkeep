import { HIGH_USAGE } from '@shipkeep/domain';

import { AMBER, percent, RED } from '../dashboard/format';

import { type Volume } from './delivery-api';
import { type Text } from './deployment-view';

const MIB = 2 ** 20;
/** A size in a text, 0 included: an empty volume and a full disk are not unknown. */
export const size = (bytes: number): { readonly bytes: number } => ({ bytes });

/** The share from which the interface warns, of a volume's size or of a server's disk, in %. */
export const WARN_PERCENT = HIGH_USAGE * 100;

interface Owned {
  readonly name: string;
  readonly application: { readonly name: string } | null;
  readonly database: { readonly name: string } | null;
}
/** Whose volume it is; undefined once that application or database is deleted. */
export const volumeOwner = (volume: Owned): string | undefined =>
  volume.application?.name ?? volume.database?.name;
/** A volume among others: two applications can each have one named `data`. */
export const volumeTitle = (volume: Owned): string =>
  [volumeOwner(volume), volume.name].filter(Boolean).join(' · ');

/** What a volume holds against its declared size, and the color that warns about it. */
export function volumeUse(
  volume: Pick<Volume, 'sizeBytes' | 'usedBytes' | 'usage'>,
): Text & { readonly color?: string; readonly dim?: boolean } {
  if (volume.usedBytes === null)
    return {
      t: '{size}, not measured yet',
      values: { size: size(volume.sizeBytes) },
      dim: true,
    };
  const color = volume.usage === 'over' ? RED : volume.usage === 'high' ? AMBER : undefined;
  return {
    t: '{used} of {size}',
    values: { used: size(volume.usedBytes), size: size(volume.sizeBytes) },
    ...(color ? { color } : {}),
  };
}

/**
 * What to say about a volume from 80 % of its size (ADR 0038, section 9), null otherwise. Nothing
 * mounts a detached one, so it does not grow and closes no server: there is nothing to do.
 */
export function volumeWarning(volume: Volume): Text | null {
  if (volume.detachedAt || volume.usedBytes === null) return null;
  const { name, nodeName: server, usedBytes, sizeBytes } = volume;
  if (volume.usage === 'over')
    return {
      t: 'The volume {name} has grown {extra} past its {size}. This application keeps running, but {server} takes nothing new until you raise that size in shipkeep.yml and deploy, or remove files.',
      values: {
        name,
        extra: size(Math.max(MIB, usedBytes - sizeBytes)),
        size: size(sizeBytes),
        server,
      },
    };
  if (volume.usage === 'high')
    return {
      t: 'The volume {name} is {percent} % full: {used} of {size}. Raise its size in shipkeep.yml and deploy, or remove files.',
      values: {
        name,
        percent: percent(usedBytes, sizeBytes),
        used: size(usedBytes),
        size: size(sizeBytes),
      },
    };
  return null;
}
