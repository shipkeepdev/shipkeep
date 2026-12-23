import { parseShipkeepConfig, type ShipkeepConfig, shipkeepSchema } from '@shipkeep/config-schema';
import { ConflictError, DomainError, InvalidInputError } from '@shipkeep/domain';
import { Document, isAlias, isMap, isPair, isScalar, isSeq, parseDocument, visit } from 'yaml';

import { canonicalJson } from './application';

/**
 * Writing a Git application's shipkeep.yml back from the interface (#214, ADR 0031). Pure: the
 * caller reads the file and writes the text this answers.
 */

/** The file changed in the repository since a change was prepared against it. */
export function configFileChanged(): ConflictError {
  return new ConflictError(
    'config_file_changed',
    'The file changed in the repository since it was read: review the change again.',
  );
}

/** A file about to be created is there already (ADR 0039): it is used as it is, never replaced. */
export function configFileExists(): ConflictError {
  return new ConflictError(
    'config_file_exists',
    'This directory of the repository has a shipkeep.yml already: deploy it as it is.',
  );
}

/**
 * A change that was written to its repository, or may have been, and is not recorded yet: GitHub's
 * answer was lost, GitHub or the audit store was unavailable, or another attempt holds it. Its
 * operation stays, and recovery finishes it without the user (ADR 0036, #600). Sent again with the
 * same key, it answers what was written, and is never written twice.
 */
export class ConfigWrittenUnrecordedError extends DomainError {
  readonly kind = 'unavailable' as const;
  readonly code = 'config_written_unrecorded';

  constructor() {
    super(
      'The change may have been written to the repository, and is not recorded yet: it will be. Sent again with the same key, it answers what was written, and is not written twice.',
    );
  }
}

/**
 * A change whose outcome stayed unknowable: written or not, nobody could check it for seven days,
 * and it ended so (ADR 0036). Nothing will record it any more: whoever asked checks the repository
 * before sending it again.
 */
export class ConfigWriteUnverifiedError extends DomainError {
  readonly kind = 'conflict' as const;
  readonly code = 'config_write_unverified';

  constructor() {
    super(
      'Whether this change was written could not be checked. Look at the repository before sending it again.',
    );
  }
}

const HEADER = ` How Shipkeep builds and runs this application.
 Every field: https://docs.shipkeep.dev/reference/shipkeep-yml/`;
const SECRETS_NOTE = ' Names only: their values are set in Shipkeep.';

/**
 * The text of a repository's first shipkeep.yml (ADR 0039), for people to read and change: the
 * fields in the order of the schema, one block each. The same configuration has the same text.
 */
