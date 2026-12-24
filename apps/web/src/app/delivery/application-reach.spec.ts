import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { FR } from '../ui/fr';

import { ApplicationReach } from './application-reach';
import { DeliveryApi, type DomainReach } from './delivery-api';

const reach = (state: DomainReach['state'], closedPorts: (80 | 443)[] = []): DomainReach => ({
  hostname: 'web.example.com',
  state,
  closedPorts,
});

describe('an application that nobody reaches (#973)', () => {
  let page: ComponentFixture<ApplicationReach>;
  let answers: (DomainReach[] | Error)[];
  let asked: number;
  let told: (readonly DomainReach[])[];
  const text = () => (page.nativeElement as HTMLElement).textContent.replace(/\s+/g, ' ').trim();
  const button = () => (page.nativeElement as HTMLElement).querySelector('button');
  const settle = async () => {
    page.detectChanges();
    // The answer comes back through a few promises: a turn of the loop lets them all settle.
    await new Promise((done) => setTimeout(done));
    page.detectChanges();
  };
  const ask = async (question: string | null) => {
    page.componentRef.setInput('question', question);
    await settle();
  };

  beforeEach(async () => {
    asked = 0;
    answers = [];
    told = [];
    const api: Pick<DeliveryApi, 'checkReachability'> = {
      checkReachability: () => {
        asked += 1;
        const answer = answers.shift() ?? [];
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
    };
    TestBed.configureTestingModule({ providers: [{ provide: DeliveryApi, useValue: api }] });
    page = TestBed.createComponent(ApplicationReach);
    page.componentRef.setInput('environment', {
      organizationId: 'o',
      projectId: 'p',
      environmentId: 'e',
    });
    page.componentRef.setInput('applicationId', 'a');
    page.componentInstance.answered.subscribe((value) => told.push(value));
    await ask(null);
  });

  it('asks nothing before an address leads to a replica that runs', async () => {
    expect(asked).toBe(0);
    await ask(null);
    expect(asked).toBe(0);
    expect(text()).toBe('');
  });

  it('asks once for a deployment, and says nothing when visitors get through', async () => {
    answers = [[reach('answers')]];
    await ask('d-1 web.example.com');
    await ask('d-1 web.example.com');
    expect(asked).toBe(1);
    expect(text()).toBe('');
    expect(told.at(-1)).toEqual([reach('answers')]);
  });

  it('names the ports and the firewall to look at, then says when it opens', async () => {
    answers = [[reach('closed', [80, 443])], [reach('closed', [443])], [reach('answers')]];
    await ask('d-1');
    expect(text()).toContain('Nothing answers from the internet on ports 80 and 443');
    expect(text()).toContain('Open TCP ports 80 and 443 there');
    button()?.click();
    await settle();
    expect(text()).toContain('Nothing answers from the internet on port 443');
    button()?.click();
    await settle();
    expect(text()).toBe('It answers from the internet now: visitors reach the application.');
    expect(asked).toBe(3);
  });

  it('keeps what it saw when a check fails, and forgets it with the next deployment', async () => {
    answers = [[reach('closed', [80, 443])], new Error('429'), [reach('unknown')]];
    await ask('d-1');
    button()?.click();
    await settle();
    expect(text()).toContain('Nothing answers from the internet');
    // A deployment under way: what served before it is no longer the question.
    await ask(null);
    expect(text()).toBe('');
    expect(told.at(-1)).toEqual([]);
    await ask('d-2');
    expect(asked).toBe(3);
    expect(text()).toBe('');
  });

  it('is told in French', () => {
    for (const port of ['ports 80 and 443', 'port 80', 'port 443'])
      expect(FR[`Nothing answers from the internet on ${port}`]).toContain('Rien ne répond');
  });
});
