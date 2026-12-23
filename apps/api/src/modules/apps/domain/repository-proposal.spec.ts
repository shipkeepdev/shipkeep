import { parseShipkeepConfig, validateShipkeepConfig } from '@shipkeep/config-schema';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';

import { applicationName, configOf, filesToRead, proposalFor } from './repository-proposal';
import { type Candidate, surveyRepository } from './repository-survey';

function candidateOf(...files: string[]): Candidate {
  const candidate = surveyRepository(files).candidates.at(0);
  if (!candidate) throw new Error('no candidate');
  return candidate;
}

function propose(files: Record<string, string>, repository = 'Shop') {
  return proposalFor(
    candidateOf(...Object.keys(files)),
    repository,
    new Map(Object.entries(files)),
  );
}

describe('proposalFor', () => {
  it('proposes a Dockerfile with its port, its volumes and the names of its variables', () => {
    const proposal = propose({
      'api/Dockerfile': 'FROM scratch\nEXPOSE 3000\nVOLUME /data /etc/app /var/data',
      'api/.env.example': 'DATABASE_URL=postgres://user:hunter2@db/app\n# OLD=1\nexport API_KEY=\n',
    });
    expect(proposal).toEqual({
      name: 'api',
      configPath: 'api/shipkeep.yml',
      build: { type: 'dockerfile', context: 'api', dockerfile: 'Dockerfile' },
      dockerfiles: [],
      language: null,
      ports: [3000],
      portVariable: false,
      commandUnknown: false,
      variables: ['DATABASE_URL', 'API_KEY'],
      // The schema refuses a volume under /etc.
      volumes: ['/data', '/var/data'],
      leftOut: 1,
    });
    const config = configOf(proposal);
    expect(config).toEqual({
      version: 1,
      name: 'api',
      build: { type: 'dockerfile', context: 'api', dockerfile: 'Dockerfile' },
      run: { port: 3000 },
      secrets: ['DATABASE_URL', 'API_KEY'],
      volumes: [
        { name: 'data', path: '/data' },
        { name: 'data-2', path: '/var/data' },
      ],
      auto_domain: true,
    });
    expect(parseShipkeepConfig(stringify(config)).ok).toBe(true);
  });

  it('proposes Railpack for a language it builds, and writes PORT beside the port', () => {
    const proposal = propose({
      'package.json': '{"scripts":{"start":"node index.js"}}',
      '.env.example': 'PORT=3000\nTOKEN=x',
    });
    expect(proposal).toMatchObject({
      name: 'shop',
      configPath: 'shipkeep.yml',
      build: { type: 'railpack' },
      ports: [3000],
      commandUnknown: false,
      variables: ['TOKEN'],
    });
    expect(configOf(proposal, 4000)).toMatchObject({ run: { port: 4000 }, env: { PORT: '4000' } });
    // Nothing says which of several ports is the right one, so none is written.
    expect(configOf({ ...proposal, ports: [80, 443] })).not.toHaveProperty('run');
    expect(configOf({ ...proposal, ports: [] })).not.toHaveProperty('env.PORT');
  });

  it('asks how it starts only when Railpack would not know', () => {
    for (const [files, unknown] of [
      [{ 'package.json': '{}' }, true],
      [{ 'package.json': '{"scripts":{"start":" "}}' }, true],
      [{ 'package.json': '{"main":"server.js"}' }, false],
      [{ 'package.json': '{}', 'index.ts': '' }, false],
      [{ 'package.json': '{"devDependencies":{"vite":"7"}}' }, false],
      [{ 'requirements.txt': '' }, true],
      [{ 'requirements.txt': '', 'manage.py': '' }, false],
      [{ 'go.mod': '' }, false],
    ] as const)
      expect(propose(files).commandUnknown).toBe(unknown);
    // A package.json that could not be read, too large for example, is not said to lack anything.
    expect(proposalFor(candidateOf('package.json'), 'shop', new Map()).commandUnknown).toBe(false);
  });

  it('asks what it does not know: several ports, several Dockerfiles, a language not built yet', () => {
    expect(propose({ Dockerfile: 'FROM scratch\nEXPOSE 80 443' }).ports).toEqual([80, 443]);
    expect(propose({ Dockerfile: 'FROM scratch\nEXPOSE 80 $PORT' }).ports).toEqual([]);
    const two = propose({ 'api.Dockerfile': 'FROM nginx', 'web.Dockerfile': 'FROM nginx' });
    expect(two).toMatchObject({ dockerfiles: ['api.Dockerfile', 'web.Dockerfile'], ports: [] });
    expect(two.build).toEqual({ type: 'dockerfile' });
    expect(propose({ 'pom.xml': '' })).toMatchObject({ build: null, language: 'java', ports: [] });
  });

  it('reads only the files it needs', () => {
    const files = ['web/package.json', 'web/index.js', 'web/.env.example'];
    expect(filesToRead(candidateOf(...files))).toEqual(['web/package.json', 'web/.env.example']);
    expect(filesToRead(candidateOf(...files, 'web/Dockerfile'))).toEqual([
      'web/Dockerfile',
      'web/.env.example',
    ]);
    expect(filesToRead(candidateOf('a.Dockerfile', 'b.Dockerfile'), 'b.Dockerfile')).toEqual([
      'b.Dockerfile',
    ]);
  });

  it('never takes a part of a value for a name', () => {
    const { variables, leftOut } = propose({
      'package.json': '{}',
      '.env.example': [
        'KEY="-----BEGIN CERTIFICATE-----',
        'QUJDREVG=',
        'SECRETPART=abc',
        '-----END CERTIFICATE-----"',
        "NOTE='one line'",
        'lower=1',
        'WITH SPACE=1',
        '=nothing',
        'LAST=1',
      ].join('\r\n'),
    });
    expect(variables).toEqual(['KEY', 'NOTE', 'LAST']);
    expect(leftOut).toBe(2);
  });

  it('stays bounded and valid whatever the files hold', () => {
    for (const manifest of [
      '',
      '[]',
      'null',
      '{"scripts":[]}',
      '['.repeat(60_000),
      '{"__proto__":{"main":"x"}}',
    ])
      expect(propose({ 'package.json': manifest }).commandUnknown).toBe(true);
    const proposal = propose({
      Dockerfile: `FROM scratch\nVOLUME ${Array.from({ length: 50 }, (_, i) => `/v${String(i)}`).join(' ')}`,
      '.env.example': Array.from({ length: 5000 }, (_, i) => `NAME_${String(i)}=1`).join('\n'),
    });
    expect([proposal.variables.length, proposal.volumes.length]).toEqual([100, 15]);
    expect(proposal.leftOut).toBe(4900 + 35);
    expect(validateShipkeepConfig(configOf(proposal, 80)).ok).toBe(true);
  });
});

describe('applicationName', () => {
  it('makes a name the schema takes', () => {
    for (const [from, name] of [
      ['Billing_API.v2', 'billing-api-v2'],
      ['api', 'api'],
      ['ui', 'ui-app'],
      ['2048', 'app-2048'],
      ['日本', 'app'],
      ['x: {a: 1}\n#', 'x-a-1'],
      ['a'.repeat(39) + '-b', 'a'.repeat(39)],
    ] as const) {
      expect(applicationName(from)).toBe(name);
      expect(name).toMatch(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/);
    }
  });
});
