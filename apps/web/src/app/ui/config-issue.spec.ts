import { CONFIG_FORMS } from '../delivery/config-form';

import { frenchIssue } from './config-issue';

describe('configuration messages in French (#273)', () => {
  it('translates the validator messages users meet', () => {
    const cases: readonly (readonly [string, string])[] = [
      ["must have required property 'build'", 'la propriété requise « build » manque'],
      ['unknown key "prot"', 'clé inconnue « prot »'],
      [
        'must match exactly one schema in oneOf',
        'doit correspondre à une seule des formes possibles',
      ],
      ['must be equal to constant', 'doit être égal à la valeur attendue'],
      ['must be equal to one of the allowed values', "doit être l'une des valeurs autorisées"],
      ['must match pattern "^[a-z]+$"', 'doit respecter le motif "^[a-z]+$"'],
      ['must be >= 1', 'doit être ≥ 1'],
      ['must be integer', 'doit être un entier'],
      ['must be string', 'doit être une chaîne'],
      [
        'must NOT have duplicate items (items ## 0 and 1 are identical)',
        'ne doit pas contenir de doublon (éléments 0 et 1 identiques)',
      ],
      ['must NOT have more than 40 characters', 'ne doit pas avoir plus de 40 caractères'],
      ['must NOT have fewer than 1 items', 'ne doit pas avoir moins de 1 éléments'],
      ['must NOT be valid', "n'est pas autorisé ici"],
      ['must be at most 256 CPUs', 'doit être au plus 256 CPU'],
      ['must be between 6Mi and 1Ti', 'doit être entre 6Mi et 1Ti'],
      ['is already declared in databases', 'est déjà une variable de databases'],
      [
        'must be 1 with volumes: two containers writing the same files would corrupt them',
        'doit être 1 avec des volumes : deux conteneurs qui écrivent dans les mêmes fichiers les corrompraient',
      ],
      [
        'must be recreate with volumes: two releases writing the same files would corrupt them',
        'doit être recreate avec des volumes : deux versions qui écrivent dans les mêmes fichiers les corrompraient',
      ],
      ['is already the name of another volume', "est déjà le nom d'un autre volume"],
      ['is already mounted', 'est déjà monté'],
      [
        'must be outside /proc, /sys, /dev, /etc, /run and /var/run',
        'doit être hors de /proc, /sys, /dev, /etc, /run et /var/run',
      ],
      [
        'must be at most the interval, 5s by default',
        "doit être au plus l'intervalle, 5s par défaut",
      ],
      [
        'must be at least the timeout, 2s by default',
        "doit être au moins le délai d'attente, 2s par défaut",
      ],
      ['document exceeds 65536 bytes', 'le document dépasse 65536 octets'],
    ];
    for (const [english, french] of cases) expect(frenchIssue(english)).toBe(french);
  });

  it('knows what every form of the configuration says of a wrong value', () => {
    const said = Object.values(CONFIG_FORMS)
      .flat()
      .flatMap(({ expected }) => expected ?? []);
    expect(said.length).toBeGreaterThan(10);
    for (const message of [
      ...said,
      'has a quote that is never closed',
      'has a value without a name',
      'is there twice',
    ])
      expect(frenchIssue(message), message).not.toBeNull();
  });

  it('leaves unknown messages, such as YAML parser ones, as written', () => {
    expect(
      frenchIssue('Flow sequence in block collection must be sufficiently indented'),
    ).toBeNull();
    expect(frenchIssue('must be purple')).toBeNull();
  });
});
