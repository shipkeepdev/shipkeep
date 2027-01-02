import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { parseShipkeepConfig, type ShipkeepConfig } from '@shipkeep/config-schema';

import { DatabaseApi } from '../data/database-api';
import { IdentityRequestError } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';

import { configDiff, configYaml } from './config-diff';
import { type Application, DeliveryApi, type SecretMetadata } from './delivery-api';
import { VariablesPanel } from './variables-panel';

const environment = {
  organizationId: '0190f5a8-7b1c-7e2d-8f3a-0000000000aa',
  projectId: '0190f5a8-7b1c-7e2d-8f3a-0000000000bb',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000cc',
};
const CONFIG: ShipkeepConfig = {
  version: 1,
  name: 'api',
  build: { type: 'image', image: 'example.com/api:1' },
  run: { port: 8080 },
  env: { LOG_LEVEL: 'info' },
  secrets: ['STRIPE_KEY'],
  databases: [{ ref: 'orders', env: 'DATABASE_URL' }],
};
const IMAGE = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000dd',
  name: 'api',
  source: 'image',
  config: CONFIG,
  configSha: 'a'.repeat(64),
  repository: null,
} as unknown as Application;
const GIT = {
  ...IMAGE,
  source: 'git',
  repository: { branch: 'main', fullName: 'acme-corp/api', configPath: 'shipkeep.yml' },
} as unknown as Application;
const WORKER = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000ee',
  name: 'worker',
  config: { ...CONFIG, name: 'worker' },
  serving: { stop: false },
};
const VALUE = 'sk_test_fake_new';
const stored = (name: string, version = 1, updatedAt = '2026-12-01T10:00:00.000Z') =>
  ({ name, version, updatedAt, updatedBy: 'user-1' }) as unknown as SecretMetadata;
const refusal = (status: number, code: string, title: string) =>
  new IdentityRequestError(status, { code, title, status } as never);

interface Options {
  application?: Application;
  held?: boolean;
  writeMode?: 'commit' | 'pull_request';
  secrets?: readonly SecretMetadata[];
  applications?: readonly unknown[];
  deployedAt?: string;
}

