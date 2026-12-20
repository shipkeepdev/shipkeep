import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding, withRouterConfig } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { appRoutes } from '../app.routes';
import { IDENTITY_FETCH } from '../identity/identity-api';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';
import { SessionStore } from '../identity/session-store';
import { I18n } from '../ui/i18n';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const OTHER_ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000ab';
const PARIS = '0190f5a8-7b1c-7e2d-8f3a-0000000000e1';
const COLD = '0190f5a8-7b1c-7e2d-8f3a-0000000000e2';
const root = (organization: string) => `/api/v1/organizations/${organization}`;
const TARGETS = `${root(ORG)}/backup-targets`;
/** Obviously fake: no real key has these shapes. */
const SECRET = 'sk_test_fake_backup_secret_screen';
const RECOVERY = `AGE-SECRET-KEY-PQ-1${'Q'.repeat(58)}`;
const at = '2026-12-19T09:30:00Z';
const paris = {
  id: PARIS,
  name: 'backups-par',
  endpoint: 'https://s3.fr-par.scw.cloud',
  region: 'fr-par',
  bucket: 'atelier-nord-backups',
  prefix: 'shipkeep/',
  pathStyle: true,
  retention: 'shipkeep',
  isDefault: true,
  accessKeyHint: '0001',
  credentialsVersion: 2,
  publicKey: `age1pq1${'q'.repeat(1940)}endofthekey2`,
  testedAt: at,
  createdAt: at,
  updatedAt: at,
};
const cold = {
  ...paris,
  id: COLD,
  name: 'backups-cold',
  endpoint: 'https://s3.eu-central-003.backblazeb2.com',
  isDefault: false,
  accessKeyHint: '',
  retention: 'bucket',
};
const profile = {
  userId: 'first',
  email: 'owner@example.com',
  displayName: null,
  expiresAt: '2026-12-20T09:30:00Z',
  pendingDocuments: [],
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string) => json({ status, code, title: 'Refused' }, status);

