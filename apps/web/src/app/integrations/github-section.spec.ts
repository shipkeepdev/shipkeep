import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { IdentityRequestError } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';

import {
  type GithubApp,
  GithubApi,
  type GithubRepositories,
  type RepositoryConnection,
} from './github-api';
import { GithubSection } from './github-section';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const app: GithubApp = {
  appId: 42,
  slug: 'shipkeep-acme-a1b2c3',
  name: 'Shipkeep acme a1b2c3',
  ownerLogin: 'acme-corp',
  url: 'https://github.com/apps/shipkeep-acme-a1b2c3',
  createdAt: '2026-11-27T09:00:00Z',
};
const listing: GithubRepositories = {
  repositories: [
    {
      installationId: 7,
      id: 501,
      fullName: 'acme-corp/billing',
      defaultBranch: 'main',
      private: true,
    },
  ],
  truncated: false,
  unreachable: [],
};

const billing: RepositoryConnection = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000b1',
  name: 'billing',
  projectId: '0190f5a8-7b1c-7e2d-8f3a-0000000000b2',
  projectName: 'Shop',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000b3',
  environmentName: 'production',
  repository: 'acme-corp/billing',
  branch: 'main',
  connected: true,
  installationId: 501,
};

function setup(options: {
  app?: GithubApp | null;
  role?: string;
  connections?: RepositoryConnection[];
  repositories?: () => Promise<GithubRepositories>;
}) {
  const api = {
    app: vi.fn(() => Promise.resolve(options.app ?? null)),
    repositories: vi.fn(options.repositories ?? (() => Promise.resolve(listing))),
    startManifest: vi.fn((_organizationId: string, _body: unknown) =>
      Promise.resolve({
        url: 'https://github.com/settings/apps/new?state=abc',
        manifest: '{"name":"Shipkeep acme a1b2c3"}',
      }),
    ),
    startReplacement: vi.fn(
      (_organizationId: string, _app: GithubApp, _name: string, _where: unknown) =>
        Promise.resolve({
          url: 'https://github.com/settings/apps/new?state=def',
          manifest: '{"name":"Shipkeep acme d4e5f6"}',
        }),
    ),
    connections: vi.fn(() =>
      Promise.resolve({ items: options.connections ?? [], truncated: false }),
    ),
    connectApplication: vi.fn((_organizationId: string, _application: RepositoryConnection) =>
      Promise.resolve({}),
    ),
  };
  TestBed.configureTestingModule({
    imports: [GithubSection],
    providers: [
      provideRouter([]),
      { provide: GithubApi, useValue: api },
      { provide: ShellContext, useValue: { role: signal(options.role ?? 'owner') } },
    ],
  });
  TestBed.inject(I18n).use('en');
  const fixture = TestBed.createComponent(GithubSection);
  fixture.componentRef.setInput('organizationId', ORG);
  const root = () => fixture.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await Promise.resolve();
      fixture.detectChanges();
    }
    await fixture.whenStable();
    fixture.detectChanges();
  };
  return {
    api,
    root,
    settle,
    text: () => root().textContent.replace(/\s+/g, ' ').trim(),
    button: (label: string) =>
      [...root().querySelectorAll<HTMLButtonElement>('button')].find(
        (element) => element.textContent.trim() === label,
      ),
  };
}

