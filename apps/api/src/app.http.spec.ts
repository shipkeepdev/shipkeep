import type { Server } from 'node:http';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';

import type { INestApplication } from '@nestjs/common';
import { ModulesContainer, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { AUDIT_EVENT_STORE } from './modules/audit/application/audit-event-store';
import { FLEET_TRANSACTION } from './modules/fleet/application/ports';
import { INSTALLATION_KEY_STORE } from './modules/fleet/infrastructure/ca/installation-key-store';
import { DATA_KEY_STORE } from './platform/crypto/data-key-store';
import { PROBLEM_MEDIA_TYPE } from './platform/http/problem-details';
import { PrismaService } from './platform/prisma/prisma.service';
import { BackupScheduleQueue } from './modules/backups/infrastructure/backup-schedule-queue';
import { BackupQueue } from './modules/backups/infrastructure/backup-queue';
import { DatabaseQueue } from './modules/data/infrastructure/database-queue';
import { DeploymentQueue } from './modules/deployments/infrastructure/deployment-queue';
import { AgentUpgradeQueue } from './modules/fleet/infrastructure/agent-upgrade-queue';
import { GithubPushQueue } from './modules/git/infrastructure/github-push-queue';
import { ExecSessionChecks } from './modules/fleet/infrastructure/exec-session-checks';
import { MeshPeersQueue } from './modules/fleet/infrastructure/mesh-peers-queue';
import { CommitStatusQueue } from './modules/deployments/infrastructure/commit-status-queue';
import { PrivateNetworkSetsQueue } from './modules/deployments/infrastructure/private-network-sets-queue';
import { ServerImagesQueue } from './modules/deployments/infrastructure/server-images-queue';
import { RegistryUsageQueue } from './modules/quotas/infrastructure/registry-usage-queue';
import { OPERATION_RECOVERY } from './modules/operations/application/ports';
import { JobQueue } from './platform/jobs/job-queue';
import { MemoryDataKeyStore, MemoryInstallationKeyStore } from './testing/memory-stores';
import { routeInventory } from './testing/route-inventory';

// HTTP pipeline tests. The database is replaced by a stub so they run without Postgres;
// the real connection is covered by the integration test (app.integration.spec.ts).
describe('HTTP pipeline', () => {
  let app: INestApplication;
  let pingOk = true;
  const http = (): ReturnType<typeof request> => request(app.getHttpServer() as Server);

  beforeAll(async () => {
    // Environment defaults come from src/test-setup.ts. Every store that would reach PostgreSQL
    // is replaced by an in-memory one; the database itself is covered by the integration tests.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DATA_KEY_STORE)
      .useValue(new MemoryDataKeyStore())
      .overrideProvider(INSTALLATION_KEY_STORE)
      .useValue(new MemoryInstallationKeyStore())
      .overrideProvider(FLEET_TRANSACTION)
      .useValue({
        run: <T>(work: () => Promise<T>) => work(),
        runTenant: <T>(_organizationId: string, work: () => Promise<T>) => work(),
        runEnrollment: <T>(_tokenHash: string, work: () => Promise<T>) => work(),
      })
      .overrideProvider(AUDIT_EVENT_STORE)
      .useValue({ append: () => Promise.resolve() })
      .overrideProvider(JobQueue)
      .useValue({})
      .overrideProvider(BackupScheduleQueue)
      .useValue({})
      .overrideProvider(BackupQueue)
      .useValue({ wake: () => Promise.resolve() })
      .overrideProvider(DatabaseQueue)
      .useValue({ wake: () => Promise.resolve() })
      .overrideProvider(DeploymentQueue)
      .useValue({ wake: () => Promise.resolve() })
      .overrideProvider(AgentUpgradeQueue)
      .useValue({ wake: () => Promise.resolve() })
      .overrideProvider(GithubPushQueue)
      .useValue({ enqueue: () => Promise.resolve() })
      .overrideProvider(ExecSessionChecks)
      .useValue({ schedule: () => Promise.resolve() })
      .overrideProvider(MeshPeersQueue)
      .useValue({ start: () => Promise.resolve() })
      .overrideProvider(CommitStatusQueue)
      .useValue({ start: () => Promise.resolve() })
      .overrideProvider(PrivateNetworkSetsQueue)
      .useValue({ start: () => Promise.resolve() })
      .overrideProvider(ServerImagesQueue)
      .useValue({ ask: () => Promise.resolve() })
      .overrideProvider(RegistryUsageQueue)
      .useValue({ start: () => Promise.resolve() })
      .overrideProvider(OPERATION_RECOVERY)
      .useValue({ schedule: () => Promise.resolve(), watch: () => Promise.resolve() })
      .compile();
    app = configureApp(moduleRef.createNestApplication({ bufferLogs: true }));
    const prisma = app.get(PrismaService);
    vi.spyOn(prisma, 'onModuleInit').mockResolvedValue(undefined);
    vi.spyOn(prisma, 'onModuleDestroy').mockResolvedValue(undefined);
    vi.spyOn(prisma, 'ping').mockImplementation(() => Promise.resolve(pingOk));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('requires an explicit access declaration on every registered controller route', () => {
    const routes = routeInventory(app.get(ModulesContainer), app.get(Reflector));
    for (const route of routes) {
      expect(route.anonymous || route.access !== undefined, route.path).toBe(true);
      if (route.access?.kind === 'account' && !route.anonymous)
        expect(route.path, route.path).not.toMatch(/:(organizationId|projectId|environmentId)\b/);
    }
    expect(routes.length).toBeGreaterThan(10);
  });

  it('GET /api/v1/health reports ok with security headers', async () => {
    const res = await http().get('/api/v1/health').expect(200);
    expect(res.body).toEqual({ status: 'ok', version: expect.any(String) as string });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('GET /api/v1/ready reflects the database probe', async () => {
    await http().get('/api/v1/ready').expect(200);
    pingOk = false;
    const res = await http().get('/api/v1/ready').expect(503);
    pingOk = true;
    expect(res.headers['content-type']).toContain(PROBLEM_MEDIA_TYPE);
    expect(res.body).toMatchObject({ status: 503, code: 'service_unavailable' });
  });

  it('has no component health without a monitoring token (ADR 0037)', async () => {
    // As an unknown route answers, with or without a token: nothing tells that the route exists.
    const unknown = await http().get('/api/v1/health/nope').expect(404);
    for (const authorization of [undefined, 'Bearer c0ffee15deadbeefc0ffee15deadbeef']) {
      let call = http().get('/api/v1/health/components');
      if (authorization) call = call.set('Authorization', authorization);
      const response = await call.expect(404);
      expect(response.headers['content-type']).toContain(PROBLEM_MEDIA_TYPE);
      expect(response.headers['www-authenticate']).toBeUndefined();
      const differing = { instance: undefined, requestId: undefined };
      expect({ ...(response.body as object), ...differing }).toEqual({
        ...(unknown.body as object),
        ...differing,
      });
    }
  });

  it('unknown routes answer with problem details', async () => {
    const res = await http().get('/api/v1/nope').expect(404);
    expect(res.headers['content-type']).toContain(PROBLEM_MEDIA_TYPE);
    expect(res.body).toMatchObject({
      type: 'https://shipkeep.dev/problems/not_found',
      title: 'Not Found',
      status: 404,
      code: 'not_found',
      instance: '/api/v1/nope',
    });
  });

  // No client sends compressed bodies, and decompressing them runs the zlib, brotli and zstd copies
  // bundled in Node on input anyone can send (zstd 1.5.7 is affected by CVE-2026-124851). Each
  // parser refuses them before reading: the default and large JSON routes, and webhooks.
  it('refuses compressed request bodies before reading them', async () => {
    const id = '01900000-0000-7000-8000-000000000001';
    const routes = [
      '/api/v1/auth/login',
      `/api/v1/organizations/${id}/projects/${id}/environments/${id}/secrets`,
      `/api/v1/webhooks/github/${id}`,
    ];
    const json = Buffer.from(
      JSON.stringify({ email: 'person@example.com', password: 'x'.repeat(20) }),
    );
    const encodings: [string, (body: Buffer) => Buffer][] = [
      ['zstd', (body) => zstdCompressSync(body)],
      ['gzip', (body) => gzipSync(body)],
      ['deflate', (body) => deflateSync(body)],
      ['br', (body) => brotliCompressSync(body)],
    ];
    for (const route of routes) {
      for (const [encoding, encode] of encodings) {
        const response = await http()
          .post(route)
          .set('Content-Type', 'application/json')
          .set('Content-Encoding', encoding)
          .send(encode(json));
        expect({ route, encoding, status: response.status }).toEqual({
          route,
          encoding,
          status: 415,
        });
        expect(response.headers['content-type']).toContain(PROBLEM_MEDIA_TYPE);
      }
    }
  });

  it('does not reflect malformed JSON credentials or query strings in errors', async () => {
    const secret = 'private-parser-fixture';
    const response = await http()
      .post(`/api/v1/auth/login?token=${secret}`)
      .set('Content-Type', 'application/json')
      .send(`{"password":"${secret}" invalid}`)
      .expect(400);
    expect(response.body).toMatchObject({ instance: '/api/v1/auth/login', status: 400 });
    expect(JSON.stringify(response.body)).not.toContain(secret);
  });

  it('serves the OpenAPI 3.1 document and the UI when enabled', async () => {
    const res = await http().get('/api/v1/openapi.json').expect(200);
    const document = res.body as { openapi: string; info: { title: string }; paths: object };
    expect(document).toMatchObject({
      openapi: '3.1.0',
      info: { title: 'Shipkeep API' },
    });
    expect(document.paths).toHaveProperty('/api/v1/health');
    expect(document.paths).toHaveProperty('/api/v1/ready');
    expect(document.paths).toMatchObject({
      '/api/v1/api-tokens': {
        get: {
          parameters: expect.arrayContaining([
            expect.objectContaining({
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
            }),
          ]),
        },
      },
    });
    await http().get('/api/v1/docs').expect(200);
  });
});
