import { buildsStages } from './build-stage';

describe('a stage of a Dockerfile, by the version of the agent (ADR 0030)', () => {
  it.each(['0.1.0-alpha.7', '0.1.0-beta.9', '0.1.0-beta.10'])(
    'is not asked of %s, whose agent would build the last stage instead',
    (version) => {
      expect(buildsStages(version)).toBe(false);
    },
  );

  it.each(['0.1.0-beta.11', '0.1.0-rc.1', '0.1.0', '1.0.0'])('is built by %s', (version) => {
    expect(buildsStages(version)).toBe(true);
  });

  // deploy/build-installer.sh stamps `git describe --tags --always --dirty`.
  it.each([
    ['v0.1.0-beta.10', false],
    ['v0.1.0-beta.10-dirty', false],
    ['v0.1.0-beta.9-14-g0123abc', false],
    ['v0.1.0-beta.9-14-g0123abc-dirty', false],
    ['v0.1.0-beta.10-8-g006b3eb67', true],
    ['v0.1.0-beta.10-8-g006b3eb67-dirty', true],
    ['v0.1.0-beta.11', true],
    ['006b3eb67', true],
    ['006b3eb67-dirty', true],
    ['dev', true],
  ])('reads %s, from an installer built from the sources', (version, builds) => {
    expect(buildsStages(version)).toBe(builds);
  });

  it.each([undefined, null, '', 'latest', 'v', '0.1', 42, 'x'.repeat(500)])(
    'is not asked of an agent whose version says nothing: %s',
    (version) => {
      expect(buildsStages(version)).toBe(false);
    },
  );
});
