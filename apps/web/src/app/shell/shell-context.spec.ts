import { TestBed } from '@angular/core/testing';
import { NavigationEnd, Router } from '@angular/router';
import { Subject } from 'rxjs';

import { AccessApi, type Member } from '../access/access-api';
import { FleetApi } from '../fleet/fleet-api';
import { IdentityApi } from '../identity/identity-api';
import { SessionStore } from '../identity/session-store';
import { WorkspaceApi } from '../workspace/workspace-api';

import { ShellContext } from './shell-context';

const ORG = '01900000-0000-7000-8000-000000000001';
const member = (n: number, displayName: string | null = null): Member => ({
  id: `m${String(n)}`,
  userId: `u${String(n)}`,
  email: `p${String(n)}@example.com`,
  displayName,
  orgRole: 'member',
  active: true,
  organizationId: ORG,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
});

describe('shell context', () => {
  it('names every member, past the first page (#251)', async () => {
    const members = vi.fn((_org: string, cursor?: string) =>
      Promise.resolve(
        cursor
          ? { items: [member(2, 'Grace Hopper')], nextCursor: null }
          : { items: [member(1, 'Ada Lovelace')], nextCursor: 'm1' },
      ),
    );
    TestBed.configureTestingModule({
      providers: [
        { provide: Router, useValue: { url: `/orgs/${ORG}`, events: new Subject() } },
        {
          provide: WorkspaceApi,
          useValue: {
            organization: () => Promise.resolve({ id: ORG, name: 'Local Test' }),
            projects: () => Promise.resolve([]),
            organizations: () => Promise.resolve([]),
          },
        },
        { provide: FleetApi, useValue: { nodes: () => Promise.resolve([]) } },
        { provide: AccessApi, useValue: { members } },
        {
          provide: IdentityApi,
          useValue: {
            mfaStatus: () => Promise.reject(new Error('n/a')),
            health: () => Promise.reject(new Error('n/a')),
            session: () => Promise.reject(new Error('n/a')),
          },
        },
      ],
    });
    const shell = TestBed.inject(ShellContext);
    await shell.refresh();
    expect(members).toHaveBeenCalledTimes(2);
    expect(members).toHaveBeenLastCalledWith(ORG, 'm1');
    expect(shell.members()).toBe(2);
    expect(shell.names().get('u1')).toBe('Ada Lovelace');
    expect(shell.names().get('u2')).toBe('Grace Hopper');
  });
});

