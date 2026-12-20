import { type AbstractControl, FormControl, FormGroup, Validators } from '@angular/forms';

import { IdentityRequestError, type ServerRefusal } from '../identity/identity-api';

import { type Engine, type NewDatabase } from './database-api';
import { SIZES } from './database-view';

/** As the control plane accepts it: both applications and databases are names on one network. */
const NAME = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
/** The longest name there is. */
export const NAME_LENGTH = 40;
const GIB = 2 ** 30;

/** An environment a database can be created in. */
export interface Place {
  /** `<project id>/<environment id>` */
  readonly key: string;
  readonly label: string;
}
const required = (control: AbstractControl) => Validators.required(control);
const size = ({ min, max, value }: { min: number; max: number; value: number }) =>
  new FormControl<number | null>(value, [required, Validators.min(min), Validators.max(max)]);

export type DatabaseForm = FormGroup<{
  place: FormControl<string>;
  name: FormControl<string>;
  /** One its engine is offered in. */
  major: FormControl<string>;
  serverId: FormControl<string>;
  cores: FormControl<number | null>;
  memoryGib: FormControl<number | null>;
  diskGib: FormControl<number | null>;
}>;
/** What a new database is, created empty or from a backup (SPEC 5.4). */
export function databaseForm(): DatabaseForm {
  const form: DatabaseForm = new FormGroup({
    place: new FormControl('', { nonNullable: true, validators: [required] }),
    name: new FormControl('', {
      nonNullable: true,
      validators: [required, Validators.pattern(NAME)],
    }),
    major: new FormControl('', { nonNullable: true, validators: [required] }),
    serverId: new FormControl('', { nonNullable: true }),
    cores: size(SIZES.cores),
    memoryGib: size(SIZES.memoryGib),
    diskGib: size(SIZES.diskGib),
  });
  // The least disk of some engines follows their memory, and so does one that nobody chose.
  const { memoryGib, diskGib } = form.controls;
  memoryGib.valueChanges.subscribe(() => {
    diskGib.updateValueAndValidity();
    const short = diskGib.errors?.['min'] as { readonly min: number } | undefined;
    if (short && diskGib.pristine) diskGib.setValue(short.min);
  });
  return form;
}

/** What an engine takes of the disk at least, which can follow its memory, in steps of the field. */
export function leastDiskGib(
  engine: Pick<Engine, 'minDiskBytes' | 'leastDiskPercent'> | undefined,
  memoryGib: number | null,
): number {
  const { step } = SIZES.diskGib;
  const min = Math.max(SIZES.diskGib.min, (engine?.minDiskBytes ?? 0) / GIB);
  const least = ((memoryGib ?? 0) * (engine?.leastDiskPercent ?? 0)) / 100;
  return Math.max(min, Math.ceil(least / step) * step);
}

/**
 * Takes what the engine allows: its versions, the newest when the one chosen is not among them, its
 * least memory, and its least disk.
 */
export function offer(form: DatabaseForm, engine: Engine): void {
  const { versions, minMemoryBytes } = engine;
  const { major, memoryGib, diskGib } = form.controls;
  diskGib.setValidators([
    required,
    (control) => Validators.min(leastDiskGib(engine, memoryGib.value))(control),
    Validators.max(SIZES.diskGib.max),
  ]);
  if (!versions.some((version) => version.major === major.value))
    major.setValue(versions[0]?.major ?? '');
  memoryGib.setValidators([
    required,
    Validators.min(minMemoryBytes / GIB),
    Validators.max(SIZES.memoryGib.max),
  ]);
  memoryGib.updateValueAndValidity();
}

/** What a restored database is called until someone says otherwise: as long as a name may be. */
export function restoredName(name: string): string {
  const suffix = '-restore';
  return name.slice(0, NAME_LENGTH - suffix.length).replace(/-+$/, '') + suffix;
}

/** The sizes a database has, as the fields show them. */
export const sizesOf = (
  of: Required<Pick<NewDatabase, 'cpuMillis' | 'memoryBytes' | 'diskBytes'>>,
): { cores: number; memoryGib: number; diskGib: number } => ({
  cores: of.cpuMillis / 1000,
  memoryGib: of.memoryBytes / GIB,
  diskGib: of.diskBytes / GIB,
});

/** Where it goes and what is asked, as the control plane takes them. */
export function requestOf(form: DatabaseForm): {
  readonly place: { readonly projectId: string; readonly environmentId: string };
  readonly body: Omit<NewDatabase, 'engine'>;
} {
  const value = form.getRawValue();
  const [projectId = '', environmentId = ''] = value.place.split('/');
  return {
    place: { projectId, environmentId },
    body: {
      name: value.name,
      // The control plane offered it.
      major: value.major as NonNullable<NewDatabase['major']>,
      cpuMillis: Math.round((value.cores ?? 0) * 1000),
      memoryBytes: Math.round((value.memoryGib ?? 0) * GIB),
      diskBytes: Math.round((value.diskGib ?? 0) * GIB),
      ...(value.serverId ? { serverId: value.serverId } : {}),
    },
  };
}

/** Why a database was not created, in words, by problem code (SPEC 5.4). */
const REFUSALS: Readonly<Record<string, string>> = {
  database_not_placed: 'No server can run this database:',
  agent_upgrade_required: 'No server can run this database:',
  database_name_taken:
    'An application or a database of this environment already has this name. Choose another one.',
  environment_without_address:
    "The name of this environment, or its project's slug, cannot be part of an address: each starts with a letter and has at most 40 lowercase letters, digits and hyphens. Rename it, then create the database.",
};
const NO_SERVER = 'No server runs databases yet: add one first.';

export interface CreationRefusal {
  readonly text: string;
  /** Each server with its own reason. */
  readonly servers: readonly ServerRefusal[];
  /** The Servers page is where to act on it. */
  readonly aboutServers: boolean;
  /** Another name settles it. */
  readonly aboutName?: boolean;
}
/** Nothing was recorded, and this is why; null for an error of another kind. */
export function creationRefusal(error: unknown): CreationRefusal | null {
  const problem = error instanceof IdentityRequestError ? error.problem : undefined;
  const text = problem && REFUSALS[problem.code];
  if (!text) return null;
  const servers = problem.refusals ?? [];
  const none = problem.code === 'database_not_placed' && !servers.length;
  return {
    text: none ? NO_SERVER : text,
    servers,
    aboutServers: none || servers.length > 0,
    aboutName: problem.code === 'database_name_taken',
  };
}
