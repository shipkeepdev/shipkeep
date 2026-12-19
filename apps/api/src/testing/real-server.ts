// Test tooling only: never imported by a production module. Fixed argv, no shell.
// nosemgrep: ts-no-child-process -- cross-language integration harness, as go-agent.ts
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import { GenericContainer, getContainerRuntimeClient, Wait } from 'testcontainers';

const ROOT = resolve(__dirname, '../../../..');
/** Containers the agent made for one application carry this label (SPEC 5.1). */
const OWNER = 'shipkeep.application';
/** Those of a managed database carry this one instead (ADR 0038). */
export const DATABASE_OWNER = 'shipkeep.database';

type Docker = Awaited<ReturnType<typeof getContainerRuntimeClient>>['container']['dockerode'];

/** A start or an end of one of the application's containers, as Docker reported it. */
interface Change {
  readonly container: string;
  readonly running: boolean;
}

export interface RealServer {
  readonly docker: Docker;
  /** A page of the application through Caddy, over HTTPS with Caddy's own authority. */
  get(host: string, path: string): Promise<{ status: number; body: string }>;
  /** Every start and end of the application's containers from now on, in Docker's order. */
  watch(applicationId: string): Promise<{ changes: Change[]; stop: () => void }>;
  /** The containers in Docker of an application, or of another `owner`, running or not. */
  containers(id: string, owner?: string): Promise<{ id: string; name: string; state: string }[]>;
  /** Runs a command in the one container of an application that runs, and answers what it printed. */
  execute(id: string, command: string[]): Promise<string>;
  /** Has `close` remove what the agent makes for an application, or for another `owner`. */
  adopt(id: string, owner?: string): void;
  /** Stops the agent and starts it again, on the state it left, as a reboot does. */
  restartAgent(): Promise<void>;
  /** The agent's log, for a failed test. */
  log(): string;
  close(): Promise<void>;
}

/**
 * A server of Shipkeep as it is in production: the agent built from this repository, enrolled over
 * mTLS, with the machine's Docker and the Caddy that compose.yml pins. Linux only, since the agent
 * and the test reach containers at their own addresses, and Caddy's admin API is a Unix socket.
 * `network` is the environment's network, made here so that Caddy is on it from the start.
 */
