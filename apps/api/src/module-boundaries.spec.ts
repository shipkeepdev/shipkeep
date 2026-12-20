import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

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

  /** The module a path is in, and the layer under it. */
  function placeOf(path: string): { module: string; layer: string | undefined } {
    const [module = '', layer] = relative(modules, path).split(sep);
    return { module, layer };
  }

  it("imports no other module's infrastructure", () => {
    const crossings = sources(modules).flatMap((file) => {
      const from = placeOf(file).module;
      const specifiers = [
        ...readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*'(\.[^']+)'/g),
      ];
      return specifiers.flatMap(([, specifier = '']) => {
        const target = placeOf(resolve(dirname(file), specifier));
        return target.module !== from && target.layer === 'infrastructure'
          ? [`${relative(modules, file)} imports ${specifier}`]
          : [];
      });
    });
    expect(crossings).toEqual([]);
  });

  it('would see one', () => {
    const file = join(modules, 'operator', 'infrastructure', 'x.ts');
    const target = placeOf(resolve(dirname(file), '../../organizations/infrastructure/y'));
    expect(target).toEqual({ module: 'organizations', layer: 'infrastructure' });
  });
});