describe('whether an organization is new to Shipkeep', () => {
  const OTHER = '01900000-0000-7000-8000-00000000000b';
  const node = { id: 'n1', name: 'one', status: 'ready' };
  const project = { id: 'p1', name: 'Billing' };

  /** Projects and servers per organization; a function answers each read. */
  function setup(reads: {
    projects: (id: string) => Promise<unknown[]>;
    nodes: (id: string) => Promise<unknown[]>;
  }) {
    const router = { url: `/orgs/${ORG}`, events: new Subject<unknown>() };
    TestBed.configureTestingModule({
      providers: [
        { provide: Router, useValue: router },
        {
          provide: WorkspaceApi,
          useValue: {
            organization: (id: string) => Promise.resolve({ id, name: 'Local Test' }),
            projects: reads.projects,
            organizations: () => Promise.resolve([]),
            environments: () => Promise.resolve([]),
          },
        },
        { provide: FleetApi, useValue: { nodes: reads.nodes } },
        {
          provide: AccessApi,
          useValue: { members: () => Promise.resolve({ items: [], nextCursor: null }) },
        },
        {
          provide: IdentityApi,
          useValue: {
            mfaStatus: () => Promise.reject(new Error('n/a')),
            health: () => Promise.reject(new Error('n/a')),
            session: () => Promise.reject(new Error('n/a')),
          },
        },
      ],
    });
    const shell = TestBed.inject(ShellContext);
    const open = (id: string) => {
      router.url = `/orgs/${id}`;
      router.events.next(new NavigationEnd(1, router.url, router.url));
    };
    return { shell, open };
  }

  it('is new without a server or a project, once both lists were read', async () => {
    const { shell } = setup({
      projects: () => Promise.resolve([project]),
      nodes: () => Promise.resolve([]),
    });
    expect(shell.newIn(ORG)).toBeNull();
    expect([shell.projectsIn(ORG), shell.roleRead(ORG)]).toEqual([null, false]);
    await shell.refresh();
    expect(shell.newIn(ORG)).toBe(true);
    expect(shell.projectsIn(ORG)).toMatchObject([project]);
    // Nobody in the list is this account: the role is not known, and it was asked for.
    expect([shell.roleRead(ORG), shell.roleIn(ORG)]).toEqual([true, null]);
    expect([shell.projectsIn(OTHER), shell.roleRead(OTHER)]).toEqual([null, false]);
  });

  it('says nothing of an organization whose projects could not be read', async () => {
    const { shell } = setup({
      projects: () => Promise.reject(new Error('down')),
      nodes: () => Promise.resolve([node]),
    });
    await shell.refresh();
    expect(shell.projects()).toEqual([]);
    expect(shell.newIn(ORG)).toBeNull();
    expect(shell.projectsIn(ORG)).toBeNull();
  });

  it("never judges an organization by the previous one's lists while its own load", async () => {
    let release: (nodes: unknown[]) => void = () => undefined;
    const { shell, open } = setup({
      projects: (id) => Promise.resolve(id === ORG ? [] : [project]),
      nodes: (id) =>
        id === ORG
          ? Promise.resolve([])
          : new Promise((resolve) => {
              release = resolve;
            }),
    });
    await shell.refresh();
    expect(shell.newIn(ORG)).toBe(true);
    open(OTHER);
    const loading = shell.refresh();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The first organization's empty server list is still there: it says nothing of this one.
    expect(shell.newIn(OTHER)).toBeNull();
    release([node]);
    await loading;
    expect(shell.newIn(OTHER)).toBe(false);
  });
});

