import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { AccessApi, type Member, type OrganizationRole } from '../access/access-api';
import { IdentityRequestError } from '../identity/identity-api';
import { type BackupTarget, BackupTargetsApi } from '../integrations/backup-targets-api';
import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';

import { OrganizationDanger } from './organization-danger';

const ORG = '01900000-0000-7000-8000-000000000001';
const member = (id: string, email: string, orgRole: OrganizationRole): Member => ({
  id,
  email,
  displayName: null,
  orgRole,
  active: true,
  organizationId: ORG,
  userId: id.replace('m', 'u'),
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
});

describe('organization danger zone', () => {
  async function render(role: OrganizationRole, people: Member[], purgeAt: string | null = null) {
    const api = {
      members: vi.fn<AccessApi['members']>(() =>
        Promise.resolve({ items: people, nextCursor: null }),
      ),
      transferOwnership: vi.fn<AccessApi['transferOwnership']>(() => Promise.resolve()),
      organizationDeletion: vi.fn<AccessApi['organizationDeletion']>(() =>
        Promise.resolve({ requestedAt: purgeAt ? '2026-12-18T20:00:00.000Z' : null, purgeAt }),
      ),
      deleteOrganization: vi.fn<AccessApi['deleteOrganization']>(() =>
        Promise.resolve('2026-12-25T20:00:00.000Z'),
      ),
      cancelOrganizationDeletion: vi.fn<AccessApi['cancelOrganizationDeletion']>(() =>
        Promise.resolve(),
      ),
      exportOrganization: vi.fn<AccessApi['exportOrganization']>(() =>
        Promise.resolve('{"type":"export"}\n'),
      ),
    };
    const storages = { targets: vi.fn<BackupTargetsApi['targets']>(() => Promise.resolve([])) };
    const shell = {
      role: signal<OrganizationRole | null>(role),
      organization: signal({ id: ORG, name: 'Acme', slug: 'acme' }),
      refresh: vi.fn(() => Promise.resolve()),
    };
    TestBed.configureTestingModule({
      imports: [OrganizationDanger],
      providers: [
        provideRouter([]),
        { provide: AccessApi, useValue: api },
        { provide: BackupTargetsApi, useValue: storages },
        { provide: ShellContext, useValue: shell },
      ],
    });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(OrganizationDanger);
    fixture.componentRef.setInput('organizationId', ORG);
    await fixture.whenStable();
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const button = (label: string) =>
      [...element.querySelectorAll('button')].find(
        (b) => b.textContent.trim() === label,
      ) as HTMLButtonElement;
    const settle = async () => {
      await fixture.whenStable();
      fixture.detectChanges();
    };
    return { api, storages, shell, fixture, element, button, settle };
  }

  it('hands ownership to the chosen admin under a fresh password, then refreshes the role', async () => {
    const { api, shell, element, button, settle } = await render('owner', [
      member('m1', 'me@example.com', 'owner'),
      member('m2', 'ada@example.com', 'admin'),
      member('m3', 'lin@example.com', 'admin'),
      member('m4', 'sam@example.com', 'member'),
    ]);
    button('Transfer').click();
    await settle();
    const options = [...element.querySelectorAll('option')].map((o) => o.textContent.trim());
    expect(options).toEqual(['ada@example.com', 'lin@example.com']);
    const select = element.querySelector('#transfer-ownership-target') as HTMLSelectElement;
    select.value = 'm3';
    select.dispatchEvent(new Event('change'));
    const password = element.querySelector('#transfer-ownership-password') as HTMLInputElement;
    password.value = 'correct horse battery staple';
    password.dispatchEvent(new Event('input'));
    await settle();
    (element.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    expect(api.transferOwnership).toHaveBeenCalledWith(
      ORG,
      'm3',
      { password: 'correct horse battery staple' },
      expect.any(String),
    );
    expect(shell.refresh).toHaveBeenCalled();
    expect(element.textContent).toContain('Ownership transferred. You are now an admin.');
    expect(element.querySelector('form')).toBeNull();
  });

  it('points to Members & access when no active admin can take ownership', async () => {
    const { element, button, settle } = await render('owner', [
      member('m1', 'me@example.com', 'owner'),
      { ...member('m2', 'ada@example.com', 'admin'), active: false },
      member('m4', 'sam@example.com', 'member'),
    ]);
    button('Transfer').click();
    await settle();
    expect(element.textContent).toContain('Make a member an admin first.');
    expect(element.querySelector('form')).toBeNull();
  });

  it('reads further members before saying no admin exists', async () => {
    const { api, element, button, settle } = await render('owner', []);
    api.members.mockImplementation((_org, cursor) => {
      const n = cursor ? Number(cursor) : 1;
      return Promise.resolve({
        items: [
          member(`m${String(n)}`, `p${String(n)}@example.com`, n === 11 ? 'admin' : 'member'),
        ],
        nextCursor: n < 11 ? String(n + 1) : null,
      });
    });
    const flush = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settle();
    };
    button('Transfer').click();
    await flush();
    expect(element.textContent).toContain('No active admin among the members read so far.');
    expect(element.querySelector('form')).toBeNull();
    button('Read more members').click();
    await flush();
    const options = [...element.querySelectorAll('option')].map((o) => o.textContent.trim());
    expect(options).toEqual(['p11@example.com']);
    expect(button('Read more members')).toBeUndefined();
  });

  it('forgets a typed password when the form is cancelled', async () => {
    const { element, button, settle } = await render('owner', [
      member('m1', 'me@example.com', 'owner'),
      member('m2', 'ada@example.com', 'admin'),
    ]);
    button('Transfer').click();
    await settle();
    const typed = element.querySelector('#transfer-ownership-password') as HTMLInputElement;
    typed.value = 'correct horse battery staple';
    typed.dispatchEvent(new Event('input'));
    await settle();
    button('Cancel').click();
    await settle();
    button('Transfer').click();
    await settle();
    expect((element.querySelector('#transfer-ownership-password') as HTMLInputElement).value).toBe(
      '',
    );
  });

  it('lets only an owner start a transfer or a deletion', async () => {
    const { api, element, button } = await render('admin', []);
    expect(button('Transfer').disabled).toBe(true);
    expect(element.textContent).toContain('Only an owner can hand over ownership.');
    expect(button('Delete').disabled).toBe(true);
    expect(element.textContent).toContain('Only an owner can delete the organization.');
    expect(api.members).not.toHaveBeenCalled();
  });

  it('deletes the organization after its slug typed and a fresh password', async () => {
    const { api, element, button, settle } = await render('owner', []);
    const type = async (selector: string, value: string) => {
      const input = element.querySelector(selector) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event('input'));
      await settle();
    };
    const submit = async () => {
      (element.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settle();
    };
    button('Delete').click();
    await settle();
    await type('#confirm-name', 'Acme');
    expect(button('Continue').disabled).toBe(true);
    await type('#confirm-name', 'acme');
    await submit();
    expect(element.textContent).toContain('Delete its GitHub App on GitHub too');
    await type('#delete-organization-password', 'correct horse battery staple');
    await submit();
    expect(api.deleteOrganization).toHaveBeenCalledWith(ORG, 'acme', {
      password: 'correct horse battery staple',
    });
    expect(element.textContent).toContain('This organization is being deleted');
    expect(element.textContent).toContain('Cancel the deletion');
    // Ownership cannot be handed over any more.
    expect(button('Transfer')).toBeUndefined();
  });

  describe('what stays of its backups (ADR 0038, section 8)', () => {
    const target = (name: string, bucket: string) => ({ id: name, name, bucket }) as BackupTarget;
    const dialog = (element: HTMLElement) => element.querySelector('[role=alertdialog]');
    const words = (element: HTMLElement) =>
      (dialog(element)?.textContent ?? '').replace(/\s+/g, ' ');
    async function ask(page: Awaited<ReturnType<typeof render>>) {
      page.button('Delete').click();
      await page.settle();
      await page.settle();
      const name = page.element.querySelector('#confirm-name') as HTMLInputElement;
      name.value = 'acme';
      name.dispatchEvent(new Event('input'));
      await page.settle();
    }

    it('names each storage before the password is asked, and what opens its backups', async () => {
      const page = await render('owner', []);
      page.storages.targets.mockResolvedValue([
        target('backups-par', 'acme-backups'),
        target('archive', 'acme-archive'),
      ]);
      await ask(page);
      expect(page.storages.targets).toHaveBeenCalledWith(ORG);
      expect(page.element.querySelector('input[type=password]')).toBeNull();
      expect(words(page.element)).toContain('only the recovery key of each storage opens them');
      expect(words(page.element)).toContain('Without it, these backups are lost for good');
      expect(
        [...(dialog(page.element)?.querySelectorAll('li') ?? [])].map((item) =>
          item.textContent.replace(/\s+/g, ' ').trim(),
        ),
      ).toEqual(['backups-par · acme-backups', 'archive · acme-archive']);
      expect(page.button('Continue').disabled).toBe(false);
    });

    it('says nothing of backups when it has no storage', async () => {
      const page = await render('owner', []);
      await ask(page);
      expect(words(page.element)).toContain('are erased with it');
      expect(words(page.element)).not.toContain('recovery key');
      expect(page.button('Continue').disabled).toBe(false);
    });

    it('lets nobody go on before it is known, and says so when it cannot be', async () => {
      const page = await render('owner', []);
      let fail: (error: Error) => void = () => undefined;
      page.storages.targets.mockReturnValue(
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
      );
      await ask(page);
      expect(page.button('Continue').disabled).toBe(true);
      fail(new Error('down'));
      await page.settle();
      await page.settle();
      expect(dialog(page.element)?.querySelector('[role=alert]')?.textContent).toContain(
        'could not be read',
      );
      expect(words(page.element)).toContain('only its recovery key opens them');
      expect(page.button('Continue').disabled).toBe(false);
    });
  });

  it('says how many servers keep the organization from being deleted', async () => {
    const { api, element, button, settle } = await render('owner', []);
    api.deleteOrganization.mockRejectedValue(
      new IdentityRequestError(409, 0, { code: 'organization_has_servers', servers: 2 }),
    );
    button('Delete').click();
    await settle();
    const name = element.querySelector('#confirm-name') as HTMLInputElement;
    name.value = 'acme';
    name.dispatchEvent(new Event('input'));
    await settle();
    (element.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await settle();
    const password = element.querySelector('#delete-organization-password') as HTMLInputElement;
    password.value = 'correct horse battery staple';
    password.dispatchEvent(new Event('input'));
    await settle();
    (element.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    expect(element.textContent).toContain('Remove its 2 servers first');
    expect(element.textContent).not.toContain('This organization is being deleted');
  });

  it('shows an organization being deleted with its date, and cancels it', async () => {
    const { api, shell, element, button, settle } = await render(
      'owner',
      [],
      '2026-12-25T20:00:00.000Z',
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    expect(element.textContent).toContain('This organization is being deleted');
    expect(element.textContent).toContain('2026');
    button('Cancel the deletion').click();
    await settle();
    const password = element.querySelector('#cancel-deletion-password') as HTMLInputElement;
    password.value = 'correct horse battery staple';
    password.dispatchEvent(new Event('input'));
    await settle();
    (element.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    expect(api.cancelOrganizationDeletion).toHaveBeenCalledWith(ORG, {
      password: 'correct horse battery staple',
    });
    expect(element.textContent).toContain('The deletion is cancelled.');
    expect(shell.refresh).toHaveBeenCalled();
  });

  it('exports the organization as a JSON Lines download, for owners only', async () => {
    const admin = await render('admin', []);
    expect(admin.button('Export').disabled).toBe(true);
    expect(admin.element.textContent).toContain('Only an owner can export the organization.');
    TestBed.resetTestingModule();
    const { api, element, button, settle } = await render('owner', []);
    const create = vi.fn(() => 'blob:export');
    const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    button('Export').click();
    await settle();
    const password = element.querySelector('#export-organization-password') as HTMLInputElement;
    password.value = 'correct horse battery staple';
    password.dispatchEvent(new Event('input'));
    await settle();
    (element.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    expect(api.exportOrganization).toHaveBeenCalledWith(ORG, {
      password: 'correct horse battery staple',
    });
    expect(click).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith('blob:export');
    expect(element.textContent).toContain('The organization is downloaded.');
    vi.unstubAllGlobals();
    click.mockRestore();
  });
});
