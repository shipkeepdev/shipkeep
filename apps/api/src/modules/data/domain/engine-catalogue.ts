import type { ImageRequirements } from './image-requirements';

/**
 * The database engines this release of the control plane runs (ADR 0038, section 2), each major as
 * one Docker official image, pinned by tag and digest. A server pulls it from Docker Hub, unmodified:
 * Shipkeep redistributes none of them, so ADR 0014 does not apply to their licenses.
 *
 * Renovate updates the images (the regex manager of renovate.json reads this file), never to another
 * major; for MySQL, MariaDB, Redis and MongoDB, whose majors have two numbers, only the third one moves. `tools/ci/check-database-images.mjs` checks that each digest exists for amd64 and arm64. An
 * engine is added with its own pull request, once its logins, dumps and restores are.
 */
export type EngineId = 'postgresql' | 'mysql' | 'mariadb' | 'redis' | 'mongodb';

export interface DatabaseEngine {
  readonly id: EngineId;
  readonly name: string;
  /** Shown where the engine is chosen. */
  readonly license: string;
  /** The least memory it runs with, where the form, the API and the CLI read it. */
  readonly minMemoryBytes: number;
  /** The least disk, where it needs more than any database. */
  readonly minDiskBytes?: number;
  /**
   * The part of its memory that its data may fill, in percent, for an engine that keeps all of it
   * there. Null for one whose disk is the limit.
   */
  readonly dataMemoryPercent: number | null;
  /** Newest first. */
  readonly versions: readonly {
    readonly major: string;
    /**
     * The release of the base stays in the tag: a newer one brings another C library, which may sort
     * text another way, and the indexes of a PostgreSQL volume built under the previous one would
     * then be wrong.
     */
    readonly image: string;
    /** What that very image needs of its server, beside room: read again with each new digest. */
    readonly requires?: ImageRequirements;
  }[];
}

const MiB = 2 ** 20;

/**
 * What both images of MongoDB need: the processors that its production notes name, and the kernels on
 * which `mongod` ends as it starts. It names them itself then (message 12257600), as its source does
 * (`src/mongo/db/startup_check_rseq.cpp`). Read both again before `readIn` follows a new digest.
 */
const MONGODB_REQUIRES: Omit<ImageRequirements, 'readIn'> = {
  processor: { amd64: 'avx', arm64: 'armv8.2-a' },
  refusedKernels: { first: '6.19.0', last: '7.0.13' },
};

export const ENGINES: readonly DatabaseEngine[] = [
  {
    id: 'postgresql',
    name: 'PostgreSQL',
    license: 'PostgreSQL License',
    minMemoryBytes: 256 * MiB,
    dataMemoryPercent: null,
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
  {
    id: 'mysql',
    name: 'MySQL',
    license: 'GPL-2.0',
    minMemoryBytes: 512 * MiB,
    dataMemoryPercent: null,
    // The long-term releases, each supported for eight years.
    versions: [
      {
        major: '9.7',
        image:
          'mysql:9.7.4-oraclelinux9@sha256:2649e23cc0ddb47550b1d4159662390e43a2326a190ae40365479ef94bded9c0',
      },
      {
        major: '8.4',
        image:
          'mysql:8.4.13-oraclelinux9@sha256:2eefa37102820b382a2655dd5f0d3c237dc9e7101881cf8606f0552b134676ac',
      },
    ],
  },
  {
    id: 'mariadb',
    name: 'MariaDB',
    license: 'GPL-2.0',
    minMemoryBytes: 256 * MiB,
    dataMemoryPercent: null,
    // The long-term releases.
    versions: [
      {
        major: '12.3',
        image:
          'mariadb:12.3.4-noble@sha256:b34e1f2b9d369e43e98f3345357ad009bbbe05ccba97c83f1ee616b6f614d021',
      },
      {
        major: '11.8',
        image:
          'mariadb:11.8.10-noble@sha256:2b25eed044d8a905fc485627cd479a424b44561ae5f5a39b63cc3e89edbb20d8',
      },
    ],
  },
  {
    id: 'redis',
    name: 'Redis',
    // At the user's choice with RSALv2 and SSPLv1: the one that is open source (ADR 0038, section 2).
    license: 'AGPL-3.0',
    minMemoryBytes: 512 * MiB,
    // Measured (SPEC 5.4): a dump and the rewrite of its append-only file copy what is written
    // meanwhile, up to everything. With a third, Redis came through both every time from 512 MiB on.
    dataMemoryPercent: 33,
    versions: [
      {
        major: '8.2',
        image:
          'redis:8.2.13-bookworm@sha256:af882a19a8c1a631440473ac3442aa399d0c3440a8f2634e74f3e8926d8038a8',
      },
    ],
  },
  {
    id: 'mongodb',
    name: 'MongoDB',
    // Not an open source license: it is said where the engine is chosen (ADR 0038, section 2).
    license: 'SSPL-1.0',
    // Measured (SPEC 5.4): a script of the agent takes 165 MiB of it, and at 512 MiB one had a database
    // under load killed.
    minMemoryBytes: 1024 * MiB,
    // Its oplog and its journal take 1.2 GiB before any data does.
    minDiskBytes: 5 * 1024 * MiB,
    dataMemoryPercent: null,
    versions: [
      {
        major: '9.0',
        image:
          'mongo:9.0.9-resolute@sha256:7b9242c378cf0c09f74b7c99bc42bf516ed129fdb6837fe83650bd21c8596539',
        requires: {
          ...MONGODB_REQUIRES,
          readIn: 'sha256:7b9242c378cf0c09f74b7c99bc42bf516ed129fdb6837fe83650bd21c8596539',
        },
      },
      {
        major: '8.0',
        image:
          'mongo:8.0.40-noble@sha256:6fe1fa3359df93c70add59458a3b799dfb9bed3354909ce77d8026227986248e',
        requires: {
          ...MONGODB_REQUIRES,
          readIn: 'sha256:6fe1fa3359df93c70add59458a3b799dfb9bed3354909ce77d8026227986248e',
        },
      },
    ],
  },
];
