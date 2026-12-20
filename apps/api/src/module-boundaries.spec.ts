import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { preProcessFile } from 'typescript';

/**
 * CLAUDE.md: a module never imports another module's `infrastructure/` (#866). What it needs of
 * another context goes through that context's domain, application or a port; tests may reach
 * anything.
 */
describe('module boundaries', () => {
  const modules = resolve(__dirname, 'modules');

  function sources(folder: string): string[] {
    return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) return sources(path);
      return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : [];
    });
  }

  /** Every module a source names, as TypeScript reads it: side effects, re-exports, dynamic imports. */
  function specifiers(text: string): string[] {
    return preProcessFile(text, true, true).importedFiles.map(({ fileName }) => fileName);
  }

  /** The module a path is in, and the layer under it. */
  function placeOf(path: string): { module: string; layer: string | undefined } {
    const [module = '', layer] = relative(modules, path).split(sep);
    return { module, layer };
  }

  it("imports no other module's infrastructure", () => {
    const crossings = sources(modules).flatMap((file) => {
      const from = placeOf(file).module;
      return specifiers(readFileSync(file, 'utf8')).flatMap((specifier) => {
        if (!specifier.startsWith('.')) return [];
        const target = placeOf(resolve(dirname(file), specifier));
        return target.module !== from && target.layer === 'infrastructure'
          ? [`${relative(modules, file)} imports ${specifier}`]
          : [];
      });
    });
    expect(crossings).toEqual([]);
  });

  it('reads every form of import', () => {
    const named = specifiers(
      [
        "import '../../a/infrastructure/side';",
        'import { b } from "../../b/infrastructure/double";',
        "export { c } from '../../c/infrastructure/again';",
        "const d = await import ( '../../d/infrastructure/later' );",
        "import type { E } from '../../e/infrastructure/types';",
      ].join('\n'),
    );
    expect(named).toEqual([
      '../../a/infrastructure/side',
      '../../b/infrastructure/double',
      '../../c/infrastructure/again',
      '../../d/infrastructure/later',
      '../../e/infrastructure/types',
    ]);
  });

  it('would see one', () => {
    const file = join(modules, 'operator', 'infrastructure', 'x.ts');
    const target = placeOf(resolve(dirname(file), '../../organizations/infrastructure/y'));
    expect(target).toEqual({ module: 'organizations', layer: 'infrastructure' });
  });
});
