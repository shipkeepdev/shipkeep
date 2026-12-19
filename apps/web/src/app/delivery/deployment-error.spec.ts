import { FR } from '../ui/fr';

import { deploymentError } from './deployment-error';

describe('why a deployment failed, in both languages', () => {
  it('has a French copy for each way volumes decide the server (ADR 0038)', () => {
    const pinned =
      'The volumes of this application are on edge-1, so it runs only there, and that server cannot take it now: ';
    for (const lack of [
      'it is not ready.',
      'not enough free CPU.',
      'not enough free memory.',
      'not enough free disk space.',
      'scale.placement.nodes does not name it.',
    ]) {
      const { t, values } = deploymentError(`${pinned}${lack}`);
      expect(values).toEqual({ server: 'edge-1' });
      expect(FR[t], lack).toContain('{server}');
      expect(t.replace('{server}', 'edge-1')).toBe(`${pinned}${lack}`);
    }
    for (const fixed of [
      'The data of this application is on a server that was removed. It was not started on another one, where it would start without that data. To start it empty, give its volumes other names in the configuration.',
      'The volumes of this application are on different servers, so no server can run it with all its data. Remove one of them from the configuration, or give it another name to start with it empty.',
    ])
      expect(FR[deploymentError(fixed).t], fixed).toBeTruthy();
  });

  it('leaves any other message as it is', () => {
    expect(deploymentError('Too slow.')).toEqual({ t: 'Too slow.' });
  });
});
