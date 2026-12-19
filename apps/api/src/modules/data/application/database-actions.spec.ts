import { create, toBinary, toJsonString } from '@bufbuild/protobuf';
import { Secret } from '@shipkeep/domain';
import { type ActionRequest, ActionRequestSchema, RestartPolicy_Mode } from '@shipkeep/proto-ts';

import type { DatabaseStep } from '../domain/database-plan';

import {
  databaseAction,
  eraseScratchAction,
  type PlacedDatabase,
  restoreAction,
} from './database-actions';

const ID = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
const PASSWORD = 'fakePasswordOfLettersAndDigits0123456789abc';
const STEPS: readonly Exclude<DatabaseStep, 'restore'>[] = [
  'network',
  'pull',
  'volume',
  'stop',
  'remove',
  'create',
  'start',
  'configure',
];
const placed: PlacedDatabase = {
  database: {
    id: ID,
    environmentId: ID,
    name: 'billing-db',
    major: '18',
    image: `postgres:18.7-trixie@sha256:${'c'.repeat(64)}`,
    cpuMillis: 1000,
    memoryBytes: 2 ** 30,
  },
  place: {
    container: 'sk-billing-db-0123456789ab-db',
    volume: 'sk-vol-0123456789ab-data',
    volumeMade: false,
  },
  zone: 'production.shop.internal',
};
const routed = { subnet: '10.216.8.0/27', address: '10.216.8.2', named: true };
const logins = [{ name: 'app', password: new Secret(PASSWORD) }];
const all = (database: PlacedDatabase) =>
  STEPS.map((step) => databaseAction(step, database, logins));
const spec = (action: ActionRequest['action']) =>
  action.case === 'createContainer' ? action.value.spec : undefined;

describe('the agent actions of a database (ADR 0038)', () => {
  it('makes its volume once: later, one that is gone is never replaced by an empty one', () => {
    const volume = (volumeMade: boolean) =>
      databaseAction('volume', { ...placed, place: { ...placed.place, volumeMade } });
    expect(volume(false)).toMatchObject({ case: 'ensureVolume', value: { mustExist: false } });
    expect(volume(true)).toMatchObject({ case: 'ensureVolume', value: { mustExist: true } });
  });

  it('runs one container on its volume, named on the ordinary network', () => {
    const container = spec(databaseAction('create', placed));
    expect(container).toMatchObject({
      name: 'sk-billing-db-0123456789ab-db',
      imageRef: `postgres@sha256:${'c'.repeat(64)}`,
      networkAliases: ['billing-db.production.shop.internal', 'billing-db'],
      ipv4Address: '',
      shmBytes: 2n ** 28n,
      // Never on the host: the contract cannot publish a port, and none is asked.
      ports: [{ containerPort: 5432, hostPort: 0 }],
      mounts: [
        {
          containerPath: '/var/lib/postgresql',
          source: { case: 'volumeName', value: 'sk-vol-0123456789ab-data' },
        },
      ],
      stopTimeout: { seconds: 120n },
    });
    const older = { ...placed, database: { ...placed.database, major: '17' } };
    expect(spec(databaseAction('create', older))?.mounts[0]?.containerPath).toBe(
      '/var/lib/postgresql/data',
    );
  });

  it('fills a database with what the archive must be, and never as its administrator', () => {
    const s3Target = {
      endpointHost: 's3.example.com',
      objectKey: 'shipkeep/archive.dump.age',
      identity: 'AGE-SECRET-KEY-PQ-1FAKE',
      firstLine: 'shipkeep-backup 1',
      partSizeBytes: 2n ** 24n,
    };
    const expected = { expectedSizeBytes: 5n, expectedSha256: 'b'.repeat(64) };
    expect(restoreAction(placed.place, { s3Target, ...expected })).toMatchObject({
      case: 'restoreDatabase',
      value: {
        containerId: 'sk-billing-db-0123456789ab-db',
        database: 'app',
        ...expected,
        s3Target: { ...s3Target, recipient: '', presignedUrl: '' },
        // Nothing that would let the agent overwrite: it never does.
        confirmationToken: '',
      },
    });
  });

  it('leaves its names to the private network set on a routed network', () => {
    const on = { ...placed, routed };
    expect(databaseAction('network', on).value).toMatchObject({ subnet: routed.subnet });
    const container = spec(databaseAction('create', on));
    expect(container).toMatchObject({
      ipv4Address: routed.address,
      dnsSearch: placed.zone,
      networkAliases: [],
    });
    expect(container?.network).not.toBe(spec(databaseAction('create', placed))?.network);
  });

  it('gives a restore test a container that nothing reaches, on a volume to throw away', () => {
    const scratch = { ...placed, scratch: true, zone: '' };
    expect(databaseAction('volume', scratch)).toMatchObject({
      value: { scratch: true, mustExist: false, labels: {} },
    });
    expect(databaseAction('volume', placed)).toMatchObject({ value: { scratch: false } });
    const container = spec(databaseAction('create', scratch));
    expect(container).toMatchObject({
      scratch: true,
      network: '',
      networkAliases: [],
      ipv4Address: '',
      dnsSearch: '',
      ports: [],
      labels: {},
      restartPolicy: { mode: RestartPolicy_Mode.NEVER },
    });
    expect(spec(databaseAction('create', placed))).toMatchObject({
      scratch: false,
      restartPolicy: { mode: RestartPolicy_Mode.ALWAYS },
    });
    expect(eraseScratchAction(placed.place)).toMatchObject({
      case: 'removeVolume',
      value: { name: placed.place.volume, confirmationToken: '' },
    });
  });

  it('carries the password in ConfigureDatabase alone', () => {
    for (const action of all(placed)) {
      const text = toJsonString(ActionRequestSchema, create(ActionRequestSchema, { action }));
      expect(text.includes(PASSWORD), action.case).toBe(action.case === 'configureDatabase');
    }
  });

  it('is what the agent accepts: the vectors its Go tests plan', async () => {
    const scratch = { ...placed, zone: '', scratch: true };
    const test = (['volume', 'create'] as const).map((step) => databaseAction(step, scratch));
    const lines = [placed, { ...placed, routed }]
      .flatMap(all)
      .concat(eraseScratchAction(placed.place), test)
      .map((action) => {
        const bytes = toBinary(ActionRequestSchema, create(ActionRequestSchema, { action }));
        return `${String(action.case)} ${Buffer.from(bytes).toString('base64')}\n`;
      })
      .join('');
    await expect(lines).toMatchFileSnapshot(
      '../../../../../../agent/internal/actions/testdata/database-actions.txt',
    );
  });
});
