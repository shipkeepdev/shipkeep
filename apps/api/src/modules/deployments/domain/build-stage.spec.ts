import { buildsStages } from './build-stage';

describe('a stage of a Dockerfile, by the version of the agent (ADR 0030)', () => {
  it('knows the releases whose agent would build the last stage instead', () => {
    for (const version of ['0.1.0-alpha.7', '0.1.0-beta.9', '0.1.0-beta.10'])
      expect(buildsStages(version), version).toBe(false);
    // A development build is newer than any of them.
    for (const version of ['0.1.0-beta.11', '0.1.0-rc.1', '0.1.0', 'dev', undefined])
      expect(buildsStages(version), String(version)).toBe(true);
  });
});
