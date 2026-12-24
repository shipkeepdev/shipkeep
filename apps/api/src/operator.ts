// The command line of the control plane, for whoever operates the server (ADR 0020, ADR 0037):
//
//   node main.js account create --email <address>
//   node main.js account reset-password --email <address>
//   node main.js account suspend --email <address> --reason <code>
//   node main.js account unsuspend --email <address>
//   node main.js account export --email <address>
//   node main.js account delete --email <address> --confirm <address> [--now]
//   node main.js account limit --email <address> --organizations <n|default>
//   node main.js organization create --name <name> --slug <slug> --owner <address> [--id <uuidv7>]
//   node main.js organization suspend --id <id> --reason <code>
//   node main.js organization unsuspend --id <id>
//   node main.js organization export --id <id>
//   node main.js organization delete --id <id> --confirm <slug> [--now]
//   node main.js organization quota --id <id> --<quota> <value|default>
//   node main.js server join-token --organization <id>
//   node main.js server ca-fingerprint
//   node main.js usage report [--top <n>]
//   node main.js audit system [--since <time>]
//   node main.js backup started
//   node main.js backup succeeded --run <id>
//
// No route reaches these commands: whoever can run them already holds the database and the
// key-encryption key. The list is closed (COMMANDS below): a command is its two words and its
// flags, in order, each with a value but `--now`; anything else is refused with the usage, never
// repeated.
//
// The password never comes as an argument or a variable, where other processes could read it: it
// is typed without echo on a terminal, or is the first line of a pipe. A join token is a secret
// and an export holds personal data: neither is ever written to a terminal. Each command that
// changes state is audited with the actor `operator`, and a failed audit fails it (ADR 0037,
// section 5). A deletion takes its target's name typed again (`--confirm`, CLAUDE.md rule 7).

import type { Readable, Writable } from 'node:stream';

import type { INestApplicationContext } from '@nestjs/common';
import {
  ConflictError,
  isDomainError,
  isSuspensionReason,
  isTenantId,
  OPERATOR_ACTOR,
  Secret,
  SUSPENSION_REASONS,
  type SuspensionReason,
} from '@shipkeep/domain';

import { IssueJoinToken } from './modules/fleet/application/issue-join-token';
import {
  CERTIFICATE_AUTHORITY,
  type CertificateAuthority,
} from './modules/fleet/application/ports';
import { OperatorAccountCommands } from './modules/identity/application/operator-account-commands';
import {
  type OperatorLimitChange,
  OperatorLimits,
} from './modules/operator/application/operator-limits';
import { OperatorPrivacy } from './modules/operator/application/operator-privacy';
import { OperatorReports, systemEventLine } from './modules/operator/application/operator-reports';
import { OperatorSuspensions } from './modules/operator/application/operator-suspensions';
import { JOURNEY_HEADER, journeyLine } from './modules/operator/domain/journey';
import { USAGE_HEADER, usageLine } from './modules/operator/domain/usage';
import { OperatorOrganizationCommands } from './modules/organizations/application/operator-organization-commands';
import { BackupRecords } from './modules/privacy/application/backup-records';
import {
  ORGANIZATION_QUOTAS,
  type OrganizationQuota,
  overrideValue,
  ownedLimitValue,
} from './modules/quotas/domain/quota';

/** A command that cannot be read. Its message is the usage, never what was typed. */
export class OperatorUsageError extends Error {
  constructor(message = USAGE) {
    super(message);
    this.name = 'OperatorUsageError';
  }
}

export type OperatorCommand =
  | { readonly action: 'create'; readonly email: string }
  | { readonly action: 'reset-password'; readonly email: string }
  | {
      readonly action: 'account-suspend';
      readonly email: string;
      readonly reason: SuspensionReason;
    }
  | { readonly action: 'account-unsuspend'; readonly email: string }
  | { readonly action: 'account-export'; readonly email: string }
  | { readonly action: 'account-delete'; readonly email: string; readonly immediately: boolean }
  | {
      readonly action: 'account-limit';
      readonly email: string;
      readonly organizations: number | 'default';
    }
  | {
      readonly action: 'organization-create';
      readonly name: string;
      readonly slug: string;
      readonly owner: string;
      readonly id?: string;
    }
  | {
      readonly action: 'organization-suspend';
      readonly id: string;
      readonly reason: SuspensionReason;
    }
  | { readonly action: 'organization-unsuspend'; readonly id: string }
  | { readonly action: 'organization-export'; readonly id: string }
  | {
      readonly action: 'organization-delete';
      readonly id: string;
      /** The slug typed again; the command compares it with the organization's own. */
      readonly confirm: string;
      readonly immediately: boolean;
    }
  | {
      readonly action: 'organization-quota';
      readonly id: string;
      readonly quota: OrganizationQuota;
      readonly value: number | 'default';
    }
  | { readonly action: 'join-token'; readonly organizationId: string }
  | { readonly action: 'ca-fingerprint' }
  | { readonly action: 'usage-report'; readonly top?: number }
  | { readonly action: 'journey-report'; readonly since?: Date }
  | { readonly action: 'audit-system'; readonly since?: Date }
  | { readonly action: 'backup-started' }
  | { readonly action: 'backup-succeeded'; readonly run: string };

