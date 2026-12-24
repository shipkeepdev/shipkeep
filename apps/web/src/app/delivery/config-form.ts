import { type ConfigIssue, DEFAULT_RESOURCES, type ShipkeepConfig } from '@shipkeep/config-schema';

/**
 * The configuration's forms (SPEC 2): each field reads one value of a shipkeep.yml and writes it
 * back. Pure: the draft is the configuration it started from and the values changed since, so that
 * what nobody touched is never rewritten, and a newer version takes the same changes.
 */

export type Pair = readonly [name: string, value: string];
export type FieldValue = string | boolean | readonly string[] | readonly Pair[];
export type Edits = ReadonlyMap<string, FieldValue>;

export interface ConfigField {
  /** JSON pointer of the value: it names the field, and the validator's issues about it. */
  readonly path: string;
  readonly kind: 'text' | 'choice' | 'toggle' | 'list' | 'pairs';
  readonly label: string;
  readonly hint?: string;
  /** What an empty field means: the default, or an example. */
  readonly placeholder?: string;
  readonly numeric?: boolean;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  /** The button that adds a line to a list. */
  readonly add?: string;
  /** What the value looks like, instead of the schema's pattern. */
  readonly expected?: string;
  /** Only in a configuration where it means something. */
  readonly when?: (config: ShipkeepConfig) => boolean;
  read(config: ShipkeepConfig): FieldValue;
  write(config: ShipkeepConfig, value: FieldValue): void;
}

type Node = Record<string, unknown>;
type Options = Partial<Omit<ConfigField, 'path' | 'kind' | 'label' | 'read' | 'write'>>;

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const keysOf = (path: string): string[] => path.split('/').slice(1);

function getIn(config: ShipkeepConfig, path: string): unknown {
  let at: unknown = config;
  for (const key of keysOf(path)) at = isNode(at) ? at[key] : undefined;
  return at;
}

/** Sets a value, or removes it with `undefined`, and then the maps this leaves empty. */
function setIn(config: ShipkeepConfig, path: string, value: unknown): void {
  const set = (node: Node, [key = '', ...rest]: readonly string[]): void => {
    if (!rest.length) {
      if (value === undefined) Reflect.deleteProperty(node, key);
      else node[key] = value;
      return;
    }
    const existing = node[key];
    const child: Node = isNode(existing) ? existing : {};
    set(child, rest);
    if (Object.keys(child).length) node[key] = child;
    else Reflect.deleteProperty(node, key);
  };
  set(config as unknown as Node, keysOf(path));
}

/** The number a numeric field holds, or null when it holds something else. */
const numberIn = (written: string): number | null =>
  /^\d{1,9}$/.test(written) ? Number(written) : null;

const text = (value: FieldValue): string => (typeof value === 'string' ? value.trim() : '');

/** `required`: an empty value stays in the document, for the validator to name the field. */
function textField(
  path: string,
  label: string,
  { required = false, ...options }: Options & { readonly required?: boolean } = {},
): ConfigField {
  return {
    path,
    kind: options.options ? 'choice' : 'text',
    label,
    ...options,
    read: (config) => {
      const value = getIn(config, path);
      return typeof value === 'string' || typeof value === 'number'
        ? String(value)
        : (options.options?.[0]?.value ?? '');
    },
    write: (config, value) => {
      const written = text(value);
      const number = options.numeric ? numberIn(written) : null;
      setIn(config, path, number ?? (written || (required ? '' : undefined)));
    },
  };
}

/** `block`: what goes with the command when it is emptied, for a block that is nothing without it. */
function commandField(path: string, label: string, hint: string, block = path): ConfigField {
  return {
    path,
    kind: 'text',
    label,
    hint,
    read: (config) => {
      const value = getIn(config, path);
      return Array.isArray(value) ? formatCommand(value.map(String)) : '';
    },
    write: (config, value) => {
      const words = parseCommand(text(value)) ?? [];
      if (words.length) setIn(config, path, words);
      else setIn(config, block, undefined);
    },
  };
}

function toggleField(path: string, label: string, options: Options = {}): ConfigField {
  return {
    path,
    kind: 'toggle',
    label,
    ...options,
    read: (config) => getIn(config, path) === true,
    write: (config, value) => {
      setIn(config, path, value === true ? true : undefined);
    },
  };
}

