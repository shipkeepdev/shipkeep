import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';

import { IDENTITY_FETCH } from '../identity/identity-api';
import { choose as pick, shown } from '../ui/select-testing';

import { PROFILE_ONLY, type TokenGrant, TokenScopePicker } from './token-scope-picker';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const OTHER = '0190f5a8-7b1c-7e2d-8f3a-0000000000a1';
const PROJECT = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const ENV = '0190f5a8-7b1c-7e2d-8f3a-0000000000cc';
const stamp = { createdAt: '2026-11-07T12:00:00Z', updatedAt: '2026-11-07T12:00:00Z' };
const page = (items: unknown[]) =>
  new Response(JSON.stringify({ items, nextCursor: null }), {
    headers: { 'content-type': 'application/json' },
  });

describe('token scope picker', () => {
  let fixture: ComponentFixture<TokenScopePicker>;
  let grants: TokenGrant[];
  let refuseOrganizations: boolean;
  let customFetch: ((request: Request) => Response | Promise<Response>) | null;

  async function create(queryParams?: Record<string, string>): Promise<void> {
    TestBed.configureTestingModule({
      providers: [
        ...(queryParams
          ? [
              {
                provide: ActivatedRoute,
                useValue: { snapshot: { queryParamMap: convertToParamMap(queryParams) } },
              },
            ]
          : []),
        {
          provide: IDENTITY_FETCH,
          useValue: (request: Request) => {
            if (customFetch) return customFetch(request);
            const path = new URL(request.url).pathname;
            if (path === '/api/v1/organizations')
              return refuseOrganizations
                ? new Response('{}', { status: 500 })
                : page([
                    { id: ORG, name: 'Acme', slug: 'acme', ...stamp },
                    { id: OTHER, name: 'Other', slug: 'other', ...stamp },
                  ]);
            if (path.endsWith('/projects'))
              return page([{ id: PROJECT, organizationId: ORG, name: 'Billing', slug: 'billing' }]);
            return page([{ id: ENV, organizationId: ORG, projectId: PROJECT, name: 'production' }]);
          },
        },
      ],
    });
    fixture = TestBed.createComponent(TokenScopePicker);
    grants = [];
    fixture.componentInstance.grantChange.subscribe((grant) => grants.push(grant));
    await settle();
  }
  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    fixture.detectChanges();
  }
  function element(): HTMLElement {
    return fixture.nativeElement as HTMLElement;
  }
  async function choose(id: string, value: string): Promise<void> {
    await pick(id, { value });
    await settle();
  }
  async function tick(id: string): Promise<void> {
    const box = element().querySelector<HTMLInputElement>(`[id="${id}"]`);
    if (!box) throw new Error(`missing ${id}`);
    box.click();
    await settle();
  }
  const offered = () =>
    [...element().querySelectorAll('input[type="checkbox"][id^="token-permission-"]')].map((box) =>
      box.id.replace('token-permission-', ''),
    );
  const grant = () => grants.at(-1);

  beforeEach(() => {
    refuseOrganizations = false;
    customFetch = null;
  });

  it('starts with the account profile only', async () => {
    await create();
    expect(grant()).toEqual(PROFILE_ONLY);
    expect(element().textContent).toContain('can only read your account profile');
  });

  it('grants nothing on an organization until a permission is ticked', async () => {
    await create();
    await choose('token-organization', ORG);
    expect(grant()).toEqual({ scopes: [] });
    await tick('token-permission-audit.read');
    expect(grant()).toEqual({ scopes: [{ permission: 'audit.read', organizationId: ORG }] });
    await tick('token-permission-audit.read');
    expect(grant()).toEqual({ scopes: [] });
  });

  it('offers each permission only at the level the API accepts it', async () => {
    await create();
    await choose('token-organization', ORG);
    expect(offered()).toEqual([
      'organization.read',
      'organization.update',
      'project.create',
      'node.manage',
      'audit.read',
    ]);
    await choose('token-project', PROJECT);
    expect(offered()).toEqual(['project.read', 'project.update', 'environment.create']);
    await choose('token-environment', ENV);
    expect(offered()).toEqual([
      'environment.read',
      'environment.update',
      'deploy.run',
      'secret.write',
      'volume.delete',
      'database.delete',
      ...['project.read', 'organization.read'],
    ]);
  });

  it('says what the other levels offer, and which choice leads there', async () => {
    await create();
    await choose('token-organization', ORG);
    await choose('token-project', PROJECT);
    const elsewhere = () =>
      element().querySelector('#token-elsewhere')?.textContent.replace(/\s+/g, ' ') ?? '';
    // A project token cannot deploy: the form says that an environment gives it.
    expect(elsewhere()).toContain('With an environment: Read environments');
    expect(elsewhere()).toContain('Change applications and deploy them;');
    expect(elsewhere()).toContain('With All projects:');
    await choose('token-environment', ENV);
    expect(elsewhere()).not.toContain('With an environment:');
    // What it can read above it is offered, and not said to be elsewhere.
    expect(elsewhere()).toContain('With a project and All environments: Change project settings');
    expect(elsewhere()).toContain('With All projects: Change organization settings');
  });

  it('never keeps a permission the chosen level does not offer', async () => {
    await create();
    await choose('token-organization', ORG);
    await tick('token-permission-audit.read');
    await choose('token-project', PROJECT);
    expect(grant()).toEqual({ scopes: [] });
    await choose('token-environment', ENV);
    await tick('token-permission-deploy.run');
    expect(grant()).toEqual({
      scopes: [
        { permission: 'deploy.run', organizationId: ORG, projectId: PROJECT, environmentId: ENV },
      ],
    });
  });

  it('lets a token read above its environment, each level by its own name (ADR 0040)', async () => {
    await create();
    await choose('token-organization', ORG);
    await choose('token-project', PROJECT);
    await choose('token-environment', ENV);
    for (const permission of ['deploy.run', 'project.read', 'organization.read'])
      await tick(`token-permission-${permission}`);
    expect(grant()).toEqual({
      scopes: [
        { permission: 'deploy.run', organizationId: ORG, projectId: PROJECT, environmentId: ENV },
        { permission: 'project.read', organizationId: ORG, projectId: PROJECT },
        { permission: 'organization.read', organizationId: ORG },
      ],
    });
    // Tied to its project, it stays inside: the API would refuse the whole token.
    await tick('token-bound');
    expect(offered()).not.toContain('organization.read');
    expect(grant()?.scopes.map((scope) => scope.permission)).toEqual([
      'deploy.run',
      'project.read',
    ]);
    // Back on the whole project, nothing of the environment is left.
    await choose('token-environment', '');
    expect(grant()?.scopes).toEqual([
      { permission: 'project.read', organizationId: ORG, projectId: PROJECT },
    ]);
  });

  it('selects in one click what an assistant needs, and nothing more', async () => {
    const preset = () => element().querySelector<HTMLButtonElement>('#token-assistant');
    const said = () => element().querySelector('#token-assistant-selected')?.textContent.trim();
    await create();
    await choose('token-organization', ORG);
    await choose('token-project', PROJECT);
    // An assistant works in one environment: there is nothing to select before it is chosen.
    expect(preset()).toBeNull();
    await choose('token-environment', ENV);
    expect(grant()).toEqual({ scopes: [] });
    await tick('token-permission-secret.write');
    preset()?.click();
    await settle();
    expect(grant()?.scopes.map((scope) => scope.permission)).toEqual([
      'environment.read',
      'deploy.run',
      'project.read',
      'organization.read',
    ]);
    expect(said()).toContain('Selected.');
    // One that only reads: the choice stays the person's, and the sentence goes with the preset.
    await tick('token-permission-deploy.run');
    expect(grant()?.scopes.map((scope) => scope.permission)).toEqual([
      'environment.read',
      'project.read',
      'organization.read',
    ]);
    expect(said()).toBe('');
  });

  it('says what an assistant loses when its token is tied to the project', async () => {
    const said = () => element().querySelector('#token-assistant-selected')?.textContent.trim();
    const select = async () => {
      element().querySelector<HTMLButtonElement>('#token-assistant')?.click();
      await settle();
    };
    await create();
    await choose('token-organization', ORG);
    await choose('token-project', PROJECT);
    await choose('token-environment', ENV);
    await tick('token-bound');
    expect(said()).toBe('');
    await select();
    expect(said()).toContain('cannot read the repositories');
    expect(grant()?.scopes.map((scope) => scope.permission)).toEqual([
      'environment.read',
      'deploy.run',
      'project.read',
    ]);
    // Untied, it is what an assistant needs; tied again after that, it is said again.
    await tick('token-bound');
    expect(said()).toContain('Selected.');
    await tick('token-bound');
    expect(said()).toContain('cannot read the repositories');
  });

  it('ties the token to a project only on request, and forgets that with the project', async () => {
    await create();
    await choose('token-organization', ORG);
    expect(element().querySelector('#token-bound')).toBeNull();
    await choose('token-project', PROJECT);
    await tick('token-permission-project.read');
    expect(grant()?.project).toBeUndefined();
    await tick('token-bound');
    expect(grant()).toEqual({
      scopes: [{ permission: 'project.read', organizationId: ORG, projectId: PROJECT }],
      project: { organizationId: ORG, projectId: PROJECT },
    });
    await choose('token-project', '');
    expect(grant()?.project).toBeUndefined();
  });

  it('clears everything when the organization changes', async () => {
    await create();
    await choose('token-organization', ORG);
    await tick('token-permission-audit.read');
    await choose('token-project', PROJECT);
    await choose('token-organization', OTHER);
    expect(grant()).toEqual({ scopes: [] });
    await choose('token-organization', '');
    expect(grant()).toEqual(PROFILE_ONLY);
  });

  it('stays on the profile when organizations cannot be loaded', async () => {
    refuseOrganizations = true;
    await create();
    expect(element().querySelector('[role="alert"]')).not.toBeNull();
    expect(grant()).toEqual(PROFILE_ONLY);
  });

  it('preselects organization, project and environment from query parameters', async () => {
    await create({ organizationId: ORG, projectId: PROJECT, environmentId: ENV });
    expect(shown('token-organization')).toBe('Acme');
    expect(shown('token-project')).toBe('Billing');
    expect(shown('token-environment')).toBe('production');
    await tick('token-permission-deploy.run');
    expect(grant()).toEqual({
      scopes: [
        { permission: 'deploy.run', organizationId: ORG, projectId: PROJECT, environmentId: ENV },
      ],
    });
  });

  it('clears a missing query environment, keeps permissions unticked and shows a notice', async () => {
    const missing = '0190f5a8-7b1c-7e2d-8f3a-0000000000dd';
    await create({ organizationId: ORG, projectId: PROJECT, environmentId: missing });
    expect(shown('token-environment')).toBe('All environments');
    expect(element().textContent).toContain('The linked environment is no longer available.');
    expect(offered()).toEqual(['project.read', 'project.update', 'environment.create']);
    await tick('token-permission-project.read');
    expect(grant()).toEqual({
      scopes: [{ permission: 'project.read', organizationId: ORG, projectId: PROJECT }],
    });
  });

  it('applies a query environment only after the loaded environments confirm it', async () => {
    let resolveEnvs!: (value: Response) => void;
    const pendingEnvs = new Promise<Response>((resolve) => {
      resolveEnvs = resolve;
    });
    customFetch = (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/api/v1/organizations')
        return page([{ id: ORG, name: 'Acme', slug: 'acme', ...stamp }]);
      if (path.endsWith('/projects'))
        return page([{ id: PROJECT, organizationId: ORG, name: 'Billing', slug: 'billing' }]);
      return pendingEnvs;
    };
    await create({ organizationId: ORG, projectId: PROJECT, environmentId: ENV });
    expect(element().querySelector('#token-environment')).toBeNull();
    expect(grant()).toEqual({ scopes: [] });
    resolveEnvs(page([{ id: ENV, organizationId: ORG, projectId: PROJECT, name: 'production' }]));
    await settle();
    expect(shown('token-environment')).toBe('production');
    expect(offered()).toEqual([
      'environment.read',
      'environment.update',
      'deploy.run',
      'secret.write',
      'volume.delete',
      'database.delete',
      ...['project.read', 'organization.read'],
    ]);
  });
});