/** ADR 0038, M5.2a: the S3 storage section of the Integrations page. */
describe('S3 storages of an organization', () => {
  let harness: RouterTestingHarness;
  let posts: { path: string; body: unknown }[];
  let stored: (typeof paris)[];
  let answers: (Response | Error | Promise<Response>)[];
  let listStatus: number;
  /** The list answers once this ends. */
  let listing: Promise<void> | undefined;
  let copied: string[];

  beforeEach(async () => {
    posts = [];
    stored = [cold, paris];
    answers = [];
    listStatus = 200;
    listing = undefined;
    copied = [];
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          appRoutes,
          withComponentInputBinding(),
          withRouterConfig({ paramsInheritanceStrategy: 'always' }),
        ),
        {
          provide: PRIVATE_CLIPBOARD,
          useValue: (value: string) => {
            copied.push(value);
            return Promise.resolve();
          },
        },
        {
          provide: IDENTITY_FETCH,
          useValue: async (request: Request) => {
            const path = new URL(request.url).pathname;
            if (request.method === 'GET') {
              if (path === TARGETS) await listing;
              if (path === TARGETS)
                return listStatus === 200
                  ? json({ items: stored })
                  : problem(listStatus, 'not_found');
              if (path.endsWith('/github-app')) return json({ app: null });
              return json({ items: [], nextCursor: null });
            }
            const text = await request.clone().text();
            posts.push({ path, body: text ? (JSON.parse(text) as unknown) : undefined });
            const answer = answers.shift() ?? new Response(null, { status: 204 });
            if (answer instanceof Error) throw answer;
            return answer;
          },
        },
      ],
    });
    TestBed.inject(I18n).use('en');
    harness = await RouterTestingHarness.create();
  });
  afterEach(() => {
    localStorage.removeItem('shipkeep-lang');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function element(): HTMLElement {
    const element = harness.routeNativeElement;
    if (!element) throw new Error('missing route');
    return element;
  }
  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    harness.fixture.detectChanges();
  }
  async function open(organization = ORG): Promise<void> {
    await harness.navigateByUrl(`/orgs/${organization}/integrations?section=s3`);
    await settle();
  }
  const text = () => element().textContent.replace(/\s+/g, ' ');
  const alert = () => element().querySelector('sk-backup-targets [role="alert"]')?.textContent;
  const button = (label: string) => {
    const found = [...element().querySelectorAll<HTMLButtonElement>('button')].find(
      (candidate) =>
        candidate.textContent.trim() === label || candidate.getAttribute('aria-label') === label,
    );
    if (!found) throw new Error(`missing button ${label}`);
    return found;
  };
  async function click(label: string): Promise<void> {
    button(label).click();
    await settle();
  }
  function fill(id: string, value: string): void {
    const input = element().querySelector<HTMLInputElement>(`#${id}`);
    if (!input) throw new Error(`missing field ${id}`);
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }
  async function submit(): Promise<void> {
    harness.fixture.detectChanges();
    element()
      .querySelector('sk-backup-targets form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
  }
  async function fillNew(changes: Record<string, string> = {}): Promise<void> {
    await click('Add storage');
    for (const [id, value] of Object.entries({
      name: 'backups-new',
      endpoint: 's3.fr-par.scw.cloud',
      region: 'fr-par',
      bucket: 'acme-new',
      key: 'FAKEKEYFAKEKEY000001',
      secret: SECRET,
      ...changes,
    }))
      fill(`backup-target-${id}`, value);
    harness.fixture.detectChanges();
  }
  const added = { ...paris, id: 'new', name: 'backups-new', bucket: 'acme-new' };

  it('lists each storage as the mockup does, and no longer says that no backup is made', async () => {
    await open();
    expect(element().querySelector('.sidenav-item[aria-current="page"]')?.textContent).toContain(
      'S3 storage',
    );
    const rows = [...element().querySelectorAll('[role="group"]')].map((row) =>
      row.textContent.replace(/\s+/g, ' ').trim(),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('s3.eu-central-003.backblazeb2.com/atelier-nord-backups');
    expect(rows[0]).toContain('no environment');
    for (const part of ['backups-par', 'default', 'every environment', 'tested'])
      expect(rows[1]).toContain(part);
    expect(text()).not.toContain('No backup is made yet');
    expect(element().querySelector('input[type="password"]')).toBeNull();
  });

  it('adds a storage, shows its recovery key once, and keeps it nowhere', async () => {
    const created = vi.fn((_blob: Blob) => 'blob:key');
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() }),
    );
    const clicked = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    await open();
    await fillNew();
    stored = [...stored, added];
    answers = [json({ target: added, recoveryKey: RECOVERY }, 201)];
    await submit();

    expect(posts).toEqual([
      {
        path: TARGETS,
        body: {
          name: 'backups-new',
          endpoint: 'https://s3.fr-par.scw.cloud',
          region: 'fr-par',
          bucket: 'acme-new',
          prefix: 'shipkeep/',
          pathStyle: true,
          retention: 'shipkeep',
          accessKeyId: 'FAKEKEYFAKEKEY000001',
          secretAccessKey: SECRET,
        },
      },
    ]);
    expect(element().innerHTML).not.toContain(SECRET);
    expect(text()).toContain('Save the recovery key of backups-new');
    expect(text()).toContain('age 1.3 or later');
    expect(element().querySelector('code')?.textContent.trim()).toBe(RECOVERY);
    await click('Copy');
    expect(copied).toEqual([RECOVERY]);
    await click('Download as a file');
    expect(clicked).toHaveBeenCalledOnce();
    const file = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(reader.result);
      };
      reader.readAsText(created.mock.calls[0]?.[0] ?? new Blob());
    });
    expect(file).toContain('# Opening a backup by hand takes age 1.3 or later.\n');
    expect(file).toContain(`# public key: ${added.publicKey}\n${RECOVERY}\n`);

    // Neither the address bar nor the browser's storage has it.
    expect(location.href).not.toContain(RECOVERY);
    for (const storage of [localStorage, sessionStorage])
      expect(JSON.stringify(Object.entries(storage))).not.toContain(RECOVERY);

    // It goes once the person says it is saved.
    expect(button('Done').disabled).toBe(true);
    element().querySelector<HTMLInputElement>('#recovery-key-saved')?.click();
    harness.fixture.detectChanges();
    await click('Done');
    expect(element().innerHTML).not.toContain(RECOVERY);
    expect(document.activeElement?.id).toBe('backup-target-add');
    expect(element().querySelectorAll('[role="group"]')).toHaveLength(3);
  });

  it('says which permission is missing, and keeps what was typed for the next try', async () => {
    await open();
    await fillNew();
    answers = [problem(400, 'backup_target_delete_refused')];
    await submit();
    expect(alert()).toContain('s3:DeleteObject');
    element().querySelector<HTMLInputElement>('#backup-target-retention')?.click();
    answers = [json({ target: added, recoveryKey: RECOVERY }, 201)];
    await submit();
    expect(posts[1]?.body).toMatchObject({ retention: 'bucket', secretAccessKey: SECRET });
    expect(text()).toContain('Save the recovery key of backups-new');
  });

  it('names the actions that uploads in several parts need', async () => {
    await open();
    await fillNew();
    for (const [code, action] of [
      ['backup_target_list_refused', 's3:ListBucketMultipartUploads'],
      ['backup_target_abort_refused', 's3:AbortMultipartUpload'],
    ]) {
      answers = [problem(400, code)];
      await submit();
      expect(alert(), code).toContain(action);
    }
  });

  it('tells what to do when the answer with the recovery key was lost', async () => {
    await open();
    await fillNew();
    stored = [...stored, added];
    answers = [new Error('network')];
    await submit();
    expect(alert()).toContain('delete it and add it again');
    expect(element().querySelectorAll('[role="group"]')).toHaveLength(3);
  });

  it('changes the name and the key, never the place', async () => {
    await open();
    await click('Manage backups-cold');
    expect(text()).toContain('removed by the rules of the bucket');
    // Both ends of its public key, never its 1,959 characters.
    expect(text()).toContain('age1pq1qqq');
    expect(text()).toContain('qendofthekey2');
    expect(element().innerHTML).not.toContain('q'.repeat(60));
    await click('Change');
    expect(element().querySelector('#backup-target-endpoint')).toBeNull();
    fill('backup-target-name', 'backups-frozen');
    answers = [json({ ...cold, name: 'backups-frozen' })];
    await submit();
    expect(posts).toEqual([
      {
        path: `${TARGETS}/${COLD}/settings`,
        body: { name: 'backups-frozen', retention: 'bucket' },
      },
    ]);
  });

  it('makes another storage the default, and deletes the default last', async () => {
    await open();
    await click('Manage backups-par');
    expect(button('Delete').disabled).toBe(true);
    expect(text()).toContain('Make another storage the default before you delete this one.');
    await click('Manage backups-cold');
    answers = [json({ ...cold, isDefault: true })];
    stored = [
      { ...cold, isDefault: true },
      { ...paris, isDefault: false },
    ];
    await click('Make default');
    expect(posts).toEqual([{ path: `${TARGETS}/${COLD}/default`, body: undefined }]);
    expect(element().querySelectorAll('[role="group"]')[0].textContent).toContain('default');
  });

  it('deletes a storage only with its typed name, after saying what nobody but the key reads', async () => {
    await open();
    await click('Manage backups-cold');
    await click('Delete');
    expect(text()).toContain('only the recovery key you saved opens it');
    expect(posts).toEqual([]);
    expect(button('Delete the storage').disabled).toBe(true);
    fill('confirm-name', 'backups-cold');
    harness.fixture.detectChanges();
    answers = [json({ id: 'x', token: 'signed', expiresAt: at }, 201)];
    stored = [paris];
    await click('Delete the storage');
    expect(posts).toEqual([
      {
        path: `${root(ORG)}/confirmations`,
        body: { action: 'backup_target.delete', target: COLD, name: 'backups-cold' },
      },
      { path: `${TARGETS}/${COLD}/remove`, body: { confirmation: 'signed' } },
    ]);
    expect(element().querySelectorAll('[role="group"]')).toHaveLength(1);
  });

  it.each([
    ['backup_target_in_use', 'Supprimez-le de nouveau une fois'],
    ['backup_target_scheduled', 'Retirez leurs planifications'],
  ])('says in French what still needs a storage: %s', async (code, shown) => {
    TestBed.inject(I18n).use('fr');
    await open();
    await click('Gérer backups-cold');
    await click('Supprimer');
    fill('confirm-name', 'backups-cold');
    harness.fixture.detectChanges();
    answers = [problem(409, code)];
    await click('Supprimer le stockage');
    expect(alert()).toContain(shown);
  });

  it('tells a member that administrators manage them, and offers nothing', async () => {
    listStatus = 404;
    await open();
    const section = element().querySelector('sk-backup-targets');
    expect(section?.textContent).toContain('Only owners and administrators of the organization');
    expect(section?.querySelectorAll('button, form, [role="alert"]')).toHaveLength(0);
  });

  it('keeps the recovery key until it is said saved, whatever is opened meanwhile', async () => {
    await open();
    await fillNew();
    answers = [json({ target: added, recoveryKey: RECOVERY }, 201)];
    await submit();
    // A second key must not take the place of the first.
    expect(button('Add storage').disabled).toBe(true);

    await harness.navigateByUrl(`/orgs/${ORG}/integrations?section=git`);
    await settle();
    expect(element().innerHTML).not.toContain(RECOVERY);
    await open(OTHER_ORG);
    expect(element().innerHTML).not.toContain(RECOVERY);
    expect(button('Add storage').disabled).toBe(false);
    await open();
    expect(element().querySelector('code')?.textContent.trim()).toBe(RECOVERY);
    expect(button('Done').disabled).toBe(true);
    element().querySelector<HTMLInputElement>('#recovery-key-saved')?.click();
    harness.fixture.detectChanges();
    await click('Done');
    await open(OTHER_ORG);
    await open();
    expect(element().innerHTML).not.toContain(RECOVERY);
    expect(button('Add storage').disabled).toBe(false);
  });

  it('shows what another organization was doing to nobody else', async () => {
    const start = async () => {
      let end: (answer: Response) => void = () => undefined;
      await open();
      await fillNew();
      answers = [new Promise<Response>((resolve) => (end = resolve))];
      await submit();
      await open(OTHER_ORG);
      expect(element().querySelector('sk-backup-targets form')).toBeNull();
      return async (answer: Response) => {
        end(answer);
        await settle();
      };
    };
    // Refused: nothing is said about a storage of another organization.
    await (
      await start()
    )(problem(400, 'backup_target_write_refused'));
    expect(alert()).toBeUndefined();

    // Accepted: its key waits where it belongs.
    await (
      await start()
    )(json({ target: added, recoveryKey: RECOVERY }, 201));
    expect(element().innerHTML).not.toContain(RECOVERY);
    expect(button('Add storage').disabled).toBe(false);
    await open();
    expect(element().querySelector('code')?.textContent.trim()).toBe(RECOVERY);
  });

  it('keeps the key of a storage added while another section was opened', async () => {
    let end: (answer: Response) => void = () => undefined;
    await open();
    await fillNew();
    answers = [new Promise<Response>((resolve) => (end = resolve))];
    await submit();
    await harness.navigateByUrl(`/orgs/${ORG}/integrations?section=git`);
    await settle();
    end(json({ target: added, recoveryKey: RECOVERY }, 201));
    await settle();
    await open();
    expect(text()).toContain('Save the recovery key of backups-new');
    expect(element().querySelector('code')?.textContent.trim()).toBe(RECOVERY);
  });

  it('forgets the recovery keys of an account that signs out, or is not the one that got them', async () => {
    const session = TestBed.inject(SessionStore);
    const account = (userId: string) => {
      session.accept({ ...profile, userId });
    };
    const add = async () => {
      await open();
      await fillNew();
      answers = [json({ target: added, recoveryKey: RECOVERY }, 201)];
      await submit();
      expect(element().innerHTML).toContain(RECOVERY);
    };
    account('first');
    await add();
    session.clear();
    await settle();
    expect(element().innerHTML).not.toContain(RECOVERY);

    account('first');
    await add();
    account('second');
    await settle();
    expect(element().innerHTML).not.toContain(RECOVERY);
  });

  // #863: the answer comes once another account is on screen, or nobody.
  it('gives a recovery key that comes late to nobody but the account that asked for it', async () => {
    const session = TestBed.inject(SessionStore);
    const account = (userId: string) => {
      session.accept({ ...profile, userId });
    };
    const asked = async () => {
      let end: (answer: Response) => void = () => undefined;
      account('first');
      await open();
      await fillNew();
      answers = [new Promise<Response>((resolve) => (end = resolve))];
      await submit();
      await harness.navigateByUrl(`/orgs/${ORG}/integrations?section=git`);
      await settle();
      return async () => {
        end(json({ target: added, recoveryKey: RECOVERY }, 201));
        await settle();
      };
    };
    const shown = async () => {
      await open();
      return element().innerHTML.includes(RECOVERY);
    };
    // The first one signs out, and a second one signs in before the answer.
    let answer = await asked();
    session.clear();
    await settle();
    account('second');
    await settle();
    await answer();
    expect(await shown()).toBe(false);
    // Nor does the first one's return bring back what came while it was away.
    account('first');
    await settle();
    expect(await shown()).toBe(false);

    // The answer comes while nobody is signed in.
    answer = await asked();
    session.clear();
    await settle();
    await answer();
    account('second');
    await settle();
    expect(await shown()).toBe(false);

    // The same account, back on the page: its key waited for it.
    answer = await asked();
    await answer();
    expect(await shown()).toBe(true);
  });

  it('shows no recovery key before the server says who manages the storages', async () => {
    await open();
    await fillNew();
    answers = [json({ target: added, recoveryKey: RECOVERY }, 201)];
    await submit();
    expect(element().innerHTML).toContain(RECOVERY);
    await harness.navigateByUrl(`/orgs/${ORG}/integrations?section=git`);
    await settle();
    let end: () => void = () => undefined;
    listing = new Promise<void>((resolve) => (end = resolve));
    listStatus = 404;
    await open();
    expect(element().innerHTML).not.toContain(RECOVERY);
    end();
    await settle();
    expect(text()).toContain('Only owners and administrators');
    expect(element().innerHTML).not.toContain(RECOVERY);
    // Its account manages them, and the list cannot be read: the key is not lost.
    listing = undefined;
    listStatus = 503;
    await open(OTHER_ORG);
    await open();
    expect(element().innerHTML).toContain(RECOVERY);
  });
});