function listField(path: string, label: string, options: Options): ConfigField {
  return {
    path,
    kind: 'list',
    label,
    ...options,
    read: (config) => {
      const value = getIn(config, path);
      return Array.isArray(value) ? value.map(String) : [];
    },
    write: (config, value) => {
      const items = tidy(value);
      setIn(config, path, Array.isArray(items) && items.length ? items : undefined);
    },
  };
}

function pairsField(path: string, label: string, options: Options): ConfigField {
  return {
    path,
    kind: 'pairs',
    label,
    ...options,
    read: (config) => {
      const value = getIn(config, path);
      return isNode(value)
        ? Object.entries(value).map(([k, v]): Pair => [
            k,
            typeof v === 'string' ? v : JSON.stringify(v),
          ])
        : [];
    },
    write: (config, value) => {
      const pairs = tidy(value) as readonly Pair[];
      setIn(config, path, pairs.length ? Object.fromEntries(pairs) : undefined);
    },
  };
}

/** The words of a command, with quotes around one that has a space: argv, never a shell's line. */
export function formatCommand(words: readonly string[]): string {
  return words
    .map((word) =>
      word && !/[\s"'\\]/.test(word) ? word : `"${word.replace(/(["\\])/g, '\\$1')}"`,
    )
    .join(' ');
}

/** The words written, or null while a quote is open. Only quotes and `\` mean anything here. */
export function parseCommand(line: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const char = line.charAt(i);
    if (char === '\\' && quote !== "'" && /["'\\\s]/.test(line.charAt(i + 1))) {
      word = (word ?? '') + line.charAt(++i);
    } else if (quote) {
      if (char === quote) quote = null;
      else word = (word ?? '') + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= '';
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? '') + char;
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

const DURATION = 'must be a duration, as in 30s or 1m30s';
const SIZE = 'must be a size, as in 512Mi or 2Gi';
const HEALTH = '/run/healthcheck';
const checked = (config: ShipkeepConfig): boolean => config.run?.healthcheck !== undefined;
/** A field of the health check, which stays on when its last field is emptied. */
function healthField(name: string, label: string, options: Options): ConfigField {
  const field = textField(`${HEALTH}/${name}`, label, { ...options, when: checked });
  return {
    ...field,
    write: (config, value) => {
      field.write(config, value);
      if (!checked(config)) setIn(config, HEALTH, {});
    },
  };
}
const built = (config: ShipkeepConfig): boolean => config.build?.type !== 'image';

/** The fields of each section that has a form. */
export const CONFIG_FORMS: Readonly<Record<string, readonly ConfigField[]>> = {
  general: [
    textField('/run/port', 'Exposed port', {
      required: true,
      numeric: true,
      hint: 'The one the application listens on, in its container',
    }),
    commandField(
      '/run/command',
      'Start command',
      'Empty: the image default. No shell reads it: quote an argument that has a space',
    ),
    commandField('/release/command', 'Release command', 'Runs once before switchover', '/release'),
    textField('/deploy/strategy', 'Deploy strategy', {
      hint: 'Recreate stops the previous release first: a short interruption',
      options: [
        { value: 'rolling', label: 'rolling' },
        { value: 'recreate', label: 'recreate' },
      ],
    }),
  ],
  source: [
    textField('/build/image', 'Image', {
      required: true,
      when: (config) => !built(config),
      placeholder: 'ghcr.io/acme/app:1.4',
      expected: 'must be an image, as in ghcr.io/acme/app:1.4',
    }),
    textField('/build/context', 'Build context', {
      when: built,
      placeholder: '.',
      hint: 'Directory of the repository the image is built from',
    }),
    textField('/build/dockerfile', 'Dockerfile', {
      when: (config) => config.build?.type === 'dockerfile',
      placeholder: 'Dockerfile',
      hint: 'Inside the build context',
    }),
    textField('/build/target', 'Stage', {
      when: (config) => config.build?.type === 'dockerfile',
      placeholder: 'runtime',
      hint: 'For a Dockerfile with several FROM lines, the name after AS. Empty builds the last one',
      expected: 'must be the name of a stage, as in runtime',
    }),
  ],
  domains: [
    toggleField('/auto_domain', 'Automatic address', {
      hint: 'Under the domain of the server that runs it, or a test address in plain HTTP when it has none',
    }),
    listField('/domains', 'Domains', {
      add: 'Add a domain',
      placeholder: 'app.example.com',
      hint: 'Point each one at a server that runs the application: the certificate follows',
      expected: 'must be a domain in lowercase, as in app.example.com',
    }),
  ],
  env: [
    pairsField('/env', 'Variables', {
      add: 'Add a variable',
      hint: 'Written in shipkeep.yml, where everybody who reads the file sees them. A password goes in a secret',
      expected: 'must have a name in capital letters, digits and _',
    }),
    listField('/secrets', 'Secrets', {
      add: 'Add a secret',
      placeholder: 'STRIPE_KEY',
      hint: 'Names only. Their values are set in the environment, under Variables and secrets',
      expected: 'must be in capital letters, digits and _',
    }),
  ],
  placement: [
    textField('/scale/replicas', 'Replicas', { numeric: true, placeholder: '1' }),
    textField('/scale/placement/spread', 'Spread', {
      hint: 'node: on as many servers as possible',
      options: [
        { value: 'node', label: 'node' },
        { value: 'none', label: 'none' },
      ],
    }),
    listField('/scale/placement/nodes', 'Servers', {
      add: 'Add a server',
      hint: 'Only on these. Empty: any server',
      expected: 'must be the name of a server',
    }),
  ],
  health: [
    {
      path: HEALTH,
      kind: 'toggle',
      label: 'Enabled',
      hint: 'Without it, a replica gets traffic as soon as its port opens',
      read: checked,
      write: (config: ShipkeepConfig, value: FieldValue): void => {
        setIn(config, HEALTH, value === true ? {} : undefined);
      },
    },
    healthField('path', 'Path', {
      placeholder: '/health',
      hint: 'Answers 2xx or 3xx to GET when the application is ready. Empty: its port opens',
      expected: 'must start with /',
    }),
    healthField('interval', 'Interval', {
      placeholder: '5s',
      expected: DURATION,
    }),
    healthField('timeout', 'Timeout', {
      placeholder: '2s',
      expected: DURATION,
    }),
    healthField('start_period', 'Start period', {
      hint: 'Failures during it do not count',
      placeholder: '0s',
      expected: DURATION,
    }),
    healthField('healthy_threshold', 'Healthy after', {
      numeric: true,
      placeholder: '1',
      hint: 'Good answers in a row',
    }),
    healthField('unhealthy_threshold', 'Unhealthy after', {
      numeric: true,
      placeholder: '3',
      hint: 'Bad answers in a row',
    }),
  ],
  limits: [
    textField('/resources/cpu', 'CPU', {
      placeholder: DEFAULT_RESOURCES.cpu,
      expected: 'must be an amount of CPU, as in 0.5 or 500m',
    }),
    textField('/resources/memory', 'Memory', {
      placeholder: DEFAULT_RESOURCES.memory,
      expected: SIZE,
    }),
    textField('/resources/disk', 'Disk', { placeholder: DEFAULT_RESOURCES.disk, expected: SIZE }),
    toggleField('/run/read_only_root', 'Read-only root', {
      hint: 'The container writes only to /tmp and to its volumes',
    }),
  ],
};

const FIELDS: readonly ConfigField[] = Object.values(CONFIG_FORMS).flat();

/** A value without the spaces around it nor the lines left blank. */
function tidy(value: FieldValue): FieldValue {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.trim();
  const items = value as readonly (string | Pair)[];
  return items
    .map((item) => (typeof item === 'string' ? item.trim() : ([item[0].trim(), item[1]] as const)))
    .filter((item) => (typeof item === 'string' ? item : item[0] || item[1])) as FieldValue;
}

const isCommand = (field: ConfigField): boolean => field.path.endsWith('/command');

/** Whether two values of a field would write the same thing. */
export function sameValue(field: ConfigField, a: FieldValue, b: FieldValue): boolean {
  // A command by its words, a number by its value. What is neither, such as a command with an open
  // quote, stays as its text, which equals no words and no number.
  const parsed = (value: FieldValue) =>
    isCommand(field) ? parseCommand(text(value)) : field.numeric ? numberIn(text(value)) : null;
  const written = (value: FieldValue) => JSON.stringify(parsed(value) ?? tidy(value));
  return written(a) === written(b);
}

// A Compose application's containers come from its Compose file: none of these forms applies.
const applies = (field: ConfigField, config: ShipkeepConfig): boolean =>
  !config.compose && (!field.when || field.when(config));

/** The configuration with the changes made to it. The one it starts from stays as it is. */
export function applyEdits(base: ShipkeepConfig, edits: Edits): ShipkeepConfig {
  const next = structuredClone(base);
  for (const field of FIELDS) {
    const value = edits.get(field.path);
    // In order: a health check turned on is there before its own fields are written.
    if (value === undefined || !applies(field, next)) continue;
    if (!sameValue(field, value, field.read(base))) field.write(next, value);
  }
  return next;
}

/** The fields of a section that mean something in this configuration. */
export function sectionFields(section: string, config: ShipkeepConfig): readonly ConfigField[] {
  return (CONFIG_FORMS[section] ?? []).filter((field) => applies(field, config));
}

export interface PlacedField {
  readonly section: string;
  readonly field: ConfigField;
}

/** The changes that write something: those not put back as they were, on a field that applies. */
export function changedFields(base: ShipkeepConfig, edits: Edits): readonly PlacedField[] {
  const next = applyEdits(base, edits);
  return Object.keys(CONFIG_FORMS).flatMap((section) =>
    sectionFields(section, next)
      .filter((field) => {
        const value = edits.get(field.path);
        return value !== undefined && !sameValue(field, value, field.read(base));
      })
      .map((field) => ({ section, field })),
  );
}

/** What a form can hold and a configuration cannot: it would be lost before the validator sees it. */
export function editIssues(config: ShipkeepConfig, edits: Edits): ConfigIssue[] {
  return FIELDS.flatMap((field): ConfigIssue[] => {
    const value = edits.get(field.path);
    if (value === undefined || !applies(field, config)) return [];
    const { path } = field;
    if (isCommand(field) && parseCommand(text(value)) === null)
      return [{ path, message: 'has a quote that is never closed' }];
    if (field.kind !== 'pairs') return [];
    const names = (tidy(value) as readonly Pair[]).map(([name]) => name);
    if (names.includes('')) return [{ path, message: 'has a value without a name' }];
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    return twice ? [{ path: `${path}/${twice}`, message: 'is there twice' }] : [];
  });
}

export interface FieldIssue {
  /** Null for a problem of a value that no form holds. */
  readonly field: ConfigField | null;
  readonly section: string | null;
  /** The line of a list, or the value's place in the file when no form holds it. */
  readonly at: string | null;
  readonly message: string;
}

/** Each issue with its field and, in a list, its line, in words that do not name the schema. */
export function placeIssue(issue: ConfigIssue, config: ShipkeepConfig): FieldIssue {
  const within = (path: string) => issue.path === path || issue.path.startsWith(`${path}/`);
  const found = Object.entries(CONFIG_FORMS)
    .flatMap(([section, fields]) =>
      fields.filter((field) => within(field.path)).map((field) => ({ section, field })),
    )
    // The longest path: the interval of a health check, not the whole of it.
    .sort((a, b) => b.field.path.length - a.field.path.length)
    .at(0);
  if (!found) return { field: null, section: null, at: issue.path || null, message: issue.message };
  const { section, field } = found;
  const unknown = /^unknown key "(.*)"$/.exec(issue.message)?.[1];
  const key = unknown ?? (issue.path.slice(field.path.length + 1) || null);
  const items = field.read(config);
  const line = key && field.kind === 'list' ? (items as readonly string[])[Number(key)] : key;
  const pattern = unknown !== undefined || issue.message.startsWith('must match pattern');
  return {
    field,
    section,
    at: field.kind === 'text' ? null : typeof line === 'string' ? line : key,
    message: pattern && field.expected ? field.expected : issue.message,
  };
}