export async function realServer(input: {
  readonly name: string;
  readonly gateway: string;
  readonly fingerprint: string;
  readonly joinToken: string;
  readonly network: string;
  /** An address of this machine where backups go, and the certificate to trust there. */
  readonly storage?: { readonly address: string; readonly ca: string };
}): Promise<RealServer> {
  const runtime = await getContainerRuntimeClient();
  const docker = runtime.container.dockerode;
  const directory = await mkdtemp(join(tmpdir(), 'shipkeep-real-server-'));
  const cleanups: (() => Promise<unknown>)[] = [
    () => rm(directory, { recursive: true, force: true }),
  ];
  const owners = new Set<string>();
  let output = '';
  const close = async () => {
    const failures: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse())
      await cleanup().catch((error: unknown) => failures.push(error));
    if (failures.length) throw new AggregateError(failures, 'real server cleanup failed');
  };
  try {
    const binary = join(directory, 'shipkeep-agent');
    await promisify(execFile)('go', ['build', '-o', binary, './agent/cmd/shipkeep-agent'], {
      cwd: ROOT,
      maxBuffer: 8 * 1024 * 1024,
    });

    // The managed label makes the agent adopt the network, as it does one it made.
    const network = await docker.createNetwork({
      Name: input.network,
      Labels: { 'sk.managed': 'true' },
    });
    cleanups.push(() => network.remove());
    const run = join(directory, 'caddy');
    await mkdir(run);
    await writeFile(
      join(run, 'config.json'),
      '{"admin":{"listen":"unix//run/caddy/admin.sock"}}\n',
    );
    const compose = await readFile(join(ROOT, 'deploy/control-plane/compose.yml'), 'utf8');
    const image = /^ *image: (caddy:\S+)$/m.exec(compose)?.[1];
    if (!image) throw new Error('compose.yml pins no Caddy');
    const caddy = await new GenericContainer(image)
      .withNetworkMode(input.network)
      // The test's own user, so that the agent it starts reaches the admin socket.
      .withUser(`${String(process.getuid?.() ?? 0)}:${String(process.getgid?.() ?? 0)}`)
      .withEnvironment({ XDG_CONFIG_HOME: '/run/caddy/config', XDG_DATA_HOME: '/run/caddy/data' })
      .withBindMounts([{ source: run, target: '/run/caddy' }])
      .withCommand(['caddy', 'run', '--config', '/run/caddy/config.json'])
      .withWaitStrategy(Wait.forLogMessage(/serving initial configuration/))
      .start();
    cleanups.push(() => caddy.stop());
    const address = caddy.getIpAddress(input.network);

    const token = join(directory, 'join-token');
    await writeFile(token, input.joinToken, { mode: 0o600 });
    const config = join(directory, 'agent.yaml');
    const host = process.env['DOCKER_HOST'] ?? 'unix:///var/run/docker.sock';
    await writeFile(
      config,
      [
        'control_plane:',
        `  address: "${input.gateway}"`,
        `  ca_fingerprint: "${input.fingerprint}"`,
        `  join_token_file: "${token}"`,
        `node: { name: "${input.name}" }`,
        `docker: { host: "${host}" }`,
        `caddy: { admin_socket: "${join(run, 'admin.sock')}" }`,
        ...(input.storage ? [`backup: { private_networks: ["${input.storage.address}/32"] }`] : []),
        '',
      ].join('\n'),
    );
    const authority = join(directory, 'storage-ca.pem');
    if (input.storage) await writeFile(authority, input.storage.ca);
    // --dev: this machine's Docker has no egress proxy (ADR 0023), and the state stays here.
    const start = (): ChildProcess => {
      const started = spawn(binary, ['--dev', '--config', config], {
        cwd: directory,
        stdio: ['ignore', 'ignore', 'pipe'],
        ...(input.storage ? { env: { ...process.env, SSL_CERT_FILE: authority } } : {}),
      });
      started.stderr.on('data', (data: Buffer) => {
        output = (output + data.toString()).slice(-65_536);
      });
      return started;
    };
    let agent = start();
    const stop = async () => {
      if (agent.exitCode !== null) return;
      const exited = once(agent, 'exit');
      agent.kill('SIGTERM');
      await exited;
    };
    cleanups.push(stop);
    // Once the agent stopped, and before the network goes: what the tests left in Docker.
    cleanups.splice(2, 0, () => forget(docker, owners));

    const containers: RealServer['containers'] = async (id, owner = OWNER) =>
      (await docker.listContainers({ all: true, filters: { label: [`${owner}=${id}`] } })).map(
        ({ Id, Names, State }) => ({
          id: Id,
          name: (Names[0] ?? '').replace(/^\//, ''),
          state: State,
        }),
      );
    return {
      docker,
      containers,
      log: () => output,
      close,
      async execute(id, command) {
        const running = (await containers(id)).find(({ state }) => state === 'running');
        if (!running) throw new Error(`no container of ${id} runs`);
        const { container } = runtime;
        const { output, exitCode } = await container.exec(container.getById(running.id), command);
        if (exitCode !== 0) throw new Error(`the command failed: ${output}`);
        return output;
      },
      adopt: (id, owner = OWNER) => owners.add(`${owner}=${id}`),
      restartAgent: async () => {
        await stop();
        agent = start();
      },
      async watch(applicationId) {
        owners.add(`${OWNER}=${applicationId}`);
        const stream = await docker.getEvents({
          filters: {
            type: ['container'],
            event: ['start', 'die'],
            label: [`${OWNER}=${applicationId}`],
          },
        });
        const changes: Change[] = [];
        let pending = '';
        stream.on('data', (data: Buffer) => {
          const lines = (pending + data.toString()).split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines.filter(Boolean)) {
            const event = JSON.parse(line) as {
              Action: string;
              Actor: { Attributes: { name: string } };
            };
            changes.push({
              container: event.Actor.Attributes.name,
              running: event.Action === 'start',
            });
          }
        });
        return {
          changes,
          stop: () => {
            (stream as unknown as { destroy(): void }).destroy();
          },
        };
      },
      get: (hostname, path) => get(run, address, hostname, path),
    };
  } catch (error: unknown) {
    await close().catch(() => undefined);
    throw error;
  }
}

/** Removes the containers and the volumes these labels mark, whatever state they are in. */
async function forget(docker: Docker, owners: ReadonlySet<string>): Promise<void> {
  for (const owner of owners) {
    const filters = { label: [owner] };
    for (const { Id } of await docker.listContainers({ all: true, filters }))
      await docker.getContainer(Id).remove({ force: true });
    for (const { Name } of (await docker.listVolumes({ filters })).Volumes)
      await docker.getVolume(Name).remove();
  }
}

/** A request to Caddy for `hostname`, whose certificate Caddy's local authority signs. */
async function get(
  run: string,
  address: string,
  hostname: string,
  path: string,
): Promise<{ status: number; body: string }> {
  const root = join(run, 'data/caddy/pki/authorities/local/root.crt');
  for (let attempt = 1; ; attempt++)
    try {
      const ca = await readFile(root);
      return await new Promise((accept, reject) => {
        request(
          { host: address, port: 443, path, servername: hostname, headers: { host: hostname }, ca },
          (response) => {
            let body = '';
            response.on('data', (data: Buffer) => (body += data.toString()));
            response.on('end', () => {
              accept({ status: response.statusCode ?? 0, body });
            });
          },
        )
          .on('error', reject)
          .end();
      });
    } catch (error: unknown) {
      // The certificate comes a moment after the route.
      if (attempt === 40) throw error;
      await delay(250);
    }
}
