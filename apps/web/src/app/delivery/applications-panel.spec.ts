import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { IdentityRequestError } from '../identity/identity-api';
import { I18n } from '../ui/i18n';
import { Notice } from '../ui/notice';

import { ApplicationsPanel } from './applications-panel';
import { type Application, DeliveryApi, type EnvironmentRef } from './delivery-api';

const env = (environmentId: string): EnvironmentRef => ({
  organizationId: '01900000-0000-7000-8000-000000000001',
  projectId: '01900000-0000-7000-8000-000000000002',
  environmentId,
});
const app = (id: string, name: string) =>
  ({
    id,
    name,
    source: 'image',
    config: { build: { type: 'image', image: 'nginx:1.27' } },
  }) as unknown as Application;

describe('applications panel', () => {
  it("never asks about one environment's applications under another (#257)", async () => {
    const production = env('01900000-0000-7000-8000-00000000000a');
    const staging = env('01900000-0000-7000-8000-00000000000b');
    let release: (items: Application[]) => void = () => undefined;
    const api = {
      applications: vi.fn((ref: EnvironmentRef) =>
        ref === production
          ? Promise.resolve([app('a1', 'shop')])
          : new Promise<Application[]>((resolve) => {
              release = resolve;
            }),
      ),
      deployments: vi.fn(() => Promise.resolve([])),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
    });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(ApplicationsPanel);
    fixture.componentRef.setInput('environment', production);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.deployments).toHaveBeenCalledWith(production, 'a1');

    fixture.componentRef.setInput('environment', staging);
    fixture.detectChanges();
    await Promise.resolve();
    fixture.detectChanges();
    // The staging list has not arrived: nothing is asked about production's shop under staging.
    expect(api.deployments).not.toHaveBeenCalledWith(staging, 'a1');

    release([app('b1', 'shop')]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.deployments).toHaveBeenCalledWith(staging, 'b1');
    expect(api.deployments).not.toHaveBeenCalledWith(staging, 'a1');
  });

  it("asks nothing when the new environment's list fails to load", async () => {
    const production = env('01900000-0000-7000-8000-00000000000a');
    const staging = env('01900000-0000-7000-8000-00000000000b');
    const api = {
      applications: vi.fn((ref: EnvironmentRef) =>
        ref === production
          ? Promise.resolve([app('a1', 'shop')])
          : Promise.reject(new Error('down')),
      ),
      deployments: vi.fn(() => Promise.resolve([])),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
    });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(ApplicationsPanel);
    fixture.componentRef.setInput('environment', production);
    await fixture.whenStable();
    fixture.detectChanges();
    fixture.componentRef.setInput('environment', staging);
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.deployments).not.toHaveBeenCalledWith(staging, 'a1');
  });

  it('creates from the file alone when the New resource page opens it, deploys at once and opens the application', async () => {
    const staging = env('01900000-0000-7000-8000-00000000000b');
    const api = {
      applications: vi.fn(() => Promise.resolve([])),
      deployments: vi.fn(() => Promise.resolve([])),
      createApplication: vi.fn(() => Promise.resolve(app('b1', 'shop'))),
      deploy: vi.fn(() => Promise.resolve({ release: {}, deployment: { id: 'd1' } })),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
    });
    TestBed.inject(I18n).use('en');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(ApplicationsPanel);
    fixture.componentRef.setInput('environment', staging);
    await fixture.whenStable();
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    // The list alone, without a creation form...
    expect(root.querySelector('#application-config')).toBeNull();
    // ...and the file's form alone when it is opened.
    fixture.componentRef.setInput('opened', 'file');
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector('#application-config')).not.toBeNull();
    expect(root.querySelector('sk-github-application-form')).toBeNull();
    expect(root.textContent).toContain('Create and deploy');
    root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => {
      expect(navigate).toHaveBeenCalledWith([
        '/orgs',
        staging.organizationId,
        'projects',
        staging.projectId,
        'environments',
        staging.environmentId,
        'applications',
        'b1',
        'deployments',
        'd1',
      ]);
    });
    expect(api.createApplication).toHaveBeenCalled();
    expect(api.deploy).toHaveBeenCalledWith(staging, 'b1');
  });

  it('still opens a new application whose first deployment cannot start, and says why', async () => {
    const staging = env('01900000-0000-7000-8000-00000000000b');
    const api = {
      applications: vi.fn(() => Promise.resolve([])),
      deployments: vi.fn(() => Promise.resolve([])),
      createApplication: vi.fn(() => Promise.resolve(app('b1', 'shop'))),
      deploy: vi.fn(() => Promise.reject(new IdentityRequestError(409))),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
    });
    TestBed.inject(I18n).use('en');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const show = vi.spyOn(TestBed.inject(Notice), 'show');
    const fixture = TestBed.createComponent(ApplicationsPanel);
    fixture.componentRef.setInput('environment', staging);
    fixture.componentRef.setInput('opened', 'file');
    await fixture.whenStable();
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement)
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => {
      expect(navigate).toHaveBeenCalled();
    });
    expect(show).toHaveBeenCalledWith(
      '{name} is created, but its first deployment could not start: {reason}',
      '',
      expect.objectContaining({ name: 'shop' }),
    );
  });

  it('gives the reason in the language of the interface', async () => {
    const staging = env('01900000-0000-7000-8000-00000000000b');
    const refusal = new IdentityRequestError(409);
    const api = {
      applications: vi.fn(() => Promise.resolve([])),
      deployments: vi.fn(() => Promise.resolve([])),
      createApplication: vi.fn(() => Promise.resolve(app('b1', 'shop'))),
      deploy: vi.fn(() => Promise.reject(refusal)),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
    });
    const i18n = TestBed.inject(I18n);
    i18n.use('fr');
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const show = vi.spyOn(TestBed.inject(Notice), 'show');
    const fixture = TestBed.createComponent(ApplicationsPanel);
    fixture.componentRef.setInput('environment', staging);
    fixture.componentRef.setInput('opened', 'file');
    await fixture.whenStable();
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement)
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => {
      expect(show).toHaveBeenCalled();
    });
    const reason = i18n.t(refusal.message);
    expect(reason).not.toBe(refusal.message);
    expect(show).toHaveBeenCalledWith(
      '{name} is created, but its first deployment could not start: {reason}',
      '',
      { name: 'shop', reason },
    );
  });

  it('stays on the list when the user went back to it before the first deployment answered', async () => {
    const staging = env('01900000-0000-7000-8000-00000000000b');
    let answer: (value: unknown) => void = () => undefined;
    const api = {
      applications: vi.fn(() => Promise.resolve([])),
      deployments: vi.fn(() => Promise.resolve([])),
      createApplication: vi.fn(() => Promise.resolve(app('b1', 'shop'))),
      deploy: vi.fn(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      ),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
    });
    TestBed.inject(I18n).use('en');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(ApplicationsPanel);
    fixture.componentRef.setInput('environment', staging);
    fixture.componentRef.setInput('opened', 'file');
    await fixture.whenStable();
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement)
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => {
      expect(api.deploy).toHaveBeenCalled();
    });
    // Back to the resources while the deployment is being asked for.
    fixture.componentRef.setInput('opened', undefined);
    fixture.detectChanges();
    await fixture.whenStable();
    answer({ release: {}, deployment: { id: 'd1' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await fixture.whenStable();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('follows a running deployment until it ends', async () => {
    vi.useFakeTimers();
    try {
      const staging = env('01900000-0000-7000-8000-00000000000b');
      let state = 'starting';
      const api = {
        applications: vi.fn(() => Promise.resolve([app('b1', 'shop')])),
        deployments: vi.fn(() =>
          Promise.resolve([
            {
              id: 'd1',
              state,
              stop: false,
              maintenance: null,
              startedAt: '2026-12-21T15:00:00Z',
              finishedAt: null,
            },
          ]),
        ),
      };
      TestBed.configureTestingModule({
        imports: [ApplicationsPanel],
        providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
      });
      TestBed.inject(I18n).use('en');
      const fixture = TestBed.createComponent(ApplicationsPanel);
      fixture.componentRef.setInput('environment', staging);
      await vi.advanceTimersByTimeAsync(0);
      TestBed.tick();
      await vi.advanceTimersByTimeAsync(0);
      TestBed.tick();
      const before = api.applications.mock.calls.length;
      state = 'succeeded';
      await vi.advanceTimersByTimeAsync(4000);
      TestBed.tick();
      await vi.advanceTimersByTimeAsync(0);
      TestBed.tick();
      expect(api.applications.mock.calls.length).toBe(before + 1);
      // Finished: nothing more is asked.
      await vi.advanceTimersByTimeAsync(12000);
      TestBed.tick();
      expect(api.applications.mock.calls.length).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps following when a refresh fails, and keeps the deployment it knows when its read fails', async () => {
    vi.useFakeTimers();
    try {
      const staging = env('01900000-0000-7000-8000-00000000000b');
      const running = {
        id: 'd1',
        state: 'starting',
        stop: false,
        maintenance: null,
        startedAt: '2026-12-21T15:00:00Z',
        finishedAt: null,
      };
      let listDown = false;
      let deploymentsDown = false;
      const api = {
        applications: vi.fn(() =>
          listDown ? Promise.reject(new Error('down')) : Promise.resolve([app('b1', 'shop')]),
        ),
        deployments: vi.fn(() =>
          deploymentsDown ? Promise.reject(new Error('down')) : Promise.resolve([running]),
        ),
      };
      TestBed.configureTestingModule({
        imports: [ApplicationsPanel],
        providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
      });
      TestBed.inject(I18n).use('en');
      const fixture = TestBed.createComponent(ApplicationsPanel);
      const latest = (
        fixture.componentInstance as unknown as { latest: () => ReadonlyMap<string, unknown> }
      ).latest;
      const step = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms);
        TestBed.tick();
        await vi.advanceTimersByTimeAsync(0);
        TestBed.tick();
      };
      fixture.componentRef.setInput('environment', staging);
      await step(0);
      expect(latest().get('b1')).toEqual(running);
      // The list cannot be read once: the next attempt comes all the same.
      listDown = true;
      const before = api.applications.mock.calls.length;
      await step(4000);
      expect(api.applications.mock.calls.length).toBe(before + 1);
      listDown = false;
      await step(4000);
      expect(api.applications.mock.calls.length).toBe(before + 2);
      // Its deployment cannot be read: the row keeps it, and the list keeps following.
      deploymentsDown = true;
      await step(4000);
      expect(latest().get('b1')).toEqual(running);
      await step(4000);
      expect(api.applications.mock.calls.length).toBe(before + 4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a deployment answer that arrives after the environment changed', async () => {
    const production = env('01900000-0000-7000-8000-00000000000a');
    const staging = env('01900000-0000-7000-8000-00000000000b');
    let answer: ((value: unknown[]) => void) | undefined;
    const api = {
      applications: vi.fn((ref: EnvironmentRef) =>
        ref === production
          ? Promise.resolve([app('a1', 'shop')])
          : new Promise<Application[]>(() => undefined),
      ),
      deployments: vi.fn(
        () =>
          new Promise<unknown[]>((resolve) => {
            answer = resolve;
          }),
      ),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }],
    });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(ApplicationsPanel);
    fixture.componentRef.setInput('environment', production);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.deployments).toHaveBeenCalledWith(production, 'a1');
    fixture.componentRef.setInput('environment', staging);
    fixture.detectChanges();
    answer?.([{ id: 'd1', state: 'succeeded', startedAt: '2026-11-21T10:00:00Z' }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    // Rows are hidden while the list loads, so read the state the rows would show.
    const latest = (
      fixture.componentInstance as unknown as { latest: () => ReadonlyMap<string, unknown> }
    ).latest;
    expect(latest().size).toBe(0);
  });
});
