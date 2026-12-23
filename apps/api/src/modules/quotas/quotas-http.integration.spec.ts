import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { PASSWORD_HASHER, type PasswordHashing } from '../identity/application/identity-ports';
import type { ResourceSecurityContext } from '../identity/application/resource-security-context';
import { MembershipCommands } from '../organizations/application/membership-commands';
import { OrganizationCommands } from '../organizations/application/organization-commands';

import { OrganizationQuotas } from './application/organization-quotas';
import { OwnershipLimits } from './application/ownership-limits';
import {
  ACCOUNT_LIMIT_STORE,
  type AccountLimitStore,
  QUOTA_DEFAULTS,
  QUOTA_STORE,
  QUOTA_TRANSACTION,
  type QuotaDefaults,
  type QuotaStore,
  type QuotaTransaction,
} from './application/ports';
import { QuotaLimits } from './application/quota-limits';
import { UNLIMITED } from './domain/quota';

/** The installation's limits, which each test sets: all unlimited at first, as self-hosted. */
const defaults: { -readonly [K in keyof QuotaDefaults]: QuotaDefaults[K] } = {
  organization: { ...UNLIMITED },
  ownedOrganizations: null,
  organizationsPerNetworkPerDay: null,
};

interface Queued {
  release: { id: string };
  deployment: { id: string };
}