/**
 * A flag of a command: `--<name> <value>`, its value shown as `placeholder` in the usage. A
 * switch, such as `--now`, takes no value: present, it reads as `yes`.
 */
interface Flag {
  readonly name: string;
  readonly placeholder: string;
  /** The longest value accepted, in UTF-16 units. */
  readonly max: number;
  /** Optional flags come last, and are shown in brackets. */
  readonly optional?: true;
  readonly switch?: true;
}

/**
 * One command of the closed list: its two words, its flags in the order they must come, and how
 * its values become the command. `read` sees only values that are present, bounded and free of
 * control characters; it returns undefined, or throws an `OperatorUsageError` with words of its
 * own, for a value it refuses. Never echo a value in that message.
 */
interface CommandSyntax {
  readonly words: readonly [string, string];
  readonly flags: readonly Flag[];
  /** What the usage shows after the words, when the flags alone would mislead. */
  readonly synopsis?: string;
  readonly read: (values: Readonly<Partial<Record<string, string>>>) => OperatorCommand | undefined;
}

const EMAIL: Flag = { name: 'email', placeholder: '<address>', max: 256 };
const REASON: Flag = { name: 'reason', placeholder: '<code>', max: 16 };
const ID: Flag = { name: 'id', placeholder: '<id>', max: 36 };
/** A deletion's purge after the grace period, or with `--now` at the next backup that succeeds. */
const NOW: Flag = { name: 'now', placeholder: '', max: 0, optional: true, switch: true };
/** An organization's slug, as organizations are created with (`tenant-settings.ts`). */
const SLUG = /^[a-z][a-z0-9-]{0,39}$/;
/** A whole number, without a sign, a leading zero or an exponent. */
const COUNT = /^(0|[1-9][0-9]{0,15})$/;
/** A size: bytes, or with a binary unit, as the quotas' settings take it (SPEC 8.2). */
const SIZE = /^(0|[1-9][0-9]{0,15})(KiB|MiB|GiB|TiB)?$/;
const BYTE_UNITS: Readonly<Record<string, number>> = {
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
};
/** The quotas measured in bytes: their value may carry a unit. */
const SIZED: ReadonlySet<OrganizationQuota> = new Set(['registry', 'logs']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * RFC 3339: a date, or a date and a time with its offset. Hours 00 to 23, no leap second, and at
 * most three digits of a second: audit times are kept to the millisecond, and a finer cutoff
 * would be rounded silently.
 */
const TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;
/** The most organizations `usage report --top` lists. */
const MAX_TOP = 100_000;

/**
 * A value of a limit, checked by the rule of its quota (`check`), whose refusal names the bounds
 * and never the value: `default`, or a whole number within them.
 */
function limitOf(
  value: string,
  pattern: RegExp,
  check: (amount: number) => number | null,
): number | 'default' {
  if (value === 'default') return 'default';
  const unit = /[KMGT]iB$/.exec(value)?.[0] ?? '';
  const amount = pattern.test(value)
    ? Number(value.slice(0, value.length - unit.length)) * (BYTE_UNITS[unit] ?? 1)
    : Number.NaN;
  try {
    check(amount);
  } catch (error: unknown) {
    if (isDomainError(error)) throw new OperatorUsageError(error.message);
    throw error;
  }
  return amount;
}

/** The reason, or a refusal that lists the codes. */
function reasonOf(value: string | undefined): SuspensionReason {
  if (isSuspensionReason(value)) return value;
  throw new OperatorUsageError(`The reason is one of: ${SUSPENSION_REASONS.join(', ')}.`);
}

/** A time given as RFC 3339; a date alone is its midnight UTC. Undefined for any other text. */
function timeOf(value: string): Date | undefined {
  const match = TIME.exec(value);
  if (!match) return undefined;
  const time = new Date(value.length === 10 ? `${value}T00:00:00Z` : value);
  // A day the calendar does not have (February 30) would roll into the next month.
  const [, year, month, day] = match;
  return Number.isNaN(time.getTime()) ||
    new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDate() !== Number(day)
    ? undefined
    : time;
}

const SINCE: Flag = { name: 'since', placeholder: '<time>', max: 35, optional: true };

/** The optional `--since` of a report. */
function readSince(action: 'journey-report' | 'audit-system'): CommandSyntax['read'] {
  return ({ since }) => {
    if (since === undefined) return { action };
    const time = timeOf(since);
    return time ? { action, since: time } : undefined;
  };
}

/**
 * The closed list of commands. Another command is one more entry here, a member of
 * `OperatorCommand`, and its runner in RUNNERS, which the compiler then requires.
 */
const COMMANDS: readonly CommandSyntax[] = [
  {
    words: ['account', 'create'],
    flags: [EMAIL],
    read: ({ email = '' }) => ({ action: 'create', email }),
  },
  {
    words: ['account', 'reset-password'],
    flags: [EMAIL],
    read: ({ email = '' }) => ({ action: 'reset-password', email }),
  },
  {
    words: ['account', 'suspend'],
    flags: [EMAIL, REASON],
    read: ({ email = '', reason }) => ({
      action: 'account-suspend',
      email,
      reason: reasonOf(reason),
    }),
  },
  {
    words: ['account', 'unsuspend'],
    flags: [EMAIL],
    read: ({ email = '' }) => ({ action: 'account-unsuspend', email }),
  },
  {
    words: ['account', 'export'],
    flags: [EMAIL],
    read: ({ email = '' }) => ({ action: 'account-export', email }),
  },
  {
    words: ['account', 'delete'],
    flags: [EMAIL, { name: 'confirm', placeholder: '<address>', max: 256 }, NOW],
    read: ({ email = '', confirm, now }) => {
      // Typed twice, exactly: a slip in either names no account by accident.
      if (confirm !== email)
        throw new OperatorUsageError('--confirm must repeat the address given to --email.');
      return { action: 'account-delete', email, immediately: now !== undefined };
    },
  },
  {
    words: ['account', 'limit'],
    flags: [EMAIL, { name: 'organizations', placeholder: '<n|default>', max: 16 }],
    read: ({ email = '', organizations = '' }) => ({
      action: 'account-limit',
      email,
      organizations: limitOf(organizations, COUNT, ownedLimitValue),
    }),
  },
  {
    words: ['organization', 'create'],
    flags: [
      { name: 'name', placeholder: '<name>', max: 128 },
      { name: 'slug', placeholder: '<slug>', max: 64 },
      { name: 'owner', placeholder: '<address>', max: 256 },
      // An id chosen by the installer, so that a resumed run finds the organization again. A
      // tenant id, as every organization's: a UUIDv7.
      { name: 'id', placeholder: '<uuidv7>', max: 36, optional: true },
    ],
    read: ({ name = '', slug = '', owner = '', id }) =>
      id === undefined
        ? { action: 'organization-create', name, slug, owner }
        : isTenantId(id)
          ? { action: 'organization-create', name, slug, owner, id }
          : undefined,
  },
  {
    words: ['organization', 'suspend'],
    flags: [{ name: 'id', placeholder: '<id>', max: 36 }, REASON],
    read: ({ id = '', reason }) =>
      isTenantId(id) ? { action: 'organization-suspend', id, reason: reasonOf(reason) } : undefined,
  },
  {
    words: ['organization', 'unsuspend'],
    flags: [ID],
    read: ({ id = '' }) => (isTenantId(id) ? { action: 'organization-unsuspend', id } : undefined),
  },
  {
    words: ['organization', 'export'],
    flags: [ID],
    read: ({ id = '' }) => (isTenantId(id) ? { action: 'organization-export', id } : undefined),
  },
  {
    words: ['organization', 'delete'],
    flags: [ID, { name: 'confirm', placeholder: '<slug>', max: 40 }, NOW],
    read: ({ id = '', confirm = '', now }) =>
      isTenantId(id) && SLUG.test(confirm)
        ? { action: 'organization-delete', id, confirm, immediately: now !== undefined }
        : undefined,
  },
  {
    words: ['organization', 'quota'],
    // One quota a command, named by its flag: each is a change of its own, audited alone.
    flags: [
      ID,
      ...ORGANIZATION_QUOTAS.map((quota): Flag => ({
        name: quota,
        placeholder: '<value|default>',
        max: 24,
        optional: true,
      })),
    ],
    synopsis: '--id <id> --<quota> <value|default>',
    read: ({ id = '', ...values }) => {
      const given = ORGANIZATION_QUOTAS.filter((quota) => values[quota] !== undefined);
      if (!isTenantId(id) || given.length !== 1) return undefined;
      const quota = given[0];
      const value = limitOf(values[quota] ?? '', SIZED.has(quota) ? SIZE : COUNT, (amount) =>
        overrideValue(quota, amount),
      );
      return { action: 'organization-quota', id, quota, value };
    },
  },
  {
    words: ['server', 'join-token'],
    flags: [{ name: 'organization', placeholder: '<id>', max: 36 }],
    read: ({ organization = '' }) =>
      UUID.test(organization) ? { action: 'join-token', organizationId: organization } : undefined,
  },
  { words: ['server', 'ca-fingerprint'], flags: [], read: () => ({ action: 'ca-fingerprint' }) },
  {
    words: ['usage', 'report'],
    flags: [{ name: 'top', placeholder: '<n>', max: 6, optional: true }],
    read: ({ top }) => {
      if (top === undefined) return { action: 'usage-report' };
      const count = /^[1-9][0-9]*$/.test(top) ? Number(top) : 0;
      return count >= 1 && count <= MAX_TOP ? { action: 'usage-report', top: count } : undefined;
    },
  },
  { words: ['journey', 'report'], flags: [SINCE], read: readSince('journey-report') },
  { words: ['audit', 'system'], flags: [SINCE], read: readSince('audit-system') },
  // backup.sh runs these around each recorded backup (ADR 0037, section 8): a purge waits for a
  // backup that began after its request and succeeded. A success names its own run, which its
  // start answered: never another's.
  { words: ['backup', 'started'], flags: [], read: () => ({ action: 'backup-started' }) },
  {
    words: ['backup', 'succeeded'],
    flags: [{ name: 'run', placeholder: '<id>', max: 36 }],
    read: ({ run = '' }) => (UUID.test(run) ? { action: 'backup-succeeded', run } : undefined),
  },
];

function usageOf(command: CommandSyntax): string {
  const flags =
    command.synopsis ??
    command.flags
      .map((flag) => {
        const written = flag.switch ? `--${flag.name}` : `--${flag.name} ${flag.placeholder}`;
        return flag.optional ? `[${written}]` : written;
      })
      .join(' ');
  return ['  node main.js', ...command.words, ...(flags ? [flags] : [])].join(' ');
}

export const USAGE = [
  'Usage, on the server that runs the control plane:',
  ...COMMANDS.map(usageOf),
  'The password is read from standard input: typed without echo on a terminal, or the first line of a pipe.',
  "A join token is written to standard output only when it is not a terminal, such as the agent's token file.",
  'An export is written to standard output only when it is not a terminal: to a file, for the person who asked.',
  "A deletion takes the account's address again, or the organization's slug, with --confirm. It is purged after 7 days, or with --now at the next backup that succeeds; an organization's servers are removed with it, and their applications keep running.",
  `A quota is one of: ${ORGANIZATION_QUOTAS.join(', ')}. Its value is a whole number, registry and logs in bytes or with KiB, MiB, GiB or TiB; default gives back the installation's.`,
  `A reason is one of: ${SUSPENSION_REASONS.join(', ')}. A time is RFC 3339 to the millisecond, such as 2026-12-18T20:00:00Z, or a date.`,
].join('\n');

/**
 * The exit status of a failed command: 2 for a command that cannot be read, 3 when the account to
 * create already exists (an installer resuming its own run treats it as done), 1 otherwise.
 */
export function operatorExitCode(error: unknown): number {
  if (error instanceof OperatorUsageError) return 2;
  if (isDomainError(error) && error.code === 'account_exists') return 3;
  return 1;
}

/** Only the account commands that set a password read one. */
export function needsPassword(command: OperatorCommand): boolean {
  return command.action === 'create' || command.action === 'reset-password';
}

/** Longest password line accepted: the policy allows 128 characters, of four bytes at most. */
const MAX_PASSWORD_BYTES = 1024;
/** A control character: an address never holds one, and a terminal would act on it. */
const isControl = (character: string): boolean =>
  character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127;

/** A value given on the command line: present, bounded, and free of control characters. */
const plain = (value: string | undefined, max: number): value is string =>
  !!value && value.length <= max && !Array.from(value).some(isControl);

/**
 * The values of `rest`, read as the flags in their order, each followed by its value. Undefined
 * when anything else is there: a flag missing, repeated, out of order or unknown (`--password`),
 * a value missing or not plain, or a word left over.
 */
function readFlags(
  rest: readonly string[],
  flags: readonly Flag[],
): Record<string, string> | undefined {
  const values: Record<string, string> = {};
  let at = 0;
  for (const flag of flags) {
    if (rest[at] !== `--${flag.name}`) {
      if (flag.optional) continue;
      return undefined;
    }
    if (flag.switch) {
      values[flag.name] = 'yes';
      at += 1;
      continue;
    }
    const value = rest[at + 1];
    if (!plain(value, flag.max)) return undefined;
    values[flag.name] = value;
    at += 2;
  }
  return at === rest.length ? values : undefined;
}

/** Reads the arguments after `node main.js`. The list of commands is closed. */
export function parseOperatorCommand(argv: readonly string[]): OperatorCommand {
  const [group, verb, ...rest] = argv;
  const syntax = COMMANDS.find(
    (command) => command.words[0] === group && command.words[1] === verb,
  );
  const values = syntax && readFlags(rest, syntax.flags);
  const command = values && syntax.read(values);
  if (!command) throw new OperatorUsageError();
  return command;
}

type Input = Readable & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };

