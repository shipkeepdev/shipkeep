import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { ExternalOperations } from './application/external-operations';
import { EXTERNAL_OPERATION_STORE, type ExternalOperationStore } from './application/ports';

const intent = (organizationId: string) => ({
  repository: `${organizationId}/0190f5a8-7b1c-7e2d-8f3a-0000000000ab`,
  candidates: ['1', '2'],
  projectId: organizationId,
  environmentId: organizationId,
});

/** ADR 0036: external operations in PostgreSQL, under row security. */
describe('external operations with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const store = () => fixture.app.get<ExternalOperationStore>(EXTERNAL_OPERATION_STORE);
  const tenant = <T>(organizationId: string, work: () => Promise<T>) =>
    fixture.app.get(PrismaUnitOfWork).runTenant(organizationId, work);
  const sql = async (text: string, values: readonly unknown[] = []) =>
    (await admin.query<Record<string, unknown>>(text, [...values])).rows;
  const jobs = async (operationId: string) =>
    Number(
      (
        await sql(
          "SELECT count(*)::int AS n FROM shipkeep_jobs.job WHERE name = 'external-operations' AND data->>'operationId' = $1",
          [operationId],
        )
      ).at(0)?.['n'],
    );

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  it('records an operation with its recovery job in one transaction, or neither', async () => {
    const operations = fixture.app.get(ExternalOperations);
    const id = await operations.begin({
      organizationId: fixture.organizationId,
      kind: 'registry_tag_deletion',
      applicationId: null,
      intent: intent(fixture.organizationId),
    });
    expect(await jobs(id)).toBe(1);
    // A transaction that fails after begin() keeps neither the operation nor its job.
    let rolledBack: string | undefined;
    await expect(
      tenant(fixture.organizationId, async () => {
        rolledBack = await operations.begin({
          organizationId: fixture.organizationId,
          kind: 'registry_tag_deletion',
          applicationId: null,
          intent: intent(fixture.organizationId),
        });
        throw new Error('the command failed');
      }),
    ).rejects.toThrow(); // runTenant hides the cause behind a fixed message
    if (!rolledBack) throw new Error('begin did not run');
    expect(await jobs(rolledBack)).toBe(0);
    expect(await sql('SELECT 1 FROM external_operations WHERE id = $1', [rolledBack])).toEqual([]);
  });

  it('moves an operation only from the state each step expects', async () => {
    const id = uuidv7();
    const org = fixture.organizationId;
    const now = new Date();
    const result = { deleted: ['1'], kept: [], absent: ['2'], failed: [] };
    await tenant(org, () =>
      store().insert({
        id,
        organizationId: org,
        kind: 'registry_tag_deletion',
        applicationId: null,
        intent: intent(org),
        now,
      }),
    );
    // Not applied yet: it cannot complete.
    expect(await tenant(org, () => store().end(org, id, 'completed', now))).toBe(false);
    expect(await tenant(org, () => store().applied(org, id, result, now))).toBe(true);
    // A second attempt never records over the first.
    expect(await tenant(org, () => store().applied(org, id, { ...result, deleted: [] }, now))).toBe(
      false,
    );
    expect(await tenant(org, () => store().end(org, id, 'abandoned', now))).toBe(false);
    expect(await tenant(org, () => store().end(org, id, 'completed', now))).toBe(true);
    expect(await tenant(org, () => store().end(org, id, 'completed', now))).toBe(false);
    expect(await tenant(org, () => store().end(org, id, 'unverified', now))).toBe(false);
    const stored = await tenant(org, () => store().find(org, id));
    expect(stored).toMatchObject({ state: 'completed', result });
    // Kept 30 days after it ended, then deleted.
    expect(await tenant(org, () => store().prune(org, now))).toBe(0);
    expect(
      await tenant(org, () => store().prune(org, new Date(now.getTime() + 1))),
    ).toBeGreaterThanOrEqual(1);
    expect(await tenant(org, () => store().find(org, id))).toBeUndefined();
  });

  it("keeps each organization's operations to itself", async () => {
    const id = uuidv7();
    const org = fixture.organizationId;
    await tenant(org, () =>
      store().insert({
        id,
        organizationId: org,
        kind: 'registry_tag_deletion',
        applicationId: null,
        intent: intent(org),
        now: new Date(),
      }),
    );
    const foreign = fixture.foreignId;
    expect(await tenant(foreign, () => store().find(org, id))).toBeUndefined();
    expect(await tenant(foreign, () => store().applied(org, id, {}, new Date()))).toBe(false);
    // Nor can one organization write an operation for another.
    await expect(
      tenant(foreign, () =>
        store().insert({
          id: uuidv7(),
          organizationId: org,
          kind: 'registry_tag_deletion',
          applicationId: null,
          intent: intent(org),
          now: new Date(),
        }),
      ),
    ).rejects.toThrow();
  });

  it('holds the rules in the database, whatever writes there', async () => {
    const org = fixture.organizationId;
    const insert = (kind: string, state: string, result: string | null, ended: boolean) =>
      sql(
        `INSERT INTO external_operations (id, organization_id, kind, intent, state, result, created_at, updated_at, ended_at)
         VALUES ($1, $2, $3, '{}', $4, $5::jsonb, now(), now(), ${ended ? 'now()' : 'NULL'})`,
        [uuidv7(), org, kind, state, result],
      );
    await expect(insert('shell_command', 'pending', null, false)).rejects.toThrow(/kind_check/);
    await expect(insert('registry_tag_deletion', 'done', null, false)).rejects.toThrow(
      /state_check/,
    );
    await expect(insert('registry_tag_deletion', 'completed', '{}', false)).rejects.toThrow(
      /ended_check/,
    );
    await expect(insert('registry_tag_deletion', 'pending', null, true)).rejects.toThrow(
      /ended_check/,
    );
    await expect(insert('registry_tag_deletion', 'applied', null, false)).rejects.toThrow(
      /result_check/,
    );
  });
});