function setup(options: Options = {}) {
  /** What was asked of the control plane that changes something, in order. */
  const calls: string[] = [];
  const shown = options.application ?? IMAGE;
  const writeMode = options.writeMode ?? 'commit';
  /** The file as the repository holds it, and the application as Shipkeep has it. */
  let file = shown.config as unknown as ShipkeepConfig;
  let latest = shown;
  const api = {
    application: vi.fn((..._args: unknown[]) => Promise.resolve(latest)),
    applications: vi.fn(() => Promise.resolve(options.applications ?? [])),
    secrets: vi.fn(() => Promise.resolve(options.secrets ?? [stored('STRIPE_KEY', 2)])),
    setSecret: vi.fn((_environment: unknown, name: string, _value: string) => {
      calls.push(`set ${name}`);
      return Promise.resolve(stored(name, 3, '2026-12-20T10:00:00.000Z'));
    }),
    updateConfig: vi.fn((_environment: unknown, _id: string, _sha: string, config: unknown) => {
      calls.push('save');
      latest = { ...latest, config, configSha: 'b'.repeat(64) } as Application;
      return Promise.resolve(latest);
    }),
    repositoryConfig: vi.fn(() =>
      Promise.resolve({
        blobSha: 'd'.repeat(40),
        text: configYaml(file),
        valid: true,
        applied: configYaml(file) === configYaml(latest.config as unknown as ShipkeepConfig),
      }),
    ),
    previewRepositoryConfig: vi.fn((_environment: unknown, _id: string, config: ShipkeepConfig) =>
      Promise.resolve({
        blobSha: 'd'.repeat(40),
        changedText: configYaml(config),
        diff: configDiff(file, config),
        writeMode,
      }),
    ),
    changeRepositoryConfig: vi.fn((_environment: unknown, _id: string, config: ShipkeepConfig) => {
      calls.push('write');
      if (writeMode === 'commit') {
        file = config;
        latest = { ...latest, config } as unknown as Application;
      }
      return Promise.resolve({
        via: writeMode,
        url: 'https://github.com/acme-corp/api/pull/12',
        number: 12,
      });
    }),
    deploy: vi.fn((_environment: unknown, id: string) => {
      calls.push(`deploy ${id === WORKER.id ? 'worker' : 'api'}`);
      return Promise.resolve({});
    }),
  };
  TestBed.configureTestingModule({
    imports: [VariablesPanel],
    providers: [
      provideRouter([]),
      { provide: DeliveryApi, useValue: api },
      {
        provide: DatabaseApi,
        useValue: {
          databases: () =>
            Promise.resolve([
              { id: 'db-1', name: 'orders', engine: 'postgres' },
              { id: 'db-2', name: 'stock', engine: 'postgres' },
            ]),
        },
      },
      {
        provide: ShellContext,
        useValue: {
          names: signal(new Map([['user-1', 'Ada']])),
          projects: signal([{ id: environment.projectId, gitWriteMode: writeMode }]),
        },
      },
    ],
  });
  TestBed.inject(I18n).use('en');
  const fixture = TestBed.createComponent(VariablesPanel);
  const deployed = vi.fn();
  fixture.componentInstance.deployed.subscribe(deployed);
  // As the page does: what was saved here comes back as its application.
  fixture.componentInstance.saved.subscribe((one) => {
    fixture.componentRef.setInput('application', one);
  });
  fixture.componentRef.setInput('environment', environment);
  fixture.componentRef.setInput('application', shown);
  fixture.componentRef.setInput('held', options.held ?? false);
  fixture.componentRef.setInput('servers', ['server-1']);
  fixture.componentRef.setInput('deployedAt', options.deployedAt ?? null);
  const root = fixture.nativeElement as HTMLElement;
  document.body.append(root);
  const settle = async () => {
    for (let i = 0; i < 30; i++) {
      await Promise.resolve();
      if (i % 5 === 0) fixture.detectChanges();
    }
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const labelled = (selector: string, label: string): HTMLElement | undefined =>
    [...root.querySelectorAll<HTMLElement>(selector)].find(
      (one) => (one.getAttribute('aria-label') ?? one.textContent).trim() === label,
    );
  const button = (label: string) => labelled('button', label) as HTMLButtonElement | undefined;
  const field = (label: string) => {
    const found =
      [...root.querySelectorAll('label')].find((one) => one.textContent.trim() === label)
        ?.control ?? labelled('input, textarea', label);
    if (!found) throw new Error(`no field ${label}: ${root.textContent}`);
    return found as HTMLInputElement | HTMLTextAreaElement;
  };
  return {
    api,
    calls,
    deployed,
    root,
    settle,
    button,
    field,
    fixture,
    setFile: (config: ShipkeepConfig) => {
      file = config;
      latest = { ...latest, config } as unknown as Application;
    },
    /** What Shipkeep has of it, when its push has not come, or has. */
    setApplication: (config: ShipkeepConfig) => {
      latest = { ...latest, config } as unknown as Application;
    },
    text: () => root.textContent.replace(/\s+/g, ' ').trim(),
    press: async (label: string) => {
      const found = button(label);
      if (!found) throw new Error(`no button ${label}: ${root.textContent}`);
      found.click();
      await settle();
    },
    type: async (label: string, value: string) => {
      const input = field(label);
      input.value = value;
      input.dispatchEvent(new Event('input'));
      await settle();
    },
  };
}
type Panel = ReturnType<typeof setup>;

/** A new secret, as someone adds one. */
async function add(page: Panel, name: string, value: string): Promise<void> {
  await page.press('Add a variable');
  await page.type('Name of the variable', name);
  await page.type(`Value of ${name}`, value);
}
async function replace(page: Panel, name = 'STRIPE_KEY', value = VALUE): Promise<void> {
  await page.press(`Replace ${name}`);
  await page.type(`Value of ${name}`, value);
}

describe('the variables of an application', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it('are in one list, each with where it is kept, and a secret without its value', async () => {
    const page = setup({ deployedAt: '2026-11-01T00:00:00.000Z' });
    await page.settle();
    const rows = [...page.root.querySelectorAll('ul[aria-label="Variables and secrets"] > li')].map(
      (row) => row.textContent.replace(/\s+/g, ' ').trim(),
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(/STRIPE_KEY.*Hidden value.*Replaced .* by Ada.*Encrypted in Shipkeep/);
    expect(rows[0]).toContain('In service from the next deployment');
    expect(rows[1]).toMatch(/DATABASE_URL.*orders.*Given by the database/);
    expect(rows[2]).toMatch(/LOG_LEVEL.*info.*shipkeep\.yml/);
    expect(page.text()).not.toContain('not in service yet');
  });

  it('say whether a new value comes with the deployment under way, or with the next one', async () => {
    const page = setup({ deployedAt: '2026-11-01T00:00:00.000Z' });
    const during = async (startedAt: string) => {
      page.fixture.componentRef.setInput('deployingAt', startedAt);
      await page.settle();
      return page.text();
    };
    // The secret was set on 2026-12-01 at 10:00.
    expect(await during('2026-12-01T10:00:01.000Z')).toContain(
      'In service once the deployment under way succeeds',
    );
    expect(await during('2026-12-01T09:59:59.000Z')).toContain(
      'In service from the next deployment',
    );
  });

  it('encrypts, writes the names, then deploys what Shipkeep runs by itself', async () => {
    const page = setup();
    await page.settle();
    await replace(page);
    await add(page, 'SENTRY_DSN', 'https://fake@example.com/1');
    expect(page.text()).toContain('2 changes, not in service yet');
    expect(page.text()).toContain('Encrypt STRIPE_KEY and SENTRY_DSN in Shipkeep');
    expect(page.text()).toContain('Add the name SENTRY_DSN to shipkeep.yml');
    expect(page.calls).toEqual([]);
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set STRIPE_KEY', 'set SENTRY_DSN', 'save', 'deploy api']);
    expect(page.api.setSecret).toHaveBeenCalledWith(environment, 'STRIPE_KEY', VALUE);
    const written = page.api.updateConfig.mock.calls[0]?.[3] as ShipkeepConfig;
    expect(written.secrets).toEqual(['STRIPE_KEY', 'SENTRY_DSN']);
    expect(JSON.stringify(written)).not.toContain('fake');
    expect(page.text()).toContain('Saved. The deployment has started.');
    expect(page.deployed).toHaveBeenCalledTimes(1);
    // The values typed are gone from the page with the draft.
    expect(page.root.querySelector('textarea')).toBeNull();
    expect(page.root.innerHTML).not.toContain('fake');
  });

  it('leaves the file alone for another value only, and saves without deploying on demand', async () => {
    const page = setup();
    await page.settle();
    await replace(page, 'STRIPE_KEY', `${VALUE}\n`);
    await page.press('Save only');
    expect(page.calls).toEqual(['set STRIPE_KEY']);
    // The line break that a copied line ends with is not part of the secret.
    expect(page.api.setSecret).toHaveBeenCalledWith(environment, 'STRIPE_KEY', VALUE);
    expect(page.text()).toContain('Saved. Press Deploy when you are ready to apply it.');
    expect(page.deployed).not.toHaveBeenCalled();
  });

  it('goes on after a failed step, without storing a value twice', async () => {
    const page = setup();
    await page.settle();
    await add(page, 'SENTRY_DSN', 'fake-dsn');
    page.api.updateConfig.mockRejectedValueOnce(
      refusal(503, 'unavailable', 'temporarily unavailable'),
    );
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set SENTRY_DSN']);
    expect(page.root.querySelector('[role="alert"].alert')).not.toBeNull();
    expect(page.field('Value of SENTRY_DSN').value).toBe('fake-dsn');
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set SENTRY_DSN', 'save', 'deploy api']);
  });

  it('stores a value once, even typed again, and another one again', async () => {
    const page = setup();
    await page.settle();
    await add(page, 'SENTRY_DSN', 'fake-dsn');
    page.api.updateConfig.mockRejectedValue(refusal(503, 'unavailable', 'temporarily unavailable'));
    await page.press('Save and deploy');
    await page.type('Value of SENTRY_DSN', 'fake-dsn');
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set SENTRY_DSN']);
    await page.type('Value of SENTRY_DSN', 'fake-dsn-2');
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set SENTRY_DSN', 'set SENTRY_DSN']);
  });

  it('shows what is saved when the answer of the save was lost', async () => {
    const page = setup();
    await page.settle();
    await add(page, 'SENTRY_DSN', 'fake-dsn');
    const save = page.api.updateConfig.getMockImplementation();
    page.api.updateConfig.mockImplementationOnce((...sent) => {
      void save?.(...sent);
      return Promise.reject(refusal(503, 'unavailable', 'temporarily unavailable'));
    });
    await page.press('Save and deploy');
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set SENTRY_DSN', 'save', 'deploy api']);
    expect(page.button('Replace SENTRY_DSN')).toBeDefined();
  });

  it('stops before anything is sent when a field is wrong, and goes to it', async () => {
    const page = setup();
    await page.settle();
    await add(page, 'log level', 'x');
    page.button('Save and deploy')?.focus();
    await page.press('Save and deploy');
    expect(page.calls).toEqual([]);
    expect(page.api.application).not.toHaveBeenCalled();
    const name = page.field('Name of the variable');
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(name);
    expect(page.text()).toContain('Correct the fields in red first: nothing was sent.');
    await page.type('Name of the variable', 'LOG_FORMAT');
    expect(page.text()).toContain('Encrypt LOG_FORMAT in Shipkeep');
  });

  it('asks to look again at a variable that someone else changed meanwhile', async () => {
    const page = setup();
    await page.settle();
    await page.press('Change LOG_LEVEL');
    await page.type('Value of LOG_LEVEL', 'debug');
    page.setFile({ ...CONFIG, env: { LOG_LEVEL: 'warn', REGION: 'eu' } });
    await page.press('Save and deploy');
    expect(page.calls).toEqual([]);
    expect(page.text()).toContain(
      'Changed in shipkeep.yml since you opened this page: LOG_LEVEL. Look at them again, then save.',
    );
    await page.press('Save and deploy');
    // What they added meanwhile stays.
    expect(page.api.updateConfig.mock.calls[0]?.[3]).toMatchObject({
      env: { LOG_LEVEL: 'debug', REGION: 'eu' },
    });
  });

  it('asks it too when the change was made elsewhere in this page', async () => {
    const page = setup();
    await page.settle();
    await page.press('Change LOG_LEVEL');
    await page.type('Value of LOG_LEVEL', 'debug');
    const config = { ...CONFIG, env: { LOG_LEVEL: 'warn' } };
    page.setFile(config);
    const edited = { ...IMAGE, config, configSha: 'c'.repeat(64) } as unknown as Application;
    page.fixture.componentRef.setInput('application', edited);
    await page.settle();
    expect(page.text()).toContain(
      'Changed in shipkeep.yml since you opened this page: LOG_LEVEL. Look at them again, then save.',
    );
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['save', 'deploy api']);
  });

  it('says it until someone saves over it, whatever else they change', async () => {
    const page = setup();
    await page.settle();
    await page.press('Change LOG_LEVEL');
    await page.type('Value of LOG_LEVEL', 'debug');
    page.setFile({ ...CONFIG, env: { LOG_LEVEL: 'warn' } });
    await page.press('Save and deploy');
    const said = 'Changed in shipkeep.yml since you opened this page: LOG_LEVEL.';
    await add(page, 'SENTRY_DSN', 'fake-dsn');
    expect(page.text()).toContain(said);
    await page.press('See the lines');
    expect(page.text()).toContain(said);
    // Their value, put back: nothing is written over any more.
    await page.type('Value of LOG_LEVEL', 'warn');
    expect(page.text()).not.toContain(said);
    await page.type('Value of LOG_LEVEL', 'debug');
    expect(page.text()).toContain(said);
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set SENTRY_DSN', 'save', 'deploy api']);
  });

  it('removes a variable from the file, and keeps the value of its secret', async () => {
    const page = setup();
    await page.settle();
    await page.press('More for STRIPE_KEY');
    const remove = [...document.querySelectorAll<HTMLElement>('[cdkmenuitem]')].find((one) =>
      one.textContent.includes('Remove from api'),
    );
    remove?.click();
    await page.settle();
    expect(page.text()).toContain('Its value stays encrypted in the environment');
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['save', 'deploy api']);
    expect(page.api.updateConfig.mock.calls[0]?.[3]).not.toHaveProperty('secrets');
  });

  it('says which secret has no value yet, and takes one', async () => {
    const page = setup({ secrets: [] });
    await page.settle();
    expect(page.text()).toContain('No value yet');
    await page.press('Give a value to STRIPE_KEY');
    await page.type('Value of STRIPE_KEY', VALUE);
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set STRIPE_KEY', 'deploy api']);
  });

  it('claims nothing of the secrets that it could not list', async () => {
    const page = setup();
    page.api.secrets.mockRejectedValueOnce(new Error('unavailable'));
    await page.settle();
    expect(page.text()).toContain('The secrets of the environment could not be listed');
    expect(page.text()).not.toContain('No value yet');
  });

  it('keeps the draft until it is cancelled, and nothing of it after', async () => {
    const page = setup();
    await page.settle();
    await replace(page);
    page.fixture.componentRef.setInput('application', { ...IMAGE, configSha: 'c'.repeat(64) });
    await page.settle();
    expect(page.field('Value of STRIPE_KEY').value).toBe(VALUE);
    await page.press('Cancel');
    expect(page.calls).toEqual([]);
    expect(page.root.querySelector('textarea')).toBeNull();
    expect(page.text()).not.toContain('not in service yet');
  });

  it('drops the draft, and late answers, of an application left', async () => {
    const page = setup();
    await page.settle();
    await replace(page);
    let answer: (one: SecretMetadata) => void = () => undefined;
    page.api.setSecret.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await page.press('Save and deploy');
    page.fixture.componentRef.setInput('application', { ...IMAGE, ...WORKER });
    await page.settle();
    answer(stored('STRIPE_KEY', 3));
    await page.settle();
    expect(page.calls).toEqual([]);
    expect(page.text()).not.toContain('Saved.');
    expect(page.root.innerHTML).not.toContain(VALUE);
  });
});