/**
 * Reads one password line. On a terminal it is typed without echo; from a pipe it is the first
 * line. Nothing of it is ever written to `prompt`.
 */
export async function readPassword(input: Input, prompt: Writable): Promise<Secret> {
  const terminal = input.isTTY === true && typeof input.setRawMode === 'function';
  if (terminal) {
    prompt.write('Password (input hidden): ');
    input.setRawMode?.(true);
  }
  try {
    const line = await firstLine(input, terminal);
    if (line.length === 0)
      throw new OperatorUsageError('A password is required on standard input.');
    return new Secret(line);
  } finally {
    if (terminal) {
      input.setRawMode?.(false);
      prompt.write('\n');
    }
    input.pause();
  }
}

/** The bytes up to the first line end, or to the end of the stream. */
function firstLine(input: Input, terminal: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let bytes: Buffer = Buffer.alloc(0);
    const finish = (error?: Error) => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
      if (error) reject(error);
      else {
        // Strict: a decoder that replaces what it cannot read with U+FFFD would set a password
        // other than the one typed, which no browser would ever send (a Latin-1 terminal sends
        // é as one byte). A leading U+FEFF is a character of the line, not a marker to drop.
        let line: string;
        try {
          line = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          reject(
            new OperatorUsageError(
              'The password is not UTF-8 text: set the terminal or the file to UTF-8.',
            ),
          );
          return;
        }
        resolve(line.replace(/\r$/, ''));
      }
    };
    const onEnd = () => {
      finish();
    };
    const onError = () => {
      finish(new OperatorUsageError('The password could not be read from standard input.'));
    };
    const onData = (chunk: Buffer | string) => {
      for (const byte of Buffer.from(chunk)) {
        if (byte === 0x0a || (terminal && byte === 0x0d)) {
          finish();
          return;
        }
        // Without echo the terminal sends control keys as bytes: Ctrl-C and Ctrl-D end the
        // command, and a backspace removes the last byte typed.
        if (terminal && (byte === 0x03 || byte === 0x04)) {
          finish(new OperatorUsageError('Cancelled.'));
          return;
        }
        if (terminal && (byte === 0x7f || byte === 0x08)) {
          bytes = withoutLastCharacter(bytes);
          continue;
        }
        if (bytes.length >= MAX_PASSWORD_BYTES) {
          finish(new OperatorUsageError('The password line is too long.'));
          return;
        }
        bytes = Buffer.concat([bytes, Buffer.from([byte])]);
      }
    };
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onError);
  });
}

