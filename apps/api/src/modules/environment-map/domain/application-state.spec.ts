import { applicationState, type MapReplica, runs } from './application-state';

const replica = (
  state: MapReplica['state'],
  server: MapReplica['server'] = 'ready',
): MapReplica => ({ state, server });
const live = { stop: false, maintenance: null };

describe('what an application does now', () => {
  it('has nothing to show before its first success', () => {
    expect(applicationState(null, 1, [])).toBe('not_deployed');
    // The replicas of a first deployment under way serve nobody yet.
    expect(applicationState(null, 1, [replica('running')])).toBe('not_deployed');
  });

  it('is stopped or in maintenance because someone asked for it', () => {
    expect(applicationState({ stop: true, maintenance: null }, 2, [])).toBe('stopped');
    const entered = { stop: false, maintenance: 'enter' } as const;
    expect(applicationState(entered, 1, [replica('running')])).toBe('maintenance');
    const left = { stop: false, maintenance: 'leave' } as const;
    expect(applicationState(left, 1, [replica('running')])).toBe('running');
  });

  it.each([
    [['running', 'running'], 2, 'running'],
    [['running', 'exited'], 2, 'degraded'],
    [['running'], 2, 'degraded'],
    [['exited', 'missing'], 2, 'down'],
    [['restarting'], 1, 'down'],
    [[], 1, 'down'],
  ] as const)('with %j of %i asked for, is %s', (states, asked, state) => {
    expect(
      applicationState(
        live,
        asked,
        states.map((one) => replica(one)),
      ),
    ).toBe(state);
  });

  it('does not call down what no server has looked at yet', () => {
    expect(applicationState(live, 1, [replica(null)])).toBe('unknown');
    expect(applicationState(live, 2, [replica(null), replica('exited')])).toBe('unknown');
    expect(applicationState(live, 2, [replica(null), replica('running')])).toBe('running');
    expect(applicationState(live, 3, [replica(null), replica('running')])).toBe('degraded');
  });

  it('counts nothing on a server that does not answer, whatever it last said', () => {
    expect(runs(replica('running', 'suspect'))).toBe(true);
    expect(runs(replica('running', 'draining'))).toBe(true);
    expect(runs(replica('running', 'down'))).toBe(false);
    expect(runs(replica('running', 'removed'))).toBe(false);
    expect(applicationState(live, 1, [replica('running', 'down')])).toBe('down');
    expect(applicationState(live, 1, [replica(null, 'down')])).toBe('down');
  });
});
