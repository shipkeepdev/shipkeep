import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { IdentityRequestError } from '../identity/identity-api';
import { I18n } from '../ui/i18n';

import { type GithubApp, GithubApi, type GithubInstallation } from './github-api';
import { GithubReturnPage } from './github-return-page';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const app: GithubApp = {
  appId: 42,
  slug: 'shipkeep-acme-a1b2c3',
  name: 'Shipkeep acme a1b2c3',
  ownerLogin: 'acme-corp',
  url: 'https://github.com/apps/shipkeep-acme-a1b2c3',
  createdAt: '2026-11-27T09:00:00Z',
};
const installed: GithubInstallation = {
  installationId: 77,
  accountLogin: 'acme-corp',
  accountType: 'Organization',
  repositorySelection: 'selected',
  suspended: false,
};
const repository = (installationId: number, fullName: string) => ({
  installationId,
  id: installationId * 10,
  fullName,
  defaultBranch: 'main',
  private: true,
});

type Query = Partial<Record<'code' | 'state' | 'installation_id' | 'setup_action', string>>;

async function render(
  query: Query,
  answers: { connect?: () => Promise<unknown>; check?: () => Promise<unknown> } = {},
) {
  const api = {
    connect: vi.fn(answers.connect ?? (() => Promise.resolve({ ...app, replaced: null }))),
    checkInstallation: vi.fn(answers.check ?? (() => Promise.resolve(installed))),
    repositories: vi.fn(() =>
      Promise.resolve({
        repositories: [repository(77, 'acme-corp/billing'), repository(78, 'someone/else')],
        truncated: false,
        unreachable: [],
      }),
    ),
    connections: vi.fn(() => Promise.resolve({ items: [], truncated: false })),
  };
  TestBed.configureTestingModule({
    imports: [GithubReturnPage],
    providers: [provideRouter([]), { provide: GithubApi, useValue: api }],
  });
  TestBed.inject(I18n).use('en');
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(GithubReturnPage);
  fixture.componentRef.setInput('organizationId', ORG);
  for (const [name, value] of Object.entries(query)) fixture.componentRef.setInput(name, value);
  const settle = async () => {
    fixture.detectChanges();
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
      fixture.detectChanges();
    }
    await fixture.whenStable();
    fixture.detectChanges();
  };
  await settle();
  const root = fixture.nativeElement as HTMLElement;
  return {
    api,
    navigate,
    root,
    settle,
    text: () => root.textContent.replace(/\s+/g, ' ').trim(),
    links: () => [...root.querySelectorAll<HTMLAnchorElement>('a')].map((a) => a.href),
  };
}
const refused = (status: number, code?: string) => () =>
  Promise.reject(new IdentityRequestError(status, 0, code ? { code } : undefined));

