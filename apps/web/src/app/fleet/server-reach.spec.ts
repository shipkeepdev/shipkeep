import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { FR } from '../ui/fr';

import { FleetApi, type FleetNode, type NodeReachability } from './fleet-api';
import { closedTitle, ServerReach, silentPorts } from './server-reach';

type State = NodeReachability['addresses'][number]['http'];
const answer = (
  state: NodeReachability['state'],
  http: State = 'open',
  https: State = 'open',
): NodeReachability => ({
  state,
  reason: null,
  addresses: [{ address: '203.0.113.4', http, https }],
});
const server = (publicAddresses: string[]) =>
  ({ id: 'n-1', name: 'web-1', publicAddresses }) as unknown as FleetNode;

describe('whether a server answers from the internet (#973)', () => {
  let page: ComponentFixture<ServerReach>;
  let answers: (NodeReachability | Error)[];
  let asked: number;
  const element = () => page.nativeElement as HTMLElement;
  const text = () => element().textContent.replace(/\s+/g, ' ').trim();
  const show = async (node: FleetNode, ...next: (NodeReachability | Error)[]) => {
    answers = next;
    page.componentRef.setInput('node', node);
    await settle();
  };
  const settle = async () => {
    page.detectChanges();
    // The answer comes back through a few promises: a turn of the loop lets them all settle.
    await new Promise((done) => setTimeout(done));
    page.detectChanges();
  };

  beforeEach(() => {
    asked = 0;
    const api: Pick<FleetApi, 'checkReachability'> = {
      checkReachability: () => {
        asked += 1;
        const next = answers.shift() ?? answer('unknown', 'unknown', 'unknown');
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      },
    };
    TestBed.configureTestingModule({ providers: [{ provide: FleetApi, useValue: api }] });
    page = TestBed.createComponent(ServerReach);
    page.componentRef.setInput('organizationId', 'o');
  });

  it('says what to open when a firewall drops visitors, and asks again on request', async () => {
    await show(
      server(['203.0.113.4']),
      answer('closed', 'silent', 'silent'),
      answer('reached', 'refused', 'refused'),
    );
    expect(text()).toContain('Nothing answers from the internet on ports 80 and 443');
    expect(text()).toContain('Open TCP ports 80 and 443 there');
    element().querySelector('button')?.click();
    await settle();
    expect(text()).toContain('nothing listens on ports 80 and 443 yet');
    expect(text()).not.toContain('firewall');
    expect(asked).toBe(2);
  });

  it('asks again when its addresses change, not each time the page reads the server', async () => {
    await show(server(['203.0.113.4']), answer('reached'));
    expect(text()).toContain('It answers on ports 80 and 443');
    await show(server(['203.0.113.4']));
    expect(asked).toBe(1);
    await show(server(['203.0.113.5']), answer('closed', 'open', 'silent'));
    expect(asked).toBe(2);
    expect(text()).toContain('Nothing answers from the internet on port 443');
  });

  it('says why it did not ask, or that it does not know', async () => {
    const not = (reason: NodeReachability['reason']): NodeReachability => ({
      state: 'not_asked',
      reason,
      addresses: [],
    });
    await show(server([]), not('no_address'));
    expect(text()).toContain('Set its public address first');
    expect(element().querySelector('button')).toBeNull();
    await show(server(['203.0.113.6']), not('control_plane'));
    expect(text()).toContain('the control plane runs on this server');
    expect(element().querySelector('button')).toBeNull();
    await show(server(['2001:db8::1']), answer('unknown', 'unknown', 'unknown'));
    expect(text()).toContain('Cannot tell');
    await show(server(['203.0.113.7']), new Error('429'));
    expect(text()).toContain('The check did not finish');
    expect(element().querySelector('button')).not.toBeNull();
  });

  it('names each port that stayed silent, in both languages', () => {
    expect(silentPorts(answer('closed', 'silent', 'open'))).toEqual([80]);
    expect(silentPorts(answer('closed', 'refused', 'silent'))).toEqual([443]);
    for (const ports of [[80, 443], [80], [443]]) expect(FR[closedTitle(ports)]).toBeTruthy();
  });
});
