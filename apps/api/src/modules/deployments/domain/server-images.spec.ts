import { ENGINES } from '../../data/domain/engine-catalogue';

import {
  DEFAULT_KEEP_IMAGES,
  type ImageDatabase,
  type ImageNeeds,
  type ImageRelease,
  unneededImages,
} from './server-images';

const NODE = 'node-1';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 12, minute));
const digest = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
/** The image of build `n` as the server was asked to pull it. */
const image = (n: number, repository = 'cp.example.com/org/billing') =>
  `${repository}@${digest(n)}`;
/** Release `n` runs build `n`, and ended its deployment at minute `n`. */
const release = (n: number, over: Partial<ImageRelease> = {}): ImageRelease => ({
  applicationId: 'billing',
  number: n,
  image: `cp.example.com/org/billing:${String(n)}`,
  digest: digest(n),
  keepImages: null,
  ranAt: at(n),
  needed: false,
  ...over,
});
const upTo = (count: number, over: (n: number) => Partial<ImageRelease> = () => ({})) =>
  Array.from({ length: count }, (_, index) => release(index + 1, over(index + 1)));
const images = (count: number) => Array.from({ length: count }, (_, index) => image(index + 1));
const needs = (releases: ImageRelease[], databases: ImageDatabase[] = []): ImageNeeds => ({
  releases,
  databases,
});
/** The builds that go, of those numbered up to `count`. */
const goes = (count: number, of: ImageNeeds, node = NODE) =>
  unneededImages(images(count), of, node).map((reference) => parseInt(reference.slice(-8), 16));

describe('the images a server keeps (#217)', () => {
  it('are the five newest an application ran, unless it says otherwise', () => {
    expect(DEFAULT_KEEP_IMAGES).toBe(5);
    expect(goes(8, needs(upTo(8)))).toEqual([1, 2, 3]);
    expect(goes(8, needs(upTo(8, () => ({ keepImages: 3 }))))).toEqual([1, 2, 3, 4, 5]);
    expect(goes(8, needs(upTo(8, () => ({ keepImages: 50 }))))).toEqual([]);
  });

  it('follow the configuration of the release that runs, not of an older one', () => {
    expect(goes(6, needs(upTo(6, (n) => ({ keepImages: n === 6 ? 2 : 50 }))))).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it('always have the one that runs and the one a rollback takes', () => {
    expect(goes(4, needs(upTo(4, () => ({ keepImages: 1 }))))).toEqual([1, 2]);
  });

  it('take a stored number that the schema would refuse for none', () => {
    for (const keepImages of [0, -1, 51, 2.5, '1', [], {}, Number.NaN])
      expect(goes(7, needs(upTo(7, () => ({ keepImages })))), JSON.stringify(keepImages)).toEqual([
        1, 2,
      ]);
  });

  it('count images, not releases: a rollback and a change of configuration run one again', () => {
    // Releases 4 and 5 changed the configuration alone; release 6 is a rollback to build 1.
    const releases = [
      ...upTo(3),
      release(4, { digest: digest(3) }),
      release(5, { digest: digest(3) }),
      release(6, { digest: digest(1), image: release(1).image }),
    ].map((one) => ({ ...one, keepImages: 2 }));
    expect(goes(3, needs(releases))).toEqual([2]);
  });

  it('are the newest by when they last ran, and one that was rolled back is what comes next', () => {
    // Build 1 ran again, last.
    const again = upTo(4, (n) => ({ keepImages: 2, ...(n === 1 ? { ranAt: at(30) } : {}) }));
    expect(goes(4, needs(again))).toEqual([2, 3]);
  });

  it('have what a deployment under way or a placed replica needs, however old', () => {
    const releases = upTo(6, (n) => ({
      keepImages: 2,
      ...(n === 1 ? { needed: true } : {}),
      // Never ran: its first deployment is under way.
      ...(n === 3 ? { needed: true, ranAt: null } : {}),
    }));
    expect(goes(6, needs(releases))).toEqual([2, 4]);
  });

  it('do not have the image of deployments that all failed', () => {
    expect(goes(3, needs(upTo(3, (n) => (n === 2 ? { ranAt: null } : {}))))).toEqual([2]);
  });

  it('stay while any application keeps them', () => {
    const releases = upTo(4, () => ({ keepImages: 2 }));
    const other = release(1, { applicationId: 'ledger', ranAt: at(1) });
    expect(goes(4, needs([...releases, other]))).toEqual([2]);
    // The same digest under another name is another image to a server.
    const elsewhere = { ...other, image: 'ghcr.io/acme/billing:1' };
    expect(goes(4, needs([...releases, elsewhere]))).toEqual([1, 2]);
  });

  it('are none of an application that was deleted', () => {
    expect(goes(2, needs([]))).toEqual([1, 2]);
  });

  it('are compared by the name the server pulled, which is short for Docker Hub', () => {
    const hub = (written: string) =>
      unneededImages([`nginx@${digest(1)}`], needs([release(1, { image: written })]), NODE);
    for (const written of ['nginx', 'nginx:1.27', 'library/nginx', 'docker.io/library/nginx:1'])
      expect(hub(written), written).toEqual([]);
    expect(hub('ghcr.io/library/nginx')).toHaveLength(1);
    expect(hub('not a reference')).toHaveLength(1);
  });

  describe('for a managed database', () => {
    const postgres = ENGINES.find(({ id }) => id === 'postgresql')?.versions[0];
    if (!postgres) throw new Error('the catalogue has no PostgreSQL');
    const pinned = (reference: string) => reference.replace(/:[^:@]+@/, '@');
    const [offered, old, older] = [
      pinned(postgres.image),
      `postgres@${digest(7)}`,
      `postgres@${digest(6)}`,
    ];
    const database = (over: Partial<ImageDatabase> = {}): ImageDatabase => ({
      nodeId: NODE,
      engine: 'postgresql',
      major: postgres.major,
      images: [postgres.image],
      ...over,
    });
    const left = (databases: ImageDatabase[], node = NODE) =>
      unneededImages([older, old, offered], needs([], databases), node);

    it('are the one it runs: the one before an update goes once the update has ended', () => {
      expect(left([database()])).toEqual([older, old]);
      // Under way, what it goes back to stays.
      expect(left([database({ images: [postgres.image, `postgres:18.0@${digest(7)}`] })])).toEqual([
        older,
      ]);
    });

    it('have the one its next update and its restore tests run', () => {
      expect(left([database({ images: [`postgres:18.0@${digest(7)}`] })])).toEqual([older]);
    });

    it('have the one of a restore test, whose database may be gone', () => {
      expect(left([database({ images: [] })])).toEqual([older, old]);
    });

    it('are kept on its own server alone, and by each database there', () => {
      expect(left([database({ nodeId: 'node-2' })])).toEqual([older, old, offered]);
      const second = database({ images: [`postgres:18.0@${digest(6)}`] });
      expect(left([database(), second])).toEqual([old]);
    });

    it('do not depend on an engine or a major this release does not offer', () => {
      const unknown = database({
        engine: 'dbase',
        major: '3',
        images: [`postgres:18.0@${digest(6)}`],
      });
      expect(left([unknown])).toEqual([old, offered]);
      expect(left([database({ engine: null, major: null, images: [] })])).toHaveLength(3);
    });
  });
});