describe('the page GitHub sends an owner back to', () => {
  describe('once the App is created', () => {
    it('connects the App once, then leaves for the integrations without the code in the URL', async () => {
      const page = await render({ code: 'c0de', state: 's7a7e' });
      expect(page.api.connect).toHaveBeenCalledWith(ORG, { code: 'c0de', state: 's7a7e' });
      expect(page.api.checkInstallation).not.toHaveBeenCalled();
      expect(page.navigate).toHaveBeenCalledWith(['/orgs', ORG, 'integrations'], {
        replaceUrl: true,
        queryParams: { connected: 'github' },
      });
    });

    it('says a link without its code, or used already, must be started again', async () => {
      const missing = await render({});
      expect(missing.api.connect).not.toHaveBeenCalled();
      expect(missing.text()).toContain('This link expired or was already used.');
      TestBed.resetTestingModule();
      const used = await render(
        { code: 'c', state: 's' },
        { connect: refused(400, 'github_app_flow_invalid') },
      );
      expect(used.text()).toContain('This link expired or was already used.');
      expect(used.navigate).not.toHaveBeenCalled();
    });

    it('links the App GitHub created but Shipkeep could not keep, for its deletion', async () => {
      const page = await render(
        { code: 'c', state: 's' },
        {
          connect: () =>
            Promise.reject(
              new IdentityRequestError(409, 0, {
                code: 'github_app_not_connected',
                appUrl: app.url,
              }),
            ),
        },
      );
      expect(page.text()).toContain('GitHub created the App, but Shipkeep could not keep it.');
      expect(page.links()).toContain(app.url);
    });

    it('says when GitHub could not be reached', async () => {
      const page = await render({ code: 'c', state: 's' }, { connect: refused(503) });
      expect(page.text()).toContain('GitHub could not be reached. Try again in a moment.');
    });

    it('says what is left to do on GitHub when the App replaced another (#844)', async () => {
      const old = { ...app, appId: 41, name: 'Shipkeep old', url: 'https://github.com/apps/old' };
      const page = await render(
        { code: 'c', state: 's' },
        { connect: () => Promise.resolve({ ...app, replaced: old }) },
      );
      expect(page.text()).toContain('Shipkeep now uses Shipkeep acme a1b2c3');
      expect(page.text()).toContain('The key and the secrets of Shipkeep old are erased here.');
      expect(page.links()).toContain(`${app.url}/installations/new`);
      expect(page.links()).toContain(old.url);
      // The page stays, without the code: the link is used.
      expect(page.navigate).toHaveBeenCalledWith([], { replaceUrl: true, queryParams: {} });
    });
  });

  // What GitHub really sends after an installation: no code, no state (#844).
  describe('once the App is installed', () => {
    it.each(['install', 'update'])(
      'shows the installation as GitHub answered for it (%s)',
      async (action) => {
        const page = await render({ installation_id: '77', setup_action: action });
        expect(page.api.checkInstallation).toHaveBeenCalledWith(ORG, 77);
        expect(page.api.connect).not.toHaveBeenCalled();
        expect(page.text()).toContain('Installed on acme-corp');
        expect(page.text()).toContain('acme-corp/billing');
        // Of this installation, not of another one of the App.
        expect(page.text()).not.toContain('someone/else');
        expect(page.text()).not.toContain('expired');
        expect(page.api.connections).toHaveBeenCalledWith(ORG);
      },
    );

    it('says when GitHub suspends it, and lists nothing then', async () => {
      const page = await render(
        { installation_id: '77', setup_action: 'update' },
        { check: () => Promise.resolve({ ...installed, suspended: true }) },
      );
      expect(page.text()).toContain('GitHub suspends this installation');
      expect(page.api.repositories).not.toHaveBeenCalled();
    });

    it('says nothing of an installation GitHub does not know, nor of an identifier that is none', async () => {
      const unknown = await render(
        { installation_id: '99', setup_action: 'install' },
        { check: refused(400, 'github_installation_unknown') },
      );
      expect(unknown.text()).toContain('GitHub knows no such installation');
      expect(unknown.text()).not.toContain('99');
      for (const id of ['', '0', '-1', '7e2', '1.5', '<img>', '9'.repeat(20)]) {
        TestBed.resetTestingModule();
        const page = await render({ installation_id: id, setup_action: 'install' });
        expect(page.api.checkInstallation, id).not.toHaveBeenCalled();
        expect(page.text()).toContain('This is not a link from GitHub.');
      }
    });

    it('asks again when GitHub does not answer', async () => {
      let down = true;
      const page = await render(
        { installation_id: '77', setup_action: 'install' },
        { check: () => (down ? refused(503)() : Promise.resolve(installed)) },
      );
      expect(page.text()).toContain('GitHub could not be reached. Try again in a moment.');
      down = false;
      page.root.querySelector<HTMLButtonElement>('button')?.click();
      await page.settle();
      expect(page.text()).toContain('Installed on acme-corp');
    });

    it('tells who is not an owner that nothing is lost', async () => {
      const page = await render(
        { installation_id: '77', setup_action: 'update' },
        { check: refused(404) },
      );
      expect(page.text()).toContain('GitHub saved your change, and tells Shipkeep by itself');
    });

    it('says that a request waits for an owner of the GitHub organization', async () => {
      const page = await render({ setup_action: 'request' });
      expect(page.text()).toContain('Your request went to the owners of the GitHub organization.');
      expect(page.api.connect).not.toHaveBeenCalled();
      expect(page.api.checkInstallation).not.toHaveBeenCalled();
    });
  });
});
