import { DOCUMENT } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { IdentityRequestError } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';

import {
  ControlPlaneUpgrades,
  IDLE_POLL_MS,
  SETTLED_READS,
  UPGRADE_POLL_MS,
} from './control-plane-upgrades';
import { type ControlPlane, type ControlPlaneUpgrade, FleetApi } from './fleet-api';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-00000000000a';
type Machine = NonNullable<ControlPlane['machine']>;

const upgrade = (changes: Partial<ControlPlaneUpgrade> = {}): ControlPlaneUpgrade => ({
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000f1',
  version: '0.2.0',
  state: 'running',
  reason: null,
  requestedAt: new Date().toISOString(),
  endedAt: null,
  ...changes,
});
const overview = (machine: Partial<Machine> = {}, version = '0.1.0'): ControlPlane => ({
  version,
  machine: {
    nodeId: NODE,
    name: 'panel',
    release: {
      version: '0.2.0',
      notesUrl: 'https://github.com/shipkeepdev/shipkeep/releases/tag/v0.2.0',
    },
    releasesRead: true,
    obstacle: null,
    upgrade: null,
    ...machine,
  },
});

function setup(first: ControlPlane, role: 'owner' | 'admin' | null = 'owner') {
  /** What the control plane answers: a state, or how it fails. */
  let current: ControlPlane | IdentityRequestError = first;
  let healthy = true;
  const reload = vi.fn();
  const answer = () =>
    current instanceof IdentityRequestError ? Promise.reject(current) : Promise.resolve(current);
  const api = {
    controlPlane: vi.fn((_organizationId: string) => answer()),
    health: vi.fn(() =>
      healthy ? Promise.resolve() : Promise.reject(new IdentityRequestError(0)),
    ),
    confirmControlPlaneUpgrade: vi.fn((..._args: string[]) => Promise.resolve('token')),
    upgradeControlPlane: vi.fn((..._args: string[]) => Promise.resolve(upgrade())),
  };
  const real = document;
  TestBed.configureTestingModule({
    imports: [ControlPlaneUpgrades],
    providers: [
      { provide: FleetApi, useValue: api },
      { provide: ShellContext, useValue: { roleIn: () => role } },
      {
        // The page itself, whose `location.reload` the test keeps from happening.
        provide: DOCUMENT,
        useValue: new Proxy(real, {
          get: (target, key) => {
            if (key === 'location') return { origin: real.location.origin, reload };
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? (value.bind(target) as unknown) : value;
          },
        }),
      },
    ],
  });
  TestBed.inject(I18n).use('en');
  const fixture = TestBed.createComponent(ControlPlaneUpgrades);
  fixture.componentRef.setInput('organizationId', ORG);
  fixture.componentRef.setInput('node', { id: NODE, name: 'panel' });
  const element = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 8; i++) {
      await Promise.resolve();
      fixture.detectChanges();
    }
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const button = (text: string) =>
    [...element.querySelectorAll('button')].find((one) => one.textContent.trim() === text);
  return {
    api,
    reload,
    element,
    settle,
    button,
    text: () => element.textContent.replace(/\s+/g, ' ').trim(),
    set: (next: ControlPlane | IdentityRequestError, health = true) => {
      current = next;
      healthy = health;
    },
    wait: async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await settle();
    },
    type: (name: string) => {
      const field = element.querySelector<HTMLInputElement>('#confirm-name');
      if (!field) throw new Error('no confirmation');
      field.value = name;
      field.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    },
    fixture,
  };
}

