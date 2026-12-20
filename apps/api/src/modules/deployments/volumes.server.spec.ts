import { setTimeout as delay } from 'node:timers/promises';

import { type RealServer, realServer } from '../../testing/real-server';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { IssueJoinToken } from '../fleet/application/issue-join-token';
import { AgentGateway } from '../fleet/interface/agent-gateway';

import { environmentNetwork } from './domain/container-plan';
import { DeploymentWorker } from './infrastructure/deployment-worker';

/**
 * Volumes and `recreate` for real (ADR 0038, #732): the control plane and its workers, the agent
 * built from this repository, Docker and Caddy. The application keeps one file, and every way its
 * container is replaced leaves that file as it was, without two containers ever writing to it.
 */
describe('an application with a volume on a real server', () => {
  const HOST = 'files.localhost';
  const previous: Record<string, string | undefined> = {};
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let server: RealServer;
  let watched: Awaited<ReturnType<RealServer['watch']>>;
  let application: string;
  let applicationId: string;

  beforeAll(async () => {
    for (const [name, value] of Object.entries({
      AGENT_GATEWAY_ADDR: '127.0.0.1:0',
      AGENT_GATEWAY_SERVER_NAME: '127.0.0.1',
    })) {
      previous[name] = process.env[name];
      process.env[name] = value;
    }
    fixture = await tenantHttpFixture();
    const gateway = fixture.app.get(AgentGateway);
    await gateway.start();
    await fixture.app.get(DeploymentWorker).start();
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('missing gateway address');
    const token = await fixture.app.get(IssueJoinToken).execute({
      organizationId: fixture.organizationId,
      actor: { kind: 'user', id: fixture.actors.owner.id },
    });
    server = await realServer({
      name: 'real-server',
      gateway: `127.0.0.1:${String(address.port)}`,
      fingerprint: token.caFingerprint,
      joinToken: token.value.expose(),
      network: environmentNetwork(fixture.environmentId),
    });
    await until('the server is ready', async () => {
      const nodes = await fixture.get(`${fixture.root}/nodes`, 'owner').expect(200);
      return (nodes.body as { items: { status: string }[] }).items[0]?.status === 'ready';
    });
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', { config: config('one') })
      .expect(201);
    applicationId = (created.body as { id: string }).id;
    application = `${fixture.environment}/applications/${applicationId}`;
    watched = await server.watch(applicationId);
  }, 300_000);
  afterAll(async () => {
    (watched as typeof watched | undefined)?.stop();
    await (server as RealServer | undefined)?.close();
    await (fixture as typeof fixture | undefined)?.close();
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
  }, 120_000);

  /**
   * The release command adds a line to the file, and the application serves it: what is served
   * says which releases wrote to the volume. The commands are the test's own, in its containers.
   */
  const config = (version: string, run = 'sleep 3; exec httpd -f -p 3000 -h /data') => ({
    version: 1,
    name: 'files',
    build: {
      type: 'image',
      image: 'busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
    },
    run: {
      port: 3000,
      command: ['sh', '-c', run],
      healthcheck: { path: '/history', interval: '1s', timeout: '500ms' },
    },
    release: { command: ['sh', '-c', `echo ${version} >> /data/history`] },
    domains: [HOST],
    resources: { cpu: '250m', memory: '32Mi', disk: '64Mi' },
    volumes: [{ name: 'data', path: '/data/' }],
    deploy: { drain_timeout: '1s' },
  });

  async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await ready()) return;
      await delay(500);
    }
    throw new Error(`timed out waiting until ${what}; the agent said:\n${server.log()}`);
  }
  /** Asks again while the last deployment puts the previous release back: 409 until it serves. */
  async function ask(path: string): Promise<unknown> {
    let body: unknown;
    await until(`${path} is accepted`, async () => {
      const answer = await fixture.post(`${application}/${path}`, 'owner', {});
      body = answer.body;
      if (answer.status === 409)
        expect(answer.body).toMatchObject({ code: 'previous_release_restoring' });
      else expect(answer.status).toBe(201);
      return answer.status === 201;
    });
    return body;
  }
  /** Waits for a deployment and for what follows it, and answers how it ended. */
  async function ended(id: string): Promise<{ state: string; error: string | null }> {
    let deployment = { state: '', error: null as string | null, finishedAt: null as string | null };
    await until(`deployment ${id} ends`, async () => {
      const answer = await fixture.get(`${application}/deployments/${id}`, 'owner').expect(200);
      deployment = answer.body as typeof deployment;
      const replicas = await server.containers(applicationId);
      // A failed one has put the previous release back once only that one is left.
      return deployment.finishedAt !== null && replicas.length === 1;
    });
    return deployment;
  }
  async function deploy(
    next?: object,
  ): Promise<{ id: string; state: string; error: string | null }> {
    if (next) {
      const { configSha } = (await fixture.get(application, 'owner').expect(200)).body as {
        configSha: string;
      };
      await fixture
        .post(`${application}/config`, 'owner', { expectedConfigSha: configSha, config: next })
        .expect(200);
    }
    const { id } = ((await ask('deployments')) as { deployment: { id: string } }).deployment;
    return { id, ...(await ended(id)) };
  }
  /** What visitors read, once the route serves the application again. */
  async function history(): Promise<string[]> {
    let body = '';
    await until('the application serves its file', async () => {
      const answer = await server.get(HOST, '/history');
      body = answer.body;
      return answer.status === 200;
    });
    return body.trim().split('\n');
  }
  const running = async () =>
    (await server.containers(applicationId)).map(({ name, state }) => [
      name.replace(/^.*-(r\d+-\d+)$/, '$1'),
      state,
    ]);

  /** Stops the application: no container of it is left. */
  async function stop(): Promise<void> {
    const { id } = (await ask('stop')) as { id: string };
    await until('the application is stopped', async () => {
      const answer = await fixture.get(`${application}/deployments/${id}`, 'owner').expect(200);
      return (answer.body as { state: string }).state === 'succeeded';
    });
  }
  const volumes = async () =>
    (
      await server.docker.listVolumes({
        filters: { label: [`shipkeep.application=${applicationId}`] },
      })
    ).Volumes.map(({ Name }) => Name);
  const dockerName = (name: string) => `sk-vol-${applicationId.slice(-12)}-${name}`;

  let first = '';

  it('keeps its file from one deployment to the next', async () => {
    const one = await deploy();
    expect(one).toMatchObject({ state: 'succeeded', error: null });
    first = one.id;
    expect(await history()).toEqual(['one']);
    expect(await deploy(config('two'))).toMatchObject({ state: 'succeeded', error: null });
    expect(await history()).toEqual(['one', 'two']);
    expect(await running()).toEqual([['r2-0', 'running']]);
  }, 180_000);

  it('serves it again after a deployment that fails, with what its release command wrote', async () => {
    // A visitor asks all along: the application or the maintenance page, never an error.
    const seen = new Set<number>();
    const watching = new AbortController();
    const visitor = (async () => {
      while (!watching.signal.aborted) {
        seen.add((await server.get(HOST, '/history')).status);
        await delay(100);
      }
    })();
    try {
      const failed = await deploy(config('three', 'exit 1'));
      expect(failed.state).toBe('failed');
      expect(failed.error).not.toContain('could not be put back');
      // The code came back, the data did not go back (ADR 0038, section 1).
      expect(await history()).toEqual(['one', 'two', 'three']);
      expect(await running()).toEqual([['r2-0', 'running']]);
    } finally {
      watching.abort();
      await visitor;
    }
    expect([...seen].sort()).toEqual([200, 503]);
  }, 240_000);

  it('keeps it through a rollback, whose release command does not run again', async () => {
    const queued = await ask(`deployments/${first}/rollback`);
    const { id } = (queued as { deployment: { id: string } }).deployment;
    expect(await ended(id)).toMatchObject({ state: 'succeeded', error: null });
    expect(await history()).toEqual(['one', 'two', 'three']);
    expect(await running()).toEqual([['r4-0', 'running']]);
  }, 180_000);

  it('keeps it when the container restarts', async () => {
    const [container] = await server.containers(applicationId);
    await server.docker.getContainer(container.id).restart({ t: 1 });
    expect(await history()).toEqual(['one', 'two', 'three']);
  }, 60_000);

  it('never ran two of its containers at once', () => {
    const now = new Set<string>();
    let most = 0;
    for (const { container, running: started } of watched.changes) {
      if (started) now.add(container);
      else now.delete(container);
      most = Math.max(most, now.size);
    }
    // Docker told of each release, of their release tasks and of the restart.
    expect(new Set(watched.changes.map((change) => change.container)).size).toBeGreaterThan(5);
    expect(most).toBe(1);
  });

  it('starts nothing once its volume is gone, says so, and starts empty under another name', async () => {
    await stop();
    // Behind the agent's back, as a disk that is replaced takes it.
    await server.docker.getVolume(dockerName('data')).remove();
    const before = watched.changes.length;
    const { id } = ((await ask('deployments')) as { deployment: { id: string } }).deployment;
    let deployment = { state: '', error: null as string | null, finishedAt: null as string | null };
    await until('the deployment ends', async () => {
      const answer = await fixture.get(`${application}/deployments/${id}`, 'owner').expect(200);
      deployment = answer.body as typeof deployment;
      return deployment.finishedAt !== null;
    });
    expect(deployment).toMatchObject({
      state: 'failed',
      error:
        'The server no longer has a volume of this application that it made before: its disk was replaced, or the volume was removed there. Nothing was stopped and nothing was started, since the application would start without its data. Restore the disk of that server, or give the volume another name in the configuration to start with it empty.',
    });
    // No empty volume stands in for the lost one, and no container ran, the release task included.
    expect(await volumes()).toEqual([]);
    expect(await server.containers(applicationId)).toEqual([]);
    expect(watched.changes.length).toBe(before);

    const renamed = { ...config('four'), volumes: [{ name: 'files', path: '/data/' }] };
    expect(await deploy(renamed)).toMatchObject({ state: 'succeeded', error: null });
    expect(await history()).toEqual(['four']);
    expect(await volumes()).toEqual([dockerName('files')]);
  }, 180_000);

  it('leaves its volume on the server, detached, once the application is deleted', async () => {
    await stop();
    const issued = await fixture
      .post(`${fixture.root}/confirmations`, 'owner', {
        action: 'application.delete',
        target: applicationId,
        name: 'files',
      })
      .expect(201);
    const { token } = issued.body as { token: string };
    await fixture.post(`${application}/delete`, 'owner', { confirmation: token }).expect(204);
    expect(await volumes()).toEqual([dockerName('files')]);
  }, 120_000);

  it('deletes the data once its own confirmation is spent, and never under a container', async () => {
    const name = dockerName('files');
    interface Listed {
      readonly id: string;
      readonly name: string;
      readonly removal: { readonly state: string; readonly reason: string | null } | null;
    }
    const listed = async (wanted: string) =>
      (
        (await fixture.get(`${fixture.environment}/volumes`, 'owner').expect(200)).body as {
          items: Listed[];
        }
      ).items.find((volume) => volume.name === wanted);
    const remove = async (wanted: string) => {
      const target = (await listed(wanted))?.id;
      const confirmed = await fixture
        .post(`${fixture.root}/confirmations`, 'owner', {
          action: 'volume.remove',
          target,
          name: wanted,
        })
        .expect(201);
      await fixture
        .post(`${fixture.environment}/volumes/${String(target)}/remove`, 'owner', {
          confirmation: (confirmed.body as { token: string }).token,
        })
        .expect(202);
    };
    // Something mounts it, a copy for example: Docker keeps it, whatever was confirmed.
    const user = await server.docker.createContainer({
      Image: 'busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
      Cmd: ['true'],
      HostConfig: { Binds: [`${name}:/data`] },
    });
    try {
      await remove('files');
      await until(
        'the server refuses',
        async () => (await listed('files'))?.removal?.state === 'failed',
      );
      expect((await listed('files'))?.removal).toMatchObject({ reason: 'volume_in_use' });
    } finally {
      await user.remove();
    }
    expect(await volumes()).toEqual([name]);

    await remove('files');
    await until('the volume is gone', async () => (await listed('files')) === undefined);
    expect(await volumes()).toEqual([]);
    // The one whose disk was replaced is forgotten the same way: its server has nothing to delete.
    await remove('data');
    await until('the lost volume is gone', async () => (await listed('data')) === undefined);
  }, 120_000);
});
