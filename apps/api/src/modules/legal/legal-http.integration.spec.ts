import type { Server } from 'node:http';

import { type LegalSettings, Secret } from '@shipkeep/domain';
import { Client } from 'pg';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';

import { AppConfig } from '../../platform/config/app-config';
import { PrismaService } from '../../platform/prisma/prisma.service';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { integrationApp } from '../../testing/integration-app';
import { ApiTokenCommands } from '../identity/application/api-token-commands';
import {
  IDENTITY_MAILER,
  type IdentityMailer,
  PASSWORD_HASHER,
  type PasswordHashing,
} from '../identity/application/identity-ports';
import { SessionCommands } from '../identity/application/session-commands';
import { TermsAcceptanceCommands } from '../identity/application/terms-acceptance-commands';
import { cookiePolicy } from '../identity/interface/session-http';

import { LEGAL_SETTINGS, type LegalSettingsSource } from './application/legal-store';

const TERMS = 'https://legal.example.com/terms/';
const PRIVACY = 'https://legal.example.com/privacy/';
const DPA = 'https://legal.example.com/dpa/';
const terms = (version: string) =>
  ({ document: 'terms', url: `${TERMS}${version}`, version }) as const;
const privacy = (version: string) =>
  ({ document: 'privacy', url: `${PRIVACY}${version}`, version }) as const;
const dpa = (version: string) => ({ document: 'dpa', url: `${DPA}${version}`, version }) as const;

interface Browser {
  readonly userId: string;
  readonly email: string;
  cookie: string;
  csrf: string;
}

/**
 * ADR 0037, section 9 (#711): terms, privacy policy and DPA, accepted by version, over HTTP and
 * against PostgreSQL with the restricted runtime role. The installation's documents change during
 * the file through a settings source, as an operator changes a version between two restarts.
 */
