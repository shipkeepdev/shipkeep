import { actorName, tokenLabel } from './actor';

const i18n = { t: (key: string) => `[${key}]` };
const names = new Map([['account-1', 'Ada']]);

describe('who acted', () => {
  it.each([
    [{ actorKind: 'user', actorId: 'account-1', through: null }, 'Ada'],
    [{ actorKind: 'user', actorId: 'account-2', through: null }, '[user]'],
    [{ actorKind: 'node', actorId: 'node-1', through: null }, '[agent]'],
    [{ actorKind: 'system', actorId: null, through: null }, '[system]'],
    [{ actorKind: 'operator', actorId: null, through: null }, '[operator]'],
    [{ actorKind: 'api_token', actorId: 'token-1', through: null }, '[API token]'],
    [{ actorKind: 'api_token', actorId: 'token-1', through: 'cli' }, '[command line]'],
    [{ actorKind: 'api_token', actorId: 'token-1', through: 'mcp' }, '[assistant (MCP)]'],
  ] as const)('names %o', (event, name) => {
    expect(actorName(event, names, i18n)).toBe(name);
  });

  // A control plane of an earlier release does not say what used a token.
  it('says only that it was a token when nothing more is known', () => {
    const event = { actorKind: 'api_token', actorId: 'token-1' } as Parameters<typeof actorName>[0];
    expect(actorName(event, names, i18n)).toBe('[API token]');
  });

  it('names a token with its maker, when they are still a member', () => {
    expect(tokenLabel({ token: { name: 'Release job', userId: 'account-1' } }, names)).toBe(
      'Release job · Ada',
    );
    expect(tokenLabel({ token: { name: 'Release job', userId: 'account-2' } }, names)).toBe(
      'Release job',
    );
    expect(tokenLabel({ token: null }, names)).toBeNull();
    expect(tokenLabel({} as Parameters<typeof tokenLabel>[0], names)).toBeNull();
  });
});
