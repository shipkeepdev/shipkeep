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
  type InstalledGithubApp,
  type RepositoryConnection,
} from './github-api';
import { GithubSection } from './github-section';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const app: InstalledGithubApp = {
  appId: 42,
  slug: 'shipkeep-acme-a1b2c3',
  name: 'Shipkeep acme a1b2c3',
  ownerLogin: 'acme-corp',
  url: 'https://github.com/apps/shipkeep-acme-a1b2c3',
  createdAt: '2026-11-27T09:00:00Z',
  installations: [
    {
      installationId: 7,
      accountLogin: 'acme-corp',
      accountType: 'Organization',
      repositorySelection: 'selected',
      suspended: false,
    },
  ],
};
/** The App of somebody else's account, in the same organization (ADR 0042). */
const guest: InstalledGithubApp = {
  appId: 43,
  slug: 'shipkeep-acme-d4e5f6',
  name: 'Shipkeep acme d4e5f6',
  ownerLogin: 'octocat',
  url: 'https://github.com/apps/shipkeep-acme-d4e5f6',
  createdAt: '2026-12-24T09:00:00Z',
  installations: [
    {
      installationId: 8,
      accountLogin: 'octocat',
      accountType: 'User',
      repositorySelection: 'all',
      suspended: false,
    },
  ],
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
    {
      installationId: 8,
      id: 601,
      fullName: 'octocat/blog',
      defaultBranch: 'trunk',
      private: false,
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
  installationId: 7,
};

function setup(options: {
  apps?: InstalledGithubApp[];
  first?: number;
  role?: string;
  connections?: RepositoryConnection[];
  repositories?: () => Promise<GithubRepositories>;
}) {
  const apps = [...(options.apps ?? [])];
  const api = {
    apps: vi.fn(() => Promise.resolve([...apps])),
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
    remove: vi.fn((_organizationId: string, gone: GithubApp, _name: string) => {
      apps.splice(
        apps.findIndex(({ appId }) => appId === gone.appId),
        1,
      );
      return Promise.resolve();
    }),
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
  if (options.first) fixture.componentRef.setInput('first', options.first);
  const root = () => fixture.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
      fixture.detectChanges();
    }
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const button = (label: string) =>
    [...root().querySelectorAll<HTMLButtonElement>('button')].find(
      (element) => element.textContent.trim() === label,
    );
  const said = (element: Element | null) =>
    (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return {
    api,
    root,
    settle,
    button,
    text: () => said(root()),
    /** The row of a GitHub account, and what it shows once opened. */
    row: (account: string) => said(root().querySelector(`[role="group"][aria-label="${account}"]`)),
    manage: async (account: string) => {
      root().querySelector<HTMLButtonElement>(`button[aria-label="Manage ${account}"]`)?.click();
      await settle();
    },
    press: async (label: string) => {
      const found = button(label);
      if (!found) throw new Error(`no button ${label}`);
      found.click();
      await settle();
    },
    type: async (name: string) => {
      const field = root().querySelector<HTMLInputElement>('#confirm-name');
      if (!field) throw new Error('no name to type');
      field.value = name;
      field.dispatchEvent(new Event('input'));
      await settle();
    },
  };
}

/** What would be posted to GitHub: jsdom sends no form. */
function posted(): HTMLFormElement[] {
  const forms: HTMLFormElement[] = [];
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (
    this: HTMLFormElement,
  ) {
    forms.push(this);
  });
  return forms;
}

describe('the Git sources of the integrations page', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const form of document.querySelectorAll('body > form')) form.remove();
  });

  describe('connecting a GitHub account', () => {
    it('lets an owner create the GitHub App: the manifest is posted to GitHub, as a form', async () => {
      const forms = posted();
      const page = setup({});
      await page.settle();
      expect(page.text()).toContain('Connect a GitHub account');
      expect(page.text()).toContain('GitLab, Gitea and Bitbucket are planned.');
      await page.press('Create the GitHub App');
      expect(page.api.startManifest).toHaveBeenCalledWith(ORG, { owner: 'user' });
      expect(forms).toHaveLength(1);
      const form = forms.at(0);
      expect(form?.method).toBe('post');
      expect(form?.action).toBe('https://github.com/settings/apps/new?state=abc');
      expect(form?.querySelector<HTMLInputElement>('input[name="manifest"]')?.value).toBe(
        '{"name":"Shipkeep acme a1b2c3"}',
      );
    });

    it('names the GitHub organization when the App goes there', async () => {
      posted();
      const page = setup({});
      await page.settle();
      page.root().querySelectorAll<HTMLInputElement>('input[type="radio"]').item(1).click();
      await page.settle();
      const field = page.root().querySelector<HTMLInputElement>('#github-organization');
      if (!field) throw new Error('no organization field');
      field.value = ' acme-corp ';
      field.dispatchEvent(new Event('input'));
      await page.press('Create the GitHub App');
      expect(page.api.startManifest).toHaveBeenCalledWith(ORG, {
        owner: 'organization',
        githubOrganization: 'acme-corp',
      });
    });

    it('never posts the manifest anywhere but GitHub', async () => {
      const forms = posted();
      const page = setup({});
      page.api.startManifest.mockResolvedValueOnce({
        url: 'https://evil.example/apps',
        manifest: '{}',
      });
      await page.settle();
      await page.press('Create the GitHub App');
      expect(forms).toEqual([]);
    });

    it('connects another account beside the first, and says how somebody else connects theirs', async () => {
      const forms = posted();
      const page = setup({ apps: [app] });
      await page.settle();
      expect(page.button('Create the GitHub App')).toBeUndefined();
      await page.press('Connect another GitHub account');
      expect(page.text()).toContain('An account that belongs to someone else?');
      expect(page.root().querySelector(`a[href="/orgs/${ORG}/members"]`)).not.toBeNull();
      await page.press('Create the GitHub App');
      expect(page.api.startManifest).toHaveBeenCalledWith(ORG, { owner: 'user' });
      expect(page.api.startReplacement).not.toHaveBeenCalled();
      expect(forms).toHaveLength(1);
    });

    it('closes the form of another account, and says why one was refused', async () => {
      const page = setup({ apps: [app] });
      page.api.startManifest.mockRejectedValueOnce(
        new IdentityRequestError(409, 0, { code: 'github_app_limit' }),
      );
      await page.settle();
      await page.press('Connect another GitHub account');
      await page.press('Create the GitHub App');
      expect(page.root().querySelector('[role="alert"]')?.textContent).toContain(
        'already has 10 GitHub Apps',
      );
      await page.press('Cancel');
      expect(page.button('Create the GitHub App')).toBeUndefined();
    });

    it('offers no more once there are ten', async () => {
      const ten = Array.from({ length: 10 }, (_, index) => ({ ...guest, appId: 100 + index }));
      const page = setup({ apps: ten });
      await page.settle();
      expect(page.button('Connect another GitHub account')?.disabled).toBe(true);
      expect(page.text()).toContain('Remove one first.');
    });

    it('tells others that an owner connects one', async () => {
      const page = setup({ role: 'admin' });
      await page.settle();
      expect(page.text()).toContain('An owner of the organization connects one.');
      expect(page.button('Create the GitHub App')).toBeUndefined();
    });
  });

  describe('the accounts connected', () => {
    it('shows the only one whole: its App, where to install it, its repositories', async () => {
      const page = setup({ apps: [app] });
      await page.settle();
      const row = page.row('acme-corp');
      expect(row).toContain('Shipkeep acme a1b2c3');
      expect(row).toContain('Connected');
      expect(row).toContain('acme-corp/billing');
      expect(row).toContain('default branch main');
      expect(row).not.toContain('octocat/blog');
      const links = [...page.root().querySelectorAll<HTMLAnchorElement>('a')].map((a) => a.href);
      expect(links).toContain(`${app.url}/installations/new`);
      expect(links).toContain(app.url);
    });

    it('gives each its own repositories and applications', async () => {
      const page = setup({ apps: [app, guest], connections: [billing] });
      await page.settle();
      expect(page.row('acme-corp')).toContain('Used by · 1 application');
      expect(page.row('octocat')).toContain('Used by · no application');
      expect(page.text()).not.toContain('octocat/blog');
      await page.manage('octocat');
      expect(page.row('octocat')).toContain('octocat/blog');
      expect(page.row('octocat')).toContain('None is deployed from its repositories.');
      await page.manage('acme-corp');
      expect(page.row('octocat')).not.toContain('octocat/blog');
      expect(
        [...page.root().querySelectorAll('a')].find((a) => a.textContent.trim() === 'billing'),
      ).toBeDefined();
    });

    it('opens the one just connected, and says to install it', async () => {
      const page = setup({
        apps: [app, { ...guest, installations: [] }],
        first: guest.appId,
      });
      await page.settle();
      expect(page.row('octocat')).toContain('Not installed yet');
      expect(page.row('octocat')).toContain('One step is left');
      const install = [...page.root().querySelectorAll('a')].find(
        (a) => a.textContent.trim() === 'Install on repositories',
      );
      expect(install?.href).toBe(`${guest.url}/installations/new`);
      expect(page.row('acme-corp')).not.toContain('acme-corp/billing');
    });

    it('says which one GitHub suspends, or does not answer for, and still shows the others', async () => {
      const suspended = {
        ...guest,
        installations: guest.installations.map((one) => ({ ...one, suspended: true })),
      };
      const page = setup({
        apps: [app, guest, { ...suspended, appId: 44, ownerLogin: 'umbrella' }],
        repositories: () =>
          Promise.resolve({
            ...listing,
            repositories: listing.repositories.slice(0, 1),
            unreachable: [8],
          }),
      });
      await page.settle();
      expect(page.row('acme-corp')).toContain('Connected');
      expect(page.row('octocat')).toContain('GitHub does not answer');
      expect(page.row('umbrella')).toContain('Suspended on GitHub');
      await page.manage('octocat');
      expect(page.row('octocat')).toContain('If the App was deleted on GitHub');
      await page.manage('acme-corp');
      expect(page.row('acme-corp')).toContain('acme-corp/billing');
    });

    it('says when GitHub could not be reached for the repositories, and asks again', async () => {
      let fail = true;
      const page = setup({
        apps: [app],
        repositories: () =>
          fail ? Promise.reject(new IdentityRequestError(503)) : Promise.resolve(listing),
      });
      await page.settle();
      expect(page.text()).toContain('GitHub could not be reached. Try again in a moment.');
      expect(page.row('acme-corp')).toContain('Not checked');
      fail = false;
      await page.press('Try again');
      expect(page.row('acme-corp')).toContain('acme-corp/billing');
    });

    it('does not call an account empty when the list stopped before it', async () => {
      const page = setup({
        apps: [app, guest],
        repositories: () =>
          Promise.resolve({
            repositories: listing.repositories.slice(0, 1),
            truncated: true,
            unreachable: [],
          }),
      });
      await page.settle();
      expect(page.row('acme-corp')).toContain('Repositories · 1+');
      expect(page.row('acme-corp')).toContain('Connected');
      expect(page.row('octocat')).toContain('Repositories · —');
      expect(page.row('octocat')).toContain('Not listed');
      await page.manage('octocat');
      expect(page.row('octocat')).toContain('Only the first 500 repositories are listed.');
      expect(page.row('octocat')).not.toContain('It includes no repository.');
    });

    it('is only read by who does not own the organization', async () => {
      const page = setup({ apps: [app], role: 'admin' });
      await page.settle();
      expect(page.row('acme-corp')).toContain('acme-corp/billing');
      expect(page.text()).not.toContain('Used by');
      for (const label of ['Replace', 'Remove', 'Connect another GitHub account'])
        expect(page.button(label)).toBeUndefined();
      expect(page.api.connections).not.toHaveBeenCalled();
    });
  });

  describe('replacing an App (#844)', () => {
    it('says what happens to its applications, and posts the manifest once the name is typed', async () => {
      const forms = posted();
      const blog = { ...billing, id: billing.id.replace(/b1$/, 'b9'), name: 'blog' };
      const page = setup({
        apps: [app, guest],
        connections: [billing, { ...blog, installationId: 8 }],
      });
      await page.settle();
      await page.manage('acme-corp');
      await page.press('Replace');
      const asked = page.root().querySelector('[role="alertdialog"]')?.textContent ?? '';
      expect(asked).toContain('Your applications keep running');
      expect(asked.replace(/\s+/g, ' ')).toContain('connect them again here: billing');
      expect(asked).not.toContain('blog');
      expect(asked).toContain('delete it there afterwards');
      await page.type('Shipkeep acme');
      expect(page.button('Replace it on GitHub')?.disabled).toBe(true);
      await page.type(app.name);
      await page.press('Replace it on GitHub');
      expect(page.api.startReplacement).toHaveBeenCalledWith(ORG, app, app.name, { owner: 'user' });
      expect(forms.map((form) => form.action)).toEqual([
        'https://github.com/settings/apps/new?state=def',
      ]);
    });

    it('keeps the App when the owner turns back, and says why a replacement was refused', async () => {
      const page = setup({ apps: [app] });
      page.api.startReplacement.mockRejectedValueOnce(
        new IdentityRequestError(400, 0, { code: 'confirmation_rejected' }),
      );
      await page.settle();
      await page.press('Replace');
      expect(page.text()).toContain('No application is deployed from its repositories.');
      await page.type(app.name);
      await page.press('Replace it on GitHub');
      expect(page.text()).toContain('The App changed meanwhile.');
      await page.press('Keep it');
      expect(page.root().querySelector('#confirm-name')).toBeNull();
      expect(page.row('acme-corp')).toContain('acme-corp/billing');
    });

    it('lists the applications to connect again, and connects one', async () => {
      const site = { ...billing, id: billing.id.replace(/b1$/, 'c1'), name: 'site' };
      const page = setup({
        apps: [app],
        connections: [
          { ...billing, connected: false, installationId: 5 },
          { ...site, connected: false, installationId: 5 },
          { ...billing, id: billing.id.replace(/b1$/, 'd1'), name: 'docs' },
        ],
      });
      await page.settle();
      const lost = () =>
        page
          .root()
          .querySelector('section[aria-labelledby="github-connections-title"]')
          ?.textContent.replace(/\s+/g, ' ') ?? '';
      expect(lost()).toContain('Applications to connect again');
      expect(lost()).not.toContain('docs');
      const again = (name: string) =>
        page.root().querySelector<HTMLButtonElement>(`button[aria-label="Connect ${name} again"]`);
      again('billing')?.click();
      await page.settle();
      expect(page.api.connectApplication).toHaveBeenCalledWith(ORG, {
        ...billing,
        connected: false,
        installationId: 5,
      });
      // The counts of the rows are read again; the row here stays, saying what was done.
      expect(page.api.connections).toHaveBeenCalledTimes(2);
      expect(again('billing')).toBeNull();
      expect(lost()).toContain('Connected again');
      page.api.connectApplication.mockRejectedValueOnce(
        new IdentityRequestError(400, 0, { code: 'github_repository_unavailable' }),
      );
      again('site')?.click();
      await page.settle();
      expect(lost()).toContain('The GitHub App does not reach this repository');
      expect(again('site')?.disabled).toBe(false);
    });
  });

  describe('removing an App (ADR 0042)', () => {
    it('names the applications that stop following, and removes it once its name is typed', async () => {
      const page = setup({ apps: [app, guest], connections: [billing] });
      await page.settle();
      await page.manage('acme-corp');
      await page.press('Remove');
      const asked = page.root().querySelector('[role="alertdialog"]')?.textContent ?? '';
      expect(asked).toContain('no longer reaches the repositories of acme-corp');
      expect(asked.replace(/\s+/g, ' ')).toContain('stop following their repository: billing');
      await page.type(guest.name);
      expect(page.button('Remove the App')?.disabled).toBe(true);
      await page.type(app.name);
      await page.press('Remove the App');
      expect(page.api.remove).toHaveBeenCalledWith(ORG, app, app.name);
      expect(page.row('acme-corp')).toBe('');
      expect(page.row('octocat')).toContain('Connected');
      const status = page.root().querySelector('#github-removed');
      expect(status?.textContent).toContain(`${app.name} is removed from Shipkeep.`);
      expect(status?.querySelector('a')?.href).toBe(app.url);
      // Its applications are read again: they are now among those to connect.
      expect(page.api.connections).toHaveBeenCalledTimes(3);
    });

    it('names an application deployed since the page was read, and none when it cannot tell', async () => {
      const page = setup({ apps: [app] });
      await page.settle();
      expect(page.row('acme-corp')).toContain('None is deployed from its repositories.');
      const asked = () =>
        page.root().querySelector('[role="alertdialog"]')?.textContent.replace(/\s+/g, ' ') ?? '';
      for (const action of ['Remove', 'Replace']) {
        page.api.connections.mockResolvedValueOnce({ items: [billing], truncated: false });
        await page.press(action);
        expect(asked()).toMatch(/again here: billing|their repository: billing/);
        await page.press('Keep it');
        page.api.connections.mockRejectedValueOnce(new IdentityRequestError(503));
        await page.press(action);
        expect(asked()).not.toContain('billing');
        expect(asked()).not.toContain('No application is deployed from its repositories.');
        expect(asked()).toMatch(/Applications deployed from (its repositories|a repository) stop/);
        await page.press('Keep it');
      }
    });

    it('goes back to connecting a first one after the last', async () => {
      const page = setup({ apps: [app] });
      await page.settle();
      await page.press('Remove');
      await page.type(app.name);
      await page.press('Remove the App');
      expect(page.text()).toContain('Connect a GitHub account');
      expect(page.text()).toContain('is removed from Shipkeep.');
    });

    it('keeps it and says why when the removal was refused', async () => {
      const page = setup({ apps: [app] });
      page.api.remove.mockRejectedValueOnce(
        new IdentityRequestError(400, 0, { code: 'confirmation_rejected' }),
      );
      await page.settle();
      await page.press('Remove');
      await page.type(app.name);
      await page.press('Remove the App');
      expect(page.text()).toContain('The App changed meanwhile.');
      expect(page.row('acme-corp')).not.toBe('');
    });
  });
});
