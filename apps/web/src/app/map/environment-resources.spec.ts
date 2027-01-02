import { DOCUMENT } from '@angular/common';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { type EnvironmentRef } from '../delivery/delivery-api';
import { EVENT_SOURCE } from '../delivery/live-events';
import { IdentityRequestError } from '../identity/identity-api';
import { I18n } from '../ui/i18n';

import { EnvironmentResources } from './environment-resources';
import { type EnvironmentMap, MapApi, type ServerLoss } from './map-api';
import { FSN, mapApplication, PAR, REF, shop, withoutFsn } from './map.spec-helpers';
import { type Measure, Measures } from './measures';

const OTHER: EnvironmentRef = { ...REF, environmentId: 'other' };
const EMPTY: EnvironmentMap = {
  applications: [],
  databases: [],
  servers: [],
  links: [],
  truncated: false,
};
const settled = (): EnvironmentMap => {
  const map = shop();
  return {
    ...map,
    applications: map.applications.map((one) =>
      one.name === 'admin' ? { ...one, deployment: null } : one,
    ),
  };
};
const measure: Measure = { cpu: 0.04, memory: 2 ** 28, rate: 12, seconds: 0.02, chart: null };

describe('what an environment holds', () => {
  let api: {
    map: ReturnType<typeof vi.fn<(ref: EnvironmentRef) => Promise<EnvironmentMap>>>;
    without: ReturnType<typeof vi.fn<(ref: EnvironmentRef, id: string) => Promise<ServerLoss>>>;
  };
  let measured: (id: string, measure: Measure) => void;
  let followed: string[][];
  let hint: () => void;
  let fixture: ComponentFixture<EnvironmentResources>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    followed = [];
    api = {
      map: vi.fn(() => Promise.resolve(shop())),
      without: vi.fn(() => Promise.resolve(withoutFsn())),
    };
    TestBed.configureTestingModule({
      imports: [EnvironmentResources],
      providers: [
        provideRouter([]),
        { provide: MapApi, useValue: api },
        {
          provide: Measures,
          useValue: {
            follow: (
              _: EnvironmentRef,
              services: readonly { readonly id: string }[],
              each: typeof measured,
            ) => {
              followed.push(services.map(({ id }) => id));
              measured = each;
              return () => undefined;
            },
          },
        },
        {
          provide: EVENT_SOURCE,
          useValue: () => ({
            addEventListener: (_: string, listener: (event: { data: string }) => void) => {
              hint = () => {
                listener({ data: '{}' });
              };
            },
            close: () => undefined,
          }),
        },
      ],
    });
    TestBed.inject(I18n).use('en');
  });
  afterEach(() => {
    vi.useRealTimers();
    // Kept in this browser: later files must find it as new.
    localStorage.clear();
  });

  const wait = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    TestBed.tick();
    await vi.advanceTimersByTimeAsync(0);
    TestBed.tick();
  };
  const open = async (environment = REF) => {
    fixture = TestBed.createComponent(EnvironmentResources);
    fixture.componentRef.setInput('environment', environment);
    await wait();
  };
  const root = () => fixture.nativeElement as HTMLElement;
  const text = () => root().textContent.replace(/\s+/g, ' ');
  const press = async (label: string) => {
    const button = [...root().querySelectorAll('button')].find(
      (one) => one.textContent.trim() === label,
    );
    if (!button) throw new Error(`no button ${label}`);
    button.click();
    await wait();
  };
  const card = (name: string) =>
    [...root().querySelectorAll('sk-service-card')].find((one) =>
      one.textContent.includes(name),
    ) as HTMLElement;

  it('opens on the map, and shows the same services in the three views', async () => {
    await open();
    expect(root().querySelector('sk-map-canvas')).not.toBeNull();
    expect(text()).toContain('7 services online, 1 operation under way');
    const names = ['admin', 'api', 'search', 'web', 'worker', 'cache', 'catalog', 'orders'];
    for (const [view, tag] of [
      ['Cards', 'sk-service-cards'],
      ['List', 'sk-service-list'],
      ['Map', 'sk-map-canvas'],
    ]) {
      await press(view);
      const shown = root().querySelector(tag)?.textContent ?? '';
      for (const name of names) expect(shown).toContain(name);
    }
    // One reading served them all.
    expect(api.map).toHaveBeenCalledTimes(1);
  });

  it('comes back to the view that was chosen last', async () => {
    await open();
    await press('List');
    fixture.destroy();
    await open(OTHER);
    expect(root().querySelector('sk-service-list')).not.toBeNull();
  });

  it('says that nothing runs, without a map nor a question about servers', async () => {
    api.map.mockResolvedValue(EMPTY);
    await open();
    expect(text()).toContain('Nothing runs here yet.');
    expect(root().querySelector('button')).toBeNull();
  });

  it('says when there is more than what it shows', async () => {
    api.map.mockResolvedValue({ ...shop(), truncated: true });
    await open();
    expect(text()).toContain('This environment holds more than a map shows');
  });

  it('never shows an environment under another, whichever answer comes first (#257)', async () => {
    let late: (map: EnvironmentMap) => void = () => undefined;
    api.map.mockImplementation((ref) =>
      ref === REF
        ? new Promise((resolve) => {
            late = resolve;
          })
        : Promise.resolve({ ...EMPTY, applications: [mapApplication('blog')], servers: [FSN] }),
    );
    await open();
    fixture.componentRef.setInput('environment', OTHER);
    await wait();
    late(shop());
    await wait();
    expect(text()).toContain('blog');
    expect(text()).not.toContain('worker');
    // And nothing of the one before stays while the next one loads.
    fixture.componentRef.setInput('environment', REF);
    await wait();
    expect(text()).not.toContain('blog');
    expect(text()).toContain('Loading…');
  });

  it('reads again soon while something is under way, and less often after', async () => {
    await open();
    await wait(4_000);
    expect(api.map).toHaveBeenCalledTimes(2);
    api.map.mockResolvedValue(settled());
    await wait(4_000);
    expect(api.map).toHaveBeenCalledTimes(3);
    await wait(29_000);
    expect(api.map).toHaveBeenCalledTimes(3);
    await wait(1_000);
    expect(api.map).toHaveBeenCalledTimes(4);
  });

  it('keeps what it shows when a reading fails, and tries again', async () => {
    await open();
    api.map.mockRejectedValue(new IdentityRequestError(503));
    await wait(4_000);
    expect(text()).toContain('worker');
    expect(root().querySelector('[role="alert"]')).toBeNull();
    await wait(4_000);
    expect(api.map).toHaveBeenCalledTimes(3);
  });

  it('says why when the first reading fails, and recovers by itself', async () => {
    api.map.mockRejectedValueOnce(new Error('offline'));
    await open();
    expect(root().querySelector('[role="alert"]')?.textContent).toContain(
      'This list could not be loaded.',
    );
    await wait(30_000);
    expect(root().querySelector('[role="alert"]')).toBeNull();
    expect(text()).toContain('worker');
  });

  it('reads once for changes that come together', async () => {
    api.map.mockResolvedValue(settled());
    await open();
    hint();
    await wait(100);
    hint();
    hint();
    await wait(299);
    expect(api.map).toHaveBeenCalledTimes(1);
    await wait(1);
    expect(api.map).toHaveBeenCalledTimes(2);
  });

  it('shows each answer when changes never stop, and reads one at a time', async () => {
    const answers: ((map: EnvironmentMap) => void)[] = [];
    api.map.mockImplementation(
      () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
    );
    await open();
    // Further apart than what is waited for, and closer than an answer takes.
    for (let change = 0; change < 3; change++) {
      hint();
      await wait(400);
    }
    expect(api.map).toHaveBeenCalledTimes(1);
    answers[0](settled());
    await wait();
    expect(text()).toContain('worker');
    // What changed meanwhile is read once more, and no more than that.
    expect(api.map).toHaveBeenCalledTimes(2);
    answers[1](settled());
    await wait(1_000);
    expect(api.map).toHaveBeenCalledTimes(2);
  });

  it('asks nothing while nobody looks, and reads when someone comes back', async () => {
    api.map.mockResolvedValue(settled());
    await open();
    const document = TestBed.inject(DOCUMENT);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await wait(45_000);
    // A change says nothing to someone who is not there either.
    hint();
    await wait(300);
    expect(api.map).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await wait(300);
    expect(api.map).toHaveBeenCalledTimes(2);
    hidden.mockRestore();
  });

  it('shows no figure of what no longer runs', async () => {
    await open();
    expect(followed).toHaveLength(1);
    measured('a-api', measure);
    await wait();
    expect(card('api').textContent).toContain('256 MiB');
    expect(text()).toContain('12 req/s');
    const map = shop();
    api.map.mockResolvedValue({
      ...map,
      applications: map.applications.map((one) =>
        one.name === 'api' ? { ...one, state: 'down' } : one,
      ),
    });
    await wait(4_000);
    expect(card('api').textContent).toContain('None of its replicas runs.');
    expect(card('api').textContent).not.toContain('MiB');
    expect(text()).not.toContain('req/s');
    expect(followed.at(-1)).not.toContain('a-api');
  });

  describe('without one of its servers', () => {
    const ask = 'What if a server fails?';

    it('starts with the one that holds the most, and stops nothing', async () => {
      await open();
      measured('a-api', measure);
      measured('a-web', measure);
      await press(ask);
      expect(api.without).toHaveBeenCalledExactlyOnceWith(REF, FSN.id);
      // What would be offline would use nothing, and what would still answer does.
      expect(card('api').textContent).not.toContain('MiB');
      expect(card('web').textContent).toContain('256 MiB');
      expect(text()).toContain('Simulation: nothing is stopped');
      expect(text()).toContain('1 address out of 3 no longer answers');
      expect(root().querySelector('sk-server-loss-panel')).not.toBeNull();
      await press('Leave the simulation');
      expect(root().querySelector('sk-server-loss-panel')).toBeNull();
      expect(text()).toContain('7 services online');
    });

    it('starts with one that still answers', async () => {
      api.map.mockResolvedValue({ ...shop(), servers: [{ ...FSN, status: 'down' }, PAR] });
      await open();
      await press(ask);
      expect(api.without).toHaveBeenCalledExactlyOnceWith(REF, PAR.id);
    });

    it('shows the answer about the server that is chosen, whichever comes last', async () => {
      let late: (loss: ServerLoss) => void = () => undefined;
      api.without.mockImplementation((_, id) =>
        id === FSN.id
          ? new Promise((resolve) => {
              late = resolve;
            })
          : Promise.resolve({ ...withoutFsn(), server: PAR, applications: [], databases: [] }),
      );
      await open();
      await press(ask);
      expect(text()).toContain('Working it out…');
      await press(PAR.name);
      expect(text()).toContain('every address still answers');
      late(withoutFsn());
      await wait();
      expect(text()).toContain('every address still answers');
    });

    it('says who can ask, when the control plane refuses', async () => {
      api.without.mockRejectedValue(new IdentityRequestError(404));
      await open();
      await press(ask);
      expect(text()).toContain('Only those who can deploy here can simulate it.');
      expect(root().querySelector('sk-server-loss-panel')).toBeNull();
    });

    it('ends with the server it is about', async () => {
      await open();
      await press(ask);
      api.map.mockResolvedValue({ ...settled(), servers: [PAR] });
      await wait(4_000);
      expect(text()).not.toContain('Simulation');
    });

    it('ends with the environment it is about', async () => {
      await open();
      await press(ask);
      fixture.componentRef.setInput('environment', OTHER);
      await wait();
      expect(text()).not.toContain('Simulation');
    });
  });
});
