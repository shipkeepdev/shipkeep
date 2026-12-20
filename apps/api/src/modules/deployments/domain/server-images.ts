/**
 * Which of the images a server was asked to pull it keeps (ADR 0030, #217): for each application the
 * newest ones it ran, and for each managed database the one it runs. Pure: the caller reads who needs
 * what, and asks the server to remove the others.
 */
import { ENGINES } from '../../data/domain/engine-catalogue';

import { parseImageReference, pinnedReference } from './image-reference';

/** `deploy.keep_images` left out (ADR 0012): the image that runs and the four before it. */
export const DEFAULT_KEEP_IMAGES = 5;
/**
 * What is kept whatever the configuration says: the image that runs, and the one a rollback takes.
 * `keep_images: 1` is therefore the same as 2.
 */
const LEAST_KEEP_IMAGES = 2;
/** The schema's bounds; an older release may hold anything. */
const MOST_KEEP_IMAGES = 50;

/** A release whose image was resolved, as the cleanup reads it. */
export interface ImageRelease {
  readonly applicationId: string;
  readonly number: number;
  /** As the release names it, and the digest it was resolved to. */
  readonly image: string;
  readonly digest: string;
  /** `deploy.keep_images` of its configuration, as stored. */
  readonly keepImages: unknown;
  /** When it last ended a deployment that ran it, rolled back since or not; null without any. */
  readonly ranAt: Date | null;
  /** A deployment is under way for it, or a replica of it is placed on a server. */
  readonly needed: boolean;
}

/** A database on a server, or the restore test of one, which names no image of its own. */
export interface ImageDatabase {
  readonly nodeId: string;
  readonly engine: string | null;
  readonly major: string | null;
  /** What it runs and, during an update, what it goes back to: by tag and digest. */
  readonly images: readonly string[];
}

/** Who needs an image in one organization. */
export interface ImageNeeds {
  /** Every release of the applications that ran one of the images asked about. */
  readonly releases: readonly ImageRelease[];
  readonly databases: readonly ImageDatabase[];
}

/** The images of `held` that nothing needs on that server, in their order. */
export function unneededImages(
  held: readonly string[],
  needs: ImageNeeds,
  nodeId: string,
): string[] {
  const kept = new Set<string>();
  const applications = new Map<string, ImageRelease[]>();
  for (const release of needs.releases) {
    const others = applications.get(release.applicationId);
    if (others) others.push(release);
    else applications.set(release.applicationId, [release]);
  }
  for (const releases of applications.values())
    for (const image of applicationImages(releases)) kept.add(image);
  for (const database of needs.databases)
    if (database.nodeId === nodeId) for (const image of databaseImages(database)) kept.add(image);
  return held.filter((image) => !kept.has(image));
}

/**
 * The images one application keeps on every server that has them: the newest `deploy.keep_images` it
 * ran, as the release that ran last says, and whatever a deployment or a replica needs now. Images
 * are counted, not releases: releases that share one, as a rollback's copy or a change of the
 * configuration alone, count once. Newest is by when a release last ran, as in the registry's
 * retention, except that one that was rolled back counts too: it is what a rollback goes back to next.
 */
function applicationImages(releases: readonly ImageRelease[]): Set<string> {
  const ran = releases
    .flatMap((release) => (release.ranAt ? [{ release, at: release.ranAt.getTime() }] : []))
    .sort((a, b) => b.at - a.at || b.release.number - a.release.number)
    .map(({ release }) => release);
  const keep = keptCount(ran[0]?.keepImages);
  const kept = new Set<string>();
  for (const release of ran) {
    if (kept.size >= keep) break;
    add(kept, release.image, release.digest);
  }
  for (const release of releases) if (release.needed) add(kept, release.image, release.digest);
  return kept;
}

function keptCount(configured: unknown): number {
  const valid =
    typeof configured === 'number' &&
    Number.isInteger(configured) &&
    configured >= 1 &&
    configured <= MOST_KEEP_IMAGES;
  return Math.max(LEAST_KEEP_IMAGES, valid ? configured : DEFAULT_KEEP_IMAGES);
}

/**
 * The image a database runs, the one its update goes back to, and the one this release offers for its
 * major: its next update runs it, and so does each restore test of its backups, every week.
 */
function databaseImages({ engine, major, images }: ImageDatabase): Set<string> {
  const offered = ENGINES.find(({ id }) => id === engine)?.versions.find(
    (version) => version.major === major,
  )?.image;
  const kept = new Set<string>();
  for (const image of offered === undefined ? images : [...images, offered]) add(kept, image);
  return kept;
}

/** Adds an image as a server is asked to pull it. One that cannot be read was never pulled. */
function add(kept: Set<string>, image: string, digest?: string): void {
  try {
    const reference = parseImageReference(image);
    kept.add(pinnedReference(reference, digest ?? reference.digest ?? ''));
  } catch {
    // Nothing to keep.
  }
}