/**
 * The bytes without their last code point. In UTF-8 a code point is one leading byte and up to
 * three continuation bytes (10xxxxxx): removing a single byte would leave a broken one, and so a
 * password other than the one typed. A letter typed as a base letter and a combining accent is
 * two code points: Backspace takes the accent, as the password rule counts them.
 */
function withoutLastCharacter(bytes: Buffer): Buffer {
  let end = bytes.length;
  while (end > 0 && ((bytes[end - 1] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, Math.max(0, end - 1));
}

/**
 * Writes a line and waits until it is handed over: the process exits right after. A write that
 * fails (a reader that closed its pipe) also emits `error` on the stream; unheard, that event ends
 * the process at once, before the caller decides what to do. It is heard here.
 */
export function writeLine(output: Writable, line: string): Promise<void> {
  return writeText(output, `${line}\n`);
}

/** Writes text as it is, such as a page of an export, and waits until it is handed over. */
function writeText(output: Writable, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = (error: Error): void => {
      reject(error);
    };
    output.once('error', failed);
    output.write(text, (error) => {
      if (error) {
        // The event may come after this callback: the listener stays for it.
        reject(error);
        return;
      }
      output.off('error', failed);
      resolve();
    });
  });
}

/**
 * Says what was done. The change is committed by then: when the line cannot be written where it
 * belongs, it goes to the other stream and the command still succeeded. Reporting a failure here
 * would send the operator after a fault that did not happen, with a password already changed.
 */
