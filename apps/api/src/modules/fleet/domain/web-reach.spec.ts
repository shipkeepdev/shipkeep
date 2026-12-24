import { type AddressReach, answersOn, closedWebPorts, serverReach } from './web-reach';

const reach = (http: AddressReach['http'], https: AddressReach['https']): AddressReach => ({
  address: '8.8.8.8',
  http,
  https,
});

describe('serverReach', () => {
  it('is reached when the machine answers, even if nothing listens on it yet', () => {
    expect(serverReach([reach('open', 'open')])).toBe('reached');
    expect(serverReach([reach('refused', 'refused')])).toBe('reached');
  });

  it('is closed as soon as one port of one address stays silent', () => {
    expect(serverReach([reach('silent', 'silent')])).toBe('closed');
    expect(serverReach([reach('open', 'silent')])).toBe('closed');
    expect(serverReach([reach('open', 'open'), reach('silent', 'open')])).toBe('closed');
  });

  it('says nothing of an address the control plane cannot ask', () => {
    expect(serverReach([reach('unknown', 'unknown')])).toBe('unknown');
    expect(serverReach([])).toBe('unknown');
    // An IPv6 address, from a control plane that has none, does not hide what IPv4 says.
    expect(serverReach([reach('unknown', 'unknown'), reach('open', 'open')])).toBe('reached');
  });
});

describe('what the address of a running application needs', () => {
  it('counts a refused port as closed: its server listens once an application runs', () => {
    expect(closedWebPorts([reach('refused', 'silent')], [80, 443])).toEqual([80, 443]);
    expect(closedWebPorts([reach('open', 'open')], [80, 443])).toEqual([]);
    expect(closedWebPorts([reach('unknown', 'unknown')], [80, 443])).toEqual([]);
  });

  it('leaves out the port of HTTPS for a test address, served in plain HTTP', () => {
    expect(closedWebPorts([reach('open', 'silent')], [80])).toEqual([]);
    expect(answersOn([reach('unknown', 'open')], [80])).toBe(false);
    expect(answersOn([reach('open', 'silent')], [80])).toBe(true);
  });
});
