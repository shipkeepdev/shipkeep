import {
  create,
  fromBinary,
  type MessageInitShape,
  toBinary,
  toJsonString,
} from '@bufbuild/protobuf';
import { ActionRequestSchema } from '@shipkeep/proto-ts';

import { holdsSecrets, withoutSecrets } from './action-secrets';

const SECRET = 'fake-secret-value-0123456789';
const bytes = new TextEncoder().encode(SECRET);
type Action = NonNullable<MessageInitShape<typeof ActionRequestSchema>['action']>;

/** One action of each kind that carries a secret, with one in each of its secret fields. */
const CARRYING: Action[] = [
  {
    case: 'createContainer',
    value: {
      spec: {
        name: 'sk-api-1',
        env: [{ name: 'PORT', value: '3000' }],
        secrets: [
          { name: 'API_KEY', version: 2, value: bytes },
          { name: 'DATABASE_URL', version: 1, value: bytes },
        ],
      },
    },
  },
  {
    case: 'runReleaseTask',
    value: { spec: { name: 'sk-api-task', secrets: [{ name: 'API_KEY', value: bytes }] } },
  },
  {
    case: 'pullImage',
    value: {
      imageRef: 'ghcr.io/acme/api',
      registryCredentials: { server: 'ghcr.io', username: 'acme', password: SECRET },
    },
  },
  {
    case: 'removeContainer',
    value: { containerId: 'sk-api-1', removeVolumes: true, confirmationToken: SECRET },
  },
  { case: 'removeVolume', value: { name: 'sk-vol', confirmationToken: SECRET } },
  {
    case: 'configureDatabase',
    value: {
      containerId: 'sk-db',
      logins: [{ name: 'app', password: SECRET }],
      administratorPassword: SECRET,
    },
  },
  {
    case: 'dumpDatabase',
    value: {
      containerId: 'sk-db',
      administratorPassword: SECRET,
      s3Target: { objectKey: 'a/b', firstLine: SECRET },
    },
  },
  {
    case: 'restoreVolume',
    value: { volume: 'sk-vol', s3Target: { objectKey: 'a/b', identity: SECRET } },
  },
];
const request = (action: Action) => create(ActionRequestSchema, { action });
const text = (payload: Uint8Array) =>
  toJsonString(ActionRequestSchema, fromBinary(ActionRequestSchema, payload));

describe('the secrets of an action that has ended', () => {
  it.each(CARRYING.map((action) => [action.case, action] as const))(
    'leave a %s, and only them',
    (_kind, action) => {
      const whole = request(action);
      expect(holdsSecrets(whole)).toBe(true);
      const { payload, held } = withoutSecrets(toBinary(ActionRequestSchema, whole), {
        gitToken: 'keep',
      });
      expect(held).toBe(false);
      expect(Buffer.from(payload).includes(SECRET)).toBe(false);
      expect(holdsSecrets(fromBinary(ActionRequestSchema, payload))).toBe(false);
      expect(fromBinary(ActionRequestSchema, payload).action.case).toBe(action.case);
    },
  );

  it('leave the names and versions of the variables, and the plain ones', () => {
    const container = CARRYING.at(0);
    if (!container) throw new Error('no action');
    const { payload } = withoutSecrets(toBinary(ActionRequestSchema, request(container)), {
      gitToken: 'keep',
    });
    for (const kept of ['"API_KEY"', '"version":2', '"DATABASE_URL"', '"PORT","value":"3000"'])
      expect(text(payload)).toContain(kept);
  });

  it('leave a build, but for its Git token until the deployment has revoked it', () => {
    const build = toBinary(
      ActionRequestSchema,
      request({
        case: 'buildImage',
        value: {
          repoUrl: 'https://github.com/acme/api',
          gitToken: 'ghs_fake',
          pushCredentials: { server: 'registry.example.com', username: 'sk', password: SECRET },
        },
      }),
    );
    const kept = withoutSecrets(build, { gitToken: 'keep' });
    expect(kept.held).toBe(true);
    expect(text(kept.payload)).toContain('ghs_fake');
    expect(text(kept.payload)).not.toContain(SECRET);
    const forgotten = withoutSecrets(kept.payload, { gitToken: 'forget' });
    expect(forgotten.held).toBe(false);
    expect(text(forgotten.payload)).not.toContain('ghs_fake');
  });

  it('are none in an action that only names things, whose payload stays as it was', () => {
    for (const action of [
      { case: 'startContainer', value: { containerId: 'sk-api-1' } },
      { case: 'pullImage', value: { imageRef: 'nginx' } },
      {
        case: 'createContainer',
        value: { spec: { name: 'sk-api-1', env: [{ name: 'PORT', value: '3000' }] } },
      },
    ] satisfies Action[]) {
      const whole = request(action);
      expect(holdsSecrets(whole)).toBe(false);
      const payload = toBinary(ActionRequestSchema, whole);
      expect(withoutSecrets(payload, { gitToken: 'keep' })).toEqual({ payload, held: false });
    }
  });

  it('take with them what this release cannot read', () => {
    const payload = toBinary(
      ActionRequestSchema,
      request({ case: 'startContainer', value: { containerId: 'sk-api-1' } }),
    );
    // Field 999 of the request, which no release has defined: wire type 2, then its length.
    const later = Buffer.concat([payload, Buffer.from([0xba, 0x3e, bytes.length]), bytes]);
    expect(Buffer.from(later).includes(SECRET)).toBe(true);
    const { payload: kept } = withoutSecrets(later, { gitToken: 'keep' });
    expect(Buffer.from(kept).includes(SECRET)).toBe(false);
  });
});