describe('the Git sources of the integrations page', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const form of document.querySelectorAll('body > form')) form.remove();
  });

  it('lets an owner create the GitHub App: the manifest is posted to GitHub, as a form', async () => {
    const submitted: HTMLFormElement[] = [];
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
      this: HTMLFormElement,
    ) {
      submitted.push(this);
    });
    const page = setup({});
    await page.settle();
    expect(page.text()).toContain('GitLab, Gitea and Bitbucket are planned.');
    page.button('Create the GitHub App')?.click();
    await page.settle();
    expect(page.api.startManifest).toHaveBeenCalledWith(ORG, { owner: 'user' });
    expect(submitted).toHaveLength(1);
    const form = submitted.at(0);
    expect(form?.method).toBe('post');
    expect(form?.action).toBe('https://github.com/settings/apps/new?state=abc');
    expect(form?.querySelector<HTMLInputElement>('input[name="manifest"]')?.value).toBe(
      '{"name":"Shipkeep acme a1b2c3"}',
    );
  });

  it('names the GitHub organization when the App goes there', async () => {
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
    const page = setup({});
    await page.settle();
    page.root().querySelector<HTMLInputElement>('input[value="organization"]')?.click();
    await page.settle();
    const field = page.root().querySelector<HTMLInputElement>('#github-organization');
    if (!field) throw new Error('no organization field');
    field.value = ' acme-corp ';
    field.dispatchEvent(new Event('input'));
    page.button('Create the GitHub App')?.click();
    await page.settle();
    expect(page.api.startManifest).toHaveBeenCalledWith(ORG, {
      owner: 'organization',
      githubOrganization: 'acme-corp',
    });
  });

  it('never posts the manifest anywhere but GitHub', async () => {
    const submit = vi
      .spyOn(HTMLFormElement.prototype, 'submit')
      .mockImplementation(() => undefined);
    const page = setup({});
    page.api.startManifest.mockResolvedValueOnce({
      url: 'https://evil.example/apps',
      manifest: '{}',
    });
    await page.settle();
    page.button('Create the GitHub App')?.click();
    await page.settle();
    expect(submit).not.toHaveBeenCalled();
  });

  it('tells others that an owner creates it', async () => {
    const page = setup({ role: 'admin' });
    await page.settle();
    expect(page.text()).toContain('An owner of the organization creates it.');
    expect(page.button('Create the GitHub App')).toBeUndefined();
  });

  it('shows the App, where to install it, and the repositories it reaches', async () => {
    const page = setup({ app });
    await page.settle();
    expect(page.text()).toContain('Shipkeep acme a1b2c3');
    expect(page.text()).toContain('On the GitHub account acme-corp');
    expect(page.text()).toContain('acme-corp/billing');
    expect(page.text()).toContain('default branch main');
    const links = [...page.root().querySelectorAll<HTMLAnchorElement>('a')].map((a) => a.href);
    expect(links).toContain(`${app.url}/installations/new`);
    expect(links).toContain(app.url);
  });

  it('says when GitHub could not be reached for the repositories, and asks again', async () => {
    let fail = true;
    const page = setup({
      app,
      repositories: () =>
        fail ? Promise.reject(new IdentityRequestError(503)) : Promise.resolve(listing),
    });
    await page.settle();
    expect(page.text()).toContain('GitHub could not be reached. Try again in a moment.');
    fail = false;
    page.button('Try again')?.click();
    await page.settle();
    expect(page.text()).toContain('acme-corp/billing');
  });

  describe('replacing the App (#844)', () => {
    const type = (page: ReturnType<typeof setup>, name: string) => {
      const field = page.root().querySelector<HTMLInputElement>('#confirm-name');
      if (!field) throw new Error('no name to type');
      field.value = name;
      field.dispatchEvent(new Event('input'));
    };

    it('says what happens to the applications, and posts the manifest once the name is typed', async () => {
      const submitted: HTMLFormElement[] = [];
      vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
        this: HTMLFormElement,
      ) {
        submitted.push(this);
      });
      const page = setup({ app, connections: [billing] });
      await page.settle();
      page.button('Replace')?.click();
      await page.settle();
      expect(page.text()).toContain('Your applications keep running');
      expect(page.text()).toContain('connect them again here: billing');
      expect(page.text()).toContain('delete it there afterwards');
      type(page, 'Shipkeep acme');
      await page.settle();
      expect(page.button('Replace it on GitHub')?.disabled).toBe(true);
      type(page, app.name);
      await page.settle();
      page.button('Replace it on GitHub')?.click();
      await page.settle();
      expect(page.api.startReplacement).toHaveBeenCalledWith(ORG, app, app.name, { owner: 'user' });
      expect(submitted.map((form) => form.action)).toEqual([
        'https://github.com/settings/apps/new?state=def',
      ]);
    });

    it('keeps the App when the owner turns back, and says why a replacement was refused', async () => {
      const page = setup({ app });
      page.api.startReplacement.mockRejectedValueOnce(
        new IdentityRequestError(400, 0, { code: 'confirmation_rejected' }),
      );
      await page.settle();
      page.button('Replace')?.click();
      await page.settle();
      expect(page.text()).toContain('No application is deployed from a repository.');
      type(page, app.name);
      await page.settle();
      page.button('Replace it on GitHub')?.click();
      await page.settle();
      expect(page.text()).toContain('The App changed meanwhile.');
      page.button('Keep it')?.click();
      await page.settle();
      expect(page.root().querySelector('#confirm-name')).toBeNull();
    });

    it('is offered to owners only, with what only they may read', async () => {
      const page = setup({ app, role: 'admin' });
      await page.settle();
      expect(page.button('Replace')).toBeUndefined();
      expect(page.api.connections).not.toHaveBeenCalled();
    });

    it('lists the applications to connect again, and connects one', async () => {
      const site = { ...billing, id: billing.id.replace(/b1$/, 'c1'), name: 'site' };
      const page = setup({
        app,
        connections: [
          { ...billing, connected: false },
          { ...site, connected: false },
          { ...billing, id: billing.id.replace(/b1$/, 'd1'), name: 'docs' },
        ],
      });
      await page.settle();
      expect(page.text()).toContain('Applications to connect again');
      expect(page.text()).not.toContain('docs');
      const again = (name: string) =>
        page.root().querySelector<HTMLButtonElement>(`button[aria-label="Connect ${name} again"]`);
      again('billing')?.click();
      await page.settle();
      expect(page.api.connectApplication).toHaveBeenCalledWith(ORG, {
        ...billing,
        connected: false,
      });
      expect(again('billing')).toBeNull();
      expect(page.text()).toContain('Connected again');
      page.api.connectApplication.mockRejectedValueOnce(
        new IdentityRequestError(400, 0, { code: 'github_repository_unavailable' }),
      );
      again('site')?.click();
      await page.settle();
      expect(page.text()).toContain('The GitHub App does not reach this repository');
      expect(again('site')?.disabled).toBe(false);
    });
  });
});