export function newConfigFile(config: ShipkeepConfig): string {
  const fields = Object.keys(shipkeepSchema.properties).flatMap((key): [string, unknown][] => {
    const value = config[key as keyof ShipkeepConfig];
    return value === undefined ? [] : [[key, value]];
  });
  // A value used twice is written twice, never as an alias.
  const file = new Document(Object.fromEntries(fields), { aliasDuplicateObjects: false });
  file.commentBefore = HEADER;
  if (isMap(file.contents))
    for (const { key } of file.contents.items) {
      if (!isScalar(key) || key.value === 'version' || key.value === 'name') continue;
      key.spaceBefore = true;
      if (key.value === 'secrets') key.commentBefore = SECRETS_NOTE;
    }
  const text = file
    .toString({ lineWidth: 0 })
    // The header is the file's own, not a comment set apart from it.
    .replace(/^((?:#.*\n)+)\n/, '$1');
  const read = parseShipkeepConfig(text);
  if (!read.ok || canonicalJson(read.config) !== canonicalJson(config))
    throw new InvalidInputError(
      'invalid_config_file',
      'This configuration cannot be written as a shipkeep.yml.',
    );
  return text;
}

/**
 * The text of `original` holding `document` instead, changed as little as can be: a value edited
 * keeps its node, and so its comment; a key added goes at the end of its map; a key gone is
 * removed; a list that changed is written again whole. Comments, key order and blank lines stay
 * elsewhere. Refuses a file that is not a YAML map, or has duplicate keys.
 */
export function rewriteConfigFile(original: string, document: object): string {
  const file = parseDocument(original, { uniqueKeys: true, prettyErrors: false });
  const refused = () =>
    new InvalidInputError(
      'invalid_config_file',
      'The file in the repository is not a YAML map: fix it in the repository first.',
    );
  if (file.errors.length > 0 || !isMap(file.contents)) throw refused();
  let current: unknown;
  try {
    current = file.toJS();
  } catch {
    // An alias to an anchor the file does not define fails only here.
    throw refused();
  }
  // Nothing changes: the file stays as it is, spacing included.
  if (canonicalJson(current) === canonicalJson(document)) return original;
  patch({ file, after: document, aliases: aliasPaths(file) }, [], current, document);
  // No folding: a long value stays on its line, as the file has it. Its line breaks stay too:
  // CRLF when it has them, and no final one when it has none.
  let text = file.toString({ lineWidth: 0 });
  if (!original.endsWith('\n')) text = text.replace(/\n$/, '');
  if (original.includes('\r\n')) text = text.replace(/\r?\n/g, '\r\n');
  // What is written must read back as the document, whatever the edit did.
  if (canonicalJson(parseDocument(text).toJS()) !== canonicalJson(document))
    throw new InvalidInputError(
      'invalid_config_file',
      'This change cannot be written into the file as it is: change it in the repository.',
    );
  return text;
}

interface Patching {
  readonly file: Document;
  /** The whole document asked for. */
  readonly after: object;
  /** The key paths of the aliases in maps, by the anchor they name. */
  readonly aliases: ReadonlyMap<string, readonly (readonly string[])[]>;
}

function patch(at: Patching, path: readonly string[], before: unknown, after: unknown): void {
  if (!plain(before) || !plain(after)) return;
  // Own keys only: a key such as `constructor` is not one an object inherits.
  for (const key of Object.keys(before)) if (!own(after, key)) at.file.deleteIn([...path, key]);
  for (const [key, value] of Object.entries(after)) {
    const keyPath = [...path, key];
    const old = before[key];
    if (own(before, key) && canonicalJson(old) === canonicalJson(value)) continue;
    if (plain(old) && plain(value)) {
      patch(at, keyPath, old, value);
      continue;
    }
    const node = at.file.getIn(keyPath, true);
    // An alias whose anchor now holds the value asked for stays an alias.
    if (isAlias(node)) {
      const target = node.resolve(at.file);
      if (isScalar(target) && canonicalJson(target.value) === canonicalJson(value)) continue;
    }
    // A scalar keeps its node, with the comment on its line.
    if (isScalar(node) && value !== null && typeof value !== 'object') {
      if (node.anchor) detach(at, node.anchor, value);
      node.value = value;
    } else at.file.setIn(keyPath, value);
  }
}

/**
 * Before an anchored scalar takes `value`, each alias of it asked to hold something else is written
 * as that value instead: otherwise it would follow the anchor. An alias asked to hold `value` too
 * stays an alias. An anchored list or map that changes is left to the check that the text reads
 * back as the document.
 */
function detach(at: Patching, anchor: string, value: unknown): void {
  for (const path of at.aliases.get(anchor) ?? []) {
    const wanted = valueAt(at.after, path);
    if (wanted !== undefined && canonicalJson(wanted) !== canonicalJson(value))
      at.file.setIn(path, wanted);
  }
}

/** The key paths of the file's aliases that sit in maps only, by anchor. */
function aliasPaths(file: Document): Map<string, string[][]> {
  const found = new Map<string, string[][]>();
  visit(file, {
    Alias(_key, node, ancestors) {
      if (ancestors.some((ancestor) => isSeq(ancestor))) return;
      const path: string[] = [];
      for (const ancestor of ancestors)
        if (isPair(ancestor) && isScalar(ancestor.key)) path.push(String(ancestor.key.value));
      found.set(node.source, [...(found.get(node.source) ?? []), path]);
    },
  });
  return found;
}

function valueAt(value: unknown, path: readonly string[]): unknown {
  let at = value;
  for (const key of path) {
    if (!plain(at) || !own(at, key)) return undefined;
    at = at[key];
  }
  return at;
}

function own(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function plain(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