describe('the upgrade of the control plane on its server page', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    localStorage.removeItem('shipkeep-lang');
  });

  it('is not there for an organization that does not run the control plane', async () => {
    const t = setup({ version: '0.1.0', machine: null });
    await t.settle();
    expect(t.text()).toBe('');
    expect(t.element.hidden).toBe(true);
  });

  it('shows the newer release, its notes, and asks for the name before anything', async () => {
    const t = setup(overview());
    await t.settle();
    expect(t.text()).toContain('This server runs Shipkeep 0.1.0. Version 0.2.0 is available.');
    const link = t.element.querySelector('a');
    expect(link?.href).toBe('https://github.com/shipkeepdev/shipkeep/releases/tag/v0.2.0');
    expect(link?.rel).toBe('noopener noreferrer');
    t.button('Upgrade to 0.2.0')?.click();
    await t.settle();
    const dialog = t.element.querySelector('[role=alertdialog]');
    const said = dialog?.textContent.replace(/\s+/g, ' ') ?? '';
    expect(said).toContain('The interface closes for a minute or two.');
    expect(said).toContain('Applications keep running');
    expect(said).toContain('If it does not work, 0.1.0 comes back by itself');
    t.type('pane');
    expect(t.button('Upgrade')?.disabled).toBe(true);
    expect(t.api.confirmControlPlaneUpgrade).not.toHaveBeenCalled();

    t.type('panel');
    t.set(overview({ upgrade: upgrade() }));
    t.button('Upgrade')?.click();
    await t.settle();
    expect(t.api.confirmControlPlaneUpgrade).toHaveBeenCalledWith(ORG, NODE, 'panel');
    expect(t.api.upgradeControlPlane).toHaveBeenCalledWith(ORG, '0.2.0', 'token');
    expect(t.element.querySelector('[role=alertdialog]')).toBeNull();
    expect(t.text()).toContain('Upgrading Shipkeep to 0.2.0.');
    expect(t.element.querySelector('button')).toBeNull();
  });

  it('offers no button to an admin, nor to a server that cannot take it', async () => {
    const t = setup(overview(), 'admin');
    await t.settle();
    expect(t.element.querySelector('button')).toBeNull();
    expect(t.text()).toContain('Only an owner of this organization can upgrade it.');

    // Nothing is said of who may before the account's role is read.
    TestBed.resetTestingModule();
    const unknown = setup(overview(), null);
    await unknown.settle();
    expect(unknown.element.querySelector('button')).toBeNull();
    expect(unknown.text()).not.toContain('Only an owner');

    TestBed.resetTestingModule();
    const old = setup(overview({ obstacle: 'agent_outdated' }));
    await old.settle();
    expect(old.element.querySelector('button')).toBeNull();
    expect(old.text()).toContain('is too old to upgrade the control plane');
  });

  it('waits calmly while the interface is closed, then loads itself again', async () => {
    const t = setup(overview({ upgrade: upgrade() }));
    await t.settle();
    // The server downloads the release: the interface still answers.
    await t.wait(UPGRADE_POLL_MS);
    expect(t.api.controlPlane).toHaveBeenCalledTimes(2);
    expect(t.api.health).not.toHaveBeenCalled();

    // Stopped: no answer at all, then the proxy's.
    for (const status of [0, 502]) {
      t.set(new IdentityRequestError(status), false);
      await t.wait(UPGRADE_POLL_MS);
      expect(t.text()).toContain('The interface is closed while the server starts Shipkeep 0.2.0.');
      expect(t.text()).toContain('Applications keep running.');
      expect(t.element.querySelector('[role=alert]')).toBeNull();
    }
    const asked = t.api.controlPlane.mock.calls.length;
    await t.wait(UPGRADE_POLL_MS);
    // Nothing but its health is asked until it is healthy.
    expect(t.api.controlPlane).toHaveBeenCalledTimes(asked);

    // On hold: healthy, and refusing everything else.
    t.set(new IdentityRequestError(503, 30, { code: 'control_plane_upgrading' }));
    await t.wait(UPGRADE_POLL_MS * 3);
    expect(t.reload).not.toHaveBeenCalled();
    expect(t.text()).toContain('The interface is closed');

    // Open, and the server has not said that it is done.
    t.set(overview({ release: null, upgrade: upgrade({ state: 'succeeded' }) }, '0.2.0'));
    await t.wait(UPGRADE_POLL_MS);
    expect(t.reload).not.toHaveBeenCalled();
    const done = upgrade({ state: 'succeeded', endedAt: new Date().toISOString() });
    t.set(overview({ release: null, upgrade: done }, '0.2.0'));
    await t.wait(UPGRADE_POLL_MS);
    expect(t.reload).toHaveBeenCalledTimes(1);
  });

  it('comes back without the word of the server too, and when it missed the closing', async () => {
    const t = setup(overview({ upgrade: upgrade() }));
    await t.settle();
    // A tab in the background is seldom let ask: the next answer is the new version's.
    t.set(overview({ release: null, upgrade: upgrade({ state: 'succeeded' }) }, '0.2.0'));
    await t.wait(UPGRADE_POLL_MS * (SETTLED_READS - 1));
    expect(t.reload).not.toHaveBeenCalled();
    expect(t.text()).toContain('The interface is closed');
    await t.wait(UPGRADE_POLL_MS);
    expect(t.reload).toHaveBeenCalledTimes(1);
  });

  it('comes back when the control plane asks for a session again', async () => {
    const t = setup(overview({ upgrade: upgrade() }));
    await t.settle();
    t.set(new IdentityRequestError(0), false);
    await t.wait(UPGRADE_POLL_MS);
    t.set(new IdentityRequestError(401));
    await t.wait(UPGRADE_POLL_MS);
    expect(t.reload).toHaveBeenCalledTimes(1);
  });

  it('says where to look once it takes too long', async () => {
    const t = setup(overview({ upgrade: upgrade() }));
    await t.settle();
    t.set(new IdentityRequestError(0), false);
    await t.wait(UPGRADE_POLL_MS);
    expect(t.text()).not.toContain('longer than usual');
    await t.wait(15 * 60_000);
    expect(t.text()).toContain('It takes longer than usual.');
    expect(t.element.querySelector('pre')?.textContent).toBe('sudo journalctl -u shipkeep-upgrade');
  });

  it('shows an upgrade that ended without closing anything, and stops asking so often', async () => {
    const t = setup(overview({ upgrade: upgrade() }));
    await t.settle();
    t.set(
      overview({
        upgrade: upgrade({
          state: 'refused',
          reason: 'control_plane_by_hand',
          endedAt: new Date().toISOString(),
        }),
      }),
    );
    await t.wait(UPGRADE_POLL_MS);
    expect(t.reload).not.toHaveBeenCalled();
    expect(t.text()).toContain('The upgrade to 0.2.0 did not start. Nothing was changed.');
    expect(t.element.querySelector('pre')?.textContent).toBe(
      'sudo bash shipkeep-control-plane/upgrade.sh --dir /opt/shipkeep',
    );
    expect([...t.element.querySelectorAll('a')].at(-1)?.href).toBe(
      'https://github.com/shipkeepdev/shipkeep/blob/v0.2.0/docs/INSTALL.md#upgrade',
    );
    // It can be asked again.
    expect(t.button('Upgrade to 0.2.0')).toBeDefined();
    const asked = t.api.controlPlane.mock.calls.length;
    await t.wait(UPGRADE_POLL_MS * 3);
    expect(t.api.controlPlane).toHaveBeenCalledTimes(asked);
    await t.wait(IDLE_POLL_MS);
    expect(t.api.controlPlane).toHaveBeenCalledTimes(asked + 1);
  });

  it('explains a refusal, in French too, and keeps what it showed when a read fails', async () => {
    const t = setup(overview());
    TestBed.inject(I18n).use('fr');
    await t.settle();
    expect(t.text()).toContain('Ce serveur fait tourner Shipkeep 0.1.0.');
    t.button('Passer à 0.2.0')?.click();
    await t.settle();
    t.type('panel');
    t.api.upgradeControlPlane.mockRejectedValueOnce(
      new IdentityRequestError(409, 0, { code: 'control_plane_upgrade_version_changed' }),
    );
    t.button('Mettre à jour')?.click();
    await t.settle();
    expect(t.text()).toContain('Une autre version est proposée maintenant.');
    expect(t.element.querySelector('[role=alertdialog]')).toBeNull();
    // An interface that fails while nothing is under way is not an upgrade.
    t.set(new IdentityRequestError(503));
    await t.wait(IDLE_POLL_MS);
    expect(t.text()).toContain('Ce serveur fait tourner Shipkeep 0.1.0.');
    expect(t.text()).not.toContain('fermée');
  });

  it('stops asking once the page goes away', async () => {
    const t = setup(overview({ upgrade: upgrade() }));
    await t.settle();
    t.fixture.destroy();
    await vi.advanceTimersByTimeAsync(UPGRADE_POLL_MS * 5);
    expect(t.api.controlPlane).toHaveBeenCalledTimes(1);
  });
});