describe('shell context across accounts (#679)', () => {
  const ORG_A = '01900000-0000-7000-8000-00000000000a';
  const ORG_B = '01900000-0000-7000-8000-00000000000b';
  const profile = (userId: string) =>
    ({
      userId,
      email: `${userId}@example.com`,
      displayName: null,
      expiresAt: '2026-12-31T00:00:00Z',
    }) as unknown as Parameters<SessionStore['accept']>[0];

  /** A world whose APIs answer for whichever account is signed in, or wait when told to. */
  function world() {
    let account = 'a';
    const held: (() => void)[] = [];
    let hold = false;
    // The answer is the account's at the time it is asked for, even when it arrives later.
    const later = <T>(value: () => T): Promise<T> => {
      const answer = value();
      return hold
        ? new Promise<T>((resolve) =>
            held.push(() => {
              resolve(answer);
            }),
          )
        : Promise.resolve(answer);
    };
    const url = { value: `/orgs/${ORG_A}` };
    const lists: Record<string, { id: string; name: string }[]> = {
      a: [{ id: ORG_A, name: 'Org of A' }],
      b: [{ id: ORG_B, name: 'Org of B' }],
    };
    let organizationsDown = false;
    const organizations = vi.fn(() =>
      organizationsDown
        ? Promise.reject(new Error('organizations unavailable'))
        : later(() => [...(lists[account] ?? [])]),
    );
    const mfaStatus = vi.fn(() => later(() => ({ enabled: account === 'a' })));
    TestBed.configureTestingModule({
      providers: [
        {
          provide: Router,
          useValue: {
            get url() {
              return url.value;
            },
            events: new Subject(),
          },
        },
        {
          provide: WorkspaceApi,
          useValue: {
            organization: (id: string) =>
              Promise.resolve({ id, name: id === ORG_A ? 'Org of A' : 'Org of B' }),
            projects: () => Promise.resolve([]),
            environments: () => Promise.resolve([]),
            organizations,
          },
        },
        { provide: FleetApi, useValue: { nodes: () => Promise.resolve([]) } },
        {
          provide: AccessApi,
          useValue: { members: () => Promise.resolve({ items: [], nextCursor: null }) },
        },
        {
          provide: IdentityApi,
          useValue: {
            mfaStatus,
            health: () => Promise.resolve({ version: 'test' }),
            session: () => Promise.reject(new Error('n/a')),
          },
        },
      ],
    });
    const shell = TestBed.inject(ShellContext);
    const session = TestBed.inject(SessionStore);
    const settle = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    return {
      shell,
      session,
      organizations,
      mfaStatus,
      lists,
      organizationsDown: (down: boolean) => {
        organizationsDown = down;
      },
      settle,
      signIn: (who: string, organization: string) => {
        account = who;
        url.value = `/orgs/${organization}`;
        session.accept(profile(who));
      },
      signOut: () => {
        url.value = '/auth/login';
        session.clear();
      },
      hold: () => {
        hold = true;
      },
      release: () => {
        hold = false;
        for (const resolve of held.splice(0)) resolve();
      },
    };
  }

  it("never shows the previous account's organizations or second factor to the next one", async () => {
    const w = world();
    w.signIn('a', ORG_A);
    await w.shell.refresh();
    await w.settle();
    expect(w.shell.organizations().map((o) => o.id)).toEqual([ORG_A]);
    expect(w.shell.mfa()).toBe(true);

    // Signed out, on the sign-in page: nothing of A is left, even before any refresh.
    w.signOut();
    TestBed.tick();
    expect(w.shell.organizations()).toEqual([]);
    expect(w.shell.mfa()).toBeNull();
    expect(w.shell.names().size).toBe(0);

    // B reads its own list and second factor.
    w.signIn('b', ORG_B);
    await w.shell.refresh();
    await w.settle();
    expect(w.shell.organizations().map((o) => o.id)).toEqual([ORG_B]);
    expect(w.shell.mfa()).toBe(false);
    expect(w.organizations).toHaveBeenCalledTimes(2);
    expect(w.mfaStatus).toHaveBeenCalledTimes(2);
  });

  it('drops an answer asked for under the previous account', async () => {
    const w = world();
    w.signIn('a', ORG_A);
    w.hold();
    void w.shell.refresh();
    await w.settle();
    // A's answers are still on their way when A signs out and B signs in.
    w.signOut();
    TestBed.tick();
    w.signIn('b', ORG_B);
    TestBed.tick();
    w.release(); // A's late answers arrive now, while B is signed in
    await w.settle();
    expect(w.shell.organizations().map((o) => o.id)).not.toContain(ORG_A);
    expect(w.shell.mfa()).toBeNull();
    await w.shell.refresh();
    await w.settle();
    expect(w.shell.organizations().map((o) => o.id)).toEqual([ORG_B]);
    expect(w.shell.mfa()).toBe(false);
  });

  it('reads the second factor and the organizations again once invalidated', async () => {
    const w = world();
    w.signIn('a', ORG_A);
    await w.shell.refresh();
    await w.settle();
    expect(w.mfaStatus).toHaveBeenCalledTimes(1);
    w.shell.invalidate();
    await w.settle();
    expect(w.mfaStatus).toHaveBeenCalledTimes(2);
    expect(w.organizations).toHaveBeenCalledTimes(2);
  });

  it('reads the organizations again on the next navigation when the invalidated read failed', async () => {
    const w = world();
    w.signIn('a', ORG_A);
    await w.shell.refresh();
    await w.settle();
    // An organization is created, and the read the invalidation makes fails.
    const ORG_NEW = '01900000-0000-7000-8000-00000000000c';
    w.lists['a'].push({ id: ORG_NEW, name: 'New' });
    w.organizationsDown(true);
    w.shell.invalidate();
    await w.settle();
    expect(w.shell.organizations().map((o) => o.id)).toEqual([ORG_A]);
    // The next navigation reads it again.
    w.organizationsDown(false);
    await w.shell.refresh();
    await w.settle();
    expect(w.shell.organizations().map((o) => o.id)).toEqual([ORG_A, ORG_NEW]);
  });
});
