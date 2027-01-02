import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { IdentityRequestError } from '../identity/identity-api';
import { MapApi } from '../map/map-api';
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

/** An environment that holds nothing yet: what it holds is tested with the map. */
const NOTHING = {
  provide: MapApi,
  useValue: {
    map: () =>
      Promise.resolve({
        applications: [],
        databases: [],
        servers: [],
        links: [],
        truncated: false,
      }),
  },
};

describe('applications panel', () => {
  it('creates from the file alone when the New resource page opens it, deploys at once and opens the application', async () => {
    const staging = env('01900000-0000-7000-8000-00000000000b');
    const api = {
      createApplication: vi.fn(() => Promise.resolve(app('b1', 'shop'))),
      deploy: vi.fn(() => Promise.resolve({ release: {}, deployment: { id: 'd1' } })),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }, NOTHING],
    });
    TestBed.inject(I18n).use('en');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(ApplicationsPanel);
    fixture.componentRef.setInput('environment', staging);
    await fixture.whenStable();
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    // What it holds alone, without a creation form...
    expect(root.textContent).toContain('Nothing runs here yet.');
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
      createApplication: vi.fn(() => Promise.resolve(app('b1', 'shop'))),
      deploy: vi.fn(() => Promise.reject(new IdentityRequestError(409))),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }, NOTHING],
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
      createApplication: vi.fn(() => Promise.resolve(app('b1', 'shop'))),
      deploy: vi.fn(() => Promise.reject(refusal)),
    };
    TestBed.configureTestingModule({
      imports: [ApplicationsPanel],
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }, NOTHING],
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
      providers: [provideRouter([]), { provide: DeliveryApi, useValue: api }, NOTHING],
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
});
