import type { Server } from 'node:http';

import { Controller, Get, type INestApplication, Post, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  dpaAcceptanceRequired,
  LegalAcceptanceRequiredError,
  NotFoundError,
  organizationSuspendedError,
  Secret,
} from '@shipkeep/domain';
import request from 'supertest';

import { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { DpaAcceptanceExempt, LegalAcceptanceExempt } from '../../legal/interface/legal-access';
import { QuotaRefusals } from '../../quotas/application/quota-refusals';
import { RequestRates } from '../../quotas/application/request-rates';
import { ApiQuotaExempt } from '../../quotas/interface/api-quota-exempt';
import { AppConfig } from '../../../platform/config/app-config';
import { parseConfig, type ParsedConfig } from '../../../platform/config/config.schema';
import { ProblemDetailsFilter } from '../../../platform/http/problem-details.filter';
import { IDENTITY_MAILER } from '../application/identity-ports';
import { IDENTITY_THROTTLE, type IdentityThrottle } from '../application/identity-throttle';
import { SessionCommands } from '../application/session-commands';
import { ApiTokenAuthentication } from '../application/api-token-authentication';
import { AuthenticationError } from '../domain/identity-policy';
import { TokenPermissionError } from '../domain/token-permission-error';

import { AllowSignedBody } from '../../../platform/http/allow-anonymous';

import { AllowAnonymous, IdentityGuard } from './identity.guard';
import { AllowApiToken } from './api-token-access';
import { AllowAccount, AllowWhileSuspended, RequireTenant } from './route-access';
import { IdentityAttemptLimit, IdentityRateGuard } from './identity-rate.guard';
import { authenticatedPrincipal, type IdentityRequest, principal } from './session-http';

@Controller('fixture')
class FixtureController {
  @Post('token')
  @AllowAccount()
  @AllowApiToken('profile.read')
  @IdentityAttemptLimit('api')
  tokenWrite(@Req() input: IdentityRequest) {
    return { kind: authenticatedPrincipal(input).kind };
  }
  @Get('undeclared') @AllowApiToken('profile.read') undeclared() {
    return { ok: true };
  }
  @Get('resources/:organizationId/:projectId/:environmentId')
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  resourceRead() {
    return { ok: true };
  }
  @Post('resources/:organizationId/:projectId/:environmentId')
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  resourceWrite() {
    return { ok: true };
  }
  @Post('dpa/:organizationId')
  @RequireTenant('billing.manage', 'organization')
  @DpaAcceptanceExempt()
  acceptDpa() {
    return { ok: true };
  }
  @Get('session')
  @AllowAccount()
  @AllowApiToken('profile.read')
  @LegalAcceptanceExempt()
  session() {
    return { ok: true };
  }
  @Post('exports/:organizationId')
  @RequireTenant('organization.read', 'organization')
  @AllowWhileSuspended()
  organizationExport() {
    return { ok: true };
  }
  @Post('leave/:organizationId')
  @RequireTenant('organization.delete', 'organization')
  @LegalAcceptanceExempt()
  leaveOrganization() {
    return { ok: true };
  }
  @Post('rollback/:organizationId/:projectId/:environmentId')
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiQuotaExempt()
  rollbackWrite() {
    return { ok: true };
  }
  @Get('mismatch/:organizationId/:projectId')
  @RequireTenant('project.update', 'project')
  @AllowApiToken('project.read')
  mismatchRead() {
    return { ok: true };
  }
  @Get('account/:organizationId') @AllowAccount() accountResource() {
    return { ok: true };
  }
  @Get('public') @AllowAnonymous() publicRead() {
    return { ok: true };
  }
  @Post('public') @AllowAnonymous() @IdentityAttemptLimit('login') publicWrite() {
    return { ok: true };
  }
  @Post('hook') @AllowSignedBody() @IdentityAttemptLimit('api') hook() {
    return { ok: true };
  }
  @Post('sign-up') @AllowAnonymous() @IdentityAttemptLimit('register') signUp() {
    return { ok: true };
  }
  @Post('reset-link') @AllowAnonymous() @IdentityAttemptLimit('email') resetLink() {
    return { ok: true };
  }
  @Get('private') @AllowAccount() privateRead(@Req() input: IdentityRequest) {
    return { id: principal(input).userId };
  }
  @Post('private') @AllowAccount() privateWrite(@Req() input: IdentityRequest) {
    return { id: principal(input).userId };
  }
}

describe('identity HTTP guards', () => {
  let app: INestApplication;
  const value = 'A'.repeat(43);
  const csrf = 'B'.repeat(43);
  const origin = 'https://shipkeep.example.com';
  const cookie = `__Host-shipkeep_session=${value}`;
  const config = new AppConfig(
    new ConfigService<ParsedConfig, true>(
      parseConfig({
        DATABASE_URL: 'postgresql://test:test@localhost/test',
        SHIPKEEP_KEK_FILE: '/unused/test/kek',
        API_PUBLIC_URL: origin,
      }),
    ),
  );
  const authenticate = vi.fn<SessionCommands['authenticate']>();
  const authenticateToken = vi.fn<ApiTokenAuthentication['authenticate']>();
  const requireTenant = vi.fn<TenantAccess['require']>();
  const requireAccount = vi.fn<LegalAcceptances['requireAccount']>();
  const requireOrganization = vi.fn<LegalAcceptances['requireOrganization']>();
  const assertNotSuspended = vi.fn<OrganizationSuspensions['assertNotSuspended']>();
  const acquire = vi.fn<IdentityThrottle['acquire']>();
  const admit = vi.fn<RequestRates['admit']>();
  const record = vi.fn<QuotaRefusals['record']>();
  /** Whether the installation sends email; a test turns it off. */
  const mail = { enabled: true, send: () => Promise.resolve() };
  const http = () => request(app.getHttpServer() as Server);

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [FixtureController],
      providers: [
        { provide: AppConfig, useValue: config },
        { provide: TenantAccess, useValue: { require: requireTenant } },
        { provide: LegalAcceptances, useValue: { requireAccount, requireOrganization } },
        { provide: OrganizationSuspensions, useValue: { assertNotSuspended } },
        { provide: SessionCommands, useValue: { authenticate } },
        { provide: ApiTokenAuthentication, useValue: { authenticate: authenticateToken } },
        { provide: IDENTITY_THROTTLE, useValue: { acquire } },
        { provide: IDENTITY_MAILER, useValue: mail },
        { provide: RequestRates, useValue: { admit } },
        { provide: QuotaRefusals, useValue: { record } },
        { provide: APP_GUARD, useClass: IdentityGuard },
        { provide: APP_GUARD, useClass: IdentityRateGuard },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalFilters(new ProblemDetailsFilter());
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mail.enabled = true;
    requireTenant.mockResolvedValue(undefined);
    requireAccount.mockResolvedValue(undefined);
    requireOrganization.mockResolvedValue(undefined);
    assertNotSuspended.mockResolvedValue(undefined);
    admit.mockResolvedValue({ allowed: true });
    record.mockResolvedValue(true);
    authenticate.mockImplementation((token, supplied) => {
      if (token.expose() !== value || (supplied && supplied.expose() !== csrf))
        return Promise.reject(new AuthenticationError());
      const now = new Date();
      return Promise.resolve({
        user: {
          id: 'user-id',
          email: 'person@example.com',
          passwordHash: new Secret('test-hash'),
          status: 'active',
          emailVerifiedAt: now,
          securityVersion: 1,
          createdAt: now,
          updatedAt: now,
        },
        session: {
          id: 'session-id',
          userId: 'user-id',
          tokenHash: 'hash',
          csrfHash: 'csrf-hash',
          securityVersion: 1,
          createdAt: now,
          updatedAt: now,
          lastSeenAt: now,
          expiresAt: new Date(now.getTime() + 10000),
          revokedAt: null,
          ip: '127.0.0.1',
          userAgent: 'test',
        },
      });
    });
    acquire.mockResolvedValue({
      allowed: true,
      limit: 10,
      remaining: 9,
      resetAt: new Date(Date.now() + 900000),
      retryAfterSeconds: 0,
    });
  });

  it('denies access by default and only exempts explicitly anonymous routes', async () => {
    await http().get('/fixture/public').expect(200);
    await http().get('/fixture/private').expect(401);
    const response = await http().get('/fixture/private').set('Cookie', cookie).expect(200);
    expect(response.body).toEqual({ id: 'user-id' });
    expect(JSON.stringify(response.body)).not.toContain('test-hash');
  });

  it('refuses a request from a page that shows another account than the session (#692)', async () => {
    // The page names the account it shows; the session now belongs to someone else.
    const other = await http()
      .post('/fixture/private')
      .set('Cookie', cookie)
      .set('Origin', origin)
      .set('X-Shipkeep-CSRF', csrf)
      .set('Shipkeep-Account', 'someone-else')
      .expect(409);
    expect(other.body).toMatchObject({ code: 'session_account_changed' });
    // Refused before the target is looked at: nothing about it leaks.
    await http()
      .get(
        '/fixture/resources/019d0000-0000-7000-8000-000000000001/019d0000-0000-7000-8000-000000000002/019d0000-0000-7000-8000-000000000003',
      )
      .set('Cookie', cookie)
      .set('Shipkeep-Account', 'someone-else')
      .expect(409);
    expect(requireTenant).not.toHaveBeenCalled();
    // The account the session belongs to, or no header at all (API clients), goes through.
    await http()
      .get('/fixture/private')
      .set('Cookie', cookie)
      .set('Shipkeep-Account', 'user-id')
      .expect(200);
    await http().get('/fixture/private').set('Cookie', cookie).expect(200);
    // An API token names its account itself: the header plays no part.
    authenticateToken.mockResolvedValue({
      user: { id: 'token-user', email: 'token@example.com', displayName: null, securityVersion: 1 },
      token: { id: 'token-id', expiresAt: new Date(Date.now() + 60000) },
    } as unknown as Awaited<ReturnType<ApiTokenAuthentication['authenticate']>>);
    await http()
      .post('/fixture/token')
      .set('Authorization', `Bearer ${value}`)
      .set('Shipkeep-Account', 'someone-else')
      .expect(201);
  });

  it('denies undeclared routes even with valid session or bearer credentials', async () => {
    await http().get('/fixture/undeclared').set('Cookie', cookie).expect(401);
    await http().get('/fixture/undeclared').set('Authorization', `Bearer ${value}`).expect(401);
    expect(authenticate).not.toHaveBeenCalled();
    expect(authenticateToken).not.toHaveBeenCalled();
  });

  const organizationId = '019d0000-0000-7000-8000-000000000001';
  const projectId = '019d0000-0000-7000-8000-000000000002';
  const environmentId = '019d0000-0000-7000-8000-000000000003';
  const resourcePath = `/fixture/resources/${organizationId}/${projectId}/${environmentId}`;
  const target = { organizationId, projectId, environmentId };

  it('uses path ancestry and live authorization on every session resource request', async () => {
    await http()
      .get(resourcePath)
      .set('Cookie', cookie)
      .query({ organizationId: 'attacker', role: 'owner', protected: false })
      .expect(200);
    expect(requireTenant).toHaveBeenCalledWith('user-id', 'environment.read', target);
    requireTenant.mockRejectedValue(new NotFoundError('resource'));
    const denied = await http().get(resourcePath).set('Cookie', cookie).expect(404);
    expect(denied.body).toMatchObject({ code: 'resource_not_found' });
    expect(requireTenant).toHaveBeenCalledTimes(2);
  });

  it("counts an organization's API requests once authorized, and refuses past its minute (ADR 0037)", async () => {
    await http().get(resourcePath).set('Cookie', cookie).expect(200);
    expect(admit).toHaveBeenCalledWith(organizationId);
    // Account routes belong to no organization: nothing is counted.
    admit.mockClear();
    await http().get('/fixture/private').set('Cookie', cookie).expect(200);
    expect(admit).not.toHaveBeenCalled();
    // A request its access refuses costs the organization nothing.
    requireTenant.mockRejectedValueOnce(new NotFoundError('resource'));
    await http().get(resourcePath).set('Cookie', cookie).expect(404);
    expect(admit).not.toHaveBeenCalled();
    admit.mockResolvedValue({ allowed: false, limit: 1200, retryAfterSeconds: 17 });
    const refused = await http().get(resourcePath).set('Cookie', cookie).expect(429);
    expect(refused.headers['retry-after']).toBe('17');
    expect(refused.body).toMatchObject({
      status: 429,
      code: 'rate_limited',
      details: { quota: 'api_requests', limit: 1200, retryAfterSeconds: 17 },
    });
    expect(record).toHaveBeenCalledWith(
      { quota: 'api_requests', limit: 1200, subject: { organizationId } },
      expect.objectContaining({ kind: 'user', id: 'user-id' }),
    );
  });

  it('never counts nor refuses a rollback, and the reads it needs, at the API quota (ADR 0037)', async () => {
    admit.mockResolvedValue({ allowed: false, limit: 1200, retryAfterSeconds: 17 });
    // Over the quota, an ordinary route is refused.
    await http().get(resourcePath).set('Cookie', cookie).expect(429);
    admit.mockClear();
    await http()
      .post(`/fixture/rollback/${organizationId}/${projectId}/${environmentId}`)
      .set('Cookie', cookie)
      .set('Origin', origin)
      .set('X-Shipkeep-CSRF', csrf)
      .expect(201);
    expect(admit).not.toHaveBeenCalled();
    // Its access is still checked.
    expect(requireTenant).toHaveBeenLastCalledWith('user-id', 'deploy.run', target);
  });

  it('rejects malformed ancestry and account declarations on resource paths', async () => {
    await http()
      .get(`/fixture/resources/${organizationId}/invalid/${environmentId}`)
      .set('Cookie', cookie)
      .expect(404);
    await http().get(`/fixture/account/${organizationId}`).set('Cookie', cookie).expect(401);
    expect(authenticate).not.toHaveBeenCalled();
    expect(requireTenant).not.toHaveBeenCalled();
  });

  it('binds bearer authorization to the exact tenant target and declared permission', async () => {
    const session = await authenticate(new Secret(value));
    authenticateToken.mockResolvedValue({
      user: session.user,
      token: {
        id: 'api-token-id',
        userId: session.user.id,
        name: 'Fixture',
        tokenHash: 'hash',
        scopes: [{ permission: 'environment.read', ...target }],
        securityVersion: 1,
        createdAt: new Date(),
        expiresAt: session.session.expiresAt,
        revokedAt: null,
        lastUsedAt: null,
        project: null,
      },
    });
    await http().get(resourcePath).set('Authorization', `Bearer ${value}`).expect(200);
    expect(authenticateToken).toHaveBeenCalledWith(
      expect.any(Secret),
      'environment.read',
      target,
      expect.any(Date),
      expect.any(Function),
    );
    // A token's requests count for its organization too, its own id the actor of a refusal.
    expect(admit).toHaveBeenCalledWith(organizationId);
    admit.mockResolvedValueOnce({ allowed: false, limit: 5, retryAfterSeconds: 3 });
    await http().get(resourcePath).set('Authorization', `Bearer ${value}`).expect(429);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ quota: 'api_requests' }),
      expect.objectContaining({ kind: 'api_token', id: 'api-token-id' }),
    );
    authenticateToken.mockClear();
    await http()
      .get(`/fixture/mismatch/${organizationId}/${projectId}`)
      .set('Authorization', `Bearer ${value}`)
      .expect(401);
    expect(authenticateToken).not.toHaveBeenCalled();
    expect(acquire).toHaveBeenCalledTimes(3);
  });

  const terms = {
    document: 'terms',
    url: 'https://legal.example.com/terms/2',
    version: '2',
  } as const;
  const dpa = { document: 'dpa', url: 'https://legal.example.com/dpa/1', version: '1' } as const;
  const write = (path: string) =>
    http().post(path).set('Cookie', cookie).set('Origin', origin).set('X-Shipkeep-CSRF', csrf);
  const asBearer = (permission: 'profile.read' | 'deploy.run') =>
    authenticateToken.mockImplementation(async (_value, _permission, _target, _now, before) => {
      const session = await authenticate(new Secret(value));
      await before?.(session.user);
      return {
        user: session.user,
        token: {
          id: 'api-token-id',
          userId: session.user.id,
          name: 'Fixture',
          tokenHash: 'hash',
          scopes: [{ permission, ...(permission === 'deploy.run' ? target : {}) }],
          securityVersion: 1,
          createdAt: new Date(),
          expiresAt: session.session.expiresAt,
          revokedAt: null,
          lastUsedAt: null,
          project: null,
        },
      };
    });

  it('holds every request of an account with terms to accept, but its session (#711)', async () => {
    requireAccount.mockRejectedValue(new LegalAcceptanceRequiredError([terms]));
    const refused = await http().get('/fixture/private').set('Cookie', cookie).expect(403);
    expect(refused.body).toMatchObject({
      code: 'legal_acceptance_required',
      details: { documents: [terms] },
    });
    expect(requireAccount).toHaveBeenCalledWith('user-id');
    await write('/fixture/private').expect(403);
    // Refused before the target is looked up: nothing about it leaks.
    await http().get(resourcePath).set('Cookie', cookie).expect(403);
    expect(requireTenant).not.toHaveBeenCalled();
    // API tokens of the account are held too.
    asBearer('deploy.run');
    await http().post(resourcePath).set('Authorization', `Bearer ${value}`).expect(403);
    asBearer('profile.read');
    // Reading the session, by cookie or by token, stays open: it says what to accept.
    await http().get('/fixture/session').set('Cookie', cookie).expect(200);
    await http().get('/fixture/session').set('Authorization', `Bearer ${value}`).expect(200);
    // Anonymous routes never ask.
    requireAccount.mockClear();
    await http().get('/fixture/public').expect(200);
    expect(requireAccount).not.toHaveBeenCalled();
    // Once accepted, everything goes through again.
    requireAccount.mockResolvedValue(undefined);
    await http().get('/fixture/private').set('Cookie', cookie).expect(200);
  });

  it('lets an account with terms to accept leave an organization, never past its access to it (#711)', async () => {
    requireAccount.mockRejectedValue(new LegalAcceptanceRequiredError([terms]));
    // An organization route marked exempt, as deleting one is: the terms are not asked...
    await write(`/fixture/leave/${organizationId}`).expect(201);
    expect(requireAccount).not.toHaveBeenCalled();
    // ...but the caller's access to the organization is, as for any tenant route.
    expect(requireTenant).toHaveBeenCalledWith('user-id', 'organization.delete', {
      organizationId,
    });
    requireTenant.mockRejectedValue(new NotFoundError('resource'));
    await write(`/fixture/leave/${organizationId}`).expect(404);
    // Every other change of the organization stays held.
    requireTenant.mockResolvedValue(undefined);
    await write(resourcePath).expect(403);
    expect(requireAccount).toHaveBeenCalledWith('user-id');
  });

  it("checks the terms of a token's account before its access to the target (#711)", async () => {
    requireAccount.mockRejectedValue(new LegalAcceptanceRequiredError([terms]));
    // The credential is valid; the account has lost its access to the organization meanwhile.
    authenticateToken.mockImplementation(async (_value, _permission, _target, _now, before) => {
      const session = await authenticate(new Secret(value));
      await before?.(session.user);
      throw new TokenPermissionError();
    });
    const refused = await http().post(resourcePath).set('Authorization', `Bearer ${value}`);
    // The terms answer first, as for a session: nothing is said about the target.
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'legal_acceptance_required' });
    expect(requireAccount).toHaveBeenCalledWith('user-id');
    requireAccount.mockResolvedValue(undefined);
    const denied = await http().post(resourcePath).set('Authorization', `Bearer ${value}`);
    expect(denied.body).toMatchObject({ code: 'api_token_permission_denied' });
  });

  it("refuses an organization's new work, never its reads, until its DPA is accepted (#711)", async () => {
    requireOrganization.mockRejectedValue(dpaAcceptanceRequired(dpa));
    const refused = await write(resourcePath).expect(409);
    expect(refused.body).toMatchObject({ code: 'dpa_acceptance_required', details: dpa });
    // Checked after the caller's access to it, for this organization.
    expect(requireTenant).toHaveBeenCalledWith('user-id', 'deploy.run', target);
    expect(requireOrganization).toHaveBeenCalledWith(organizationId);
    asBearer('deploy.run');
    await http().post(resourcePath).set('Authorization', `Bearer ${value}`).expect(409);
    requireOrganization.mockClear();
    await http().get(resourcePath).set('Cookie', cookie).expect(200);
    await http().get(resourcePath).set('Authorization', `Bearer ${value}`).expect(200);
    // Accepting it is no new work; account routes belong to no organization.
    await write(`/fixture/dpa/${organizationId}`).expect(201);
    await write('/fixture/private').expect(201);
    expect(requireOrganization).not.toHaveBeenCalled();
    // Someone without access learns nothing of the organization's DPA.
    requireTenant.mockRejectedValue(new NotFoundError('resource'));
    await write(resourcePath).expect(404);
    expect(requireOrganization).not.toHaveBeenCalled();
  });

  it('requires matching origin and session-bound CSRF for cookie mutations', async () => {
    await http().post('/fixture/private').set('Cookie', cookie).expect(403);
    await http()
      .post('/fixture/private')
      .set('Cookie', cookie)
      .set('Origin', 'https://attacker.example.com')
      .set('X-Shipkeep-CSRF', csrf)
      .expect(403);
    await http().post('/fixture/private').set('Cookie', cookie).set('Origin', origin).expect(401);
    await http()
      .post('/fixture/private')
      .set('Cookie', cookie)
      .set('Origin', origin)
      .set('X-Shipkeep-CSRF', 'C'.repeat(43))
      .expect(401);
    await http()
      .post('/fixture/private')
      .set('Cookie', cookie)
      .set('Origin', origin)
      .set('X-Shipkeep-CSRF', csrf)
      .expect(201);
  });

  it('also protects anonymous mutations against cross-site submission', async () => {
    await http().post('/fixture/public').expect(403);
    await http()
      .post('/fixture/public')
      .set('Origin', origin)
      .set('Sec-Fetch-Site', 'cross-site')
      .expect(403);
    expect(acquire).not.toHaveBeenCalled();
    await http()
      .post('/fixture/public')
      .set('Origin', origin)
      .send({ email: 'Person@EXAMPLE.com' })
      .expect(201);
    expect(acquire).toHaveBeenCalledWith('login', expect.any(String), 'person@example.com');
  });

  it('spares a signed-body route, and it only, the Origin of browser mutations', async () => {
    await http().post('/fixture/hook').expect(201);
    await http().post('/fixture/hook').set('Sec-Fetch-Site', 'cross-site').expect(201);
    await http().post('/fixture/public').expect(403);
  });

  it('allows explicit bearer mutations without ambient CSRF credentials and keeps session checks', async () => {
    const session = await authenticate(new Secret(value));
    authenticate.mockClear();
    authenticateToken.mockResolvedValue({
      user: session.user,
      token: {
        id: 'api-token-id',
        userId: session.user.id,
        name: 'Fixture',
        tokenHash: 'hash',
        scopes: [{ permission: 'profile.read' }],
        securityVersion: 1,
        createdAt: new Date(),
        expiresAt: session.session.expiresAt,
        revokedAt: null,
        lastUsedAt: null,
        project: null,
      },
    });
    const response = await http()
      .post('/fixture/token')
      .set('Authorization', `Bearer ${value}`)
      .expect(201);
    expect(response.body).toEqual({ kind: 'api_token' });
    expect(authenticate).not.toHaveBeenCalled();
    expect(authenticateToken).toHaveBeenCalledWith(
      expect.any(Secret),
      'profile.read',
      {},
      expect.any(Date),
      expect.any(Function),
    );
    expect(acquire).toHaveBeenCalledTimes(1);
    await http().post('/fixture/token').set('Cookie', cookie).expect(403);
  });

  describe('a suspended organization (ADR 0037, section 7)', () => {
    const write = () =>
      http()
        .post(resourcePath)
        .set('Cookie', cookie)
        .set('Origin', origin)
        .set('X-Shipkeep-CSRF', csrf);
    beforeEach(() => {
      assertNotSuspended.mockRejectedValue(organizationSuspendedError('abuse'));
    });

    it('refuses every change with its code and reason, for a session and an API token', async () => {
      const refused = await write().expect(409);
      expect(refused.body).toMatchObject({
        code: 'organization_suspended',
        details: { reason: 'abuse' },
      });
      expect(assertNotSuspended).toHaveBeenCalledWith(organizationId);
      authenticateToken.mockResolvedValue({
        user: { id: 'token-user', email: 'token@example.com', securityVersion: 1 },
        token: { id: 'token-id', expiresAt: new Date(Date.now() + 60000) },
      } as unknown as Awaited<ReturnType<ApiTokenAuthentication['authenticate']>>);
      const bearer = await http()
        .post(resourcePath)
        .set('Authorization', `Bearer ${value}`)
        .expect(409);
      expect(bearer.body).toMatchObject({ code: 'organization_suspended' });
    });

    it('still answers reads, and the routes declared open while it lasts', async () => {
      await http().get(resourcePath).set('Cookie', cookie).expect(200);
      await http()
        .post(`/fixture/exports/${organizationId}`)
        .set('Cookie', cookie)
        .set('Origin', origin)
        .set('X-Shipkeep-CSRF', csrf)
        .expect(201);
      expect(assertNotSuspended).not.toHaveBeenCalled();
    });

    it('tells nothing to whoever may not act on the organization', async () => {
      requireTenant.mockRejectedValue(new NotFoundError('resource'));
      await write().expect(404);
      expect(assertNotSuspended).not.toHaveBeenCalled();
    });

    it('lets a change through once it ends', async () => {
      assertNotSuspended.mockResolvedValue(undefined);
      await write().expect(201);
    });
  });

  it('rejects ambiguous cookies and never falls back from a bearer header to a session', async () => {
    await http().get('/fixture/private').set('Cookie', `${cookie}; ${cookie}`).expect(401);
    await http()
      .get('/fixture/private')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer invalid')
      .expect(401);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('ignores untrusted forwarded IPs and returns quota/retry metadata', async () => {
    acquire.mockResolvedValue({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetAt: new Date(Date.now() + 900000),
      retryAfterSeconds: 30,
    });
    const response = await http()
      .post('/fixture/public')
      .set('Origin', origin)
      .set('X-Forwarded-For', '198.51.100.123')
      .send({ email: 'person@example.com' })
      .expect(429);
    expect(acquire.mock.calls[0]?.[1]).not.toBe('198.51.100.123');
    expect(response.headers).toMatchObject({
      'ratelimit-limit': '10',
      'ratelimit-remaining': '0',
      'retry-after': '30',
    });
    expect(response.body).toMatchObject({ status: 429, code: 'too_many_requests' });
  });

  // Last on purpose: it leaves this test client's network held back for the rest of its window.
  it('refuses a network that keeps sending unknown session cookies before any lookup', async () => {
    // One cookie of an expired session, sent with every request of a page, counts once.
    const expired = `__Host-shipkeep_session=${'Y'.repeat(43)}`;
    for (let attempt = 0; attempt < 40; attempt++)
      await http().get('/fixture/private').set('Cookie', expired).expect(401);
    // Guesses, each a cookie of its own, count each.
    const unknown = (attempt: number) =>
      `__Host-shipkeep_session=${'Z'.repeat(41)}${String(attempt).padStart(2, '0')}`;
    let refused = 0;
    for (let attempt = 0; attempt < 40 && refused === 0; attempt++) {
      const response = await http().get('/fixture/private').set('Cookie', unknown(attempt));
      if (response.status === 429) refused = attempt;
      else expect(response.status).toBe(401);
    }
    expect(refused).toBeGreaterThan(0);
    const lookups = authenticate.mock.calls.length;
    const held = await http().get('/fixture/private').set('Cookie', unknown(99)).expect(429);
    expect(held.headers['retry-after']).toBeDefined();
    // Turned away before the session lookup.
    expect(authenticate.mock.calls.length).toBe(lookups);
  });
  it('refuses what needs a message before the attempt limit when no email is sent (ADR 0020)', async () => {
    // With email: the attempt is counted, then the route runs.
    for (const route of ['sign-up', 'reset-link'])
      await http().post(`/fixture/${route}`).set('Origin', origin).send({}).expect(201);
    expect(acquire).toHaveBeenCalledTimes(2);

    mail.enabled = false;
    acquire.mockClear();
    for (const route of ['sign-up', 'reset-link'])
      await http()
        .post(`/fixture/${route}`)
        .set('Origin', origin)
        .send({ email: 'owner@example.com' })
        .expect(409)
        .expect((response) => {
          expect(response.body).toMatchObject({ code: 'email_not_configured' });
        });
    // Nothing was read to count an attempt: the answer cannot depend on the address.
    expect(acquire).not.toHaveBeenCalled();
    // What needs no message is not affected.
    await http().post('/fixture/public').set('Origin', origin).send({}).expect(201);
    expect(acquire).toHaveBeenCalledTimes(1);
  });
});
