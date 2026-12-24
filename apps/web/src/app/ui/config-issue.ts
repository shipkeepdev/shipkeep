import { inject, Pipe, type PipeTransform } from '@angular/core';

import { I18n } from './i18n';

const TYPES: Readonly<Record<string, string>> = {
  integer: 'un entier',
  number: 'un nombre',
  string: 'une chaîne',
  boolean: 'un booléen',
  object: 'un objet',
  array: 'une liste',
  null: 'null',
};
const OPERATORS: Readonly<Record<string, string>> = { '>=': '≥', '<=': '≤', '>': '>', '<': '<' };
const UNITS: Readonly<Record<string, string>> = {
  characters: 'caractères',
  items: 'éléments',
  properties: 'propriétés',
};

/** Patterns of the validator's English messages (Ajv's fixed templates and ours), in French. */
const FRENCH: readonly (readonly [RegExp, (match: RegExpExecArray) => string | null])[] = [
  [/^must have required property '(.+)'$/, (m) => `la propriété requise « ${m[1]} » manque`],
  [/^unknown key "(.+)"$/, (m) => `clé inconnue « ${m[1]} »`],
  [
    /^must match exactly one schema in oneOf$/,
    () => 'doit correspondre à une seule des formes possibles',
  ],
  [/^must match a schema in anyOf$/, () => "doit correspondre à l'une des formes possibles"],
  [/^must match "(?:then|else)" schema$/, () => 'ne respecte pas la condition attendue'],
  [/^must be equal to constant$/, () => 'doit être égal à la valeur attendue'],
  [/^must be equal to one of the allowed values$/, () => "doit être l'une des valeurs autorisées"],
  [/^must match pattern "(.+)"$/, (m) => `doit respecter le motif "${m[1]}"`],
  [/^must match format "(.+)"$/, (m) => `doit respecter le format "${m[1]}"`],
  [/^must be (>=|<=|>|<) (.+)$/, (m) => `doit être ${OPERATORS[m[1]]} ${m[2]}`],
  [/^must be multiple of (.+)$/, (m) => `doit être un multiple de ${m[1]}`],
  [/^must be ([a-z]+)$/, (m) => (m[1] in TYPES ? `doit être ${TYPES[m[1]]}` : null)],
  [
    /^must NOT have (more|fewer) than (\d+) (characters|items|properties)$/,
    (m) => `ne doit pas avoir ${m[1] === 'more' ? 'plus' : 'moins'} de ${m[2]} ${UNITS[m[3]]}`,
  ],
  [
    /^must NOT have duplicate items \(items ## (\d+) and (\d+) are identical\)$/,
    (m) => `ne doit pas contenir de doublon (éléments ${m[1]} et ${m[2]} identiques)`,
  ],
  [/^must NOT be valid$/, () => "n'est pas autorisé ici"],
  [/^must be at most (\d+) CPUs$/, (m) => `doit être au plus ${m[1]} CPU`],
  [/^must be between (\S+) and (\S+)$/, (m) => `doit être entre ${m[1]} et ${m[2]}`],
  [
    /^must be 1 with volumes: two containers writing the same files would corrupt them$/,
    () =>
      'doit être 1 avec des volumes : deux conteneurs qui écrivent dans les mêmes fichiers les corrompraient',
  ],
  [
    /^must be recreate with volumes: two releases writing the same files would corrupt them$/,
    () =>
      'doit être recreate avec des volumes : deux versions qui écrivent dans les mêmes fichiers les corrompraient',
  ],
  [/^is already the name of another volume$/, () => "est déjà le nom d'un autre volume"],
  [/^is already mounted$/, () => 'est déjà monté'],
  [/^must be outside (\/.+) and (\/\S+)$/, (m) => `doit être hors de ${m[1]} et ${m[2]}`],
  [/^is already declared in (env|secrets|databases)$/, (m) => `est déjà une variable de ${m[1]}`],
  [
    /^must be at most the interval, (\w+) by default$/,
    (m) => `doit être au plus l'intervalle, ${m[1]} par défaut`,
  ],
  [
    /^must be at least the timeout, (\w+) by default$/,
    (m) => `doit être au moins le délai d'attente, ${m[1]} par défaut`,
  ],
  [/^is too long to be counted$/, () => 'est trop long pour être compté'],
  // What the forms of the configuration say of a value, instead of the schema's pattern.
  [
    /^must be a (duration|size), as in (\S+) or (\S+)$/,
    (m) => `doit être une ${m[1] === 'size' ? 'taille' : 'durée'}, comme ${m[2]} ou ${m[3]}`,
  ],
  [
    /^must be an amount of CPU, as in (\S+) or (\S+)$/,
    (m) => `doit être une quantité de CPU, comme ${m[1]} ou ${m[2]}`,
  ],
  [/^must be an image, as in (\S+)$/, (m) => `doit être une image, comme ${m[1]}`],
  [
    /^must be the name of a stage, as in (\S+)$/,
    (m) => `doit être le nom d'une étape, comme ${m[1]}`,
  ],
  [
    /^must be a domain in lowercase, as in (\S+)$/,
    (m) => `doit être un domaine en minuscules, comme ${m[1]}`,
  ],
  [
    /^must (have a name|be) in capital letters, digits and _$/,
    (m) => `doit ${m[1] === 'be' ? 'être' : 'avoir un nom'} en majuscules, chiffres et _`,
  ],
  [
    /^must have a name in lowercase letters, digits, dots, hyphens and _$/,
    () => 'doit avoir un nom en minuscules, chiffres, points, tirets et _',
  ],
  [/^must be the name of a server$/, () => "doit être le nom d'un serveur"],
  [/^must start with (\S+)$/, (m) => `doit commencer par ${m[1]}`],
  [/^has a quote that is never closed$/, () => 'a un guillemet jamais refermé'],
  [/^has a value without a name$/, () => 'a une valeur sans nom'],
  [/^is there twice$/, () => 'est là deux fois'],
  [/^document exceeds (\d+) bytes$/, (m) => `le document dépasse ${m[1]} octets`],
  [/^invalid YAML$/, () => 'YAML invalide'],
];

/**
 * A configuration message in French (#273), or null for one it does not know (a YAML parser
 * message, say), which is then shown as written. English stays the source.
 */
export function frenchIssue(message: string): string | null {
  for (const [pattern, text] of FRENCH) {
    const match = pattern.exec(message);
    if (match) return text(match);
  }
  return null;
}

/** `{{ issue.message | issue }}`: the message in the interface language. */
@Pipe({ name: 'issue', pure: false })
export class IssueText implements PipeTransform {
  private readonly i18n = inject(I18n);
  transform(message: string): string {
    return this.i18n.language() === 'fr' ? (frenchIssue(message) ?? message) : message;
  }
}