describe('the variables of a Git application', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it('are deployed by the push that writes them', async () => {
    const page = setup({ application: GIT });
    await page.settle();
    await add(page, 'SENTRY_DSN', 'fake-dsn');
    expect(page.text()).toContain('to shipkeep.yml, by a commit on main');
    expect(page.text()).toContain('Its push deploys api with these values');
    expect(page.button('Save only')).toBeUndefined();
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set SENTRY_DSN', 'write']);
    expect(page.text()).toContain('Committed to main. Its push deploys the change.');
  });

  it('wait for their commit, then are deployed, in a protected environment', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const page = setup({ application: GIT, held: true });
    const settle = async () => {
      await vi.advanceTimersByTimeAsync(10);
      page.fixture.detectChanges();
    };
    await settle();
    page.button('Change LOG_LEVEL')?.click();
    await settle();
    const input = page.field('Value of LOG_LEVEL');
    input.value = 'debug';
    input.dispatchEvent(new Event('input'));
    await settle();
    // GitHub has not announced the commit yet: Shipkeep still has the file before it.
    page.api.application.mockResolvedValueOnce(GIT);
    page.button('Save and deploy')?.click();
    await settle();
    expect(page.calls).toEqual(['write']);
    expect(page.text()).toContain('Committed. Waiting for GitHub to announce it…');
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(page.calls).toEqual(['write', 'deploy api']);
    expect(page.text()).toContain('Saved. The deployment has started.');
  });

  describe('in a protected environment', () => {
    const open = async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const page = setup({ application: GIT, held: true });
      const settle = async (ms = 10) => {
        await vi.advanceTimersByTimeAsync(ms);
        page.fixture.detectChanges();
      };
      await settle();
      page.button('Change LOG_LEVEL')?.click();
      await settle();
      const input = page.field('Value of LOG_LEVEL');
      input.value = 'debug';
      input.dispatchEvent(new Event('input'));
      await settle();
      return { page, settle };
    };
    const theirs = { ...CONFIG, env: { LOG_LEVEL: 'debug', REGION: 'eu' } };

    it('wait for the file itself, not for an older one with the same values', async () => {
      const { page, settle } = await open();
      // Shipkeep has LOG_LEVEL=debug from before, without the region that the branch has.
      page.setFile({ ...CONFIG, env: { LOG_LEVEL: 'info', REGION: 'eu' } });
      const write = page.api.changeRepositoryConfig.getMockImplementation();
      if (!write) throw new Error('no write');
      page.api.changeRepositoryConfig.mockImplementationOnce((...sent) => {
        const written = write(...sent);
        page.setApplication({ ...CONFIG, env: { LOG_LEVEL: 'debug' } });
        return written;
      });
      page.button('Save and deploy')?.click();
      await settle();
      await settle(2000);
      expect(page.calls).toEqual(['write']);
      page.setApplication(theirs);
      await settle(2000);
      expect(page.calls).toEqual(['write', 'deploy api']);
    });

    it('wait for a file that an earlier attempt wrote already', async () => {
      const { page, settle } = await open();
      // The commit was made, its answer lost, and GitHub has not announced it.
      page.setFile(theirs);
      page.setApplication(CONFIG);
      page.button('Save and deploy')?.click();
      await settle();
      expect(page.calls).toEqual([]);
      expect(page.text()).toContain('Committed. Waiting for GitHub to announce it…');
      page.setApplication(theirs);
      await settle(2000);
      expect(page.calls).toEqual(['deploy api']);
    });
  });

  it('leave to its push a file that an earlier attempt wrote already', async () => {
    const page = setup({ application: GIT });
    await page.settle();
    await page.press('Change LOG_LEVEL');
    await page.type('Value of LOG_LEVEL', 'debug');
    page.setFile({ ...CONFIG, env: { LOG_LEVEL: 'debug' } });
    page.setApplication(CONFIG);
    await page.press('Save and deploy');
    expect(page.calls).toEqual([]);
    expect(page.text()).toContain('Committed to main. Its push deploys the change.');
  });

  it('go in a pull request where the project asks for one', async () => {
    const page = setup({ application: GIT, writeMode: 'pull_request', applications: [WORKER] });
    await page.settle();
    await replace(page);
    await add(page, 'SENTRY_DSN', 'fake-dsn');
    expect(page.text()).toContain('Merging it on GitHub deploys api with these values');
    expect(page.text()).toContain('Deploy worker too');
    await page.press('Save and open a pull request');
    // The other application has nothing to merge: the new value is there for it already.
    expect(page.calls).toEqual(['set STRIPE_KEY', 'set SENTRY_DSN', 'write', 'deploy worker']);
    expect(page.text()).toContain(
      'Pull request #12 opened. Merging it into main deploys the change.',
    );
    expect(page.root.querySelector('a[href="https://github.com/acme-corp/api/pull/12"]')).not.toBe(
      null,
    );
  });

  it('show the lines that the file would get, without writing any', async () => {
    const page = setup({ application: GIT });
    await page.settle();
    await add(page, 'SENTRY_DSN', 'fake-dsn');
    await page.press('See the lines');
    expect(page.root.querySelector('pre')?.textContent).toContain('SENTRY_DSN');
    expect(page.root.querySelector('pre')?.textContent).not.toContain('fake-dsn');
    expect(page.calls).toEqual([]);
  });

  it('change no file that is not on its branch yet, and still take a secret', async () => {
    const page = setup({
      application: {
        ...GIT,
        repository: { ...GIT.repository, pendingFile: true },
      } as unknown as Application,
    });
    await page.settle();
    expect(page.text()).toContain('Its shipkeep.yml is not on main yet.');
    expect(page.button('Add a variable')?.disabled).toBe(true);
    expect(page.button('Change LOG_LEVEL')?.disabled).toBe(true);
    expect(page.button('Replace STRIPE_KEY')?.disabled).toBe(false);
  });
});

