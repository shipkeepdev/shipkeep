import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';
import { WorkspaceApi } from '../workspace/workspace-api';

import { ApplicationPage } from './application-page';
import { type Application, DeliveryApi, type Release } from './delivery-api';
import { LiveEvents } from './live-events';

const ORG = '01900000-0000-7000-8000-000000000001';
const PROJECT = '01900000-0000-7000-8000-000000000002';
const ENV_A = '01900000-0000-7000-8000-00000000000a';
const ENV_B = '01900000-0000-7000-8000-00000000000b';
const APP_A = '01900000-0000-7000-8000-0000000000a1';
const APP_B = '01900000-0000-7000-8000-0000000000b1';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const application = (id: string, name: string) =>
  ({
    id,
    name,
    source: 'image',
    config: {
      version: 1,
      name,
      build: { type: 'image', image: 'example.com/app:1' },
      run: { port: 80 },
    },
    configSha: 'sha',
    createdBy: null,
    createdAt: '2026-11-26T00:00:00.000Z',
  }) as unknown as Application;
const release = (id: string) => ({ id, number: 1 }) as unknown as Release;

/** A deployment on its way. */
const RUNNING = {
  id: '01900000-0000-7000-8000-0000000000d1',
  releaseId: '01900000-0000-7000-8000-0000000000e1',
  state: 'starting',
  trigger: 'manual',
  actorId: null,
  startedAt: '2026-11-26T00:00:00.000Z',
  finishedAt: null,
  error: null,
};

/** What the page reads, held until the test answers each request. */
interface Pending {
  releases: Deferred<readonly Release[]>;
  environment: Deferred<unknown>;
}

/** The state the page holds, read the way its template reads it. */
interface Held {
  releases(): readonly Release[];
  environmentInfo(): { name: string } | null;
  application(): Application | null;
  deployedAt(): string | null;
  deployingAt(): string | null;
}

interface MountOptions {
  /** What the deployments list answers; empty by default. */
  deployments?: () => Promise<readonly unknown[]>;
}

