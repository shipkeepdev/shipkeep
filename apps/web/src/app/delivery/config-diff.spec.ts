import { configDiff, configYaml } from './config-diff';

describe('configYaml', () => {
  it('writes shipkeep.yml in its documented order, whatever order the database returned', () => {
    const yaml = configYaml({
      run: { port: 80 },
      name: 'web',
      build: { type: 'image' },
      version: 1,
    });
    const keys = [...yaml.matchAll(/^[a-z]+/gm)].map((match) => match[0]);
    expect(keys).toEqual(['version', 'name', 'build', 'run']);
  });
  it('keeps keys the schema does not know, after the others', () => {
    expect(configYaml({ later: 1, version: 1 }).startsWith('version')).toBe(true);
  });
  it('sees no change when only the key order differs', () => {
    expect(configDiff({ name: 'web', version: 1 }, { version: 1, name: 'web' })).toEqual([]);
  });
  it('keeps env key order in configYaml', () => {
    const yaml = configYaml({ env: { REGION: 'eu', PORT: '3000' } });
    expect(yaml.indexOf('REGION')).toBeLessThan(yaml.indexOf('PORT'));
  });
  it('ignores key order in top-level env without mutating inputs', () => {
    const previous = { env: { REGION: 'eu', PORT: '3000' } };
    const next = { env: { PORT: '3000', REGION: 'eu' } };
    expect(configDiff(previous, next)).toEqual([]);
    expect(Object.keys(previous.env)).toEqual(['REGION', 'PORT']);
    expect(Object.keys(next.env)).toEqual(['PORT', 'REGION']);
  });
  it('reports genuine env value changes and keeps arrays order-sensitive', () => {
    const envChanged = configDiff(
      { env: { PORT: '3000', REGION: 'eu' } },
      { env: { REGION: 'eu', PORT: '4000' } },
    );
    expect(envChanged.some((line) => line.kind === 'added' && line.text.includes('4000'))).toBe(
      true,
    );

    const arrayChanged = configDiff(
      { run: { command: ['echo', 'a', 'b'] } },
      { run: { command: ['echo', 'b', 'a'] } },
    );
    expect(arrayChanged.length).toBeGreaterThan(0);
  });
});
