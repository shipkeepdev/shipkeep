import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { type Application } from '../delivery/delivery-api';
import { IDENTITY_FETCH } from '../identity/identity-api';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';

import { PendingConfig } from './pending-config';

const REF = {
  organizationId: '0190f5a8-7b1c-7e2d-8f3a-0000000000aa',
  projectId: '0190f5a8-7b1c-7e2d-8f3a-0000000000bb',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000cc',
};
const APP = '0190f5a8-7b1c-7e2d-8f3a-0000000000dd';
const PATH = `/api/v1/organizations/${REF.organizationId}/projects/${REF.projectId}/environments/${REF.environmentId}/applications/${APP}`;
const FILE = `${PATH}/repository-config/creation`;
const pull = (number: number, state: string) => ({
  number,
  state,
  url: `https://github.com/acme-corp/storefront/pull/${String(number)}`,
});
const application = (pendingFile: object | null): Application =>
  ({
    id: APP,
    name: 'storefront',
    source: 'git',
    repository: {
      fullName: 'acme-corp/storefront',
      branch: 'main',
      configPath: 'shipkeep.yml',
      pendingFile,
    },
  }) as unknown as Application;
const proposed = (number: number) =>
  application({ state: 'proposed', refusal: null, pullRequestUrl: pull(number, '').url });
const view = (pullRequest: object | null, change = {}) => ({
  state: 'proposed',
  refusal: null,
  branch: 'main',
  configPath: 'shipkeep.yml',
  text: 'version: 1\nname: storefront\n',
  pullRequest,
  ...change,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (code: string) => json({ code, title: 'Conflict', status: 409 }, 409);

describe('the first shipkeep.yml of an application', () => {
  let fixture: ComponentFixture<PendingConfig>;
  let routes: Partial<Record<string, () => Response>>;
  let sent: string[];
  let changed: Application[];

  async function render(shown: Application): Promise<void> {
    sent = [];
    changed = [];
    TestBed.configureTestingModule({
      imports: [PendingConfig],
      providers: [
        { provide: PRIVATE_CLIPBOARD, useValue: () => Promise.reject(new Error('refused')) },
        {
          provide: IDENTITY_FETCH,
          useValue: (request: Request) => {
            const route = `${request.method} ${new URL(request.url).pathname}`;
            sent.push(route);
            return Promise.resolve(routes[route]?.() ?? json({}, 404));
          },
        },
      ],
    });
    fixture = TestBed.createComponent(PendingConfig);
    fixture.componentRef.setInput('environment', REF);
    fixture.componentRef.setInput('application', shown);
    // The page puts the application it is given in place of the one shown.
    fixture.componentInstance.changed.subscribe((next) => {
      changed.push(next);
      fixture.componentRef.setInput('application', next);
    });
    await settle();
  }
  async function settle(): Promise<void> {
    for (let round = 0; round < 6; round++) {
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve));
    }
    fixture.detectChanges();
  }
  const element = () => fixture.nativeElement as HTMLElement;
  const text = () => element().textContent.replace(/\s+/g, ' ');
  const buttons = () =>
    [...element().querySelectorAll('button')].map((one) => one.textContent.trim());
  async function click(name: string): Promise<void> {
    const button = [...element().querySelectorAll('button')].find(
      (one) => one.textContent.trim() === name,
    );
    if (!button) throw new Error(`No button ${name}: ${text()}`);
    button.click();
    await settle();
  }

  beforeEach(() => {
    routes = {};
  });

  it('shows nothing once the branch has the file', async () => {
    await render(application(null));
    expect(text().trim()).toBe('');
    expect(sent).toEqual([]);
  });

  it('asks to merge the pull request that adds it', async () => {
    routes[`GET ${FILE}`] = () => json(view(pull(7, 'open')));
    await render(proposed(7));
    expect(text()).toContain('Merge pull request #7, which adds shipkeep.yml to main');
    expect(element().querySelector('a')?.getAttribute('href')).toBe(pull(7, '').url);
    expect(buttons()).toEqual([]);
  });

  it('still names the pull request when GitHub cannot be asked', async () => {
    await render(proposed(7));
    expect(text()).toContain('Merge pull request #7');
  });

  it('opens another pull request once the last one was closed', async () => {
    routes[`GET ${FILE}`] = () => json(view(pull(7, 'closed')));
    routes[`POST ${FILE}`] = () => {
      routes[`GET ${FILE}`] = () => json(view(pull(8, 'open')));
      return json({ application: proposed(8), deploymentId: null });
    };
    await render(proposed(7));
    expect(text()).toContain('Pull request #7 was closed without being merged.');
    expect(text()).toContain('a push to it deploys nothing');
    expect(element().querySelector('pre')?.textContent).toContain('name: storefront');
    await click('Copy');
    expect(text()).toContain('Could not copy.');
    await click('Open a new pull request');
    expect(changed).toEqual([proposed(8)]);
    expect(text()).toContain('Merge pull request #8');
  });

  it('reads the branch now when the merge was not announced, and waits for a deployment', async () => {
    routes[`GET ${FILE}`] = () => json(view(pull(7, 'merged')));
    routes[`POST ${FILE}`] = () => problem('deployment_in_progress');
    await render(proposed(7));
    expect(text()).toContain('Pull request #7 is merged');
    await click('Read it now');
    expect(element().querySelector('[role="alert"]')?.textContent).toBe(
      'A deployment of this app is under way. Try again once it has ended.',
    );
    routes[`POST ${FILE}`] = () => json({ application: application(null), deploymentId: 'd' });
    await click('Read it now');
    expect(text().trim()).toBe('');
  });

  it('says why GitHub refused it, and tries again', async () => {
    const refused = application({
      state: 'refused',
      refusal: 'repository_refused_change',
      pullRequestUrl: null,
    });
    routes[`GET ${FILE}`] = () => json(view(null, { state: 'refused' }));
    routes[`POST ${FILE}`] = () => json({ application: proposed(1), deploymentId: null });
    await render(refused);
    expect(text()).toContain('a rule of the repository forbids it');
    await click('Try again');
    expect(changed).toEqual([proposed(1)]);
  });

  it('takes what the application became when somebody settled it meanwhile', async () => {
    routes[`GET ${FILE}`] = () => problem('repository_config_present');
    routes[`GET ${PATH}`] = () => json(application(null));
    await render(proposed(7));
    expect(changed).toEqual([application(null)]);
    expect(text().trim()).toBe('');
  });

  it('follows the file while it is being written', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      routes[`GET ${FILE}`] = () => json(view(null, { state: 'writing' }));
      routes[`GET ${PATH}`] = () => json(proposed(7));
      await render(application({ state: 'writing', refusal: null, pullRequestUrl: null }));
      expect(text()).toContain('Writing shipkeep.yml on GitHub.');
      expect(changed).toEqual([]);
      vi.advanceTimersByTime(3000);
      await settle();
      expect(changed).toEqual([proposed(7)]);
      vi.advanceTimersByTime(9000);
      await settle();
      expect(changed).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('looks again when the person comes back from GitHub', async () => {
    routes[`GET ${FILE}`] = () => json(view(pull(7, 'open')));
    await render(proposed(7));
    routes[`GET ${FILE}`] = () => json(view(pull(7, 'merged')));
    globalThis.document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(text()).toContain('Pull request #7 is merged');
  });
});