describe('a secret that several applications use', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('is renewed in all of them, or only here', async () => {
    const page = setup({ applications: [IMAGE, WORKER] });
    await page.settle();
    await replace(page);
    expect(page.text()).toContain('Deploy worker too');
    page.root.querySelector<HTMLInputElement>('fieldset input')?.click();
    await page.settle();
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set STRIPE_KEY', 'deploy api']);
  });

  it('says whose deployment was refused, and that the rest went on', async () => {
    const page = setup({ applications: [IMAGE, WORKER] });
    await page.settle();
    await replace(page);
    page.api.deploy.mockImplementationOnce(() => {
      page.calls.push('deploy api');
      return Promise.reject(refusal(409, 'deployment_in_progress', 'A deployment is running.'));
    });
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set STRIPE_KEY', 'deploy api', 'deploy worker']);
    expect(page.text()).toContain('Saved, and not deployed.');
    expect(page.root.querySelector('p[role="alert"]')?.textContent).toContain('api');
  });
});

describe('a pasted .env', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('is read in the page, and joins the draft without being sent', async () => {
    const page = setup();
    await page.settle();
    await page.press('Paste a .env');
    await page.type(
      'The content of your .env. It is read in this page, and nothing is sent before you save.',
      `SENTRY_DSN=fake-dsn\nNODE_ENV=production\nSTRIPE_KEY=${VALUE}\nLOG_LEVEL=info\nDATABASE_URL=x\n`,
    );
    await page.press('Read the variables');
    expect(page.text()).toContain('5 variables read in your .env');
    expect(page.text()).toContain('Given by the database orders already');
    expect(page.root.innerHTML).not.toContain('fake-dsn');
    await page.press('Take 3 variables');
    expect(page.calls).toEqual([]);
    await page.press('Save and deploy');
    expect(page.calls).toEqual(['set SENTRY_DSN', 'set STRIPE_KEY', 'save', 'deploy api']);
    const written = page.api.updateConfig.mock.calls[0]?.[3] as ShipkeepConfig;
    expect(parseShipkeepConfig(configYaml(written)).ok).toBe(true);
    expect(written.env).toEqual({ LOG_LEVEL: 'info', NODE_ENV: 'production' });
  });

  it('offers no plain value for a secret, and is not lost while a save runs', async () => {
    const page = setup();
    await page.settle();
    await page.press('Change LOG_LEVEL');
    await page.type('Value of LOG_LEVEL', 'debug');
    await page.press('Paste a .env');
    await page.type(
      'The content of your .env. It is read in this page, and nothing is sent before you save.',
      `STRIPE_KEY=${VALUE}\nSENTRY_DSN=fake-dsn\n`,
    );
    await page.press('Read the variables');
    const choices = async (name: string) => {
      page.root.querySelector<HTMLElement>(`[aria-label="What ${name} becomes"]`)?.click();
      await page.settle();
      const found = [...document.querySelectorAll('[role="option"]')].map((one) =>
        one.textContent.trim(),
      );
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await page.settle();
      return found;
    };
    expect(await choices('STRIPE_KEY')).toEqual(['Secret', 'Left out']);
    expect(await choices('SENTRY_DSN')).toEqual(['Secret', 'Plain value', 'Left out']);
    let answer: () => void = () => undefined;
    page.api.application.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => {
            resolve(IMAGE);
          };
        }),
    );
    await page.press('Save and deploy');
    expect(page.button('Take 2 variables')?.disabled).toBe(true);
    answer();
    await page.settle();
    expect(page.button('Take 2 variables')?.disabled).toBe(false);
  });
});
