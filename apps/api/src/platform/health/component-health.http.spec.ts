import fs from 'node:fs';
import type { Server } from 'node:http';
import { connect } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import type { Component, ComponentState } from './component-health';

// GET /api/v1/health/components through the HTTP pipeline, logging included, with the monitoring
// token set (ADR 0037). Settings are read when the configuration module is imported: they are set
// first, and the modules imported afterwards.
const token = 'c0ffee15deadbeef'.repeat(4);
process.env['SHIPKEEP_MONITOR_TOKEN'] = token;
process.env['LOG_LEVEL'] = 'info';

describe('GET /api/v1/health/components', () => {
  let app: INestApplication;
  let states: Record<Component, ComponentState>;
  const written: string[] = [];
  const http = (): ReturnType<typeof request> => request(app.getHttpServer() as Server);
  const allOk = (): Record<Component, ComponentState> => ({
    database: 'ok',
    jobQueue: 'ok',
    registry: 'ok',
    victoriaLogs: 'ok',
    victoriaMetrics: 'ok',
    agentGateway: 'ok',
  });

  beforeAll(async () => {
    // Everything pino writes, whichever way it reaches standard output.
    const capture = (data: unknown) => {
      written.push(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
    };
    const writeSync = fs.writeSync.bind(fs);
    vi.spyOn(fs, 'writeSync').mockImplementation(((
      descriptor: number,
      data: unknown,
      ...rest: never[]
    ) => {
      if (descriptor === 1 || descriptor === 2) {
        capture(data);
        return Buffer.byteLength(String(data));
      }
      return writeSync(descriptor, data as string, ...rest);
    }) as typeof fs.writeSync);
    vi.spyOn(process.stdout, 'write').mockImplementation((data: unknown) => {
      capture(data);
      return true;
    });
    const { AppConfigModule } = await import('../config/config.module.js');
    const { LoggingModule } = await import('../logging/logging.module.js');
    const { PrismaModule } = await import('../prisma/prisma.module.js');
    const { PrismaService } = await import('../prisma/prisma.service.js');
    const { HealthModule } = await import('./health.module.js');
    const { ComponentHealth } = await import('./component-health.js');
    const { configureApp } = await import('../../bootstrap.js');
    const moduleRef = await Test.createTestingModule({
      imports: [AppConfigModule, LoggingModule, PrismaModule, HealthModule],
    })
      .overrideProvider(ComponentHealth)
      .useValue({ check: () => Promise.resolve(states) })
      .compile();
    app = configureApp(moduleRef.createNestApplication({ bufferLogs: true }));
    const prisma = app.get(PrismaService);
    vi.spyOn(prisma, 'onModuleInit').mockResolvedValue(undefined);
    vi.spyOn(prisma, 'onModuleDestroy').mockResolvedValue(undefined);
    await app.init();
    // The modules are imported here, after the settings: under the load of the whole suite, that
    // takes longer than a hook's default 10 seconds.
  }, 60_000);

  beforeEach(() => {
    states = allOk();
  });

  afterAll(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  it('answers the monitoring token with the state of each component', async () => {
    const response = await http()
      .get('/api/v1/health/components')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(response.body).toEqual({ status: 'ok', components: allOk() });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('answers 503 with the same shape when any component fails', async () => {
    states = { ...allOk(), victoriaLogs: 'failing' };
    const response = await http()
      .get('/api/v1/health/components')
      .set('Authorization', `Bearer ${token}`)
      .expect(503);
    expect(response.body).toEqual({ status: 'failing', components: states });
  });

  it('refuses a request without the token, with another one, or with two', async () => {
    const attempts: [string, string][][] = [
      [],
      [['Authorization', `Bearer ${token.slice(1)}`]],
      [['Authorization', `Basic ${Buffer.from(`monitor:${token}`).toString('base64')}`]],
      [['Authorization', token]],
      [['X-Shipkeep-Monitor-Token', token]],
    ];
    for (const headers of attempts) {
      let call = http().get('/api/v1/health/components');
      for (const [name, value] of headers) call = call.set(name, value);
      const response = await call.expect(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
      expect(response.body).toMatchObject({ status: 401, code: 'unauthorized' });
      expect(JSON.stringify(response.body)).not.toContain('database');
    }
    // Two headers, both right, through a raw request: supertest would merge them.
    const server = app.getHttpServer() as Server;
    if (!server.listening)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const status = await new Promise<number>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      let answer = '';
      socket.on('data', (chunk: Buffer) => {
        answer += chunk.toString('latin1');
        if (answer.includes('\r\n')) {
          resolve(Number(answer.split(' ')[1]));
          socket.destroy();
        }
      });
      socket.on('error', reject);
      socket.write(
        `GET /api/v1/health/components HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
      );
    });
    expect(status).toBe(401);
  });

  it('never writes the token to the logs', async () => {
    written.length = 0;
    await http()
      .get('/api/v1/health/components')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    await http()
      .get(`/api/v1/health/components?token=${token}`)
      .set('Authorization', `Bearer ${token}x`)
      .expect(401);
    // pino writes as it goes; give a buffered line its turn.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const lines = written.join('');
    // The requests were logged: the check below looked at their lines.
    expect(lines).toContain('/api/v1/health/components');
    expect(lines).not.toContain(token);
  });
});
