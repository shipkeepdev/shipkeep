import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { tenantHttpFixture, type TenantActor } from '../../testing/tenant-http';
import { ConfirmationCommands } from '../confirmations/application/confirmation-commands';
import { ApiTokenCommands } from '../identity/application/api-token-commands';
import { MfaCommands } from '../identity/application/mfa-commands';
import { cookiePolicy } from '../identity/interface/session-http';
import { AppConfig } from '../../platform/config/app-config';

import { AccountDeletion } from './application/account-deletion';
import { PurgeRunner } from './application/purge-runner';
import { PurgeWorker } from './infrastructure/purge-worker';

/**
 * Deleting an account (ADR 0037, section 8, #709) against PostgreSQL, through the restricted
 * runtime login: the request, its refusals, keeping the account, and the purge function, which
 * alone changes audit rows.
 */
describe('account deletion against PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let origin: string;
  const DAY = 24 * 3600 * 1000;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    origin = new URL(fixture.app.get(AppConfig).get('API_PUBLIC_URL')).origin;
  });
  afterAll(async () => {
    // Either may be missing when the fixture itself failed to start.
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    // Every step here is a credential proof: separate them from the limits' own tests.
    await admin.query('DELETE FROM identity_throttles');
  });

  const context = (actor: TenantActor, securityVersion = 0) => ({
    userId: fixture.actors[actor].id,
    securityVersion,
    ip: '127.0.0.1',
    userAgent: 'Account deletion spec',
  });
  const confirm = (actor: TenantActor, name = fixture.actors[actor].email) =>
    fixture.post('/api/v1/auth/confirmations', actor, {
      action: 'account.delete',
      target: fixture.actors[actor].id,
      name,
    });
  const confirmation = async (actor: TenantActor): Promise<string> => {
    const response = await confirm(actor).expect(201);
    return (response.body as { token: string }).token;
  };
  const status = async (actor: TenantActor) =>
    (
      await admin.query<{ status: string; purge_at: Date | null }>(
        'SELECT status, purge_at FROM users WHERE id = $1',
        [fixture.actors[actor].id],
      )
    ).rows.at(0);
  /** Credential attempts on one account are spaced out: the steps of a test are not an attack. */
  const unthrottle = () => admin.query('DELETE FROM identity_throttles');
  const dueNow = (actor: TenantActor) =>
    // Seven days later.
    admin.query(
      `UPDATE users SET deletion_requested_at = now() - interval '7 days',
         purge_at = now() - interval '1 second' WHERE id = $1`,
      [fixture.actors[actor].id],
    );

  it('confirms only the account itself, for its exact address', async () => {
    await confirm('member', fixture.actors.member.email.toUpperCase()).expect(400);
    await fixture
      .post('/api/v1/auth/confirmations', 'member', {
        action: 'account.delete',
        target: fixture.actors.admin.id,
        name: fixture.actors.admin.email,
      })
      .expect(404);
    // A tenant action is never confirmed on the account's route, nor the reverse.
    await fixture
      .post('/api/v1/auth/confirmations', 'member', {
        action: 'node.remove',
        target: fixture.actors.member.id,
        name: fixture.actors.member.email,
      })
      .expect(400);
    await fixture
      .post(`${fixture.root}/confirmations`, 'owner', {
        action: 'account.delete',
        target: fixture.actors.owner.id,
        name: fixture.actors.owner.email,
      })
      .expect(400);
  });

  it('refuses a sole owner and names the organizations to hand over or delete', async () => {
    const token = await confirmation('owner');
    const refused = await fixture
      .post('/api/v1/auth/account/delete', 'owner', {
        password: fixture.password.expose(),
        confirmation: token,
      })
      .expect(409);
    expect(refused.body).toMatchObject({ code: 'account_sole_owner' });
    const named = (refused.body as { details: { organizations: { slug: string }[] } }).details
      .organizations;
    expect(named.map((organization) => organization.slug).sort()).toEqual(['foreign', 'tenant']);
    expect(await status('owner')).toEqual({ status: 'active', purge_at: null });
    // Nothing was spent: the same confirmation still works once the refusal is lifted.
    const used = await admin.query<{ used_at: Date | null }>(
      'SELECT used_at FROM confirmation_tokens WHERE user_id = $1',
      [fixture.actors.owner.id],
    );
    expect(used.rows.map((row) => row.used_at)).toEqual([null]);
  });

  it('refuses a deletion without its confirmation or its password', async () => {
    const password = fixture.password.expose();
    await fixture.post('/api/v1/auth/account/delete', 'member', { password }).expect(400);
    // Another account's confirmation, and one for this account but already spent, are refused.
    const foreign = await confirmation('admin');
    await unthrottle();
    await fixture
      .post('/api/v1/auth/account/delete', 'member', { password, confirmation: foreign })
      .expect(400);
    const token = await confirmation('member');
    await unthrottle();
    await fixture
      .post('/api/v1/auth/account/delete', 'member', {
        password: 'not the account password',
        confirmation: token,
      })
      .expect(401);
    expect(await status('member')).toEqual({ status: 'active', purge_at: null });
  });

  it('refuses a deletion without the second factor of an account that has one', async () => {
    const mfa = fixture.app.get(MfaCommands);
    const viewer = context('projectViewer');
    const setup = await mfa.setup(viewer, fixture.password);
    const { TOTP, Secret: OtpSecret } = await import('otpauth');
    const code = new TOTP({
      secret: OtpSecret.fromBase32(setup.secret.expose()),
      digits: 6,
      period: 30,
      algorithm: 'SHA1',
    }).generate();
    const enabled = await mfa.enable(viewer, fixture.password, new Secret(code));
    const rotated = context('projectViewer', viewer.securityVersion + 1);
    const deletion = fixture.app.get(AccountDeletion);
    const issue = async () =>
      (
        await fixture.app.get(ConfirmationCommands).issueForAccount(rotated, {
          action: 'account.delete',
          target: rotated.userId,
          typedName: fixture.actors.projectViewer.email,
        })
      ).token;
    await expect(
      deletion.request(rotated, fixture.password, {}, await issue()),
    ).rejects.toMatchObject({ name: 'AuthenticationError' });
    expect(await status('projectViewer')).toMatchObject({ status: 'active' });
    const [recovery] = enabled.recoveryCodes;
    const { purgeAt } = await deletion.request(
      rotated,
      fixture.password,
      { recovery },
      await issue(),
    );
    expect(purgeAt.getTime()).toBeGreaterThan(Date.now() + 7 * DAY - 60_000);
    expect(await status('projectViewer')).toMatchObject({ status: 'deleting' });
  });

  it('makes the account deleting at once, and none of its credentials works', async () => {
    const member = context('member');
    const apiToken = await fixture.app.get(ApiTokenCommands).create(
      member,
      {
        name: 'cli',
        scopes: [{ permission: 'profile.read' }],
        expiresAt: new Date(Date.now() + DAY),
      },
      fixture.password,
      {},
    );
    const bearer = `Bearer ${apiToken.token.expose()}`;
    await fixture.http().get('/api/v1/auth/session').set('Authorization', bearer).expect(200);
    await fixture.get('/api/v1/auth/session', 'member').expect(200);

    const before = Date.now();
    const accepted = await fixture
      .post('/api/v1/auth/account/delete', 'member', {
        password: fixture.password.expose(),
        confirmation: await confirmation('member'),
      })
      .expect(202);
    const purgeAt = new Date((accepted.body as { purgeAt: string }).purgeAt).getTime();
    expect(purgeAt).toBeGreaterThanOrEqual(before + 7 * DAY);
    expect(purgeAt).toBeLessThan(Date.now() + 7 * DAY + 1000);
    // The browser's session cookies are cleared.
    expect((accepted.headers['set-cookie'] as unknown as string[]).join('\n')).toContain(
      'Expires=Thu, 01 Jan 1970',
    );
    expect(await status('member')).toMatchObject({ status: 'deleting' });

    await fixture.get('/api/v1/auth/session', 'member').expect(401);
    await fixture.http().get('/api/v1/auth/session').set('Authorization', bearer).expect(401);
    // Signing in says when the purge runs, and only after the right password.
    await fixture
      .http()
      .post('/api/v1/auth/login')
      .set('Origin', origin)
      .send({ email: fixture.actors.member.email, password: 'not the account password' })
      .expect(401);
    await unthrottle();
    const login = await fixture
      .http()
      .post('/api/v1/auth/login')
      .set('Origin', origin)
      .send({ email: fixture.actors.member.email, password: fixture.password.expose() })
      .expect(409);
    expect(login.body).toMatchObject({
      code: 'account_deleting',
      details: { purgeAt: new Date(purgeAt).toISOString() },
    });
    const events = await auditLog().findMany({
      where: { targetId: fixture.actors.member.id, action: 'identity.deletion_requested' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.organizationId).toBeNull();
  });

  it('keeps the account with its password, and signs it in', async () => {
    const keep = (password: string) =>
      fixture
        .http()
        .post('/api/v1/auth/account/keep')
        .set('Origin', origin)
        .send({ email: fixture.actors.member.email, password });
    await keep('not the account password').expect(401);
    await unthrottle();
    const kept = await keep(fixture.password.expose()).expect(200);
    expect(await status('member')).toEqual({ status: 'active', purge_at: null });
    const cookie =
      (kept.headers['set-cookie'] as unknown as string[]).join('\n').split(';')[0] ?? '';
    expect(cookie.startsWith(`${cookiePolicy(origin).name}=`)).toBe(true);
    await fixture.http().get('/api/v1/auth/session').set('Cookie', cookie).expect(200);
    // Nothing left to keep.
    await unthrottle();
    await keep(fixture.password.expose()).expect(401);
    const actions = (
      await auditLog().findMany({
        where: { targetId: fixture.actors.member.id },
        orderBy: { id: 'asc' },
      })
    ).map((event) => event.action);
    expect(actions.slice(-2)).toEqual(['identity.deletion_cancelled', 'identity.logged_in']);
  });

  it('lets the runtime role purge only what is due, and change no audit row itself', async () => {
    const viewer = fixture.actors.environmentViewer.id;
    const purge = (id: string) =>
      fixture.prisma.$queryRaw`SELECT shipkeep_purge('account', ${id}::uuid)`;
    // Active, unknown, and deleting but not due yet.
    await expect(purge(viewer)).rejects.toThrow();
    await expect(purge(uuidv7())).rejects.toThrow();
    await admin.query(
      `UPDATE users SET status = 'deleting', deletion_requested_at = now() - interval '6 days',
         purge_at = now() + interval '1 day' WHERE id = $1`,
      [viewer],
    );
    await expect(purge(viewer)).rejects.toThrow();
    await expect(
      fixture.prisma.$queryRaw`SELECT shipkeep_purge('organization', ${viewer}::uuid)`,
    ).rejects.toThrow();
    // Its steps are the owner's alone, and audit rows stay out of the runtime role's reach.
    await expect(
      fixture.prisma.$queryRaw`SELECT shipkeep_purge_account(${viewer}::uuid)`,
    ).rejects.toThrow();
    await expect(fixture.prisma.$executeRaw`UPDATE audit_events SET ip = NULL`).rejects.toThrow();
    await expect(fixture.prisma.$executeRaw`DELETE FROM audit_events`).rejects.toThrow();
    expect(await status('environmentViewer')).toMatchObject({ status: 'deleting' });
    await admin.query(
      `UPDATE users SET status = 'active', deletion_requested_at = NULL, purge_at = NULL
       WHERE id = $1`,
      [viewer],
    );
  });

  it('purges the account and leaves a pseudonym in the organizations it acted in', async () => {
    const actor = 'projectDeveloper';
    const { id: userId, email } = fixture.actors[actor];
    await admin.query(`UPDATE users SET display_name = 'Ada Lovelace' WHERE id = $1`, [userId]);
    // A deployment it started is under way when it asks: the deployment stays, without it.
    const applicationId = uuidv7();
    const releaseId = uuidv7();
    const deploymentId = uuidv7();
    const sha = 'a'.repeat(64);
    await admin.query(
      `INSERT INTO applications (id, organization_id, project_id, environment_id, name, source,
         config, config_sha, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'web', 'image', '{}', $5, $6, now(), now())`,
      [
        applicationId,
        fixture.organizationId,
        fixture.projectId,
        fixture.environmentId,
        sha,
        userId,
      ],
    );
    await admin.query(
      `INSERT INTO releases (id, organization_id, application_id, number, image, config,
         config_sha, created_at)
       VALUES ($1, $2, $3, 1, 'example.com/web:1', '{}', $4, now())`,
      [releaseId, fixture.organizationId, applicationId, sha],
    );
    await admin.query(
      `INSERT INTO deployments (id, organization_id, application_id, release_id, state, plan_build,
         plan_release, trigger, actor_id, started_at, updated_at)
       VALUES ($1, $2, $3, $4, 'building', false, true, 'manual', $5, now(), now())`,
      [deploymentId, fixture.organizationId, applicationId, releaseId, userId],
    );
    // What it did in its organization, and in another it left long ago.
    const insertEvent = (organizationId: string | null, metadata: object, targetId = uuidv7()) =>
      admin.query(
        `INSERT INTO audit_events (id, organization_id, actor_kind, actor_id, ip, action,
           target_type, target_id, metadata, created_at)
         VALUES ($1, $2, 'user', $3, '198.51.100.7', 'project.updated', 'project', $4, $5, now())`,
        [uuidv7(), organizationId, userId, targetId, JSON.stringify(metadata)],
      );
    await insertEvent(fixture.organizationId, {
      by: email,
      note: `asked by ${email.toUpperCase()}`,
      name: 'Ada Lovelace',
      nested: [{ userId }, `user:${userId}`],
      kept: 'production',
    });
    await insertEvent(fixture.foreignId, { userId });
    // An event of another account's that names it.
    await admin.query(
      `INSERT INTO audit_events (id, organization_id, actor_kind, actor_id, ip, action,
         target_type, target_id, metadata, created_at)
       VALUES ($1, NULL, 'user', $2, '198.51.100.8', 'identity.permissions_changed', 'user', $3,
         $4, now())`,
      [
        uuidv7(),
        fixture.actors.owner.id,
        fixture.actors.owner.id,
        JSON.stringify({ subject: userId }),
      ],
    );

    // Its own limit on the organizations it may own (#708).
    await admin.query(
      `INSERT INTO account_limits (user_id, owned_organizations, updated_at) VALUES ($1, 5, now())`,
      [userId],
    );
    // The terms it accepted, and a DPA it accepted for its organization (#711).
    await admin.query(
      `INSERT INTO legal_acceptances (id, user_id, organization_id, document, version, accepted_at)
       VALUES ($1, $3, NULL, 'terms', '1', now()), ($2, $3, $4, 'dpa', '1', now())`,
      [uuidv7(), uuidv7(), userId, fixture.organizationId],
    );
    const deletion = fixture.app.get(AccountDeletion);
    const developer = context(actor);
    await deletion.request(
      developer,
      fixture.password,
      {},
      (
        await fixture.app.get(ConfirmationCommands).issueForAccount(developer, {
          action: 'account.delete',
          target: userId,
          typedName: email,
        })
      ).token,
    );
    const membershipId = fixture.actors[actor].membershipId;
    // Not due yet: nothing runs.
    expect((await fixture.app.get(PurgeRunner).run()).purged).toBe(0);
    await dueNow(actor);
    expect(await fixture.app.get(PurgeRunner).run()).toMatchObject({ purged: 1, failed: 0 });

    // Every row of the account is gone.
    for (const table of [
      'users',
      'user_sessions',
      'api_tokens',
      'identity_tokens',
      'user_mfa',
      'memberships',
      'confirmation_tokens',
      'account_limits',
      'legal_acceptances',
    ]) {
      const column = table === 'users' ? 'id' : 'user_id';
      const left = await admin.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [userId]);
      expect([table, left.rowCount]).toEqual([table, 0]);
    }
    expect(
      (await admin.query('SELECT 1 FROM role_bindings WHERE membership_id = $1', [membershipId]))
        .rowCount,
    ).toBe(0);
    // The deployment stays, started by a pseudonym.
    const deployment = await admin.query<{ actor_id: string; state: string }>(
      'SELECT actor_id, state FROM deployments WHERE id = $1',
      [deploymentId],
    );
    expect(deployment.rows[0]?.state).toBe('building');
    const tenantPseudonym = deployment.rows[0]?.actor_id;
    expect(tenantPseudonym).toMatch(/^[0-9a-f-]{36}$/);
    expect(tenantPseudonym).not.toBe(userId);

    // No audit row holds its id, its address, its name or an IP it acted from, but the proof of
    // the erasure, which names its former id.
    const all = await auditLog().findMany();
    const dump = JSON.stringify(all.filter((event) => event.action !== 'identity.account_deleted'));
    expect(dump).not.toContain(userId);
    expect(dump.toLowerCase()).not.toContain(email.toLowerCase());
    expect(dump).not.toContain('Ada Lovelace');
    expect(dump).not.toContain('198.51.100.7');
    // In its organization, a pseudonym of the organization's own; another in the other one.
    const tenantEvents = all.filter(
      (event) =>
        event.organizationId === fixture.organizationId && event.action === 'project.updated',
    );
    expect(tenantEvents.map((event) => [event.actorId, event.ip])).toEqual([
      [tenantPseudonym, null],
    ]);
    expect(tenantEvents[0]?.metadata).toEqual({
      by: null,
      note: null,
      name: null,
      nested: [{ userId: tenantPseudonym }, `user:${tenantPseudonym}`],
      kept: 'production',
    });
    const foreignEvent = all.find(
      (event) => event.organizationId === fixture.foreignId && event.action === 'project.updated',
    );
    expect(foreignEvent?.actorId).toMatch(/^[0-9a-f-]{36}$/);
    expect(foreignEvent?.actorId).not.toBe(tenantPseudonym);
    expect(foreignEvent?.metadata).toEqual({ userId: foreignEvent?.actorId });
    // Its membership's removal, audited in its organization.
    const removed = all.filter(
      (event) => event.action === 'membership.removed' && event.targetId === membershipId,
    );
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({
      organizationId: fixture.organizationId,
      actorKind: 'system',
      metadata: { userId: tenantPseudonym, reason: 'account_deleted' },
    });
    // Its account events go, but one: proof of the erasure, with no personal data.
    const deleted = all.filter((event) => event.action === 'identity.account_deleted');
    expect(deleted.filter((event) => event.metadata && Object.keys(event.metadata).length)).toEqual(
      [],
    );
    expect(
      deleted
        .filter((event) => event.targetId === userId)
        .map((event) => [event.organizationId, event.actorKind, event.actorId, event.ip]),
    ).toEqual([[null, 'system', null, null]]);
    // Of its account events, only that proof is left.
    expect(
      all.filter((event) => event.organizationId === null && event.targetId === userId),
    ).toHaveLength(1);
    // Another account's event keeps its own history, naming the deleted one by a pseudonym.
    const other = all.find((event) => event.action === 'identity.permissions_changed');
    expect(other?.actorId).toBe(fixture.actors.owner.id);
    expect(other?.ip).toBe('198.51.100.8');
    expect((other?.metadata as { subject: string }).subject).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('waits while it alone owns an organization, which keeps its last other owner', async () => {
    // The admin becomes a second owner, then asks for its deletion: allowed, the owner remains.
    await admin.query(`UPDATE memberships SET org_role = 'owner' WHERE id = $1`, [
      fixture.actors.admin.membershipId,
    ]);
    const adminContext = context('admin');
    await fixture.app.get(AccountDeletion).request(
      adminContext,
      fixture.password,
      {},
      (
        await fixture.app.get(ConfirmationCommands).issueForAccount(adminContext, {
          action: 'account.delete',
          target: adminContext.userId,
          typedName: fixture.actors.admin.email,
        })
      ).token,
    );
    // The other owner cannot step down now: a deleting owner holds nothing once purged.
    const owner = fixture.actors.owner;
    const stepDown = await fixture
      .post(`${fixture.root}/members/${owner.membershipId}/remove`, 'owner', {
        password: fixture.password.expose(),
      })
      .expect(409);
    expect(stepDown.body).toMatchObject({ code: 'last_organization_owner' });
    // Were the other owner gone anyway, the purge waits instead of leaving the organization bare.
    await admin.query(`UPDATE memberships SET org_role = 'admin' WHERE id = $1`, [
      owner.membershipId,
    ]);
    await dueNow('admin');
    expect(await fixture.app.get(PurgeRunner).run()).toMatchObject({ purged: 0, waiting: 1 });
    expect(await status('admin')).toMatchObject({ status: 'deleting' });
    await admin.query(`UPDATE memberships SET org_role = 'owner' WHERE id = $1`, [
      owner.membershipId,
    ]);
    expect(await fixture.app.get(PurgeRunner).run()).toMatchObject({ purged: 1, waiting: 0 });
    expect(await status('admin')).toBeUndefined();
  });

  it('never both keeps and purges an account asked at the same moment', async () => {
    const actor = 'environmentDeveloper';
    const developer = context(actor);
    await fixture.app.get(AccountDeletion).request(
      developer,
      fixture.password,
      {},
      (
        await fixture.app.get(ConfirmationCommands).issueForAccount(developer, {
          action: 'account.delete',
          target: developer.userId,
          typedName: fixture.actors[actor].email,
        })
      ).token,
    );
    await dueNow(actor);
    const [purge, keep] = await Promise.allSettled([
      fixture.app.get(PurgeRunner).run(),
      fixture
        .http()
        .post('/api/v1/auth/account/keep')
        .set('Origin', origin)
        .send({ email: fixture.actors[actor].email, password: fixture.password.expose() }),
    ]);
    if (purge.status !== 'fulfilled' || keep.status !== 'fulfilled')
      throw new Error('a concurrent step failed');
    const kept = keep.value.status === 200;
    expect(purge.value.purged + (kept ? 1 : 0)).toBe(1);
    expect(await status(actor)).toEqual(kept ? { status: 'active', purge_at: null } : undefined);
  });

  it('purges again at start after a restore from an archive taken during the grace period', async () => {
    // A restored database holds the `deleting` state of a request older than its purge.
    const actor = 'environmentViewer';
    await admin.query(
      `UPDATE users SET status = 'deleting', deletion_requested_at = now() - interval '8 days',
         purge_at = now() - interval '1 hour' WHERE id = $1`,
      [fixture.actors[actor].id],
    );
    await fixture.app.get(PurgeWorker).start();
    const deadline = Date.now() + 20_000;
    while ((await status(actor)) && Date.now() < deadline)
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
    expect(await status(actor)).toBeUndefined();
  });

  it('exports the account without a secret, a token or a hash, one export an hour', async () => {
    const actor = 'environmentAdmin';
    const { id: userId, email } = fixture.actors[actor];
    const created = await fixture.app.get(ApiTokenCommands).create(
      context(actor),
      {
        name: 'deploy-bot',
        scopes: [{ permission: 'profile.read' }],
        expiresAt: new Date(Date.now() + DAY),
      },
      fixture.password,
      {},
    );
    // The terms it accepted (#711), and a DPA accepted for its organization, which is not its own.
    await admin.query(
      `INSERT INTO legal_acceptances (id, user_id, organization_id, document, version, accepted_at)
       VALUES ($1, $3, NULL, 'terms', '2026-12-18', '2026-12-18T10:00:00Z'),
         ($2, $3, $4, 'dpa', '1.0', now())`,
      [uuidv7(), uuidv7(), userId, fixture.organizationId],
    );
    const exportAccount = (password: string) =>
      fixture.post('/api/v1/auth/account/export', actor, { password });
    await exportAccount('not the account password').expect(401);
    await unthrottle();
    const response = await exportAccount(fixture.password.expose())
      .buffer(true)
      .parse((res, callback) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => {
          callback(null, text);
        });
      })
      .expect(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.headers['content-disposition']).toMatch(
      /^attachment; filename="shipkeep-account-\d{4}-\d{2}-\d{2}\.json"$/,
    );
    const text = response.body as string;
    const document = JSON.parse(text) as {
      account: { id: string; email: string };
      sessions: { ip: string; browser: unknown }[];
      apiTokens: { name: string; scopes: unknown }[];
      memberships: { organizationSlug: string; role: string }[];
      legalAcceptances: { document: string; version: string; acceptedAt: string }[];
      events: { action: string }[];
      notIncluded: Record<string, string>;
    };
    expect(document.account).toMatchObject({ id: userId, email });
    expect(document.sessions.length).toBeGreaterThan(0);
    expect(document.sessions[0]).toHaveProperty('browser');
    expect(document.apiTokens.map((token) => token.name)).toEqual(['deploy-bot']);
    expect(document.memberships).toEqual([
      expect.objectContaining({ organizationSlug: 'tenant', role: 'member' }),
    ]);
    expect(document.legalAcceptances).toEqual([
      { document: 'terms', version: '2026-12-18', acceptedAt: '2026-12-18T10:00:00.000Z' },
    ]);
    expect(document.events.map((event) => event.action)).toEqual(
      expect.arrayContaining([
        'identity.logged_in',
        'identity.api_token_created',
        'identity.exported',
      ]),
    );
    expect(Object.keys(document.notIncluded).sort()).toEqual([
      'images',
      'legalTexts',
      'logs',
      'metrics',
      'secrets',
      'volumes',
    ]);
    // No secret material of the account, whatever its form.
    const stored = await admin.query<{ value: string }>(
      `SELECT password_hash AS value FROM users WHERE id = $1
       UNION ALL SELECT token_hash FROM api_tokens WHERE user_id = $1
       UNION ALL SELECT token_hash FROM user_sessions WHERE user_id = $1
       UNION ALL SELECT csrf_hash FROM user_sessions WHERE user_id = $1`,
      [userId],
    );
    expect(stored.rows.length).toBeGreaterThan(3);
    for (const { value } of stored.rows) expect(text).not.toContain(value);
    expect(text).not.toContain(created.token.expose());
    // One export an hour, and nothing spent by the refusal.
    await unthrottle();
    const again = await exportAccount(fixture.password.expose()).expect(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(3500);
    const exported = await auditLog().findMany({
      where: { targetId: userId, action: 'identity.exported' },
    });
    expect(exported).toHaveLength(1);
  });

  it('gives each table under row security the purge function its policy', async () => {
    const missing = await admin.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
         AND NOT EXISTS (SELECT 1 FROM pg_policies p
           WHERE p.schemaname = 'public' AND p.tablename = c.relname
             AND p.policyname = 'shipkeep_purge')`,
    );
    expect(missing.rows).toEqual([]);
  });
});
