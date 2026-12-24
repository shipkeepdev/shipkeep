import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { GithubApi, type RepositoryConnection } from './github-api';
import { GithubConnections } from './github-connections';

type Read = { items: readonly RepositoryConnection[]; truncated: boolean };

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const row = (name: string, connected: boolean): RepositoryConnection => ({
  id: `0190f5a8-7b1c-7e2d-8f3a-0000000000${name === 'billing' ? 'b1' : 'b2'}`,
  name,
  projectId: '0190f5a8-7b1c-7e2d-8f3a-0000000000c1',
  projectName: 'Shop',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000d1',
  environmentName: 'production',
  repository: `acme-corp/${name}`,
  branch: 'main',
  connected,
  installationId: 7,
});

describe('the applications to connect again', () => {
  it('tells the page around of the newest read, even when an older one answers after it', async () => {
    const answers: ((read: Read) => void)[] = [];
    TestBed.configureTestingModule({
      imports: [GithubConnections],
      providers: [
        provideRouter([]),
        {
          provide: GithubApi,
          useValue: {
            connections: () => new Promise<Read>((answer) => answers.push(answer)),
            connectApplication: () => Promise.resolve({}),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(GithubConnections);
    const told: number[] = [];
    fixture.componentInstance.listed.subscribe(({ items }) =>
      told.push(items.filter(({ connected }) => connected).length),
    );
    fixture.componentRef.setInput('organizationId', ORG);
    const settle = async (index: number, billing: boolean, blog: boolean) => {
      answers[index]?.({ items: [row('billing', billing), row('blog', blog)], truncated: false });
      await fixture.whenStable();
    };
    const connect = async (name: string) => {
      const reads = answers.length;
      const button = () =>
        (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
          `button[aria-label="Connect ${name} again"]`,
        );
      // One at a time: the button waits for the connection before it.
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(button()?.disabled).toBe(false);
      });
      button()?.click();
      await vi.waitFor(() => {
        expect(answers).toHaveLength(reads + 1);
      });
    };
    await fixture.whenStable();
    await settle(0, false, false);
    await connect('billing');
    await connect('blog');

    await settle(2, true, true);
    await settle(1, true, false);

    expect(told).toEqual([0, 2]);
  });
});