/** ADR 0037, sections 6 and 7, over HTTP and the restricted runtime login of PostgreSQL. */
describe('quotas and abuse limits', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const sql = async (text: string, values: readonly unknown[] = []) =>
    (await admin.query<Record<string, unknown>>(text, [...values])).rows;
  const override = (organizationId: string, column: string, value: number | null) =>
    sql(
      `INSERT INTO organization_quotas (organization_id, ${column}, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (organization_id) DO UPDATE SET ${column} = EXCLUDED.${column}`,
      [organizationId, value],
    );
  const refusals = (where: Record<string, unknown>) =>
    auditLog().findMany({
      where: { action: 'quota.exceeded', ...where },
      select: {
        organizationId: true,
        actorKind: true,
        actorId: true,
        targetId: true,
        metadata: true,
      },
    });

  /** A new active account, and its context for commands. */
  async function account(): Promise<ResourceSecurityContext & { email: string }> {
    const id = uuidv7();
    const email = `${id}@example.com`;
    const hash = await fixture.app.get<PasswordHashing>(PASSWORD_HASHER).hash(fixture.password);
    await fixture.prisma.user.create({
      data: {
        id,
        email,
        passwordHash: hash.expose(),
        status: 'active',
        emailVerifiedAt: new Date(),
      },
    });
    return { userId: id, email, securityVersion: 0, ip: '192.0.2.10', userAgent: 'Quotas' };
  }

  beforeAll(async () => {
    fixture = await tenantHttpFixture([{ token: QUOTA_DEFAULTS, value: defaults }]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });
  afterEach(() => {
    defaults.organization = { ...UNLIMITED };
    defaults.ownedOrganizations = null;
    defaults.organizationsPerNetworkPerDay = null;
  });

  it('shows each quota and its usage to the members of the organization, and to no one else', async () => {
    const response = await fixture.get(`${fixture.root}/usage`, 'environmentViewer').expect(200);
    expect(response.body).toEqual({
      quotas: [
        { quota: 'servers', used: 0, limit: null, remaining: null },
        { quota: 'registry', used: 0, limit: null, remaining: null },
        { quota: 'logs', used: 0, limit: null, remaining: null },
        { quota: 'deployments', used: 0, limit: null, remaining: null },
        // This very request is counted.
        { quota: 'api_requests', used: 1, limit: null, remaining: null },
      ],
    });
    await fixture.get(`${fixture.root}/usage`, 'outsider').expect(404);
    // The installation's default and the organization's own limit.
    defaults.organization = { ...UNLIMITED, servers: 3, deployments: 30 };
    await override(fixture.organizationId, 'servers', 5);
    try {
      const limited = await fixture.get(`${fixture.root}/usage`, 'member').expect(200);
      expect((limited.body as { quotas: unknown[] }).quotas.slice(0, 4)).toEqual([
        { quota: 'servers', used: 0, limit: 5, remaining: 5 },
        { quota: 'registry', used: 0, limit: null, remaining: null },
        { quota: 'logs', used: 0, limit: null, remaining: null },
        { quota: 'deployments', used: 0, limit: 30, remaining: 30 },
      ]);
    } finally {
      await override(fixture.organizationId, 'servers', null);
    }
  });

  it('refuses a deployment past the hour, audited once, and never a rollback (ADR 0037)', async () => {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'quota-api',
          build: { type: 'image', image: 'ghcr.io/acme/billing:1.4.2' },
          run: { port: 3000 },
        },
      })
      .expect(201);
    const application = `${fixture.environment}/applications/${(created.body as { id: string }).id}`;
    const finish = async (queued: Queued) => {
      await sql('UPDATE releases SET image_digest=$2 WHERE id=$1 AND image_digest IS NULL', [
        queued.release.id,
        `sha256:${'a'.repeat(64)}`,
      ]);
      await sql(
        "UPDATE deployments SET state='succeeded', finished_at=now(), updated_at=now() WHERE id=$1",
        [queued.deployment.id],
      );
    };
    await override(fixture.organizationId, 'deployments_per_hour', 2);
    try {
      const first = (await fixture.post(`${application}/deployments`, 'owner', {}).expect(201))
        .body as Queued;
      await finish(first);
      const second = (await fixture.post(`${application}/deployments`, 'owner', {}).expect(201))
        .body as Queued;
      await finish(second);
      for (let attempt = 0; attempt < 2; attempt++)
        await fixture
          .post(`${application}/deployments`, 'environmentAdmin', {})
          .expect(409)
          .expect((response) => {
            expect(response.body).toMatchObject({
              code: 'quota_exceeded',
              details: { quota: 'deployments', limit: 2, used: 2 },
            });
          });
      // A rollback is how a team repairs: never counted, never refused.
      const rollback = (
        await fixture
          .post(`${application}/deployments/${first.deployment.id}/rollback`, 'owner', {})
          .expect(201)
      ).body as Queued;
      await finish(rollback);
      // Nor does the API quota hold it, nor the reads that find its target.
      await override(fixture.organizationId, 'api_requests_per_minute', 1);
      fixture.app.get(QuotaLimits).forget(fixture.organizationId);
      try {
        const seconds = new Date().getUTCSeconds();
        if (seconds > 50)
          await new Promise((resolve) => setTimeout(resolve, (61 - seconds) * 1000));
        await fixture.get(fixture.root);
        await fixture.get(fixture.root).expect(429);
        await fixture.get(application).expect(200);
        await fixture.get(`${application}/deployments`).expect(200);
        await fixture.get(`${application}/releases`).expect(200);
        await fixture.get(`${application}/deployments/${second.deployment.id}`).expect(200);
        await fixture
          .post(`${application}/deployments/${second.deployment.id}/rollback`, 'owner', {})
          .expect(201);
        await fixture.get(fixture.root).expect(429);
      } finally {
        await override(fixture.organizationId, 'api_requests_per_minute', null);
        fixture.app.get(QuotaLimits).forget(fixture.organizationId);
      }
      expect(
        await refusals({
          organizationId: fixture.organizationId,
          metadata: { path: ['quota'], equals: 'deployments' },
        }),
      ).toEqual([
        {
          organizationId: fixture.organizationId,
          actorKind: 'user',
          actorId: fixture.actors.environmentAdmin.id,
          targetId: fixture.organizationId,
          metadata: { quota: 'deployments', limit: 2, used: 2 },
        },
      ]);
      const usage = await fixture.get(`${fixture.root}/usage`).expect(200);
      expect((usage.body as { quotas: unknown[] }).quotas[3]).toEqual({
        quota: 'deployments',
        used: 2,
        limit: 2,
        remaining: 0,
      });
      // The refused deployments left no release behind: two deployed, two rolled back.
      expect(
        await sql('SELECT count(*)::int AS releases FROM releases WHERE application_id=$1', [
          (created.body as { id: string }).id,
        ]),
      ).toEqual([{ releases: 4 }]);
    } finally {
      await override(fixture.organizationId, 'deployments_per_hour', null);
    }
  });

  it("refuses the organization's API requests past its minute with 429 and Retry-After, and no other's", async () => {
    // Away from the end of a minute, so the requests below fall in one.
    const seconds = new Date().getUTCSeconds();
    if (seconds > 45) await new Promise((resolve) => setTimeout(resolve, (61 - seconds) * 1000));
    await override(fixture.foreignId, 'api_requests_per_minute', 3);
    fixture.app.get(QuotaLimits).forget(fixture.foreignId);
    const foreign = `/api/v1/organizations/${fixture.foreignId}`;
    try {
      for (let request = 0; request < 3; request++) await fixture.get(foreign).expect(200);
      const refused = await fixture.get(foreign).expect(429);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect(refused.body).toMatchObject({
        status: 429,
        code: 'rate_limited',
        details: { quota: 'api_requests', limit: 3 },
      });
      await fixture.get(foreign).expect(429);
      // The organization next door is not affected.
      await fixture.get(fixture.root).expect(200);
      expect(await refusals({ organizationId: fixture.foreignId })).toEqual([
        expect.objectContaining({ metadata: { quota: 'api_requests', limit: 3 } }),
      ]);
    } finally {
      await override(fixture.foreignId, 'api_requests_per_minute', null);
      fixture.app.get(QuotaLimits).forget(fixture.foreignId);
    }
  });

  it('limits the organizations an account owns at creation, unless its own limit is higher (#708)', async () => {
    const organizations = fixture.app.get(OrganizationCommands);
    let creator = await account();
    const create = async (slug: string, ip = creator.ip) => {
      const result = await organizations.create(
        { ...creator, ip },
        { name: slug, slug },
        fixture.password,
        {},
      );
      // A creation rotates the creator's credentials.
      creator = { ...creator, securityVersion: creator.securityVersion + 1 };
      return result.organization.id;
    };
    // Unset, nothing changes: as many as it likes.
    await create('owned-1');
    defaults.ownedOrganizations = 2;
    await create('owned-2');
    await expect(create('owned-3')).rejects.toMatchObject({
      code: 'quota_exceeded',
      details: { quota: 'organizations_owned', limit: 2, used: 2 },
    });
    // Refused: nothing was created, and the creator's credentials did not change.
    expect(await sql('SELECT slug FROM organizations WHERE slug=$1', ['owned-3'])).toEqual([]);
    // The operator raises this account's own limit.
    await fixture.app
      .get(OwnershipLimits)
      .setOverride(creator.userId, 3, { kind: 'system' }, new Date());
    await create('owned-3');
    expect(await fixture.app.get(OwnershipLimits).allowance(creator.userId)).toEqual({
      owned: 3,
      limit: 3,
      remaining: 0,
    });
    // Two ways to gain ownership at once, with one place left: exactly one passes. Each holds the
    // account's lock; the later one counts what the first committed.
    const contender = await account();
    await fixture.app
      .get(OwnershipLimits)
      .setOverride(contender.userId, 1, { kind: 'system' }, new Date());
    const membershipId = uuidv7();
    await sql(
      "INSERT INTO memberships (id, organization_id, user_id, org_role, updated_at) VALUES ($1, $2, $3, 'member', now())",
      [membershipId, fixture.foreignId, contender.userId],
    );
    const results = await Promise.allSettled([
      organizations.create(contender, { name: 'Race', slug: 'race' }, fixture.password, {}),
      fixture.app
        .get(MembershipCommands)
        .setRole(fixture.owner, fixture.foreignId, membershipId, 'owner', fixture.password, {}),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(
      await sql(
        "SELECT count(*)::int AS owned FROM memberships WHERE user_id=$1 AND org_role='owner'",
        [contender.userId],
      ),
    ).toEqual([{ owned: 1 }]);
  });

  it('answers 409 quota_exceeded over HTTP, keeps the session, and audits the account once an hour', async () => {
    // The outsider owns nothing; its own limit is none.
    await fixture.app
      .get(OwnershipLimits)
      .setOverride(fixture.actors.outsider.id, 0, { kind: 'system' }, new Date());
    for (let attempt = 0; attempt < 2; attempt++) {
      // Password proofs of one account are spaced (SPEC 8.1): the second waits its turn.
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 1100));
      await fixture
        .post('/api/v1/organizations', 'outsider', {
          name: 'Refused',
          slug: 'refused-outsider',
          password: fixture.password.expose(),
        })
        .expect(409)
        .expect((response) => {
          expect(response.body).toMatchObject({
            code: 'quota_exceeded',
            details: { quota: 'organizations_owned', limit: 0, used: 0 },
          });
        });
    }
    const allowance = await fixture.get('/api/v1/account/organization-allowance', 'outsider');
    expect(allowance.status).toBe(200);
    expect(allowance.body).toEqual({ owned: 0, limit: 0, remaining: 0 });
    expect(await refusals({ targetId: fixture.actors.outsider.id })).toEqual([
      {
        organizationId: null,
        actorKind: 'user',
        actorId: fixture.actors.outsider.id,
        targetId: fixture.actors.outsider.id,
        metadata: { quota: 'organizations_owned', limit: 0, used: 0 },
      },
    ]);
    await fixture.app
      .get(OwnershipLimits)
      .setOverride(fixture.actors.outsider.id, 'default', { kind: 'system' }, new Date());
    const unlimited = await fixture.get('/api/v1/account/organization-allowance', 'outsider');
    expect(unlimited.body).toEqual({ owned: 0, limit: null, remaining: null });
    expect(
      await auditLog().findMany({
        where: {
          action: 'identity.organization_limit_changed',
          targetId: fixture.actors.outsider.id,
        },
        select: { actorKind: true, metadata: true },
      }),
    ).toEqual([
      { actorKind: 'system', metadata: { override: 0, previous: null } },
      { actorKind: 'system', metadata: { override: null, previous: 0 } },
    ]);
  });

  it('stops creations from one client network at its daily limit, and not from another (#708)', async () => {
    const organizations = fixture.app.get(OrganizationCommands);
    let creator = await account();
    const create = async (slug: string, ip: string) => {
      const result = await organizations.create(
        { ...creator, ip },
        { name: slug, slug },
        fixture.password,
        {},
      );
      creator = { ...creator, securityVersion: creator.securityVersion + 1 };
      return result;
    };
    defaults.organizationsPerNetworkPerDay = 2;
    await create('network-1', '2001:db8:aa:1::1');
    await create('network-2', '2001:db8:aa:1::2');
    await expect(create('network-3', '2001:db8:aa:1:ffff::3')).rejects.toMatchObject({
      code: 'rate_limited',
      details: { quota: 'organizations_per_network', limit: 2 },
    });
    await create('network-3', '2001:db8:aa:2::1');
    // The network is stored as a hash, never as an address.
    expect(JSON.stringify(await sql('SELECT * FROM quota_windows'))).not.toContain('2001:db8');
  });

  it('refuses ownership to an account at its limit, by role or transfer, once the change is authorized (#708)', async () => {
    const memberships = fixture.app.get(MembershipCommands);
    const limits = fixture.app.get(OwnershipLimits);
    await limits.setOverride(fixture.actors.member.id, 0, { kind: 'system' }, new Date());
    await limits.setOverride(fixture.actors.admin.id, 0, { kind: 'system' }, new Date());
    const owner = fixture.owner;
    await expect(
      memberships.setRole(
        owner,
        fixture.organizationId,
        fixture.actors.member.membershipId,
        'owner',
        fixture.password,
        {},
      ),
    ).rejects.toMatchObject({ code: 'quota_exceeded', details: { quota: 'organizations_owned' } });
    await expect(
      memberships.transferOwnership(
        owner,
        fixture.organizationId,
        fixture.actors.admin.membershipId,
        fixture.password,
        {},
      ),
    ).rejects.toMatchObject({ code: 'quota_exceeded' });
    // A change refused anyway answers as before: an admin cannot make an owner.
    const adminContext = {
      userId: fixture.actors.admin.id,
      securityVersion: 0,
      ip: '127.0.0.1',
      userAgent: 'Quotas',
    };
    await expect(
      memberships.setRole(
        adminContext,
        fixture.organizationId,
        fixture.actors.member.membershipId,
        'owner',
        fixture.password,
        {},
      ),
    ).rejects.toMatchObject({ code: 'resource_not_found' });
    expect(
      await sql(
        "SELECT count(*)::int AS owners FROM memberships WHERE organization_id=$1 AND org_role='owner'",
        [fixture.organizationId],
      ),
    ).toEqual([{ owners: 1 }]);
    // Raised, the role change passes.
    await limits.setOverride(fixture.actors.member.id, 1, { kind: 'system' }, new Date());
    await expect(
      memberships.setRole(
        owner,
        fixture.organizationId,
        fixture.actors.member.membershipId,
        'owner',
        fixture.password,
        {},
      ),
    ).resolves.toMatchObject({ value: { orgRole: 'owner' } });
  });

  it('keeps overrides, measures and windows under the restricted login and its row security', async () => {
    const store = fixture.app.get<QuotaStore>(QUOTA_STORE);
    const transaction = fixture.app.get<QuotaTransaction>(QUOTA_TRANSACTION);
    const accounts = fixture.app.get<AccountLimitStore>(ACCOUNT_LIMIT_STORE);
    const organizationId = fixture.foreignId;
    const tenant = <T>(work: () => Promise<T>) => transaction.runTenant(organizationId, work);
    expect(
      await tenant(() => store.setOverride(organizationId, 'registry', 5 * 1024 ** 3, new Date())),
    ).toBeNull();
    expect(
      await tenant(() => store.setOverride(organizationId, 'registry', null, new Date())),
    ).toBe(5 * 1024 ** 3);
    expect(await tenant(() => store.overrides(organizationId))).toEqual({});
    // A later measure is never replaced by an earlier one.
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 18, 21, minute));
    await tenant(() => store.setRegistryBytes(organizationId, 700, at(10)));
    await tenant(() => store.setRegistryBytes(organizationId, 100, at(5)));
    // Log bytes add up within a day, and a new day starts again; an earlier day is ignored.
    await tenant(() => store.addLogBytes(organizationId, '2026-12-18', 10, at(1)));
    await tenant(() => store.addLogBytes(organizationId, '2026-12-18', 15, at(2)));
    expect(await tenant(() => store.usage(organizationId))).toMatchObject({
      registryBytes: 700,
      registryMeasuredAt: at(10),
      logDay: '2026-12-18',
      logBytes: 25,
    });
    expect(await tenant(() => store.logVolumeReached(organizationId, '2026-12-18', at(3)))).toBe(
      true,
    );
    expect(await tenant(() => store.logVolumeReached(organizationId, '2026-12-18', at(4)))).toBe(
      false,
    );
    await tenant(() => store.addLogBytes(organizationId, '2026-12-19', 5, at(5)));
    await tenant(() => store.addLogBytes(organizationId, '2026-12-18', 99, at(6)));
    expect(await tenant(() => store.usage(organizationId))).toMatchObject({
      logDay: '2026-12-19',
      logBytes: 5,
      logVolumeReachedAt: at(3),
    });
    expect(await tenant(() => store.logVolumeReached(organizationId, '2026-12-19', at(7)))).toBe(
      true,
    );
    // Another organization's scope sees none of it.
    expect(
      await transaction.runTenant(fixture.organizationId, () => store.usage(organizationId)),
    ).toBeUndefined();
    // An account's own limit; no account, no row.
    await expect(accounts.setOverride(uuidv7(), 3, new Date())).rejects.toMatchObject({
      code: 'account_not_found',
    });
    await expect(
      fixture.app.get(OwnershipLimits).setOverride('not-an-id', 3, { kind: 'system' }),
    ).rejects.toMatchObject({ code: 'account_not_found' });
    // An organization that does not exist has no quota to set.
    await expect(
      fixture.app.get(OrganizationQuotas).setOverride(uuidv7(), 'servers', 1, { kind: 'system' }),
    ).rejects.toMatchObject({ code: 'organization_not_found' });
    // Set through the operator's path: audited in the organization's log.
    await fixture.app
      .get(OrganizationQuotas)
      .setOverride(organizationId, 'logs', 1024, { kind: 'system' });
    expect(await tenant(() => store.overrides(organizationId))).toEqual({ logs: 1024 });
    expect(
      await auditLog().findMany({
        where: { organizationId, action: 'organization.quota_changed' },
        select: { metadata: true },
      }),
    ).toEqual([{ metadata: { quota: 'logs', override: 1024, previous: null } }]);
  });
});
