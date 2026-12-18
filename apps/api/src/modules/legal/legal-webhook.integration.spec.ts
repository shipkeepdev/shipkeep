import { createHmac, randomUUID } from 'node:crypto';

import type { LegalSettings } from '@shipkeep/domain';
import { Client } from 'pg';

import { tenantHttpFixture } from '../../testing/tenant-http';
import {
  GITHUB_MANIFESTS,
  GITHUB_PUSHES,
  type GithubManifests,
  type GithubPushes,
} from '../git/application/ports';

import { LEGAL_SETTINGS, type LegalSettingsSource } from './application/legal-store';

/** A key-shaped value that is no key, put together here so that no scanner reads the source as one. */
function fakePem(body: string): string {
  const armor = (edge: string, kind = 'PRIVATE') => `-----${edge} RSA ${kind} KEY-----`;
  return `${armor('BEGIN')}\n${body}\n${armor('END')}\n`;
}

const WEBHOOK = 'whsec_test_fake_legal_webhook_secret';
const APP_ID = 616161;
const dpa = (version: string) =>
  ({ document: 'dpa', url: `https://legal.example.com/dpa/${version}`, version }) as const;

/**
 * ADR 0037, section 9 (#711): a push is new work. An organization whose DPA waits for an owner
 * records GitHub's delivery and deploys nothing, until an owner accepts the current version.
 */
describe('pushes of an organization without the current DPA', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let settings: LegalSettings = {};
  const source: LegalSettingsSource = { current: () => settings };
  const queued: unknown[] = [];
  const pushes: GithubPushes = {
    enqueue: (push) => {
      queued.push(push);
      return Promise.resolve();
    },
  };
  const manifests: GithubManifests = {
    convert: () =>
      Promise.resolve({
        id: APP_ID,
        slug: 'shipkeep-legal-a1b2c3',
        name: 'Shipkeep legal a1b2c3',
        owner: { login: 'acme-corp' },
        client_id: 'Iv23liFakeLegal',
        client_secret: 'sk_test_fake_legal_client_secret',
        webhook_secret: WEBHOOK,
        pem: fakePem('MIIEfakeLegalKeyMaterialForShipkeepTests=='),
      }),
  };
  const push = (after: string) => {
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      after: after.repeat(40),
      repository: { id: 4242 },
      installation: { id: 77 },
    });
    return fixture
      .http()
      .post(`/api/v1/webhooks/github/${fixture.organizationId}`)
      .set('content-type', 'application/json')
      .set('x-github-event', 'push')
      .set('x-github-delivery', randomUUID())
      .set(
        'x-hub-signature-256',
        `sha256=${createHmac('sha256', WEBHOOK).update(body).digest('hex')}`,
      )
      .send(body);
  };
  const deliveries = async () =>
    (
      await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM github_deliveries WHERE organization_id = $1 AND event = 'push'",
        [fixture.organizationId],
      )
    ).rows[0]?.n;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: GITHUB_MANIFESTS, value: manifests },
      { token: GITHUB_PUSHES, value: pushes },
      { token: LEGAL_SETTINGS, value: source },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const creation = await fixture
      .post(`${fixture.root}/github-app/manifests`, 'owner', { owner: 'user' })
      .expect(201);
    const state = new URL((creation.body as { url: string }).url).searchParams.get('state');
    await fixture.post(`${fixture.root}/github-app`, 'owner', { code: 'c', state }).expect(201);
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  it('deploys nothing until an owner accepts the current DPA, and as before without one', async () => {
    // No DPA set: pushes are queued as they always were.
    await push('a').expect(204);
    expect(queued).toHaveLength(1);

    settings = { dpa: dpa('1') };
    await push('b').expect(204);
    expect(queued).toHaveLength(1);
    // Recorded all the same: GitHub's redelivery of it changes nothing either.
    expect(await deliveries()).toBe(2);

    await fixture.post(`${fixture.root}/dpa/accept`, 'owner', { version: '1' }).expect(204);
    await push('c').expect(204);
    expect(queued).toHaveLength(2);

    // A new version holds them again.
    settings = { dpa: dpa('2') };
    await push('d').expect(204);
    expect(queued).toHaveLength(2);
  });
});