describe('legal acceptance over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof integrationApp>>;
  let prisma: PrismaService;
  let admin: Client;
  let origin: string;
  let hash: Secret;
  let settings: LegalSettings = {};
  const source: LegalSettingsSource = { current: () => settings };
  const password = new Secret('legal acceptance fixture passphrase');
  const mailer: IdentityMailer = { enabled: true, send: () => Promise.resolve() };
  const http = () => request(fixture.app.getHttpServer() as Server);
  const get = (path: string, browser: Browser) =>
    http().get(`/api/v1${path}`).set('Cookie', browser.cookie);
  const post = (path: string, browser: Browser, body: object = {}) =>
    http()
      .post(`/api/v1${path}`)
      .set('Origin', origin)
      .set('Cookie', browser.cookie)
      .set('X-Shipkeep-CSRF', browser.csrf)
      .send(body);
  const register = (email: string, body: object = {}) =>
    http()
      .post('/api/v1/auth/register')
      .set('Origin', origin)
      .send({ email, password: password.expose(), ...body });
  const resetLimits = () => prisma.identityThrottle.deleteMany();
  const rows = async (column: 'user_id' | 'organization_id', id: string) =>
    (
      await admin.query<{ document: string; version: string; user_id: string }>(
        `SELECT document, version, user_id FROM legal_acceptances WHERE ${column}=$1 ORDER BY accepted_at, version`,
        [id],
      )
    ).rows;

  /** An active account, as one created on the server is (ADR 0020), signed in from a browser. */
  async function account(): Promise<Browser> {
    const userId = uuidv7();
    const email = `${userId}@example.com`;
    await prisma.user.create({
      data: {
        id: userId,
        email,
        passwordHash: hash.expose(),
        status: 'active',
        emailVerifiedAt: new Date(),
      },
    });
    const grant = await fixture.app
      .get(SessionCommands)
      .login({ email, password, ip: '127.0.0.1', userAgent: 'Legal HTTP' });
    return {
      userId,
      email,
      cookie: `${cookiePolicy(origin).name}=${grant.token.expose()}`,
      csrf: grant.csrf.expose(),
    };
  }

  /** Organization creation rotates the session: the browser keeps the new cookies. */
  function rotated(browser: Browser, response: request.Response): void {
    const policy = cookiePolicy(origin);
    const pairs = (response.headers['set-cookie'] as unknown as string[]).map(
      (value) => value.split(';')[0] ?? '',
    );
    const session = pairs.find((value) => value.startsWith(`${policy.name}=`));
    const proof = pairs.find((value) => value.startsWith(`${policy.csrfName}=`));
    if (!session || !proof) throw new Error('Missing fixture cookies.');
    browser.cookie = session;
    browser.csrf = proof.slice(policy.csrfName.length + 1);
  }

  async function createOrganization(browser: Browser, body: object = {}): Promise<string> {
    const slug = `legal-${uuidv7().slice(-12)}`;
    // Creation is a credential proof, throttled per account: this file creates many.
    await resetLimits();
    const response = await post('/organizations', browser, {
      name: 'Legal',
      slug,
      password: password.expose(),
      ...body,
    }).expect(201);
    rotated(browser, response);
    return (response.body as { organization: { id: string } }).organization.id;
  }

  beforeAll(async () => {
    fixture = await integrationApp(
      [
        { token: LEGAL_SETTINGS, value: source },
        { token: IDENTITY_MAILER, value: mailer },
      ],
      { restrictedDatabase: true },
    );
    prisma = fixture.app.get(PrismaService);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    origin = new URL(fixture.app.get(AppConfig).get('API_PUBLIC_URL')).origin;
    hash = await fixture.app.get<PasswordHashing>(PASSWORD_HASHER).hash(password);
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });
  beforeEach(async () => {
    settings = {};
    await resetLimits();
  });

  it('asks nothing and records nothing when no document is set', async () => {
    expect((await http().get('/api/v1/auth/options').expect(200)).body).toEqual({
      email: true,
      legal: { terms: null, privacy: null, dpa: null },
    });
    // Sign-up as before, whatever a client sends for the terms.
    await register(`${uuidv7()}@example.com`).expect(202);
    await register(`${uuidv7()}@example.com`, { termsVersion: 'whatever' }).expect(202);
    const browser = await account();
    expect((await get('/auth/session', browser).expect(200)).body).toMatchObject({
      userId: browser.userId,
      pendingDocuments: [],
    });
    await get('/organizations', browser).expect(200);
    const organizationId = await createOrganization(browser);
    await post(`/organizations/${organizationId}/settings`, browser, {
      name: 'Unchanged',
      slug: `unchanged-${organizationId.slice(-8)}`,
    }).expect(200);
    expect((await get(`/organizations/${organizationId}/dpa`, browser).expect(200)).body).toEqual({
      dpa: null,
      accepted: true,
      canAccept: true,
    });
    // Nothing to accept: no version is the current one.
    for (const [path, body] of [
      ['/auth/legal/accept', { document: 'terms', version: '1' }],
      [`/organizations/${organizationId}/dpa/accept`, { version: '1' }],
    ] as const)
      expect((await post(path, browser, body).expect(409)).body).toMatchObject({
        code: 'legal_version_changed',
      });
    expect((await admin.query('SELECT count(*)::int AS n FROM legal_acceptances')).rows).toEqual([
      { n: 0 },
    ]);
  });

  it('requires the current terms at sign-up and records them once, with the account', async () => {
    settings = { terms: terms('2'), privacy: privacy('5') };
    expect((await http().get('/api/v1/auth/options').expect(200)).body).toEqual({
      email: true,
      legal: { terms: terms('2'), privacy: privacy('5'), dpa: null },
    });
    const email = `${uuidv7()}@example.com`;
    // Missing, stale or forged: refused before anything is written.
    for (const body of [{}, { termsVersion: '1' }, { termsVersion: '3' }]) {
      const refused = await register(email, body).expect(409);
      expect(refused.body).toMatchObject({
        code: 'legal_version_changed',
        details: { document: 'terms', version: '2', url: `${TERMS}2` },
      });
    }
    // Malformed: refused by validation.
    await resetLimits();
    for (const termsVersion of ['../2', '2\n', 'x'.repeat(65), 2, ['2']])
      await register(email, { termsVersion }).expect(400);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    await resetLimits();
    await register(email, { termsVersion: '2' }).expect(202);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(await rows('user_id', user.id)).toEqual([
      { document: 'terms', version: '2', user_id: user.id },
    ]);
    // The same address again creates nothing, so it records nothing.
    await register(email, { termsVersion: '2' }).expect(202);
    expect(await rows('user_id', user.id)).toHaveLength(1);
    const events = await auditLog().findMany({
      where: { targetId: user.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((event) => [event.action, event.organizationId, event.metadata])).toEqual([
      ['identity.registered', null, {}],
      ['identity.legal_accepted', null, { document: 'terms', version: '2', url: `${TERMS}2` }],
    ]);
  });

  it('holds an account until it accepts the current terms, but never its session or sign-out', async () => {
    // Accounts that exist before the terms are set, and accounts created on the server, accept at
    // their next request.
    const browser = await account();
    const organizationId = await createOrganization(browser);
    const token = await fixture.app.get(ApiTokenCommands).create(
      { userId: browser.userId, securityVersion: 1, ip: '127.0.0.1', userAgent: 'Legal HTTP' },
      {
        name: 'Legal',
        scopes: [
          { permission: 'profile.read' },
          { permission: 'organization.read', organizationId },
        ],
        expiresAt: new Date(Date.now() + 3600_000),
      },
      password,
      {},
    );
    const bearer = `Bearer ${token.token.expose()}`;
    await http()
      .get(`/api/v1/organizations/${organizationId}`)
      .set('Authorization', bearer)
      .expect(200);
    settings = { terms: terms('2'), privacy: privacy('5') };

    const refused = await get('/organizations', browser).expect(403);
    expect(refused.body).toMatchObject({
      code: 'legal_acceptance_required',
      details: { documents: [terms('2')] },
    });
    await post('/auth/profile', browser, { displayName: 'Held' }).expect(403);
    await http().get('/api/v1/api-tokens').set('Cookie', browser.cookie).expect(403);
    // Its API tokens are held too, except for reading the session.
    const refusedToken = await http()
      .get(`/api/v1/organizations/${organizationId}`)
      .set('Authorization', bearer)
      .expect(403);
    expect(refusedToken.body).toMatchObject({ code: 'legal_acceptance_required' });
    await http()
      .get('/api/v1/auth/session')
      .set('Authorization', bearer)
      .expect(200)
      .expect((response) => {
        expect(response.body).toMatchObject({ pendingDocuments: [terms('2')] });
      });
    const session = await get('/auth/session', browser).expect(200);
    expect(session.body).toMatchObject({
      userId: browser.userId,
      pendingDocuments: [terms('2')],
    });
    // An API token never accepts for a person.
    await http()
      .post('/api/v1/auth/legal/accept')
      .set('Authorization', bearer)
      .send({ document: 'terms', version: '2' })
      .expect(401);
    // Stale, forged or malformed versions, and other documents, record nothing.
    await post('/auth/legal/accept', browser, { document: 'terms', version: '1' }).expect(409);
    for (const body of [
      { document: 'terms', version: '../2' },
      { document: 'dpa', version: '2' },
      { document: 'privacy', version: '5' },
      { version: '2' },
      { document: 'terms', version: 2 },
    ])
      await post('/auth/legal/accept', browser, body).expect(400);
    // Without its CSRF proof, no acceptance.
    await post(
      '/auth/legal/accept',
      { ...browser, csrf: 'C'.repeat(43) },
      {
        document: 'terms',
        version: '2',
      },
    ).expect(401);
    expect(await rows('user_id', browser.userId)).toEqual([]);

    await post('/auth/legal/accept', browser, { document: 'terms', version: '2' }).expect(204);
    // Replayed: accepted already, nothing more recorded or audited.
    await post('/auth/legal/accept', browser, { document: 'terms', version: '2' }).expect(204);
    expect(await rows('user_id', browser.userId)).toEqual([
      { document: 'terms', version: '2', user_id: browser.userId },
    ]);
    await get('/organizations', browser).expect(200);
    await http()
      .get(`/api/v1/organizations/${organizationId}`)
      .set('Authorization', bearer)
      .expect(200);
    expect((await get('/auth/session', browser).expect(200)).body).toMatchObject({
      pendingDocuments: [],
    });

    // A new version holds the account again, until it accepts that one.
    settings = { terms: terms('3'), privacy: privacy('5') };
    await get('/organizations', browser).expect(403);
    await post('/auth/legal/accept', browser, { document: 'terms', version: '2' }).expect(409);
    await post('/auth/legal/accept', browser, { document: 'terms', version: '3' }).expect(204);
    await get('/organizations', browser).expect(200);
    expect((await rows('user_id', browser.userId)).map((row) => row.version)).toEqual(['2', '3']);
    const events = await auditLog().findMany({
      where: { action: 'identity.legal_accepted', targetId: browser.userId },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((event) => [event.actorKind, event.actorId, event.metadata])).toEqual([
      ['user', browser.userId, { document: 'terms', version: '2', url: `${TERMS}2` }],
      ['user', browser.userId, { document: 'terms', version: '3', url: `${TERMS}3` }],
    ]);

    // Signing out never waits.
    settings = { terms: terms('4') };
    await post('/auth/logout', browser).expect(204);
    await get('/auth/session', browser).expect(401);
  });

  it("checks the terms of a token's account before its access to the target", async () => {
    const owner = await account();
    const organizationId = await createOrganization(owner);
    const member = await account();
    const database = fixture.app.get(PrismaUnitOfWork);
    await database.runTenant(organizationId, () =>
      database.client.membership.create({
        data: { id: uuidv7(), organizationId, userId: member.userId, orgRole: 'member' },
      }),
    );
    const token = await fixture.app.get(ApiTokenCommands).create(
      { userId: member.userId, securityVersion: 0, ip: '127.0.0.1', userAgent: 'Legal HTTP' },
      {
        name: 'Legal',
        scopes: [{ permission: 'organization.read', organizationId }],
        expiresAt: new Date(Date.now() + 3600_000),
      },
      password,
      {},
    );
    const bearer = `Bearer ${token.token.expose()}`;
    const read = () =>
      http().get(`/api/v1/organizations/${organizationId}`).set('Authorization', bearer);
    // Its account leaves the organization.
    await admin.query('DELETE FROM memberships WHERE user_id = $1', [member.userId]);
    expect((await read().expect(403)).body).toMatchObject({ code: 'api_token_permission_denied' });
    // With terms to accept, the terms answer first: nothing is said about the organization.
    settings = { terms: terms('1') };
    expect((await read().expect(403)).body).toMatchObject({ code: 'legal_acceptance_required' });
  });

  it('lets an account with terms to accept delete the organization it alone owns, then itself', async () => {
    const owner = await account();
    const organizationId = await createOrganization(owner);
    const slug = (
      await admin.query<{ slug: string }>('SELECT slug FROM organizations WHERE id = $1', [
        organizationId,
      ])
    ).rows[0]?.slug;
    settings = { terms: terms('7') };
    const organization = `/organizations/${organizationId}`;
    // Held, as every request of the account: its organization's other changes too.
    await get('/organizations', owner).expect(403);
    await get(organization, owner).expect(403);
    await post(`${organization}/projects`, owner, { name: 'Held', slug: 'held' }).expect(403);
    // Its confirmations serve the organization's deletion alone while the terms wait.
    const held = await post(`${organization}/confirmations`, owner, {
      action: 'node.remove',
      target: uuidv7(),
      name: 'edge-1',
    }).expect(403);
    expect(held.body).toMatchObject({ code: 'legal_acceptance_required' });
    const confirm = async () =>
      (
        (
          await post(`${organization}/confirmations`, owner, {
            action: 'organization.delete',
            target: organizationId,
            name: slug,
          }).expect(201)
        ).body as { token: string }
      ).token;
    // Its export, its deletion, and changing its mind, with the password each time.
    // Each is a credential proof, throttled per account.
    await post(`${organization}/export`, owner, { password: password.expose() }).expect(200);
    await resetLimits();
    await post(`${organization}/delete`, owner, {
      password: password.expose(),
      confirmation: await confirm(),
    }).expect(202);
    await resetLimits();
    await post(`${organization}/deletion/cancel`, owner, { password: password.expose() }).expect(
      204,
    );
    await resetLimits();
    await post(`${organization}/delete`, owner, {
      password: password.expose(),
      confirmation: await confirm(),
    }).expect(202);
    // Then the account itself, which no longer alone owns an organization that stays.
    await resetLimits();
    const confirmation = (
      (
        await post('/auth/confirmations', owner, {
          action: 'account.delete',
          target: owner.userId,
          name: owner.email,
        }).expect(201)
      ).body as { token: string }
    ).token;
    await post('/auth/account/delete', owner, {
      password: password.expose(),
      confirmation,
    }).expect(202);
    expect(
      (
        await admin.query<{ status: string }>('SELECT status FROM users WHERE id = $1', [
          owner.userId,
        ])
      ).rows,
    ).toEqual([{ status: 'deleting' }]);
    expect(
      (
        await admin.query<{ deleting: boolean }>(
          'SELECT purge_at IS NOT NULL AS deleting FROM organizations WHERE id = $1',
          [organizationId],
        )
      ).rows,
    ).toEqual([{ deleting: true }]);
    // Nothing was accepted on the way.
    expect(await rows('user_id', owner.userId)).toEqual([]);
  });

  it('records an acceptance only for the live account that asked, as it was', async () => {
    settings = { terms: terms('1') };
    const commands = fixture.app.get(TermsAcceptanceCommands);
    const browser = await account();
    const context = {
      userId: browser.userId,
      securityVersion: 0,
      ip: '127.0.0.1',
      userAgent: 'Legal HTTP',
    };
    // A password reset, or any change of its security, between the request and the command.
    await admin.query('UPDATE users SET security_version = security_version + 1 WHERE id = $1', [
      browser.userId,
    ]);
    await expect(commands.accept(context, '1')).rejects.toThrow('Authentication failed.');
    expect(await rows('user_id', browser.userId)).toEqual([]);
    await commands.accept({ ...context, securityVersion: 1 }, '1');
    expect(await rows('user_id', browser.userId)).toHaveLength(1);
    // A disabled account accepts nothing.
    const disabled = await account();
    await admin.query("UPDATE users SET status = 'disabled' WHERE id = $1", [disabled.userId]);
    await expect(commands.accept({ ...context, userId: disabled.userId }, '1')).rejects.toThrow(
      'Authentication failed.',
    );
    expect(await rows('user_id', disabled.userId)).toEqual([]);
  });

  it("holds an organization's new work until an owner accepts the current DPA", async () => {
    settings = { dpa: dpa('1') };
    const owner = await account();
    // Its creator accepts the current DPA for it, or it is not created.
    for (const body of [{}, { dpaVersion: '0' }]) {
      await resetLimits();
      expect(
        (
          await post('/organizations', owner, {
            name: 'Refused',
            slug: `refused-${owner.userId.slice(-8)}`,
            password: password.expose(),
            ...body,
          }).expect(409)
        ).body,
      ).toMatchObject({ code: 'legal_version_changed', details: dpa('1') });
    }
    await resetLimits();
    await post('/organizations', owner, {
      name: 'Refused',
      slug: `refused-${owner.userId.slice(-8)}`,
      password: password.expose(),
      dpaVersion: '../1',
    }).expect(400);
    expect(
      (await admin.query('SELECT id FROM memberships WHERE user_id=$1', [owner.userId])).rowCount,
    ).toBe(0);
    const organizationId = await createOrganization(owner, { dpaVersion: '1' });
    const foreignId = await createOrganization(owner, { dpaVersion: '1' });
    expect(await rows('organization_id', organizationId)).toEqual([
      { document: 'dpa', version: '1', user_id: owner.userId },
    ]);
    const created = await auditLog().findMany({
      where: {
        organizationId,
        action: { in: ['organization.created', 'organization.dpa_accepted'] },
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(created.map((event) => [event.action, event.actorId])).toEqual([
      ['organization.created', owner.userId],
      ['organization.dpa_accepted', owner.userId],
    ]);
    expect(created[1]?.metadata).toEqual({ document: 'dpa', version: '1', url: `${DPA}1` });

    // An administrator and a member of the organization.
    const administrator = await account();
    const member = await account();
    const database = fixture.app.get(PrismaUnitOfWork);
    await database.runTenant(organizationId, () =>
      database.client.membership.createMany({
        data: [
          { id: uuidv7(), organizationId, userId: administrator.userId, orgRole: 'admin' },
          { id: uuidv7(), organizationId, userId: member.userId, orgRole: 'member' },
        ],
      }),
    );
    const settingsBody = { name: 'Renamed', slug: `renamed-${organizationId.slice(-8)}` };
    await post(`/organizations/${organizationId}/settings`, administrator, settingsBody).expect(
      200,
    );

    // A new DPA: new work waits for an owner, reads do not.
    settings = { dpa: dpa('2') };
    const held = await post(
      `/organizations/${organizationId}/settings`,
      administrator,
      settingsBody,
    ).expect(409);
    expect(held.body).toMatchObject({ code: 'dpa_acceptance_required', details: dpa('2') });
    await post(`/organizations/${organizationId}/projects`, owner, {
      name: 'Held',
      slug: 'held',
    }).expect(409);
    await get(`/organizations/${organizationId}`, member).expect(200);
    await get(`/organizations/${organizationId}/projects`, administrator).expect(200);
    for (const [browser, canAccept] of [
      [owner, true],
      [administrator, false],
      [member, false],
    ] as const)
      expect((await get(`/organizations/${organizationId}/dpa`, browser).expect(200)).body).toEqual(
        { dpa: dpa('2'), accepted: false, canAccept },
      );
    // An account's own routes belong to no organization.
    await post('/auth/profile', administrator, { displayName: 'Still me' }).expect(200);
    // Someone outside learns nothing about it, and cannot accept for it.
    const outsider = await account();
    await get(`/organizations/${organizationId}/dpa`, outsider).expect(404);
    await post(`/organizations/${organizationId}/dpa/accept`, outsider, { version: '2' }).expect(
      404,
    );
    await post(`/organizations/${organizationId}/settings`, outsider, settingsBody).expect(404);
    // Only an owner accepts, and only the current version.
    await post(`/organizations/${organizationId}/dpa/accept`, administrator, {
      version: '2',
    }).expect(404);
    await post(`/organizations/${organizationId}/dpa/accept`, member, { version: '2' }).expect(404);
    await post(`/organizations/${organizationId}/dpa/accept`, owner, { version: '1' }).expect(409);
    for (const version of ['../2', '', 2, null])
      await post(`/organizations/${organizationId}/dpa/accept`, owner, { version }).expect(400);
    expect(await rows('organization_id', organizationId)).toHaveLength(1);

    await post(`/organizations/${organizationId}/dpa/accept`, owner, { version: '2' }).expect(204);
    // Once per version, whoever accepts again.
    await post(`/organizations/${organizationId}/dpa/accept`, owner, { version: '2' }).expect(204);
    expect((await rows('organization_id', organizationId)).map((row) => row.version)).toEqual([
      '1',
      '2',
    ]);
    await post(`/organizations/${organizationId}/settings`, administrator, settingsBody).expect(
      200,
    );
    // Accepted for this organization only.
    expect((await get(`/organizations/${foreignId}/dpa`, owner).expect(200)).body).toMatchObject({
      accepted: false,
    });
    await post(`/organizations/${foreignId}/projects`, owner, {
      name: 'Held',
      slug: 'held',
    }).expect(409);
    const accepted = await auditLog().findMany({
      where: { organizationId, action: 'organization.dpa_accepted' },
      orderBy: { createdAt: 'asc' },
    });
    expect(accepted.map((event) => event.metadata)).toEqual([
      { document: 'dpa', version: '1', url: `${DPA}1` },
      { document: 'dpa', version: '2', url: `${DPA}2` },
    ]);
  });

  it('keeps acceptances append-only and each organization to its own rows', async () => {
    settings = { terms: terms('1'), dpa: dpa('1') };
    const browser = await account();
    await post('/auth/legal/accept', browser, { document: 'terms', version: '1' }).expect(204);
    const organizationId = await createOrganization(browser, { dpaVersion: '1' });
    const otherId = await createOrganization(browser, { dpaVersion: '1' });
    const database = fixture.app.get(PrismaUnitOfWork);
    // The runtime role neither changes nor removes a row, nor empties the table.
    for (const statement of [
      prisma.$executeRaw`UPDATE legal_acceptances SET version='9'`,
      prisma.$executeRaw`DELETE FROM legal_acceptances`,
      prisma.$executeRaw`TRUNCATE legal_acceptances`,
    ])
      await expect(statement).rejects.toThrow();
    // Outside any organization only account rows are visible; in one, its own rows besides.
    expect(
      (await prisma.legalAcceptance.findMany({ where: { userId: browser.userId } })).map(
        (row) => row.document,
      ),
    ).toEqual(['terms']);
    await database.runTenant(organizationId, async () => {
      const visible = await database.client.legalAcceptance.findMany({
        where: { userId: browser.userId, document: 'dpa' },
      });
      expect(visible.map((row) => row.organizationId)).toEqual([organizationId]);
    });
    // An acceptance for another organization cannot be written from this one, nor an account's.
    for (const data of [
      { organizationId: otherId, document: 'dpa', version: '7' },
      { organizationId: null, document: 'terms', version: '7' },
    ])
      await expect(
        database.runTenant(organizationId, () =>
          database.client.legalAcceptance.createMany({
            data: { id: uuidv7(), userId: browser.userId, acceptedAt: new Date(), ...data },
          }),
        ),
      ).rejects.toThrow();
    // Nor an organization's from outside it.
    await expect(
      prisma.legalAcceptance.createMany({
        data: {
          id: uuidv7(),
          userId: browser.userId,
          organizationId,
          document: 'dpa',
          version: '7',
          acceptedAt: new Date(),
        },
      }),
    ).rejects.toThrow();
    expect((await rows('organization_id', otherId)).map((row) => row.version)).toEqual(['1']);
    expect((await rows('organization_id', organizationId)).map((row) => row.version)).toEqual([
      '1',
    ]);
    // A document under the wrong subject, or a malformed version, is refused by the table itself.
    for (const values of [
      [null, 'dpa', '1'],
      [organizationId, 'terms', '1'],
      [null, 'privacy', '1'],
      [null, 'terms', '../1'],
    ])
      await expect(
        admin.query(
          'INSERT INTO legal_acceptances (id, user_id, organization_id, document, version, accepted_at) VALUES ($1, $2, $3, $4, $5, now())',
          [uuidv7(), browser.userId, ...values],
        ),
      ).rejects.toThrow();
    // Once per version, even written directly.
    await expect(
      admin.query(
        "INSERT INTO legal_acceptances (id, user_id, organization_id, document, version, accepted_at) VALUES ($1, $2, NULL, 'terms', '1', now())",
        [uuidv7(), browser.userId],
      ),
    ).rejects.toThrow();
    // An account's acceptances go with it, an organization's with it.
    const leaving = await account();
    await post('/auth/legal/accept', leaving, { document: 'terms', version: '1' }).expect(204);
    await admin.query('DELETE FROM user_sessions WHERE user_id=$1', [leaving.userId]);
    await admin.query('DELETE FROM users WHERE id=$1', [leaving.userId]);
    expect(await rows('user_id', leaving.userId)).toEqual([]);
    await admin.query('DELETE FROM organizations WHERE id=$1', [otherId]);
    expect(await rows('organization_id', otherId)).toEqual([]);
    expect(await rows('organization_id', organizationId)).toHaveLength(1);
  });
});
