/**
 * The database engines this release of the control plane runs (ADR 0038, section 2), each major as
 * one Docker official image, pinned by tag and digest. A server pulls it from Docker Hub, unmodified:
 * Shipkeep redistributes none of them, so ADR 0014 does not apply to their licenses.
 *
 * Renovate updates the images (the regex manager of renovate.json reads this file), never to another
 * major. `tools/ci/check-database-images.mjs` checks that each digest exists for amd64 and arm64. An
 * engine is added with its own pull request, once its logins, dumps and restores are.
 */
export interface DatabaseEngine {
  readonly id: 'postgresql';
  readonly name: string;
  /** Shown where the engine is chosen. */
  readonly license: string;
  /** The least memory it runs with. */
  readonly minMemoryBytes: number;
  /** Newest first. */
  readonly versions: readonly {
    readonly major: string;
    /**
     * The Debian release stays in the tag: a newer one brings another C library, which may sort text
     * another way, and the indexes of a volume built under the previous one would then be wrong.
     */
    readonly image: string;
  }[];
}

export const ENGINES: readonly DatabaseEngine[] = [
  {
    id: 'postgresql',
    name: 'PostgreSQL',
    license: 'PostgreSQL License',
    minMemoryBytes: 256 * 2 ** 20,
    versions: [
      {
        major: '18',
        image:
          'postgres:18.7-trixie@sha256:d1c808ec33bc29f4c3cc461e6fb551b6c3573efa740e807b65834d349df1959d',
      },
      {
        major: '17',
        image:
          'postgres:17.12-trixie@sha256:aeac2e34763ea1a47606d94ebee87f87da534d7d0620b29590d63b1754877101',
      },
      {
        major: '16',
        image:
          'postgres:16.16-trixie@sha256:46c592b0bb6e4fe0b4278f2263ce1fe1e82354d143ffb55469e17a07a0fe0a2f',
      },
    ],
  },
];