async function confirm(output: Writable, fallback: Writable, line: string): Promise<void> {
  try {
    await writeLine(output, line);
  } catch {
    await writeLine(fallback, line).catch(() => undefined);
  }
}

/** Said on the error stream when the application does not close cleanly after a command. */
export const UNCLEAN_CLOSE =
  'Warning: the command is done, but the control plane did not close its connections cleanly.';

/** How long that warning may hold the result back when its stream does not drain (SPEC 8). */
const WARNING_PATIENCE_MS = 2000;

/**
 * Writes a line nobody waits for: it never fails, and a pipe whose reader stopped reading holds
 * the result back for a short time only. A terminal takes its writes at once, or holds every
 * program that writes to it until it is resumed: nothing here changes that.
 */
async function warn(output: Writable, line: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const patience = new Promise<void>((done) => {
    timer = setTimeout(done, WARNING_PATIENCE_MS);
  });
  await Promise.race([writeLine(output, line).catch(() => undefined), patience]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Runs one command, then closes the application. The result is the command's own: a close that
 * fails turns neither a committed change into a failure nor a refusal into another error. After
 * a success it is said as a warning, without its cause, which may hold connection details.
 * After a refusal nothing is added: the reason of the refusal is what the operator needs.
 */
export async function runThenClose(
  app: INestApplicationContext,
  command: OperatorCommand,
  password: Secret | undefined,
  output: Writable,
  fallback: Writable,
): Promise<void> {
  try {
    await runOperatorCommand(app, command, password, output, fallback);
  } catch (error: unknown) {
    await app.close().catch(() => undefined);
    throw error;
  }
  await app.close().catch(() => warn(fallback, UNCLEAN_CLOSE));
}

/** What a runner may write to: its output, and the other stream when the output fails. */
interface OperatorIo {
  readonly password: Secret | undefined;
  readonly output: Writable;
  readonly fallback: Writable;
}
type Runner<A extends OperatorCommand['action']> = (
  app: INestApplicationContext,
  command: Extract<OperatorCommand, { action: A }>,
  io: OperatorIo,
) => Promise<void>;

/** The password read for a command that sets one; refused when none was. */
function passwordOf(io: OperatorIo): Secret {
  if (!io.password) throw new OperatorUsageError('A password is required on standard input.');
  return io.password;
}

const listed = (organizations: readonly { id: string; slug: string }[]): string =>
  organizations.map((organization) => `${organization.slug} (${organization.id})`).join(', ');

/**
 * Refused before anything is read or recorded: an export holds personal data, which would stay
 * on the screen and in its scrollback.
 */
function refuseTerminal(output: Writable): void {
  if ((output as Writable & { isTTY?: boolean }).isTTY === true)
    throw new OperatorUsageError(
      'An export holds personal data: send it to a file, for the person who asked, not to a terminal.',
    );
}

/**
 * Writes an export, page after page, to the output alone: a failed write fails the command, as a
 * report's does. Then says what was exported on the other stream, which nothing reads after it.
 */
async function writeExport(
  io: OperatorIo,
  text: AsyncIterable<string>,
  said: string,
): Promise<void> {
  for await (const page of text) await writeText(io.output, page);
  await warn(io.fallback, said);
}

/** When a deletion's purge comes (ADR 0037, section 8; SPEC 4). */
function purgeText(immediately: boolean, purgeAt: Date): string {
  return immediately
    ? 'Its purge is due now: it runs within the hour after the next backup that succeeds, or within the hour on an installation where no backup ever succeeded.'
    : `Its deletion can be cancelled until ${purgeAt.toISOString()}; then it is purged, once a backup that began after this request has succeeded.`;
}

/** A limit the operator set, and the one it replaced. */
function limitText(change: OperatorLimitChange): string {
  const own = (value: number | null): string =>
    value === null ? "the installation's" : String(value);
  return (
    `${change.limit === null ? 'unlimited' : String(change.limit)}, ` +
    `${change.override === null ? "the installation's" : 'its own'} (before: ${own(change.previous)})`
  );
}

/** What each command does, and the one line, or the lines, it writes. Never the password. */
const RUNNERS: { readonly [A in OperatorCommand['action']]: Runner<A> } = {
  create: async (app, command, io) => {
    // Refused before anything starts.
    const password = passwordOf(io);
    const created = await app.get(OperatorAccountCommands).create(command.email, password);
    await confirm(io.output, io.fallback, `Account created: ${created.email}`);
  },
  'reset-password': async (app, command, io) => {
    const password = passwordOf(io);
    const email = await app.get(OperatorAccountCommands).resetPassword(command.email, password);
    await confirm(
      io.output,
      io.fallback,
      `Password reset: ${email}. Its sessions and API tokens no longer work.`,
    );
  },
  'account-suspend': async (app, command, io) => {
    const done = await app.get(OperatorSuspensions).suspendAccount(command.email, command.reason);
    await confirm(
      io.output,
      io.fallback,
      `Account suspended: ${done.email} (${command.reason}). Its sessions and API tokens are refused until it is unsuspended.` +
        (done.organizations.length
          ? ` Organizations suspended with it: ${listed(done.organizations)}.`
          : ''),
    );
  },
  'account-unsuspend': async (app, command, io) => {
    const done = await app.get(OperatorSuspensions).unsuspendAccount(command.email);
    const still = done.organizations.filter((organization) => organization.suspended);
    const ended = done.organizations.filter((organization) => !organization.suspended);
    await confirm(
      io.output,
      io.fallback,
      `Account unsuspended: ${done.email}. Its sessions and API tokens work again.` +
        (ended.length ? ` Organizations unsuspended with it: ${listed(ended)}.` : '') +
        (still.length ? ` Still suspended on their own: ${listed(still)}.` : ''),
    );
  },
  'organization-create': async (app, command, io) => {
    const owner = await app.get(OperatorAccountCommands).activeAccountId(command.owner);
    const organization = await app
      .get(OperatorOrganizationCommands)
      .create({ name: command.name, slug: command.slug }, owner, new Date(), command.id);
    await confirm(io.output, io.fallback, `Organization created: ${organization.id}`);
  },
  'organization-suspend': async (app, command, io) => {
    const done = await app.get(OperatorSuspensions).suspendOrganization(command.id, command.reason);
    await confirm(
      io.output,
      io.fallback,
      `Organization suspended: ${listed([done])} (${command.reason}). Its queued deployments are cancelled; what runs keeps running.`,
    );
  },
  'account-export': async (app, command, io) => {
    refuseTerminal(io.output);
    const exported = await app.get(OperatorPrivacy).exportAccount(command.email);
    await writeExport(io, exported.text, `Account exported: ${exported.email}.`);
  },
  'account-delete': async (app, command, io) => {
    const done = await app.get(OperatorPrivacy).deleteAccount(command.email, command.immediately);
    await confirm(
      io.output,
      io.fallback,
      `Account deletion requested: ${done.email}. Its sessions, API tokens and links have ended. ` +
        purgeText(command.immediately, done.purgeAt),
    );
  },
  'account-limit': async (app, command, io) => {
    const done = await app.get(OperatorLimits).limitAccount(command.email, command.organizations);
    await confirm(
      io.output,
      io.fallback,
      `Organizations ${done.email} may own: ${limitText(done)}.`,
    );
  },
  'organization-unsuspend': async (app, command, io) => {
    const done = await app.get(OperatorSuspensions).unsuspendOrganization(command.id);
    await confirm(
      io.output,
      io.fallback,
      done.suspended
        ? `Organization ${listed([done])}: its own suspension ended. It stays suspended with the account that alone owns it.`
        : `Organization unsuspended: ${listed([done])}.`,
    );
  },
  'organization-export': async (app, command, io) => {
    refuseTerminal(io.output);
    const exported = await app.get(OperatorPrivacy).exportOrganization(command.id);
    await writeExport(
      io,
      exported.text,
      `Organization exported: ${listed([{ id: command.id, slug: exported.slug }])}.`,
    );
  },
  'organization-delete': async (app, command, io) => {
    const done = await app
      .get(OperatorPrivacy)
      .deleteOrganization(command.id, command.confirm, command.immediately);
    const servers = done.servers.map((server) => `${server.name} (${server.id})`).join(', ');
    await confirm(
      io.output,
      io.fallback,
      `Organization deletion requested: ${listed([{ id: command.id, slug: done.slug }])}. ` +
        'Its queued deployments are cancelled, and only its owners can still read it. ' +
        (servers ? `Servers removed: ${servers}; their applications keep running there. ` : '') +
        purgeText(command.immediately, done.purgeAt),
    );
  },
  'organization-quota': async (app, command, io) => {
    const done = await app.get(OperatorLimits).setQuota(command.id, command.quota, command.value);
    await confirm(
      io.output,
      io.fallback,
      `Quota ${command.quota} of ${listed([{ id: command.id, slug: done.slug }])}: ${limitText(done)}.`,
    );
  },
  'join-token': async (app, command, io) => {
    // Refused before a token exists: a secret on a terminal stays on the screen and in scrollback.
    if ((io.output as Writable & { isTTY?: boolean }).isTTY === true)
      throw new OperatorUsageError(
        "The join token is a secret: send it to a file, such as the agent's token file, not to a terminal.",
      );
    const issued = await app
      .get(IssueJoinToken)
      .execute({ organizationId: command.organizationId, actor: OPERATOR_ACTOR });
    // Never to the other stream, which may be a terminal: an unwritten token expires unused.
    await writeLine(io.output, issued.value.expose());
  },
  'ca-fingerprint': async (app, _command, io) => {
    const ca = app.get<CertificateAuthority>(CERTIFICATE_AUTHORITY);
    await confirm(io.output, io.fallback, await ca.caFingerprint());
  },
  // The reports change nothing: their lines go to the output alone, and a failed write fails them.
  'usage-report': async (app, command, io) => {
    const rows = await app.get(OperatorReports).usage(command.top);
    await writeLine(io.output, USAGE_HEADER);
    for (const row of rows) await writeLine(io.output, usageLine(row));
  },
  'journey-report': async (app, command, io) => {
    const journeys = await app.get(OperatorReports).journeys(command.since);
    await writeLine(io.output, JOURNEY_HEADER);
    for (const journey of journeys) await writeLine(io.output, journeyLine(journey));
  },
  'audit-system': async (app, command, io) => {
    for await (const event of app.get(OperatorReports).systemEvents(command.since))
      await writeLine(io.output, systemEventLine(event));
  },
  // The backup's timer runs these, through backup.sh (ADR 0037, section 8).
  // backup.sh reads the run's id from this line: keep its form.
  'backup-started': async (app, _command, io) => {
    const run = await app.get(BackupRecords).started(OPERATOR_ACTOR);
    await confirm(
      io.output,
      io.fallback,
      `Backup run ${run.id} started at ${run.startedAt.toISOString()}.`,
    );
  },
  'backup-succeeded': async (app, command, io) => {
    const startedAt = await app.get(BackupRecords).succeeded(command.run, OPERATOR_ACTOR);
    // Unknown, marked already, or older than a day: no archive of this run is being stored.
    if (!startedAt)
      throw new ConflictError(
        'backup_run_unknown',
        'No run of the last day with this id waits for its success: nothing was marked as succeeded.',
      );
    await confirm(
      io.output,
      io.fallback,
      `Backup run ${command.run} succeeded; it started at ${startedAt.toISOString()}.`,
    );
  },
};

/**
 * Runs one command and writes what it did on `output`, or on `fallback` when `output` cannot
 * take a change's line. Never the password.
 */
export async function runOperatorCommand(
  app: INestApplicationContext,
  command: OperatorCommand,
  password: Secret | undefined,
  output: Writable,
  fallback: Writable,
): Promise<void> {
  // Each runner takes its own command: the table is keyed by the action it reads.
  const run = RUNNERS[command.action] as (
    app: INestApplicationContext,
    command: OperatorCommand,
    io: OperatorIo,
  ) => Promise<void>;
  await run(app, command, { password, output, fallback });
}
