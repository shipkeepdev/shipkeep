import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { IdentityRequestError } from '../identity/identity-api';
import { I18n } from '../ui/i18n';
import { choose } from '../ui/select-testing';

import { ConfigForms } from './config-forms';
import { type Application, DeliveryApi } from './delivery-api';

const env = {
  organizationId: '0190f5a8-7b1c-7e2d-8f3a-0000000000aa',
  projectId: '0190f5a8-7b1c-7e2d-8f3a-0000000000bb',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000cc',
};
const config = {
  version: 1,
  name: 'billing',
  build: { type: 'image', image: 'ghcr.io/acme/billing:1.4' },
  run: { port: 3000 },
  domains: ['app.example.com'],
  env: { LOG_LEVEL: 'info' },
};
const image = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000dd',
  name: 'billing',
  source: 'image',
  repository: null,
  config,
  configSha: 'a'.repeat(64),
} as unknown as Application;
const git = {
  ...image,
  source: 'git',
  repository: {
    fullName: 'acme-corp/billing',
    branch: 'main',
    configPath: 'shipkeep.yml',
    commitSha: 'c'.repeat(40),
  },
} as unknown as Application;
const FILE =
  '# Billing\nversion: 1\nname: billing\nbuild:\n  type: dockerfile\nrun:\n  port: 3000\n';
const conflict = () => new IdentityRequestError(409);

