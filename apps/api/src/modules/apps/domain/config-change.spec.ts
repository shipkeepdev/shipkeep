import { MAX_CONFIG_BYTES } from '@shipkeep/config-schema';
import { describe, expect, it } from 'vitest';

import {
  configChangeIntent,
  type ConfigChangeIntent,
  configChangeResult,
  configCreationIntent,
} from './config-change';

const ID = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const intent: ConfigChangeIntent = {
  applicationId: ID,
  projectId: '0190f5a8-7b1c-7e2d-8f3a-0000000000bb',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000cc',
  name: 'web',
  actor: { userId: '0190f5a8-7b1c-7e2d-8f3a-0000000000dd', securityVersion: 3, ip: '203.0.113.7' },
  location: { installationId: 7, repositoryId: 70, branch: 'main', configPath: 'shipkeep.yml' },
  fullName: 'acme-corp/web',
  base: 'a'.repeat(40),
  changeId: 'ab'.repeat(32),
  blobSha: 'b'.repeat(40),
  text: 'version: 1\nname: web\n',
  mode: 'pull_request',
};

describe('the intent of a repository configuration change (#600)', () => {
  it('names the file it replaces, and the one of a creation names none (ADR 0039)', () => {
    const creation = { ...intent, blobSha: null };
    expect(configCreationIntent(creation)).toEqual(creation);
    expect(configChangeIntent(creation)).toBeUndefined();
    expect(configCreationIntent(intent)).toBeUndefined();
    expect(configCreationIntent({ ...creation, blobSha: undefined })).toBeUndefined();
    expect(configCreationIntent({ ...creation, name: 'Web' })).toBeUndefined();
  });

  it('keeps what the change needs, and drops anything else, a credential included', () => {
    expect(configChangeIntent(intent)).toEqual(intent);
    expect(
      configChangeIntent({
        ...intent,
        token: 'ghs_fake_token_never_kept',
        actor: { ...intent.actor, session: 'sk_test_fake_session' },
        location: { ...intent.location, token: 'x' },
      }),
    ).toEqual(intent);
    expect(
      configChangeIntent({ ...intent, mode: 'commit', actor: { ...intent.actor, ip: '::1' } }),
    ).toBeDefined();
  });

  it('refuses an intent it did not write: a path trick, a ref trick, a bad digest or an oversized file', () => {
    const bad: unknown[] = [
      null,
      'intent',
      [],
      { ...intent, applicationId: 'not-an-id' },
      { ...intent, projectId: undefined },
      { ...intent, name: 'Web' },
      { ...intent, name: 'a'.repeat(41) },
      { ...intent, actor: { ...intent.actor, userId: '1' } },
      { ...intent, actor: { ...intent.actor, securityVersion: -1 } },
      { ...intent, actor: { ...intent.actor, securityVersion: 1.5 } },
      { ...intent, actor: { ...intent.actor, ip: '1.2.3.4\nX-Injected: 1' } },
      { ...intent, actor: { ...intent.actor, ip: 'x'.repeat(65) } },
      { ...intent, actor: undefined },
      { ...intent, location: { ...intent.location, installationId: 0 } },
      { ...intent, location: { ...intent.location, repositoryId: '70' } },
      { ...intent, location: { ...intent.location, branch: 'a..b' } },
      { ...intent, location: { ...intent.location, branch: 'main\u0000' } },
      { ...intent, location: { ...intent.location, configPath: '../shipkeep.yml' } },
      { ...intent, location: { ...intent.location, configPath: '/etc/shipkeep.yml' } },
      { ...intent, location: { ...intent.location, configPath: 'shipkeep.json' } },
      { ...intent, fullName: '../etc' },
      { ...intent, base: 'HEAD' },
      { ...intent, changeId: 'AB'.repeat(32) },
      { ...intent, changeId: 'ab'.repeat(31) },
      { ...intent, blobSha: `${'b'.repeat(39)};` },
      { ...intent, text: 'x'.repeat(MAX_CONFIG_BYTES + 1) },
      { ...intent, text: 7 },
      { ...intent, mode: 'force_push' },
    ];
    for (const value of bad)
      expect(configChangeIntent(value), JSON.stringify(value)).toBeUndefined();
    // At its largest, the file is still one.
    expect(configChangeIntent({ ...intent, text: 'x'.repeat(MAX_CONFIG_BYTES) })).toBeDefined();
  });
});

describe('what a repository configuration change wrote (#600)', () => {
  const commit = {
    via: 'commit' as const,
    commitSha: 'c'.repeat(40),
    url: `https://github.com/acme-corp/web/commit/${'c'.repeat(40)}`,
  };
  const pull = {
    via: 'pull_request' as const,
    commitSha: 'c'.repeat(40),
    url: 'https://github.com/acme-corp/web/pull/7',
    number: 7,
    branch: 'shipkeep/config-0123456789abcdef',
  };

  it('reads a commit or a pull request, and nothing else of them', () => {
    expect(configChangeResult(commit)).toEqual(commit);
    expect(configChangeResult({ ...commit, number: 3, extra: 'x' })).toEqual(commit);
    expect(configChangeResult(pull)).toEqual(pull);
  });

  it('refuses one it did not write', () => {
    for (const value of [
      undefined,
      { ...commit, via: 'push' },
      { ...commit, commitSha: 'HEAD' },
      { ...commit, url: 'https://evil.example.com/acme-corp/web' },
      { ...commit, url: 'javascript:alert(1)' },
      { ...commit, url: 'https://github.com/acme corp' },
      { ...pull, number: 0 },
      { ...pull, number: '7' },
      { ...pull, branch: 'main' },
      { ...pull, branch: undefined },
    ])
      expect(configChangeResult(value), JSON.stringify(value)).toBeUndefined();
  });
});
