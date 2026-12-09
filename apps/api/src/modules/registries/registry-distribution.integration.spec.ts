import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AppConfig } from '../../platform/config/app-config';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { distribution } from '../../testing/distribution';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { RegistryGrants } from './application/registry-grants';

const basic = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

/**
 * ADR 0030 against a real CNCF Distribution: the registry trusts the key the control plane
 * publishes, lets a build's grant push to its application's repository, and refuses the rest.
 */
describe('the installation registry with Distribution', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let registry: Awaited<ReturnType<typeof distribution>> | undefined;
  let directory = '';
  let applicationId = '';
  let service = '';

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'shipkeep-distribution-'));
    process.env['REGISTRY_JWKS_FILE'] = join(directory, 'jwks.json');
    fixture = await tenantHttpFixture();
    service = new URL(fixture.app.get(AppConfig).get('API_PUBLIC_URL')).host;
    registry = await distribution(join(directory, 'jwks.json'), service);
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'pushed-api',
          build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
          run: { port: 3000 },
        },
      })
      .expect(201);
    applicationId = (created.body as { id: string }).id;
  });
  afterAll(async () => {
    Reflect.deleteProperty(process.env, 'REGISTRY_JWKS_FILE');
    await registry?.stop();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  });

  const tokenFor = async (push: boolean, scope: string) => {
    const grant = await fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(fixture.organizationId, () =>
        fixture.app
          .get(RegistryGrants)
          .issue(
            { organizationId: fixture.organizationId, id: applicationId },
            { push, expiresAt: new Date(Date.now() + 600_000) },
          ),
      );
    const query = new URLSearchParams({ service, scope });
    const answer = await fixture
      .http()
      .get(`/api/v1/registry/token?${query.toString()}`)
      .set('authorization', basic(grant.username, grant.secret.expose()))
      .expect(200);
    return (answer.body as { token: string }).token;
  };
  const upload = (repository: string, token: string, signal?: AbortSignal) =>
    fetch(`${registry?.url ?? ''}/v2/${repository}/blobs/uploads/`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      ...(signal ? { signal } : {}),
    });

  // #543: Distribution parses a token's header before it checks the token, and go-jose before
  // 4.1.6 validated an RSA key found there in time cubic in its size (GHSA-mgcc-cww5-fp2q). Twice
  // the advisory's key, straight to the registry without Caddy's filter: on 2026-12-09 Distribution
  // 3.1.2 took 21 s for this one request (2.7 s with the advisory's), 3.1.3 4 ms. A runner many
  // times faster still tells them apart, and a vulnerable registry fails the test in 5 s.
  it('refuses at once a token whose header carries an oversized RSA key (#543)', async () => {
    const b64 = (value: string | Uint8Array) => Buffer.from(value).toString('base64url');
    // A 32 768-bit p, twice the advisory's: the cost is in validating it, whatever the other values.
    const p = new Uint8Array(4096);
    p[0] = 0x80;
    p[4095] = 0x01;
    const n = new Uint8Array(257);
    n[0] = 0x01;
    const jwk = { kty: 'RSA', n: b64(n), e: 'AQAB', d: 'Aw', p: b64(p), q: 'Aw' };
    const token = `${b64(JSON.stringify({ alg: 'RS256', jwk }))}.${b64('{}')}.${b64('not-a-real-signature')}`;
    const started = performance.now();
    const answer = await upload(
      `${fixture.organizationId}/${applicationId}`,
      token,
      AbortSignal.timeout(5_000),
    );
    const elapsed = performance.now() - started;
    expect(answer.status).toBe(401);
    expect(elapsed).toBeLessThan(1_000);
  });

  it("pushes with a build's grant, to its application's repository only", async () => {
    const repository = `${fixture.organizationId}/${applicationId}`;
    const push = await tokenFor(true, `repository:${repository}:pull,push`);
    expect((await upload(repository, push)).status).toBe(202);
    // Another application's repository, in the same organization: refused by the registry.
    const other = `${fixture.organizationId}/0190f5a8-7b1c-7e2d-8f3a-0000000000ff`;
    expect((await upload(other, push)).status).toBe(401);
    // A deploying server's grant pulls, and cannot push.
    const pull = await tokenFor(false, `repository:${repository}:pull,push`);
    expect((await upload(repository, pull)).status).toBe(401);
    // A token the control plane did not sign is refused.
    const [head = '', claims = ''] = push.split('.');
    expect((await upload(repository, `${head}.${claims}.${'A'.repeat(86)}`)).status).toBe(401);
  });
});