function mount(options: MountOptions = {}) {
  let deploymentCalls = 0;
  const opened: (() => void)[] = [];
  const pending = new Map<string, Pending>();
  const pendingFor = (environmentId: string, applicationId: string) => {
    const key = `${environmentId}/${applicationId}`;
    let entry = pending.get(key);
    if (!entry) {
      entry = { releases: deferred(), environment: deferred() };
      pending.set(key, entry);
    }
    return entry;
  };
  // The environment's requests are keyed by the application loaded with it.
  let currentApp = APP_A;
  /** Any other call answers an empty list, as an idle API would. */
  const orEmpty = (methods: Record<string, unknown>) =>
    new Proxy(methods, {
      get: (target, name: string): unknown => target[name] ?? (() => Promise.resolve([])),
    });
  const api = orEmpty({
    application: (_environment: unknown, id: string) => {
      currentApp = id;
      return Promise.resolve(application(id, id === APP_A ? 'alpha' : 'bravo'));
    },
    releases: (environment: { environmentId: string }, id: string) =>
      pendingFor(environment.environmentId, id).releases.promise,
    deployments: () => {
      deploymentCalls++;
      return options.deployments?.() ?? Promise.resolve([]);
    },
  });
  const workspace = orEmpty({
    environment: (_organization: string, _project: string, environmentId: string) =>
      pendingFor(environmentId, currentApp).environment.promise,
  });
  TestBed.configureTestingModule({
    imports: [ApplicationPage],
    providers: [
      provideRouter([]),
      { provide: DeliveryApi, useValue: api },
      { provide: WorkspaceApi, useValue: workspace },
      {
        provide: LiveEvents,
        useValue: {
          connected: signal(false),
          connect: (_environment: unknown, _changed: unknown, open?: () => void) => {
            if (open) opened.push(open);
            return { close: () => undefined };
          },
        },
      },
      {
        provide: ShellContext,
        useValue: new Proxy<Record<string, unknown>>(
          { names: signal(new Map()), projects: signal([]) },
          { get: (target, name: string): unknown => target[name] ?? signal(null) },
        ),
      },
    ],
  });
  TestBed.inject(I18n).use('en');
  const fixture = TestBed.createComponent(ApplicationPage);
  const show = (environmentId: string, applicationId: string) => {
    fixture.componentRef.setInput('organizationId', ORG);
    fixture.componentRef.setInput('projectId', PROJECT);
    fixture.componentRef.setInput('environmentId', environmentId);
    fixture.componentRef.setInput('applicationId', applicationId);
    fixture.detectChanges();
  };
  const page = fixture.componentInstance as unknown as Held;
  return {
    show,
    page,
    pendingFor,
    fixture,
    deploymentCalls: () => deploymentCalls,
    /** The event stream opens again, as after a network loss. */
    reconnect: () => opened.at(-1)?.(),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// Issue #491: a late answer for the application left never shows under the one opened next.
describe('the application page across navigation', () => {
  it('keeps B’s data when A’s answers arrive last, successes and failures alike', async () => {
    const { show, page, pendingFor } = mount();
    show(ENV_A, APP_A);
    await settle();
    const a = pendingFor(ENV_A, APP_A);
    show(ENV_B, APP_B);
    await settle();
    // A’s data went at once: nothing of A is shown while B loads.
    expect(page.environmentInfo()).toBeNull();
    const b = pendingFor(ENV_B, APP_B);
    b.releases.resolve([release('release-b')]);
    b.environment.resolve({ name: 'env-b' });
    await settle();
    a.releases.reject(new Error('late failure'));
    a.environment.resolve({ name: 'env-a' });
    await settle();
    expect(page.application()?.id).toBe(APP_B);
    expect(page.releases().map((r) => r.id)).toEqual(['release-b']);
    expect(page.environmentInfo()?.name).toBe('env-b');
  });

  it('drops a late failure of A instead of clearing B', async () => {
    const { show, page, pendingFor } = mount();
    show(ENV_A, APP_A);
    await settle();
    const a = pendingFor(ENV_A, APP_A);
    show(ENV_B, APP_B);
    await settle();
    const b = pendingFor(ENV_B, APP_B);
    b.releases.resolve([release('release-b')]);
    b.environment.resolve({ name: 'env-b' });
    await settle();
    a.releases.reject(new Error('late failure'));
    a.environment.reject(new Error('late failure'));
    await settle();
    expect(page.releases().map((r) => r.id)).toEqual(['release-b']);
    expect(page.environmentInfo()?.name).toBe('env-b');
  });

  it('ignores every answer once the page is gone', async () => {
    const { show, page, pendingFor, fixture } = mount();
    show(ENV_A, APP_A);
    await settle();
    const a = pendingFor(ENV_A, APP_A);
    fixture.destroy();
    a.releases.resolve([release('release-a')]);
    a.environment.resolve({ name: 'env-a' });
    await settle();
    expect(page.releases()).toEqual([]);
    expect(page.environmentInfo()).toBeNull();
  });

  it('keeps the latest release list when an older refresh answers last', async () => {
    const { show, page } = mount();
    const first = deferred<readonly Release[]>();
    const second = deferred<readonly Release[]>();
    const api = TestBed.inject(DeliveryApi) as unknown as Record<string, unknown>;
    show(ENV_A, APP_A);
    await settle();
    const refreshes = [first, second];
    api['releases'] = () => refreshes.shift()?.promise ?? Promise.resolve([]);
    const reload = page as unknown as { loadReleases(environment: unknown, id: string): void };
    const environment = { organizationId: ORG, projectId: PROJECT, environmentId: ENV_A };
    reload.loadReleases(environment, APP_A);
    reload.loadReleases(environment, APP_A);
    second.resolve([release('newer')]);
    await settle();
    first.resolve([release('older')]);
    await settle();
    expect(page.releases().map((r) => r.id)).toEqual(['newer']);
  });
});

// Issue #492: an idle page keeps looking, slowly, and reloads when its event stream opens again.
describe('the application page refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('looks again every minute while nothing runs', async () => {
    const { show, deploymentCalls } = mount();
    show(ENV_A, APP_A);
    await vi.advanceTimersByTimeAsync(0);
    expect(deploymentCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(deploymentCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(deploymentCalls()).toBe(2);
  });

  it('reloads when its event stream opens again, without waiting for a change event', async () => {
    const { show, deploymentCalls, reconnect } = mount();
    show(ENV_A, APP_A);
    await vi.advanceTimersByTimeAsync(0);
    reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(deploymentCalls()).toBe(2);
  });

  it('keeps following a running deployment every 3 seconds without live events', async () => {
    const { show, deploymentCalls } = mount({ deployments: () => Promise.resolve([RUNNING]) });
    show(ENV_A, APP_A);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(deploymentCalls()).toBe(2);
  });

  it('keeps the label of its button legible while a deployment runs', async () => {
    const { show, fixture } = mount({ deployments: () => Promise.resolve([RUNNING]) });
    show(ENV_A, APP_A);
    await vi.advanceTimersByTimeAsync(0);
    fixture.detectChanges();
    const button = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('.btn-primary'),
    ].find((candidate) => candidate.textContent.includes('Deploying…'));
    expect(button?.disabled).toBe(true);
    // The grey text of a disabled button would disappear on this lighter ground.
    expect(button?.style.background).toBe('rgb(139, 139, 147)');
    expect(button?.style.color).toBe('rgb(0, 0, 0)');
  });

  it('counts no maintenance and no stop as the start of containers with the new secrets', async () => {
    const ended = (day: string, maintenance: string | null = null, stop = false) => ({
      ...RUNNING,
      id: `01900000-0000-7000-8000-0000000000${day}`,
      state: 'succeeded',
      startedAt: `2026-11-${day}T00:00:00.000Z`,
      stop,
      maintenance,
    });
    let items: readonly unknown[] = [];
    const { show, page, reconnect } = mount({ deployments: () => Promise.resolve(items) });
    show(ENV_A, APP_A);
    const read = async (...deployments: readonly unknown[]) => {
      items = deployments;
      reconnect();
      await vi.advanceTimersByTimeAsync(0);
      return [page.deployedAt(), page.deployingAt()];
    };
    await vi.advanceTimersByTimeAsync(0);
    const [deployed, entered, left] = [ended('10'), ended('11', 'enter'), ended('12', 'leave')];
    expect(await read(left, entered, deployed)).toEqual([deployed.startedAt, null]);
    expect(await read(RUNNING, deployed)).toEqual([deployed.startedAt, RUNNING.startedAt]);
    for (const other of [{ stop: true }, { maintenance: 'enter' }, { maintenance: 'leave' }])
      expect(await read({ ...RUNNING, ...other }, deployed)).toEqual([deployed.startedAt, null]);
    expect(await read(ended('13', null, true), deployed)).toEqual([null, null]);
  });

  it('runs one refresh at a time, and one more for the calls made meanwhile', async () => {
    let hold: Deferred<readonly unknown[]> | undefined;
    const { show, deploymentCalls, reconnect } = mount({
      deployments: () => hold?.promise ?? Promise.resolve([]),
    });
    show(ENV_A, APP_A);
    await vi.advanceTimersByTimeAsync(0);
    hold = deferred();
    reconnect();
    reconnect();
    reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(deploymentCalls()).toBe(2);
    const answered = hold;
    hold = undefined;
    answered.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deploymentCalls()).toBe(3);
  });

  it('stops looking once the page is gone', async () => {
    const { show, deploymentCalls, fixture } = mount();
    show(ENV_A, APP_A);
    await vi.advanceTimersByTimeAsync(0);
    fixture.destroy();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(deploymentCalls()).toBe(1);
  });
});
