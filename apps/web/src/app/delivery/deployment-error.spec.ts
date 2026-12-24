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

  it('says in French how much the only server lacks', () => {
    for (const [what, field, reserved, left, share] of [
      ['CPU', 'cpu', '0.25 CPU', '0.05 CPU', ', a quarter of its limit,'],
      ['memory', 'memory', '512 MiB', '188 MiB', ''],
    ]) {
      const { t, values } = deploymentError(
        `No node can run replica 2 of 3 (edge-1: not enough free ${what}: a replica reserves ${reserved}${share} and ${left} is left; lower resources.${field} or place the application on another server).`,
      );
      expect(values).toEqual({ replica: '2', replicas: '3', server: 'edge-1', reserved, left });
      expect(FR[t]).toContain(`resources.${field}`);
      for (const name of Object.keys(values ?? {})) expect(FR[t]).toContain(`{${name}}`);
    }
  });

  it('says in French that the agent of the server is too old for a stage of a Dockerfile', () => {
    const message =
      "The agent of edge-1 is too old for build.target: it would build the Dockerfile's last stage. Upgrade it under Servers, then deploy again.";
    const { t, values } = deploymentError(message);
    expect(values).toEqual({ server: 'edge-1' });
    expect(t.replace('{server}', 'edge-1')).toBe(message);
    expect(FR[t]).toContain('{server}');
    expect(FR[t]).toContain('build.target');
  });

  it('leaves a message of before ADR 0041 as it was written: its replica reserved a whole CPU', () => {
    const before =
      'No node can run replica 1 of 1 (edge-1: not enough free CPU: a replica reserves 1 CPU and 0.05 CPU is left; lower resources.cpu or place the application on another server).';
    expect(deploymentError(before)).toEqual({ t: before });
  });

  it('says in French that a limit is above what the only server has', () => {
    const { t, values } = deploymentError(
      "No node can run replica 1 of 1 (edge-1: a replica's limit of 1.5 CPU is above the 1 CPU it has for applications; lower resources.cpu or place the application on another server).",
    );
    expect(values).toEqual({
      replica: '1',
      replicas: '1',
      server: 'edge-1',
      reserved: '1.5 CPU',
      left: '1 CPU',
    });
    for (const name of Object.keys(values ?? {})) expect(FR[t]).toContain(`{${name}}`);
  });

  it('says in French that the only server has nothing for applications', () => {
    for (const what of ['CPU', 'memory']) {
      const { t, values } = deploymentError(
        `No node can run replica 1 of 1 (edge-1: it has no ${what} for applications: its agent reported none, or the control plane keeps all of it).`,
      );
      expect(values).toEqual({ replica: '1', replicas: '1', server: 'edge-1' });
      expect(t).toContain(what);
      for (const name of Object.keys(values ?? {})) expect(FR[t]).toContain(`{${name}}`);
    }
  });

  it('leaves the reasons of several servers as they are', () => {
    const message =
      'No node can run replica 1 of 1 (edge-1: not enough free CPU: a replica reserves 0.25 CPU, a quarter of its limit, and 0 CPU is left; lower resources.cpu or place the application on another server, edge-2: not_ready).';
    expect(deploymentError(message)).toEqual({ t: message });
  });

  it('leaves any other message as it is', () => {
    expect(deploymentError('Too slow.')).toEqual({ t: 'Too slow.' });
  });
});
