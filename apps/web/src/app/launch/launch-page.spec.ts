import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { type FleetNode } from '../fleet/fleet-api';
import { IDENTITY_FETCH } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';
import { choose, fill, shown } from '../ui/select-testing';

import { LaunchPage } from './launch-page';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const PROJECT = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const ENV = '0190f5a8-7b1c-7e2d-8f3a-0000000000cc';
const APP = '0190f5a8-7b1c-7e2d-8f3a-0000000000dd';
const DEPLOYMENT = '0190f5a8-7b1c-7e2d-8f3a-0000000000ee';
const OTHER = '0190f5a8-7b1c-7e2d-8f3a-0000000000bc';
const STAGING = '0190f5a8-7b1c-7e2d-8f3a-0000000000cd';
const BASE = `/api/v1/organizations/${ORG}`;
const PROPOSALS = `POST ${BASE}/repository-proposals`;
const LAUNCH = `POST ${BASE}/repository-applications`;
const SECRET = 'sk_test_fake_value';
const repository = (id: number, fullName: string) => ({
  installationId: 31,
  id,
  fullName,
  defaultBranch: 'main',
  private: true,
});
const candidate = (directory: string, change = {}) => ({
  directory,
  configured: false,
  dockerfiles: ['Dockerfile'],
  language: null,
  ...change,
});
const proposal = {
  name: 'storefront',
  configPath: 'shipkeep.yml',
  build: { type: 'dockerfile', dockerfile: 'Dockerfile' },
  dockerfiles: [],
  language: null,
  ports: [3000, 9229],
  portVariable: false,
  commandUnknown: false,
  variables: ['STRIPE_KEY'],
  volumes: [],
  leftOut: 0,
  config: {
    version: 1,
    name: 'storefront',
    build: { type: 'dockerfile', dockerfile: 'Dockerfile' },
    auto_domain: true,
  },
};
const read = (change = {}) => ({
  repository: 'acme-corp/storefront',
  branch: 'main',
  commitSha: 'a'.repeat(40),
  candidates: [candidate('')],
  leftOut: 0,
  whole: true,
  compose: false,
  proposal,
  ...change,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (code: string, status = 409, more = {}) =>
  json({ code, title: 'Refused', status, ...more }, status);

describe('deploying a repository', () => {
  let harness: RouterTestingHarness;
  let requests: { method: string; path: string; body: unknown; key: string | null }[];
  let routes: Partial<Record<string, () => Response | Promise<Response>>>;
  let role: 'owner' | 'member';
  const projects = signal<{ id: string; name: string; gitWriteMode: string }[]>([]);

  beforeEach(async () => {
    requests = [];
    role = 'owner';
    projects.set([]);
    routes = {
      [`GET ${BASE}/github-app`]: () =>
        json({
          apps: [
            {
              appId: 1,
              slug: 'shipkeep-acme',
              name: 'Shipkeep acme',
              url: 'https://github.com/apps/shipkeep-acme',
            },
          ],
        }),
      [`GET ${BASE}/github-app/repositories`]: () =>
        json({
          repositories: [
            repository(701, 'acme-corp/storefront'),
            repository(702, 'acme-corp/platform'),
          ],
          truncated: false,
          unreachable: [],
        }),
      [PROPOSALS]: () => json(read()),
      [LAUNCH]: () =>
        json(
          {
            application: { id: APP },
            projectId: PROJECT,
            environmentId: ENV,
            deploymentId: DEPLOYMENT,
          },
          201,
        ),
      [`GET ${BASE}/projects/${PROJECT}/environments`]: () =>
        json({ items: [{ id: ENV, name: 'production', protected: true }] }),
      [`GET ${BASE}/projects/${PROJECT}/environments/${ENV}/secrets`]: () =>
        json({ items: [{ name: 'STRIPE_KEY' }] }),
      [`GET ${BASE}/projects/${PROJECT}/environments/${ENV}/databases`]: () => json({ items: [] }),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          [
            { path: 'orgs/:organizationId/new/repository', component: LaunchPage },
            { path: '**', children: [] },
          ],
          withComponentInputBinding(),
        ),
        {
          provide: ShellContext,
          useValue: {
            projects,
            nodes: signal([
              {
                id: 'n1',
                name: 'edge-1',
                status: 'ready',
                facts: {},
                publicAddresses: ['8.8.8.8'],
                applicationDomain: 'apps.example.com',
              } as unknown as FleetNode,
            ]),
            role: () => role,
            roleIn: () => role,
            roleRead: () => true,
            projectsIn: projects,
          },
        },
        {
          provide: IDENTITY_FETCH,
          useValue: async (request: Request) => {
            const { pathname: path } = new URL(request.url);
            const text = request.method === 'GET' ? '' : await request.clone().text();
            requests.push({
              method: request.method,
              path,
              body: text ? (JSON.parse(text) as unknown) : undefined,
              key: request.headers.get('idempotency-key'),
            });
            const handler = routes[`${request.method} ${path}`];
            return handler ? handler() : json({}, 404);
          },
        },
      ],
    });
    harness = await RouterTestingHarness.create();
  });

  const element = (): HTMLElement => {
    const found = harness.routeNativeElement;
    if (!found) throw new Error('missing route');
    return found;
  };
  const settle = async () => {
    for (let round = 0; round < 8; round++) {
      await new Promise((resolve) => setTimeout(resolve));
      harness.detectChanges();
    }
  };
  const open = async (query = '?repository=31:701') => {
    await harness.navigateByUrl(`/orgs/${ORG}/new/repository${query}`);
    await settle();
  };
  const button = (name: string): HTMLButtonElement => {
    const found = [...element().querySelectorAll('button')].find(
      (one) => one.textContent.trim() === name,
    );
    if (!found) throw new Error(`No button ${name}`);
    return found;
  };
  const type = async (id: string, value: string) => {
    const field = element().querySelector<HTMLElement>(`#${id}`);
    if (!field) throw new Error(`No field ${id}`);
    await fill(field, value);
    await settle();
  };
  const click = async (name: string) => {
    button(name).click();
    await settle();
  };
  const sent = (route: string) =>
    requests.filter(({ method, path }) => `${method} ${path}` === route);
  const left = () =>
    [...element().querySelectorAll('#launch-left li')].map((one) => one.textContent.trim());

  it('sends to the integrations while GitHub is not connected', async () => {
    routes[`GET ${BASE}/github-app`] = () => json({ apps: [] });
    await open('');
    expect(element().textContent).toContain('Connect GitHub first');
    expect(element().querySelector(`a[href="/orgs/${ORG}/integrations"]`)).not.toBeNull();
    expect(sent(PROPOSALS)).toEqual([]);
  });

  it('says when the integration cannot be read, and reads it again', async () => {
    const answer = routes[`GET ${BASE}/github-app`];
    routes[`GET ${BASE}/github-app`] = () => json({}, 503);
    await open('');
    expect(element().querySelector('[role="alert"]')?.textContent).toContain('could not be read');
    routes[`GET ${BASE}/github-app`] = answer;
    await click('Try again');
    expect(element().textContent).toContain('acme-corp/storefront');
  });

  it('asks for a repository, then for what it did not find in it, and deploys once', async () => {
    await open('');
    expect(element().querySelectorAll('a[href*="repository=31"]')).toHaveLength(2);
    await open();
    expect(sent(PROPOSALS).map(({ body }) => body)).toEqual([
      { installationId: 31, repositoryId: 701 },
    ]);
    expect(left()).toEqual([
      'Give the port it listens on, from 1 to 65535.',
      'Fill in or leave out 1 variable.',
    ]);
    // Nothing was typed yet: nothing is wrong yet.
    expect(element().querySelector('[aria-invalid="true"]')).toBeNull();
    expect(button('Deploy').disabled).toBe(true);

    await click('3000');
    await type('launch-variable-STRIPE_KEY', SECRET);
    expect(left()).toEqual([]);
    expect(element().textContent).toContain('It answers in HTTPS, under apps.example.com.');
    expect(element().querySelector('pre')?.textContent).not.toContain(SECRET);
    await click('Deploy');
    const [launch, ...others] = sent(LAUNCH);
    expect(others).toEqual([]);
    expect(launch.key).toBeTruthy();
    expect(launch.body).toEqual({
      installationId: 31,
      repositoryId: 701,
      branch: 'main',
      directory: '',
      config: {
        version: 1,
        name: 'storefront',
        build: { type: 'dockerfile', dockerfile: 'Dockerfile' },
        run: { port: 3000 },
        auto_domain: true,
        secrets: ['STRIPE_KEY'],
      },
      newProject: { name: 'storefront', slug: 'storefront', gitWriteMode: 'pull_request' },
      newEnvironment: { name: 'production', deployEachPush: true },
      secrets: [{ name: 'STRIPE_KEY', value: SECRET }],
    });
    expect(TestBed.inject(Router).url).toBe(
      `/orgs/${ORG}/projects/${PROJECT}/environments/${ENV}/applications/${APP}/deployments/${DEPLOYMENT}`,
    );
  });

  it('sends a secret of several lines with its line breaks', async () => {
    await open();
    await click('3000');
    await type('launch-variable-STRIPE_KEY', 'first line\nsecond line\n');
    await click('Deploy');
    expect(sent(LAUNCH)[0].body).toMatchObject({
      secrets: [{ name: 'STRIPE_KEY', value: 'first line\nsecond line' }],
    });
  });

  // The field is hidden: a line break lost on the way would not be seen.
  it('loses no line break of a secret that is typed in several times', async () => {
    await open();
    await click('3000');
    const field = () => element().querySelector<HTMLTextAreaElement>('#launch-variable-STRIPE_KEY');
    await type('launch-variable-STRIPE_KEY', 'first line\n');
    expect(field()?.value).toBe('first line\n');
    for (const added of ['\n', 'third line', '\n'])
      await type('launch-variable-STRIPE_KEY', `${field()?.value ?? ''}${added}`);
    await click('Deploy');
    expect(sent(LAUNCH)[0].body).toMatchObject({
      secrets: [{ name: 'STRIPE_KEY', value: 'first line\n\nthird line' }],
    });
  });

  it('asks for a secret that is a line break and nothing else', async () => {
    await open();
    await click('3000');
    await type('launch-variable-STRIPE_KEY', '\n');
    expect(element().textContent).toContain('Fill in or leave out 1 variable.');
  });

  it('keeps the answers after a refusal, and the next try is another request', async () => {
    await open();
    await click('3000');
    await type('launch-variable-STRIPE_KEY', SECRET);
    const accept = routes[LAUNCH];
    routes[LAUNCH] = () => problem('project_name_unavailable');
    await click('Deploy');
    expect(element().querySelector('[role="alert"].alert')?.textContent).toContain(
      'A project with this name already exists.',
    );
    routes[LAUNCH] = accept;
    await type('launch-project-name', 'Shop');
    expect(element().querySelector('[role="alert"].alert')).toBeNull();
    await click('Deploy');
    const [first, second] = sent(LAUNCH);
    expect(second.key).not.toBe(first.key);
    expect(second.body).toMatchObject({
      newProject: { name: 'Shop', slug: 'shop' },
      secrets: [{ name: 'STRIPE_KEY', value: SECRET }],
    });
  });

  it('uses the same request after an answer that never came', async () => {
    await open();
    await click('3000');
    await click('Paste a .env');
    await type('launch-env', `STRIPE_KEY=${SECRET}\nbad-name=1`);
    await click('Fill in the variables');
    expect(element().textContent).toContain('1 variable filled in.');
    expect(element().textContent).toContain('1 name was left out');
    const accept = routes[LAUNCH];
    routes[LAUNCH] = () => Promise.reject(new TypeError('network'));
    await click('Deploy');
    routes[LAUNCH] = accept;
    await click('Deploy');
    const [first, second] = sent(LAUNCH);
    expect(second.key).toBe(first.key);
  });

  it('reads each application of a repository once, and again when asked', async () => {
    const several = {
      repository: 'acme-corp/platform',
      candidates: [candidate('apps/api'), candidate('apps/web', { configured: true })],
      compose: true,
      proposal: null,
    };
    routes[PROPOSALS] = () => json(read(several));
    await open('?repository=31:702');
    expect(element().textContent).toContain('This repository has several applications');
    expect(element().textContent).toContain('It has a Compose file');
    expect(element().textContent).not.toContain('What happens next');
    await open('?repository=31:702&directory=apps/web');
    expect(element().textContent).toContain('It has a shipkeep.yml, which is used as it is.');
    expect(sent(PROPOSALS)).toHaveLength(2);
    await open('?repository=31:702');
    await open('?repository=31:702&directory=apps/web');
    expect(sent(PROPOSALS)).toHaveLength(2);
    // The branch shown is asked for again: what GitHub has now, not what was read.
    await click('Read');
    expect(sent(PROPOSALS)).toHaveLength(3);
    expect(sent(PROPOSALS).at(-1)?.body).toMatchObject({ directory: 'apps/web' });
  });

  it('asks for the secrets a shipkeep.yml needs once the environment turns out not to have them', async () => {
    routes[PROPOSALS] = () =>
      json(read({ candidates: [candidate('', { configured: true })], proposal: null }));
    await open();
    expect(element().querySelector('#launch-new-variable')).toBeNull();
    const accept = routes[LAUNCH];
    routes[LAUNCH] = () =>
      problem('secrets_missing', 409, { details: { missing: ['SMTP_PASSWORD'] } });
    await click('Deploy');
    expect(left()).toEqual(['Fill in or leave out 1 variable.']);
    routes[LAUNCH] = accept;
    await type('launch-variable-SMTP_PASSWORD', SECRET);
    await click('Deploy');
    const body = sent(LAUNCH).at(-1)?.body;
    expect(body).toMatchObject({ secrets: [{ name: 'SMTP_PASSWORD', value: SECRET }] });
    expect(body).not.toHaveProperty('config');
  });

  it('uses the environment asked for, with what it has', async () => {
    projects.set([{ id: PROJECT, name: 'Shop', gitWriteMode: 'commit' }]);
    await open(`?repository=31:701&project=${PROJECT}&environment=${ENV}`);
    expect(shown('launch-project')).toBe('Shop');
    expect(shown('launch-environment')).toBe('production');
    expect(element().textContent).toContain('The environment has it already');
    expect(element().textContent).toContain('Commit shipkeep.yml to main');
    expect(element().textContent).toContain('Then hold each push to main for an administrator');
    expect(
      element().querySelector(
        `a[href="/orgs/${ORG}/projects/${PROJECT}/environments/${ENV}?create=github"]`,
      ),
    ).not.toBeNull();
    await click('3000');
    await click('Deploy');
    expect(sent(LAUNCH)[0]?.body).toMatchObject({ projectId: PROJECT, environmentId: ENV });
    expect(sent(LAUNCH)[0]?.body).not.toHaveProperty('secrets');
  });

  it('lets a member choose among the projects there are, not create one', async () => {
    role = 'member';
    projects.set([{ id: PROJECT, name: 'Shop', gitWriteMode: 'pull_request' }]);
    await open();
    expect(shown('launch-project')).toBe('Shop');
    await expect(choose('launch-project', 'A new project')).rejects.toThrow('has no option');
  });

  it('says why a repository could not be read, or that there is nothing to deploy', async () => {
    routes[PROPOSALS] = () => problem('github_repository_unavailable', 404);
    await open();
    expect(element().querySelector('[role="alert"]')?.textContent).toContain(
      'The GitHub App does not reach this repository',
    );
    routes[PROPOSALS] = () => problem('rate_limited', 429);
    await click('Read again');
    expect(element().querySelector('[role="alert"]')?.textContent).toContain('10 times a minute');
    routes[PROPOSALS] = () => json(read({ candidates: [], proposal: null }));
    await click('Read again');
    expect(element().textContent).toContain('Nothing to deploy was found');
    routes[PROPOSALS] = () =>
      json(
        read({
          candidates: [candidate('', { dockerfiles: [], language: 'rust' })],
          proposal: { ...proposal, build: null, language: 'rust' },
        }),
      );
    await click('Read');
    expect(element().textContent).toContain('Rust was recognised, and Shipkeep does not build it');
    await open('?repository=31:999');
    expect(element().querySelector('[role="alert"]')?.textContent).toContain('choose another one');
  });

  it('asks which Dockerfile, and reads the repository with it', async () => {
    const several = candidate('', { dockerfiles: ['Dockerfile.web', 'Dockerfile.job'] });
    routes[PROPOSALS] = () =>
      json(
        read({
          candidates: [several],
          proposal: { ...proposal, build: null, dockerfiles: several.dockerfiles },
        }),
      );
    await open();
    expect(left()[0]).toBe('Choose its Dockerfile.');
    routes[PROPOSALS] = () => json(read({ candidates: [several] }));
    await choose('launch-dockerfile', 'Dockerfile.web');
    await settle();
    expect(sent(PROPOSALS).at(-1)?.body).toMatchObject({ dockerfile: 'Dockerfile.web' });
    expect(left()).not.toContain('Choose its Dockerfile.');
  });

  it('keeps the place chosen when the shell reads its projects again', async () => {
    const list = () => [
      { id: PROJECT, name: 'Shop', gitWriteMode: 'commit' },
      { id: OTHER, name: 'Blog', gitWriteMode: 'commit' },
    ];
    projects.set(list());
    routes[`GET ${BASE}/projects/${OTHER}/environments`] = () =>
      json({ items: [{ id: STAGING, name: 'staging', protected: false }] });
    await open(`?repository=31:701&project=${PROJECT}&environment=${ENV}`);
    await choose('launch-project', 'Blog');
    await settle();
    projects.set(list());
    await settle();
    expect([shown('launch-project'), shown('launch-environment')]).toEqual(['Blog', 'staging']);
    await choose('launch-project', 'A new project');
    projects.set(list());
    await settle();
    expect(shown('launch-project')).toBe('A new project');
  });

  it('leaves nothing to deploy when another branch or Dockerfile cannot be read', async () => {
    const several = candidate('', { dockerfiles: ['Dockerfile', 'Dockerfile.job'] });
    routes[PROPOSALS] = () => json(read({ candidates: [several] }));
    await open();
    await click('3000');
    await type('launch-variable-STRIPE_KEY', SECRET);
    expect(button('Deploy').disabled).toBe(false);

    routes[PROPOSALS] = () => problem('repository_dockerfile_unknown', 400);
    await choose('launch-dockerfile', 'Dockerfile.job');
    await settle();
    expect(element().textContent).toContain('This Dockerfile is no longer in the repository');
    expect(button('Deploy').disabled).toBe(true);

    routes[PROPOSALS] = () => problem('github_branch_not_found', 400);
    await open('?repository=31:701&branch=next');
    expect(element().textContent).toContain('This branch does not exist in the repository.');
    expect(element().textContent).not.toContain('What happens next');
    // The answers given are for the same application, and still there once a branch is read.
    routes[PROPOSALS] = () => json(read({ branch: 'next', candidates: [several] }));
    await click('Read again');
    expect(button('Deploy').disabled).toBe(false);
    await click('Deploy');
    expect(sent(LAUNCH)[0]?.body).toMatchObject({
      branch: 'next',
      config: { run: { port: 3000 } },
      secrets: [{ name: 'STRIPE_KEY', value: SECRET }],
    });
  });

  it('takes no change while it deploys', async () => {
    await open();
    await click('3000');
    await type('launch-variable-STRIPE_KEY', SECRET);
    let answer: (response: Response) => void = () => undefined;
    routes[LAUNCH] = () => new Promise<Response>((resolve) => (answer = resolve));
    await click('Deploy');
    for (const id of ['launch-name', 'launch-project', 'launch-variable-STRIPE_KEY'])
      expect(element().querySelector(`#${id}`)?.matches(':disabled')).toBe(true);
    expect(button('Read').disabled).toBe(true);
    answer(problem('application_name_taken'));
    await settle();
    expect(element().querySelector('#launch-name')?.matches(':disabled')).toBe(false);
  });

  it('can be tried again after a conflict that has no words here', async () => {
    await open();
    await click('3000');
    await type('launch-variable-STRIPE_KEY', SECRET);
    const accept = routes[LAUNCH];
    routes[LAUNCH] = () => problem('something_new');
    await click('Deploy');
    expect(element().querySelector('[role="alert"].alert')).not.toBeNull();
    routes[LAUNCH] = accept;
    await click('Deploy');
    const [first, second] = sent(LAUNCH);
    expect(second.key).not.toBe(first.key);
  });

  it('keeps the secrets given when another one turns out to be missing', async () => {
    routes[PROPOSALS] = () =>
      json(read({ candidates: [candidate('', { configured: true })], proposal: null }));
    await open();
    const accept = routes[LAUNCH];
    const missing = (name: string) => () =>
      problem('secrets_missing', 409, { details: { missing: [name] } });
    routes[LAUNCH] = missing('SMTP_PASSWORD');
    await click('Deploy');
    await type('launch-variable-SMTP_PASSWORD', SECRET);
    routes[LAUNCH] = missing('STRIPE_KEY');
    await click('Deploy');
    await type('launch-variable-STRIPE_KEY', SECRET);
    routes[LAUNCH] = accept;
    await click('Deploy');
    expect(sent(LAUNCH).at(-1)?.body).toMatchObject({
      secrets: [
        { name: 'SMTP_PASSWORD', value: SECRET },
        { name: 'STRIPE_KEY', value: SECRET },
      ],
    });
  });

  it('uses a secret that is there and was not in the list', async () => {
    projects.set([{ id: PROJECT, name: 'Shop', gitWriteMode: 'commit' }]);
    routes[`GET ${BASE}/projects/${PROJECT}/environments/${ENV}/secrets`] = () => json({}, 503);
    await open(`?repository=31:701&project=${PROJECT}&environment=${ENV}`);
    await click('3000');
    await type('launch-variable-STRIPE_KEY', SECRET);
    const accept = routes[LAUNCH];
    routes[LAUNCH] = () =>
      problem('secret_already_set', 409, { details: { names: ['STRIPE_KEY'] } });
    await click('Deploy');
    expect(element().textContent).toContain('The environment has it already');
    routes[LAUNCH] = accept;
    await click('Deploy');
    expect(sent(LAUNCH).at(-1)?.body).not.toHaveProperty('secrets');
  });

  it('reads a directory that was typed, whatever it holds', async () => {
    const elsewhere = { candidates: [], leftOut: 1 };
    routes[PROPOSALS] = () => json(read({ ...elsewhere, proposal: null }));
    await open('?repository=31:702&directory=a/b/c/d/e');
    expect(element().textContent).toContain('It has a shipkeep.yml, which is used as it is.');
    expect(element().textContent).not.toContain('Nothing to deploy was found');

    const dockerfiles = ['Dockerfile.web', 'Dockerfile.job'];
    routes[PROPOSALS] = () =>
      json(read({ ...elsewhere, proposal: { ...proposal, build: null, dockerfiles } }));
    await open('?repository=31:702&directory=a/b/c/d/f');
    routes[PROPOSALS] = () => json(read(elsewhere));
    await choose('launch-dockerfile', 'Dockerfile.web');
    await settle();
    // Once one is chosen the other can still be.
    await choose('launch-dockerfile', 'Dockerfile.job');
    await settle();
    expect(sent(PROPOSALS).at(-1)?.body).toMatchObject({ dockerfile: 'Dockerfile.job' });

    routes[PROPOSALS] = () => problem('repository_directory_unknown', 400);
    await open('?repository=31:702&directory=docs');
    expect(element().textContent).toContain('No application was found in this directory');
    expect(element().querySelector('details[open] #launch-directory')).not.toBeNull();
  });

  it('asks for no directory in a repository too large to be listed', async () => {
    projects.set([{ id: PROJECT, name: 'Shop', gitWriteMode: 'commit' }]);
    routes[PROPOSALS] = () => json(read({ whole: false, candidates: [], proposal: null }));
    await open(`?repository=31:701&project=${PROJECT}&environment=${ENV}`);
    expect(element().textContent).toContain('add it by its path');
    expect(element().querySelector('#launch-directory')).toBeNull();
    expect(element().querySelector('details[open] a[href*="create=github"]')).not.toBeNull();
  });

  it('reads with the right a member has, in an environment that is not protected', async () => {
    role = 'member';
    projects.set([{ id: PROJECT, name: 'Shop', gitWriteMode: 'pull_request' }]);
    routes[`GET ${BASE}/projects/${PROJECT}/environments`] = () =>
      json({
        items: [
          { id: ENV, name: 'production', protected: true },
          { id: STAGING, name: 'staging', protected: false },
        ],
      });
    await open();
    expect(shown('launch-environment')).toBe('staging');
    expect(sent(PROPOSALS).map(({ body }) => body)).toEqual([
      { installationId: 31, repositoryId: 701, projectId: PROJECT, environmentId: STAGING },
    ]);
  });

  it('lets a member choose another place when they may not deploy in the first', async () => {
    role = 'member';
    projects.set([{ id: PROJECT, name: 'Shop', gitWriteMode: 'pull_request' }]);
    routes[`GET ${BASE}/projects/${PROJECT}/environments`] = () =>
      json({
        items: [
          { id: ENV, name: 'production', protected: true },
          { id: STAGING, name: 'staging', protected: true },
        ],
      });
    const accept = routes[PROPOSALS];
    routes[PROPOSALS] = () => problem('resource_not_found', 404);
    await open();
    expect(element().textContent).toContain('You may not deploy there');
    routes[PROPOSALS] = accept;
    await choose('launch-environment', 'staging');
    await settle();
    expect(sent(PROPOSALS).at(-1)?.body).toMatchObject({ environmentId: STAGING });
    expect(element().textContent).toContain('What happens next');
    expect(element().querySelectorAll('#launch-environment')).toHaveLength(1);
    // A project administrator may also create one: it is read with that right.
    routes[PROPOSALS] = () => problem('resource_not_found', 404);
    await click('Read');
    await choose('launch-environment', 'A new environment');
    await settle();
    await click('Read again');
    expect(sent(PROPOSALS).at(-1)?.body).toEqual({
      installationId: 31,
      repositoryId: 701,
      projectId: PROJECT,
    });
  });

  it('tells a member without a project that they need a role in one', async () => {
    role = 'member';
    await open();
    expect(element().textContent).toContain('You have no project to deploy in yet.');
    expect(sent(PROPOSALS)).toEqual([]);
  });

  it('creates no environment because those of the project could not be read', async () => {
    projects.set([{ id: PROJECT, name: 'Shop', gitWriteMode: 'commit' }]);
    const answer = routes[`GET ${BASE}/projects/${PROJECT}/environments`];
    routes[`GET ${BASE}/projects/${PROJECT}/environments`] = () => json({}, 503);
    routes[PROPOSALS] = () => json(read({ proposal: { ...proposal, variables: [] } }));
    await open(`?repository=31:701&project=${PROJECT}&environment=${ENV}`);
    await click('3000');
    expect(element().textContent).toContain('The environments of this project could not be read.');
    expect(element().querySelector('#launch-environment-name')).toBeNull();
    expect(button('Deploy').disabled).toBe(true);
    routes[`GET ${BASE}/projects/${PROJECT}/environments`] = answer;
    await click('Try again');
    expect(shown('launch-environment')).toBe('production');
    expect(button('Deploy').disabled).toBe(false);
  });

  it('keeps the focus on what follows', async () => {
    await open('');
    element().querySelector<HTMLElement>('a[href*="repository=31:701"]')?.click();
    await settle();
    expect(document.activeElement?.textContent).toContain('acme-corp/storefront');
    await click('Paste a .env');
    await type('launch-env', 'MINE=yes');
    await click('Fill in the variables');
    expect(document.activeElement?.textContent).toContain('Paste a .env');
    element().querySelector<HTMLElement>('[aria-label="Remove MINE"]')?.click();
    await settle();
    expect(document.activeElement?.id).toBe('launch-new-variable');
    await open('');
    expect(document.activeElement?.id).toBe('repositories-title');
  });
});
