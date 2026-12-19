import { Client } from 'pg';

import { databaseRow, insertRow } from '../../testing/database-rows';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { LOGS_STORE, type LogsStore, METRICS_STORE, type MetricsStore } from './application/ports';

/**
 * A managed database's logs and charts (ADR 0038) with the real HTTP pipeline and PostgreSQL: read
 * like an application's, by whoever reads its environment, and never mixed with one.
 */
describe("a database's logs and metrics over HTTP", () => {
  const logs: string[] = [];
  const metrics: string[] = [];
  let duringRead: () => Promise<unknown> = () => Promise.resolve();
  const logStore: LogsStore = {
    write: () => Promise.resolve(),
    query: async (logsql) => {
      logs.push(logsql);
      await duringRead();
      return [
        {
          _time: '2026-12-19T10:00:00.5Z',
          _msg: 'database system is ready to accept connections',
          stream: 'stderr',
          instance: '0',
          line_key: '7',
        },
      ];
    },
  };
  const metricStore: MetricsStore = {
    write: () => Promise.resolve(),
    queryRange: (query) => {
      metrics.push(query);
      return Promise.resolve([{ labels: {}, points: [[1_797_000_000, 0.5]] }]);
    },
    queryInstant: () => Promise.resolve([]),
  };
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let databaseId: string;
  let applicationId: string;
  const path = (what: string, id = databaseId, environment = fixture.environment) =>
    `${environment}/databases/${id}/${what}`;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: LOGS_STORE, value: logStore },
      { token: METRICS_STORE, value: metricStore },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const database = databaseRow(fixture, { name: 'orders-db' });
    databaseId = database.id;
    await insertRow(admin, 'databases', database);
    const application = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'web',
          build: { type: 'image', image: 'nginx:alpine' },
          run: { port: 80 },
        },
      })
      .expect(201);
    applicationId = (application.body as { id: string }).id;
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });
  beforeEach(async () => {
    logs.length = 0;
    metrics.length = 0;
    await fixture.prisma.identityThrottle.deleteMany();
  });

  it('answers its lines and its charts to whoever reads its environment', async () => {
    const read = await fixture.get(path('logs'), 'environmentViewer').expect(200);
    expect(read.body).toEqual({
      kept: true,
      lines: [
        {
          time: '2026-12-19T10:00:00.500000000Z',
          stream: 'stderr',
          instance: 0,
          line: 'database system is ready to accept connections',
          truncated: false,
        },
      ],
    });
    const charts = await fixture.get(path('metrics?range=24h'), 'environmentViewer').expect(200);
    expect(charts.body).toMatchObject({
      kept: true,
      range: '24h',
      cpu: [{ points: [{ v: 0.5 }] }],
      memory: [{ points: [{ v: 0.5 }] }],
    });
    expect(Object.keys(charts.body as object)).not.toContain('requests');
  });

  it("reads its own label only, and an application never reads a database's", async () => {
    await fixture.get(path('logs?text=ready&stream=stderr&limit=5'), 'owner').expect(200);
    await fixture.get(path('metrics'), 'owner').expect(200);
    for (const query of [...logs, ...metrics]) {
      expect(query).toContain(databaseId);
      expect(query).not.toContain('application_id');
      expect(query).not.toContain('app=');
    }
    expect(logs[0]).toContain('limit 5');
    // Each through the other's route: it is not there.
    await fixture.get(path('logs', applicationId), 'owner').expect(404);
    await fixture.get(path('metrics', applicationId), 'owner').expect(404);
    await fixture
      .get(`${fixture.environment}/applications/${databaseId}/logs`, 'owner')
      .expect(404);
    expect(logs).toHaveLength(1);
    await fixture
      .get(`${fixture.environment}/applications/${applicationId}/logs`, 'owner')
      .expect(200);
    expect(logs[1]).toContain(`app="${applicationId}"`);
    expect(logs[1]).not.toContain('db=');
  });

  it('keeps the limits and the cursor of an application', async () => {
    const from = encodeURIComponent('2026-12-19T09:00:00.000000001Z');
    await fixture.get(path(`logs?from=${from}&order=oldest&key=3`), 'owner').expect(200);
    expect(logs[0]).toContain('line_key:>3');
    for (const query of ['limit=501', 'key=3', 'stream=build', `text=${'x'.repeat(257)}`])
      await fixture.get(path(`logs?${query}`), 'owner').expect(400);
    await fixture.get(path('metrics?range=1y'), 'owner').expect(400);
  });

  it('is not there for others, nor from another environment', async () => {
    const other = await fixture
      .post(`${fixture.root}/projects/${fixture.projectId}/environments`, 'owner', {
        name: 'staging',
      })
      .expect(201);
    const elsewhere = `${fixture.root}/projects/${fixture.projectId}/environments/${(other.body as { id: string }).id}`;
    for (const what of ['logs', 'metrics']) {
      await fixture.get(path(what, databaseId, elsewhere), 'owner').expect(404);
      await fixture.get(path(what), 'outsider').expect(404);
    }
    expect([...logs, ...metrics]).toEqual([]);
  });

  it('answers nothing once access is lost during the read (#488)', async () => {
    duringRead = async () => {
      await admin.query(
        `DELETE FROM role_bindings WHERE membership_id IN
           (SELECT id FROM memberships WHERE user_id = $1)`,
        [fixture.actors.environmentViewer.id],
      );
    };
    try {
      const refused = await fixture.get(path('logs'), 'environmentViewer').expect(404);
      expect(JSON.stringify(refused.body)).not.toContain('ready to accept');
      expect(logs).toHaveLength(1);
    } finally {
      duringRead = () => Promise.resolve();
    }
  });
});