function setup(application: Application, section: string) {
  const api = {
    application: vi.fn(() => Promise.resolve(application)),
    updateConfig: vi.fn((...args: unknown[]) =>
      Promise.resolve({ ...application, config: args[3], configSha: 'b'.repeat(64) }),
    ),
    repositoryConfig: vi.fn(() =>
      Promise.resolve({
        fullName: 'acme-corp/billing',
        branch: 'main',
        configPath: 'shipkeep.yml',
        commitSha: 'c'.repeat(40),
        appliedCommitSha: 'c'.repeat(40),
        blobSha: 'd'.repeat(40),
        text: FILE,
        valid: true,
        applied: true,
      }),
    ),
    previewRepositoryConfig: vi.fn((..._args: unknown[]) =>
      Promise.resolve({
        blobSha: 'd'.repeat(40),
        branch: 'main',
        changedText: FILE,
        diff: [{ kind: 'added', text: '  replicas: 3' }],
        writeMode: 'pull_request',
      }),
    ),
    changeRepositoryConfig: vi.fn((..._args: unknown[]) =>
      Promise.resolve({
        via: 'pull_request',
        number: 12,
        url: 'https://github.com/acme-corp/billing/pull/12',
      }),
    ),
  };
  TestBed.configureTestingModule({
    imports: [ConfigForms],
    providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
  });
  TestBed.inject(I18n).use('en');
  const fixture = TestBed.createComponent(ConfigForms);
  const saved: Application[] = [];
  fixture.componentInstance.saved.subscribe((one) => saved.push(one));
  const show = (key: string) => {
    fixture.componentRef.setInput('section', key);
    fixture.componentRef.setInput('copy', {
      title: key,
      desc: '',
      blocks: [{ type: 'note', text: `what ${key} says` }],
    });
  };
  fixture.componentRef.setInput('environment', env);
  fixture.componentRef.setInput('application', application);
  show(section);
  document.body.append(fixture.nativeElement as HTMLElement);
  const root = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
      fixture.detectChanges();
    }
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const button = (label: string) =>
    [...root.querySelectorAll<HTMLButtonElement>('button')].find(
      (one) => (one.getAttribute('aria-label') ?? one.textContent).trim() === label,
    );
  /** The field a label names, as a person finds it. */
  const field = (label: string) => {
    const found =
      [...root.querySelectorAll('label')].find((one) => one.textContent.trim() === label)
        ?.control ?? root.querySelector(`[aria-label="${label}"]`);
    if (!(found instanceof HTMLElement)) throw new Error(`no field ${label}`);
    return found;
  };
  return {
    api,
    saved,
    root,
    settle,
    button,
    field,
    show,
    press: async (label: string) => {
      const found = button(label);
      if (!found) throw new Error(`no button ${label}: ${root.textContent}`);
      found.click();
      await settle();
    },
    type: async (label: string, value: string) => {
      const input = field(label) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event('input'));
      await settle();
    },
    text: () => root.textContent.replace(/\s+/g, ' ').trim(),
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('the forms of the configuration', () => {
  it('shows what the file says until Edit, then a form in its place', async () => {
    const page = setup(image, 'limits');
    await page.settle();
    expect(page.text()).toContain('what limits says');
    await page.press('Edit settings');
    expect(page.text()).not.toContain('what limits says');
    expect((page.field('Memory') as HTMLInputElement).placeholder).toBe('512Mi');
    expect(page.text()).toContain('No change yet');
    expect(page.button('Review changes')?.disabled).toBe(true);
  });

  it('offers no form where there is none', async () => {
    const page = setup(image, 'storage');
    await page.settle();
    expect(page.button('Edit settings')).toBeUndefined();
    expect(page.text()).toContain('Edit shipkeep.yml');
  });

  it('keeps one draft across sections, and saves the lines reviewed', async () => {
    const page = setup(image, 'limits');
    await page.settle();
    await page.press('Edit settings');
    await page.type('Memory', '256Mi');
    page.show('domains');
    await page.settle();
    await page.press('Add a domain');
    expect(document.activeElement).toBe(page.field('Domains, line 2'));
    await page.type('Domains, line 2', 'www.example.com');
    page.show('general');
    await page.settle();
    await choose(page.field('Deploy strategy').id, 'recreate');
    await page.settle();
    expect(page.text()).toContain('3 changes to shipkeep.yml');

    await page.press('Review changes');
    expect(page.api.updateConfig).not.toHaveBeenCalled();
    const added = [...page.root.querySelectorAll('.diff-added')].map((line) => line.textContent);
    expect(added).toEqual(
      expect.arrayContaining([
        '+   - www.example.com',
        '+   memory: 256Mi',
        '+   strategy: recreate',
      ]),
    );
    expect(document.activeElement).toBe(page.button('Save configuration'));

    await page.press('Save configuration');
    const next = {
      ...config,
      domains: ['app.example.com', 'www.example.com'],
      resources: { memory: '256Mi' },
      deploy: { strategy: 'recreate' },
    };
    expect(page.api.updateConfig).toHaveBeenCalledExactlyOnceWith(
      env,
      image.id,
      image.configSha,
      next,
    );
    expect(page.saved.map((one) => one.config)).toEqual([next]);
    expect(page.text()).toContain('Configuration saved. Deploy when you are ready to apply it.');
    expect(page.button('Edit settings')).toBeDefined();
  });

  it('names the field a value is wrong in, and the section when it is another one', async () => {
    const page = setup(image, 'limits');
    await page.settle();
    await page.press('Edit settings');
    await page.type('Memory', 'a lot');
    await page.press('Review changes');
    const field = page.field('Memory');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(field);
    const told = document.getElementById(field.getAttribute('aria-describedby') ?? '');
    expect(told?.textContent.trim()).toBe('must be a size, as in 512Mi or 2Gi');
    expect(page.button('Save configuration')).toBeUndefined();

    page.show('general');
    await page.settle();
    expect(page.root.querySelector('[role="alert"] a')?.textContent.trim()).toBe(
      'Resource limits, Memory',
    );
  });

  it('puts the same changes on the latest version after a conflict', async () => {
    const page = setup(image, 'limits');
    await page.settle();
    await page.press('Edit settings');
    await page.type('Memory', '256Mi');
    await page.press('Review changes');
    page.api.updateConfig.mockRejectedValueOnce(conflict());
    await page.press('Save configuration');
    expect(page.text()).toContain('Your changes have been kept.');
    expect(page.saved).toEqual([]);

    const newer = { ...image, configSha: 'c'.repeat(64), config: { ...config, env: { A: 'b' } } };
    page.api.application.mockResolvedValueOnce(newer);
    await page.press('Load latest version');
    expect(page.text()).toContain('Latest version loaded, with your changes on it.');
    expect((page.field('Memory') as HTMLInputElement).value).toBe('256Mi');
    await page.press('Review changes');
    await page.press('Save configuration');
    expect(page.api.updateConfig).toHaveBeenLastCalledWith(env, image.id, newer.configSha, {
      ...newer.config,
      resources: { memory: '256Mi' },
    });
  });

  it('leaves alone, on the latest version, what was put back as it was', async () => {
    const page = setup(image, 'limits');
    await page.settle();
    await page.press('Edit settings');
    await page.type('Memory', '256Mi');
    page.show('general');
    await page.settle();
    await page.type('Exposed port', '8080');
    await page.type('Exposed port', '3000');
    await page.press('Review changes');
    page.api.updateConfig.mockRejectedValueOnce(conflict());
    await page.press('Save configuration');

    const newer = {
      ...image,
      configSha: 'c'.repeat(64),
      config: { ...config, run: { port: 9000 } },
    };
    page.api.application.mockResolvedValueOnce(newer);
    await page.press('Load latest version');
    expect((page.field('Exposed port') as HTMLInputElement).value).toBe('9000');
    await page.press('Review changes');
    await page.press('Save configuration');
    expect(page.api.updateConfig).toHaveBeenLastCalledWith(env, image.id, newer.configSha, {
      ...newer.config,
      resources: { memory: '256Mi' },
    });
  });

  it('names the changes that the latest version has no place for', async () => {
    const checked = {
      ...image,
      config: { ...config, run: { port: 3000, healthcheck: { path: '/health' } } },
    } as unknown as Application;
    const page = setup(checked, 'health');
    await page.settle();
    await page.press('Edit settings');
    await page.type('Interval', '10s');
    await page.type('Path', '/ready');
    await page.type('Path', '/health');
    page.show('limits');
    await page.settle();
    await page.type('Memory', '256Mi');
    await page.press('Review changes');
    page.api.updateConfig.mockRejectedValueOnce(conflict());
    await page.press('Save configuration');

    page.api.application.mockResolvedValueOnce({ ...image, configSha: 'c'.repeat(64) });
    await page.press('Load latest version');
    expect(page.text()).toContain(
      'Latest version loaded. These changes no longer apply to it and were left out: Health check, Interval.',
    );
    expect(page.text()).toContain('1 change to shipkeep.yml');
  });

  it('marks the line a problem of the whole list is about', async () => {
    const page = setup(image, 'env');
    await page.settle();
    await page.press('Edit settings');
    await page.press('Add a variable');
    await page.type('Variables, value of line 2', 'lost');
    await page.press('Review changes');
    const name = page.field('Variables, name of line 2');
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(page.field('Variables, name of line 1').getAttribute('aria-invalid')).toBeNull();
    expect(document.activeElement).toBe(name);
  });

  it('drops the changes on Discard, and those of another application', async () => {
    const page = setup(image, 'env');
    await page.settle();
    await page.press('Edit settings');
    await page.press('Remove LOG_LEVEL');
    expect(page.text()).toContain('1 change to shipkeep.yml');
    await page.press('Discard');
    expect(page.text()).toContain('what env says');
    await page.press('Edit settings');
    expect((page.field('Variables, name of line 1') as HTMLInputElement).value).toBe('LOG_LEVEL');
  });

  it("starts from a Git application's own file, and proposes the change", async () => {
    const page = setup(git, 'placement');
    await page.settle();
    await page.press('Edit settings');
    await page.type('Replicas', '3');
    await page.press('Review changes');
    expect(page.api.previewRepositoryConfig).toHaveBeenCalledExactlyOnceWith(
      env,
      git.id,
      {
        version: 1,
        name: 'billing',
        build: { type: 'dockerfile' },
        run: { port: 3000 },
        scale: { replicas: 3 },
      },
      'd'.repeat(40),
    );
    expect(page.text()).toContain('It goes to a branch of its own, in a pull request into main.');
    await page.press('Open a pull request');
    expect(page.api.updateConfig).not.toHaveBeenCalled();
    expect(page.text()).toContain('Pull request #12 opened.');
    expect(page.button('Edit settings')).toBeDefined();
  });

  it('takes no change while it reads the file again after writing it', async () => {
    const page = setup(git, 'placement');
    await page.settle();
    await page.press('Edit settings');
    await page.type('Replicas', '3');
    await page.press('Review changes');
    const file = await page.api.repositoryConfig();
    let read = (): void => undefined;
    page.api.repositoryConfig.mockReturnValueOnce(
      new Promise((resolve) => {
        read = () => {
          resolve(file);
        };
      }),
    );
    await page.press('Open a pull request');
    expect((page.field('Replicas') as HTMLInputElement).readOnly).toBe(true);
    read();
    await page.settle();
    expect(page.text()).toContain('Pull request #12 opened.');
  });

  it('leaves alone what was put back while the latest file could not be read', async () => {
    const page = setup(git, 'placement');
    await page.settle();
    await page.press('Edit settings');
    await page.type('Replicas', '3');
    page.show('general');
    await page.settle();
    await page.type('Exposed port', '8080');
    page.api.previewRepositoryConfig.mockRejectedValueOnce(
      new IdentityRequestError(409, 0, { code: 'config_file_changed' }),
    );
    await page.press('Review changes');
    const file = await page.api.repositoryConfig();
    page.api.repositoryConfig.mockRejectedValueOnce(new Error('unreachable'));
    await page.press('Load latest version');
    await page.type('Exposed port', '3000');
    page.api.repositoryConfig.mockResolvedValueOnce({
      ...file,
      blobSha: 'e'.repeat(40),
      text: FILE.replace('3000', '9000'),
    });
    await page.press('Try again');
    expect((page.field('Exposed port') as HTMLInputElement).value).toBe('9000');
    expect(page.text()).toContain('1 change to shipkeep.yml');
    expect(page.text()).toContain('Latest version loaded, with your changes on it.');
  });

  it('says when no form can start from the file of the repository', async () => {
    const page = setup(git, 'placement');
    page.api.repositoryConfig.mockRejectedValueOnce(new Error('unreachable'));
    await page.settle();
    await page.press('Edit settings');
    expect(page.text()).toContain('The file could not be read from the repository.');
    await page.press('Try again');
    expect(page.field('Replicas')).toBeDefined();
  });
});
