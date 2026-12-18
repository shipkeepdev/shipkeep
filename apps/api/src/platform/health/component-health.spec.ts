import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import {
  type AddressInfo,
  createServer as createTcpServer,
  type Server as TcpServer,
} from 'node:net';

import type { AppConfig } from '../config/app-config';
import type { PrismaService } from '../prisma/prisma.service';

import { COMPONENTS, ComponentHealth } from './component-health';

/**
 * ADR 0037: each dependency of the control plane, up then stopped, shows as `ok` then `failing`.
 * The HTTP dependencies and the agent gateway are real listeners on loopback; the database is a
 * stand-in here, and real in component-health.integration.spec.ts.
 */
describe('ComponentHealth', () => {
  let registry: HttpServer;
  let logs: HttpServer;
  let metrics: HttpServer;
  let gateway: TcpServer;
  let registryStatus = 401;
  let database = { up: true, late: false, broken: false, hung: false };

  const listen = async <T extends HttpServer | TcpServer>(server: T): Promise<T> => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return server;
  };
  const port = (server: HttpServer | TcpServer): number => (server.address() as AddressInfo).port;
  const stop = (server: HttpServer | TcpServer): Promise<void> =>
    new Promise((resolve) => {
      if ('closeAllConnections' in server) server.closeAllConnections();
      server.close(() => {
        resolve();
      });
    });
  const victoria = (): HttpServer =>
    createHttpServer((request, response) => {
      response.statusCode = request.url === '/health' ? 200 : 404;
      response.end('OK');
    });

  beforeEach(async () => {
    registryStatus = 401;
    database = { up: true, late: false, broken: false, hung: false };
    registry = await listen(
      createHttpServer((request, response) => {
        response.statusCode = request.url === '/v2/' ? registryStatus : 404;
        response.end('{}');
      }),
    );
    logs = await listen(victoria());
    metrics = await listen(victoria());
    gateway = await listen(createTcpServer((socket) => socket.destroy()));
  });

  afterEach(async () => {
    for (const server of [registry, logs, metrics, gateway])
      if (server.listening) await stop(server);
  });

  const health = (overrides: Record<string, string | undefined> = {}): ComponentHealth => {
    const settings: Record<string, string | undefined> = {
      REGISTRY_URL: `http://127.0.0.1:${String(port(registry))}`,
      VICTORIALOGS_URL: `http://127.0.0.1:${String(port(logs))}`,
      VICTORIAMETRICS_URL: `http://127.0.0.1:${String(port(metrics))}/`,
      // As the control plane listens: on every address, which the probe reaches on loopback.
      AGENT_GATEWAY_ADDR: `0.0.0.0:${String(port(gateway))}`,
      ...overrides,
    };
    const prisma = {
      ping: () =>
        database.hung ? new Promise<boolean>(() => undefined) : Promise.resolve(database.up),
      $queryRaw: () =>
        database.broken
          ? Promise.reject(new Error('relation "shipkeep_jobs.job" does not exist'))
          : database.up
            ? Promise.resolve([{ late: database.late }])
            : Promise.reject(new Error('connection refused')),
    } as unknown as PrismaService;
    const config = { get: (key: string) => settings[key] } as unknown as AppConfig;
    return new ComponentHealth(prisma, config);
  };
  const allOk = Object.fromEntries(COMPONENTS.map((name) => [name, 'ok']));

  it('says ok for every component that answers', async () => {
    expect(await health().check()).toEqual(allOk);
    // The registry answers 200 to an anonymous /v2/ when it has no authentication.
    registryStatus = 200;
    expect(await health().check()).toEqual(allOk);
  });

  it('says failing for each dependency once it is stopped, and only for it', async () => {
    const cases: [string, () => Promise<void> | void][] = [
      ['database', () => void (database.up = false)],
      ['registry', () => stop(registry)],
      ['victoriaLogs', () => stop(logs)],
      ['victoriaMetrics', () => stop(metrics)],
      ['agentGateway', () => stop(gateway)],
    ];
    for (const [component, stopIt] of cases) {
      // Where each one listened, before it stops.
      const probe = health();
      await stopIt();
      const states = await probe.check();
      const expected = {
        ...allOk,
        [component]: 'failing',
        // The queue lives in the database: it cannot be read without it.
        ...(component === 'database' ? { jobQueue: 'failing' } : {}),
      };
      expect(states, component).toEqual(expected);
      // Back up for the next case.
      database.up = true;
      if (component === 'registry') registry = await listen(registry);
      if (component === 'victoriaLogs') logs = await listen(logs);
      if (component === 'victoriaMetrics') metrics = await listen(metrics);
      if (component === 'agentGateway') gateway = await listen(gateway);
    }
  });

  it('says failing for a queue that is late or cannot be read', async () => {
    database.late = true;
    expect(await health().check()).toEqual({ ...allOk, jobQueue: 'failing' });
    database.late = false;
    database.broken = true;
    expect(await health().check()).toEqual({ ...allOk, jobQueue: 'failing' });
  });

  it('says failing for a registry that answers as something else', async () => {
    for (const status of [404, 500, 502, 503]) {
      registryStatus = status;
      expect(await health().check(), String(status)).toEqual({ ...allOk, registry: 'failing' });
    }
  });

  it('says failing for a dependency the installation does not name', async () => {
    expect(
      await health({ VICTORIALOGS_URL: undefined, VICTORIAMETRICS_URL: undefined }).check(),
    ).toEqual({ ...allOk, victoriaLogs: 'failing', victoriaMetrics: 'failing' });
  });

  it('answers within its time limit when a dependency hangs', async () => {
    // Accepts the connection and never answers.
    const silent = await listen(createHttpServer(() => undefined));
    const started = Date.now();
    try {
      // A database that never answers its ping, while the queue's query still does.
      database.hung = true;
      const states = await health({
        VICTORIALOGS_URL: `http://127.0.0.1:${String(port(silent))}`,
      }).check();
      expect(states).toEqual({ ...allOk, database: 'failing', victoriaLogs: 'failing' });
    } finally {
      await stop(silent);
    }
    expect(Date.now() - started).toBeLessThan(4500);
  });
});
