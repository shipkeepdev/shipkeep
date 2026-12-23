import { describe, expect, it } from 'vitest';

import { candidateAt, surveyRepository } from './repository-survey';

const directories = (files: string[]): string[] =>
  surveyRepository(files).candidates.map((candidate) => candidate.directory);

describe('surveyRepository', () => {
  it('finds the application at the root, with what says how it is built', () => {
    const { candidates, leftOut, compose } = surveyRepository([
      'package.json',
      'index.js',
      'src/server.ts',
      'Dockerfile',
      'worker.Dockerfile',
      'docker/Dockerfile.dev',
      '.env.sample',
      'docker-compose.yml',
    ]);
    expect(candidates).toEqual([
      {
        directory: '',
        configured: false,
        dockerfiles: ['Dockerfile', 'worker.Dockerfile', 'docker/Dockerfile.dev'],
        language: 'node',
        files: ['index.js', 'package.json'],
        envExample: '.env.sample',
      },
    ]);
    expect({ leftOut, compose }).toEqual({ leftOut: 0, compose: true });
  });

  it('takes the language Railpack would, which looks for them in this order', () => {
    for (const [files, language] of [
      [['package.json', 'composer.json'], 'php'],
      [['package.json', 'requirements.txt'], 'python'],
      [['package.json', 'Gemfile'], 'ruby'],
      [['main.go'], 'go'],
      [['app.py'], 'python'],
      [['Shop.csproj'], 'dotnet'],
      [['Dockerfile'], null],
    ] as const)
      expect(surveyRepository(files).candidates[0]?.language).toBe(language);
  });

  it('lists the applications of a monorepo, the nearest to the root first', () => {
    expect(
      directories([
        'services/deep/api/go.mod',
        'web/package.json',
        'api/Dockerfile',
        'api/shipkeep.yml',
        'README.md',
      ]),
    ).toEqual(['api', 'web', 'services/deep/api']);
    // A script is not an application below the root.
    expect(directories(['scripts/main.py', 'tools/main.go', 'public/index.php'])).toEqual([]);
  });

  it('ignores dependencies, hidden directories, tests, examples and what is too deep', () => {
    expect(
      directories([
        'node_modules/express/package.json',
        'vendor/lib/composer.json',
        '.github/actions/run/package.json',
        'e2e/package.json',
        'src/__tests__/Dockerfile',
        'examples/basic/package.json',
        'a/b/c/d/e/package.json',
      ]),
    ).toEqual([]);
  });

  it('keeps a bounded number, and no name that shipkeep.yml refuses', () => {
    const { candidates, leftOut } = surveyRepository([
      ...Array.from({ length: 5000 }, (_, index) => `app-${String(index)}/package.json`),
      '../escape/package.json',
      'with space/package.json',
      'with\nnewline/Dockerfile',
      'quote"/Dockerfile',
      `${'x'.repeat(300)}/package.json`,
      '/package.json',
    ]);
    expect(candidates).toHaveLength(20);
    expect(candidates.every(({ directory }) => /^app-\d+$/.test(directory))).toBe(true);
    // `..` starts with a dot, as a hidden directory does, and a repository has no path from `/`.
    expect(leftOut).toBe(5000 - 20 + 4);
  });

  it('reads a very large tree at once', () => {
    const files = Array.from({ length: 100_000 }, (_, index) => `src/${String(index)}/Dockerfile`);
    const started = performance.now();
    expect(surveyRepository(files).candidates).toHaveLength(20);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('finds the application of a directory that was typed, however deep', () => {
    const files = ['a/b/c/d/e/f/package.json', 'a/b/c/d/e/f/.env.example', 'tests/web/Dockerfile'];
    expect(surveyRepository(files).candidates).toEqual([]);
    expect(candidateAt(files, 'a/b/c/d/e/f')).toMatchObject({
      directory: 'a/b/c/d/e/f',
      language: 'node',
      envExample: '.env.example',
    });
    expect(candidateAt(files, 'tests/web')?.dockerfiles).toEqual(['Dockerfile']);
    // Not the start of a name, not an application, not a name the file can hold.
    for (const directory of ['a/b/c/d/e/', 'a/b/c/d/e', 'test', '../a', '/a', 'a//b', '.'])
      expect(candidateAt(files, directory)).toBeUndefined();
  });
});
