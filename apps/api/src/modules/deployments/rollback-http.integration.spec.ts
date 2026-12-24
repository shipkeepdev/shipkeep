import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { REGISTRY_USAGE_QUEUE } from '../quotas/application/ports';
import {
  type KeptTag,
  REGISTRY_SERVICE,
  REGISTRY_STORAGE,
  type RegistryStorage,
} from '../registries/application/ports';

interface Queued {
  release: { id: string; number: number; image: string; imageDigest: string | null };
  deployment: { id: string; state: string; build: boolean; release: boolean; releaseId: string };
}

/** PLAN M3.5a: rollback targets over HTTP, with the digest recorded by SQL. */
describe('rollback over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  /** What the installation's registry answers of an image (#729, #888), and what it was asked. */
  let held: KeptTag | 'unanswered' = 'kept';
  const asked: { repository: string; tag: string; digest: string }[] = [];
  const registry: RegistryStorage = {
    repositories: () => Promise.resolve([]),
    tags: () => Promise.resolve([]),
    deleteTag: () => Promise.resolve(false),
    manifest: () => Promise.resolve(undefined),
    keepTag: (repository, tag, digest) => {
      asked.push({ repository, tag, digest });
      if (held === 'unanswered') return Promise.reject(new Error('the registry answered 503'));
      return Promise.resolve(held);
    },
  };

  beforeAll(async () => {
    fixture = await tenantHttpFixture([{ token: REGISTRY_STORAGE, value: registry }]);
  });
  afterAll(async () => {
    await fixture.close();
  });

  it('copies the pinned release and refuses invalid targets', async () => {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'rollback-api',
          build: { type: 'image', image: 'ghcr.io/acme/billing:1.4.2' },
          run: { port: 3000 },
          release: { command: ['node', 'migrate.js'] },
        },
      })
      .expect(201);
    const application = `${fixture.environment}/applications/${(created.body as { id: string }).id}`;
    const first = (await fixture.post(`${application}/deployments`, 'owner', {}).expect(201))
      .body as Queued;
    const target = `${application}/deployments/${first.deployment.id}/rollback`;

    // Still queued, so it never ran.
    await fixture
      .post(target, 'owner', {})
      .expect(409)
      .expect((response) => {
        expect(response.body).toMatchObject({ code: 'rollback_target_invalid' });
      });

    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const digest = `sha256:${'a'.repeat(64)}`;
    const finish = (id: string) =>
      admin.query(
        "UPDATE deployments SET state='succeeded', finished_at=now(), updated_at=now() WHERE id=$1",
        [id],
      );
    try {
      await admin.query('UPDATE releases SET image_digest=$2 WHERE id=$1', [
        first.release.id,
        digest,
      ]);
      await finish(first.deployment.id);
      // It is the version serving now.
      await fixture
        .post(target, 'owner', {})
        .expect(409)
        .expect((response) => {
          expect(response.body).toMatchObject({ code: 'release_already_serving' });
        });

      const second = (await fixture.post(`${application}/deployments`, 'owner', {}).expect(201))
        .body as Queued;
      await finish(second.deployment.id);
      for (const actor of ['environmentDeveloper', 'environmentViewer', 'outsider'] as const)
        await fixture.post(target, actor, {}).expect(404);

      const rollback = (await fixture.post(target, 'environmentAdmin', {}).expect(201))
        .body as Queued;
      expect(rollback.release).toMatchObject({
        number: 3,
        image: 'ghcr.io/acme/billing:1.4.2',
        imageDigest: digest,
      });
      expect(rollback.deployment).toMatchObject({
        state: 'queued',
        trigger: 'rollback',
        build: false,
        release: false,
      });
      await fixture
        .post(target, 'owner', {})
        .expect(409)
        .expect((response) => {
          expect(response.body).toMatchObject({ code: 'deployment_in_progress' });
        });
      // An image application's image is its own registry's: the installation's is never asked.
      expect(asked).toEqual([]);
    } finally {
      await admin.end();
    }
  });

  // #729: an image Shipkeep built is pulled from the installation's registry, by its digest.
  it('refuses, before anything is queued, a rollback to a built image the registry no longer holds', async () => {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'rollback-built',
          build: { type: 'image', image: 'ghcr.io/acme/built:1.0.0' },
          run: { port: 3000 },
        },
      })
      .expect(201);
    const applicationId = (created.body as { id: string }).id;
    const application = `${fixture.environment}/applications/${applicationId}`;
    const repository = `${fixture.organizationId}/${applicationId}`;
    const host = fixture.app.get<string>(REGISTRY_SERVICE);
    const digest = `sha256:${'b'.repeat(64)}`;
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const finish = (id: string, state = 'succeeded') =>
      admin.query(
        'UPDATE deployments SET state=$2, finished_at=now(), updated_at=now() WHERE id=$1',
        [id, state],
      );
    const count = async (table: 'releases' | 'deployments') =>
      Number(
        (
          await admin.query<{ n: string }>(
            `SELECT count(*) AS n FROM ${table} WHERE application_id=$1`,
            [applicationId],
          )
        ).rows[0]?.n,
      );
    try {
      const first = (await fixture.post(`${application}/deployments`, 'owner', {}).expect(201))
        .body as Queued;
      await finish(first.deployment.id);
      // Release 2 as a build leaves it, with its image in the application's own repository, and a
      // deployment of it that succeeded. Releases cannot change: it is written whole.
      const built = { release: uuidv7(), deployment: uuidv7() };
      await admin.query(
        `INSERT INTO releases (id, organization_id, application_id, number, image, image_digest, config,
           config_sha, created_by, created_at)
         SELECT $2, organization_id, application_id, 2, $3, $4,
           jsonb_set(config, '{build}', '{"type":"dockerfile"}'), config_sha, created_by, now()
         FROM releases WHERE id = $1`,
        [first.release.id, built.release, `${host}/${repository}:2`, digest],
      );
      await admin.query(
        `INSERT INTO deployments SELECT (jsonb_populate_record(NULL::deployments,
           to_jsonb(d) || jsonb_build_object('id', $2::uuid, 'release_id', $3::uuid, 'finished_at', now()))).*
         FROM deployments d WHERE id = $1`,
        [first.deployment.id, built.deployment, built.release],
      );
      const third = (await fixture.post(`${application}/deployments`, 'owner', {}).expect(201))
        .body as Queued;
      await finish(third.deployment.id);
      const target = `${application}/deployments/${built.deployment}/rollback`;

      held = 'gone';
      await fixture
        .post(target, 'owner', {})
        .expect(409)
        .expect((response) => {
          expect(response.body).toMatchObject({
            code: 'release_image_gone',
            details: { release: 2 },
          });
          expect((response.body as { detail: string }).detail).toContain('next deployment');
        });
      expect(asked).toEqual([{ repository, tag: '2', digest }]);
      expect([await count('releases'), await count('deployments')]).toEqual([3, 3]);

      held = 'kept';
      const rollback = (await fixture.post(target, 'owner', {}).expect(201)).body as Queued;
      expect(rollback.release).toMatchObject({
        number: 4,
        image: `${host}/${repository}:2`,
        imageDigest: digest,
      });
      await finish(rollback.deployment.id, 'cancelled');

      // A registry that does not answer says nothing of the image: the rollback goes on.
      held = 'unanswered';
      await fixture.post(target, 'owner', {}).expect(201);
      expect(asked).toHaveLength(3);
      const restored = () =>
        auditLog().findMany({
          where: { action: 'release.image_restored', targetId: built.release },
        });
      expect(await restored()).toEqual([]);

      // The registry named the image again (#888): that is audited, and the organization's images
      // are measured again, even though the rollback is then refused.
      held = 'restored';
      await admin.query('DELETE FROM shipkeep_jobs.job WHERE name=$1', [REGISTRY_USAGE_QUEUE]);
      await fixture
        .post(target, 'owner', {})
        .expect(409)
        .expect((response) => {
          expect(response.body).toMatchObject({ code: 'deployment_in_progress' });
        });
      expect(await restored()).toMatchObject([
        {
          organizationId: fixture.organizationId,
          actorKind: 'user',
          metadata: { applicationId, number: 2, digest },
        },
      ]);
      const measures = await admin.query<{ data: unknown }>(
        'SELECT data FROM shipkeep_jobs.job WHERE name=$1',
        [REGISTRY_USAGE_QUEUE],
      );
      expect(measures.rows).toEqual([{ data: { organizationId: fixture.organizationId } }]);
    } finally {
      held = 'kept';
      await admin.end();
    }
  });
});
