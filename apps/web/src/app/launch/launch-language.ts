import { type BrandName } from '../shell/brands';

/** The languages a repository can be recognised as, by their own names. */
const LANGUAGES: Readonly<Record<string, { readonly name: string; readonly brand?: BrandName }>> = {
  node: { name: 'Node.js', brand: 'nodedotjs' },
  go: { name: 'Go', brand: 'go' },
  python: { name: 'Python' },
  php: { name: 'PHP' },
  java: { name: 'Java' },
  rust: { name: 'Rust' },
  ruby: { name: 'Ruby' },
  elixir: { name: 'Elixir' },
  deno: { name: 'Deno' },
  dotnet: { name: '.NET' },
};

export const languageOf = (id: string | null) => (id ? (LANGUAGES[id] ?? { name: id }) : null);
