import { Decrypter } from 'age-encryption';

import { type BackedUpServer, backedUpServer } from '../../testing/backed-up-server';
import { DeploymentWorker } from '../deployments/infrastructure/deployment-worker';

import { BACKUP_TARGET_STORE, type BackupTargetStore } from './application/ports';

const HOST = 'ledger.localhost';

interface Backup {
  readonly id: string;
  readonly state: string;
  readonly failure: object | null;
  readonly sizeBytes: number | null;
  readonly destination: { readonly objectKey: string };
}

/**
 * Backups of a volume for real (ADR 0038, section 6, M5.3d): the control plane and its workers, the
 * agent built from this repository, Docker, and an S3 storage over HTTPS. The application writes two
 * files in turn, without end: only one that is paused leaves both at the same step.
 */
describe('the backup of a volume on a real server', () => {
  let real: BackedUpServer;
  let application: string;
  let applicationId: string;
  let volume: string;

  beforeAll(async () => {
    real = await backedUpServer();
    await real.fixture.app.get(DeploymentWorker).start();
    const created = await real.fixture
      .post(`${real.fixture.environment}/applications`, 'owner', { config: config() })
      .expect(201);
    applicationId = (created.body as { id: string }).id;
    real.server.adopt(applicationId);
    application = `${real.fixture.environment}/applications/${applicationId}`;
    await deploy();
    const { items } = (
      await real.fixture.get(`${real.fixture.environment}/volumes`, 'owner').expect(200)
    ).body as { items: { id: string }[] };
    volume = `${real.fixture.environment}/volumes/${items[0].id}`;
  }, 300_000);
  afterAll(async () => {
    await (real as BackedUpServer | undefined)?.close();
  }, 120_000);

  const config = () => ({
    version: 1,
    name: 'ledger',
    build: {
      type: 'image',
      image: 'busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
    },
    run: {
      port: 3000,
      command: [
        'sh',
        '-c',
        'cd /data; ln -sf /etc/passwd link; [ -f large ] || head -c 20000000 /dev/urandom > large; httpd -p 3000 -h /data; i=0; while :; do i=$((i+1)); echo $i > a; echo $i > b; done',
      ],
      healthcheck: { path: '/large', interval: '2s', timeout: '2s' },
    },
    domains: [HOST],
    resources: { cpu: '500m', memory: '64Mi', disk: '64Mi' },
    volumes: [
      { name: 'data', path: '/data', size: '1Gi', backup: { schedule: '0 3 * * *', pause: true } },
    ],
    deploy: { drain_timeout: '1s' },
  });
  async function deploy(): Promise<void> {
    const { body } = await real.fixture.post(`${application}/deployments`, 'owner', {}).expect(201);
    const { id } = (body as { deployment: { id: string } }).deployment;
    let state = '';
    await real.until('the application is deployed', async () => {
      const answer = await real.fixture.get(`${application}/deployments/${id}`, 'owner');
      const deployment = answer.body as { state: string; error: string | null };
      expect(deployment.error).toBeNull();
      state = deployment.state;
      return state === 'succeeded';
    });
  }
  async function becomes(id: string, wanted: string): Promise<Backup> {
    let backup: Backup | undefined;
    await real.until(`the backup is ${wanted}`, async () => {
      backup = (await real.fixture.get(`${volume}/backups/${id}`, 'owner').expect(200))
        .body as Backup;
      if (['failed', 'waiting'].includes(backup.state) && backup.state !== wanted)
        throw new Error(`${JSON.stringify(backup)}\n${real.server.log()}`);
      return backup.state === wanted;
    });
    return backup as Backup;
  }
  const states = async () =>
    (await real.server.containers(applicationId)).map(({ state }) => state);

  it('is an archive of files that stood still, and the application runs again', async () => {
    const asked = await real.fixture.post(`${volume}/backups`, 'owner', {}).expect(201);
    const { id } = asked.body as Backup;
    const seen = new Set<string>();
    const watching = real.until('the application is paused', async () => {
      for (const state of await states()) seen.add(state);
      return seen.has('paused');
    });
    const backup = await becomes(id, 'succeeded');
    await watching.catch(() => undefined);
    // It may be too short to be seen here: the agent's own tests hold the copy in its middle.
    expect([...seen].every((state) => state === 'running' || state === 'paused')).toBe(true);
    expect(await states()).toEqual(['running']);
    await real.until('it answers', async () => {
      return (await real.server.get(HOST, '/large')).status === 200;
    });

    const { fixture } = real;
    const [target] = await fixture.database.runTenant(fixture.organizationId, () =>
      fixture.app.get<BackupTargetStore>(BACKUP_TARGET_STORE).list(fixture.organizationId),
    );
    const identity = await fixture.database.runTenant(fixture.organizationId, () =>
      fixture.app
        .get<BackupTargetStore>(BACKUP_TARGET_STORE)
        .identity(fixture.organizationId, target.id),
    );
    const archive = await real.archive(backup.destination.objectKey);
    expect(archive.length).toBe(backup.sizeBytes);
    expect(archive.includes('ustar')).toBe(false);
    const decrypter = new Decrypter();
    decrypter.addIdentity(identity?.expose() ?? '');
    const opened = Buffer.from(await decrypter.decrypt(archive));
    const end = opened.indexOf('\n');
    expect(opened.subarray(0, end).toString()).toMatch(
      new RegExp(`^shipkeep-backup 1 ${id} volume [0-9a-f]{64}$`),
    );
    const files = tarFiles(opened.subarray(end + 1));
    expect([...files.keys()]).toEqual(['./', './a', './b', './large', './link']);
    const [a, b] = ['./a', './b'].map((name) => Number(files.get(name)?.toString()));
    // Either may be caught empty, between its truncation and its write.
    if (a && b) expect([0, 1]).toContain(a - b);
    expect(a + b).toBeGreaterThan(0);
    expect(files.get('./large')).toHaveLength(20_000_000);
  }, 240_000);

  it('leaves no container behind, and no secret in the log of the agent', async () => {
    const all = await real.server.docker.listContainers({ all: true });
    expect(all.flatMap(({ Names }) => Names)).not.toContain('/shipkeep-volume-copy');
    expect(real.server.log()).not.toMatch(/AGE-SECRET|X-Amz-Signature|shipkeep-backup 1/);
  });
});

/** The files of a tar with short names, as the agent writes them. */
function tarFiles(tar: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const text = (at: number, length: number) =>
    tar
      .subarray(at, at + length)
      .toString('latin1')
      .replace(/\0.*$/s, '');
  for (let at = 0; tar[at];) {
    const size = parseInt(text(at + 124, 12), 8) || 0;
    // Extended headers give times alone here.
    if (text(at + 156, 1) !== 'x')
      files.set(text(at, 100), tar.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
