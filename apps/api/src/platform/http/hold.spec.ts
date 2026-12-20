import type { Server } from 'node:http';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Request, Response } from 'express';
import request from 'supertest';

import { holdRequests } from './hold';

describe('a control plane on hold (ADR 0028, section 3)', () => {
  let application: INestApplication;
  let app: Server;
  beforeAll(async () => {
    application = (await Test.createTestingModule({}).compile()).createNestApplication({
      logger: false,
    });
    application.use(holdRequests);
    application.use((incoming: Request, response: Response) => {
      response.status(200).json({ reached: incoming.path });
    });
    await application.init();
    app = application.getHttpServer() as Server;
  });
  afterAll(() => application.close());

  it('answers its health and its readiness, and nothing else', async () => {
    for (const path of ['/api/v1/health', '/api/v1/ready'])
      await request(app).get(path).expect(200, { reached: path });
    await request(app).head('/api/v1/health').expect(200);
    for (const path of [
      '/',
      '/api/v1/health/components',
      '/api/v1/health/',
      '/api/v1//health',
      '/api/v1/health%2F..%2Fsessions',
      '/API/V1/HEALTH',
      '/api/v1/organizations',
      '/api/v1/webhooks/github/x',
      '/main.js',
    ])
      await request(app).get(path).expect(503);
    for (const method of ['post', 'put', 'patch', 'delete', 'options'] as const)
      await request(app)[method]('/api/v1/health').expect(503);
  });

  it('tells a program in the form of every other error, and a person with a page', async () => {
    const program = await request(app).get('/api/v1/organizations').expect(503);
    expect(program.headers).toMatchObject({
      'content-type': 'application/problem+json; charset=utf-8',
      'retry-after': '30',
      'cache-control': 'no-store',
    });
    expect(JSON.parse(program.text)).toMatchObject({
      status: 503,
      code: 'control_plane_upgrading',
      detail: 'Shipkeep is being upgraded. It answers again in a few minutes.',
    });
    const person = await request(app)
      .get('/orgs/x')
      .set('Accept', 'text/html,application/xhtml+xml,*/*;q=0.8')
      .expect(503);
    expect(person.text).toContain('<h1>Shipkeep is being upgraded</h1>');
    // The path asked for is never written back.
    expect(person.text).not.toContain('orgs');
  });
});
