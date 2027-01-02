import { AMBER, GREEN, GREY, RED, type Status } from '../dashboard/format';
import { ago, DAY } from '../data/backup-view';
import { deploymentError } from '../delivery/deployment-error';
import { type Text } from '../delivery/deployment-view';

import { type ApplicationLoss, type ServerLoss } from './map-api';
import { type Address, type Health, type Service } from './map-model';

/** What would happen to one service, on its card. */
export interface ServiceLoss {
  readonly status: Status;
  /** Empty for a service that nothing would touch. */
  readonly reasons: readonly Text[];
  readonly touched: boolean;
  /** It would not answer any more. */
  readonly stops: boolean;
}

export interface Lost {
  readonly id: string;
  readonly name: string;
  readonly text: Text;
}

/** One address, and what whoever opens it would find. */
export interface Visited {
  readonly address: Address;
  readonly outcome: 'answers' | 'weakened' | 'stops' | 'already';
  readonly text: Text | null;
}

/** Something to do, and why it is not simpler. */
export interface Step {
  readonly text: Text;
  readonly detail?: Text;
}

/** What would happen without a server, in words: the cards, then the three lists under the map. */
export interface LossView {
  readonly services: ReadonlyMap<string, ServiceLoss>;
  readonly visitors: readonly Visited[];
  readonly stopped: number;
  /** The addresses that answer now: what stops is counted among them. */
  readonly answering: number;
  readonly lost: readonly Lost[];
  readonly steps: readonly Step[];
  readonly advice: {
    readonly text: Text;
    /** The page where its backups are set, when that is what to do. */
    readonly link: readonly string[] | null;
  } | null;
}

const HOUR = 3_600_000;
const ANSWERS: ReadonlySet<Health> = new Set(['online', 'partial', 'unknown']);
const UNTOUCHED: ServiceLoss = {
  status: { label: 'not affected', color: GREY },
  reasons: [],
  touched: false,
  stops: false,
};

/** What is lost of some data, from its last backup: an age, in the one unit a person reads. */
function lostSince(at: string | null, now: number): Text {
  if (at === null) return { t: 'everything: there is no backup' };
  const { t, values } = ago(at, now);
  return { t: LOST_SINCE.get(t) ?? t, ...(values ? { values } : {}) };
}
const LOST_SINCE: ReadonlyMap<string, string> = new Map([
  ['just now', 'less than one minute of data'],
  ['{n} min ago', 'up to {n} min of data'],
  ['{n} h ago', 'up to {n} h of data'],
  ['{n} d ago', 'up to {n} d of data'],
]);
const CARD_LOST: ReadonlyMap<string, string> = new Map([
  ['everything: there is no backup', 'No backup: everything is lost'],
  ['less than one minute of data', 'Less than one minute of data lost'],
  ['up to {n} min of data', 'Up to {n} min of data lost'],
  ['up to {n} h of data', 'Up to {n} h of data lost'],
  ['up to {n} d of data', 'Up to {n} d of data lost'],
]);

/** The names a sentence gives before "and 2 more": it stays short, whatever there is. */
const SHOWN = 3;
function named(
  names: readonly string[],
  t: string,
  andMore: string,
  values: Readonly<Record<string, string>>,
): Text {
  const more = names.length - SHOWN;
  return more > 0
    ? { t: andMore, values: { ...values, names: names.slice(0, SHOWN).join(', '), more } }
    : { t, values: { ...values, names: { names } } };
}

export function serverLossView(
  loss: ServerLoss,
  all: readonly Service[],
  now = Date.now(),
): LossView {
  const server = loss.server.name;
  const byId = new Map(all.map((one) => [one.id, one]));
  const nameOf = (id: string) => byId.get(id)?.name ?? '';
  const hit = new Map(loss.applications.map((one) => [one.id, one]));
  const lostDatabases = new Map(loss.databases.map((one) => [one.id, one]));
  const volumes = new Map(loss.volumes.map((one) => [one.id, one]));
  const stops = (id: string) => hit.get(id)?.running === 0;

  const reasons = (one: Service, now: ApplicationLoss | undefined): readonly Text[] => {
    const found: Text[] = [];
    const replicas = one.servers.reduce((sum, each) => sum + each.replicas, 0);
    if (now && now.running > 0 && now.running < replicas)
      found.push({
        t: '{n} of {replicas} replicas left',
        values: { n: now.running, replicas },
      });
    for (const id of now?.volumes ?? [])
      found.push({
        t: 'Its volume {name} is on {server}',
        values: { name: volumes.get(id)?.name ?? '', server },
      });
    const databases = (now?.databases ?? []).map(nameOf);
    if (databases.length === 1)
      found.push({
        t: 'Its database {name} is on {server}',
        values: { name: databases[0], server },
      });
    else if (databases.length)
      found.push({
        t: 'Its databases {names} are on {server}',
        values: { names: { names: databases }, server },
      });
    if (now?.running === 0 && found.length === 0)
      found.push({ t: 'It runs only on {server}', values: { server } });
    // Only the first step: what an application does without another is its own business.
    for (const { id, name } of one.uses)
      if (stops(id)) found.push({ t: '{name} no longer answers', values: { name } });
    return found;
  };

  const services = new Map<string, ServiceLoss>();
  for (const one of all) {
    if (one.kind === 'database') {
      const lost = lostDatabases.get(one.id);
      if (!lost) services.set(one.id, UNTOUCHED);
      else {
        const text = lostSince(lost.lastBackupAt, now);
        services.set(one.id, {
          status: { label: 'offline', color: RED, pulse: 'flat' },
          reasons: [{ ...text, t: CARD_LOST.get(text.t) ?? text.t }],
          touched: true,
          stops: true,
        });
      }
      continue;
    }
    const after = hit.get(one.id);
    const why = reasons(one, after);
    if (!after && why.length === 0) services.set(one.id, UNTOUCHED);
    else if (stops(one.id))
      services.set(one.id, {
        status: { label: 'offline', color: RED, pulse: 'flat' },
        reasons: why,
        touched: true,
        stops: true,
      });
    else
      services.set(one.id, {
        status: why.length
          ? { label: 'weakened', color: AMBER, pulse: 'beats' }
          : { label: 'stays online', color: GREEN, pulse: 'beats' },
        reasons: why.length ? why : [{ t: 'Its other replicas are enough' }],
        touched: true,
        stops: false,
      });
  }

  const visitors = all.flatMap((one) =>
    one.addresses.map((address): Visited => {
      const after = services.get(one.id) ?? UNTOUCHED;
      if (!ANSWERS.has(one.health))
        return { address, outcome: 'already', text: { t: 'does not answer already' } };
      if (after.stops) return { address, outcome: 'stops', text: { t: 'no longer answers' } };
      const without = [
        ...(hit.get(one.id)?.databases ?? []).map(nameOf),
        ...one.uses.filter(({ id }) => stops(id)).map(({ name }) => name),
      ];
      return without.length
        ? {
            address,
            outcome: 'weakened',
            text: { t: 'answers, without {names}', values: { names: { names: without } } },
          }
        : { address, outcome: 'answers', text: null };
    }),
  );

  const lost: Lost[] = [
    ...loss.databases.map(({ id, lastBackupAt }) => ({
      id,
      name: nameOf(id),
      text: lostSince(lastBackupAt, now),
    })),
    ...loss.volumes.map(({ id, name, applicationId, lastBackupAt }) => ({
      id,
      name: [applicationId && nameOf(applicationId), name].filter(Boolean).join(' · '),
      text: lostSince(lastBackupAt, now),
    })),
  ];

  return {
    services,
    visitors,
    stopped: visitors.filter(({ outcome }) => outcome === 'stops').length,
    answering: visitors.filter(({ outcome }) => outcome !== 'already').length,
    lost,
    steps: stepsBack(loss, all),
    advice: advice(loss, byId, now),
  };
}

/** What to do, in the order that works: the data, then what reads it, then the addresses. */
function stepsBack(loss: ServerLoss, all: readonly Service[]): readonly Step[] {
  const server = loss.server.name;
  const byId = new Map(all.map((one) => [one.id, one]));
  const nameOf = (id: string) => byId.get(id)?.name ?? '';
  const steps: Step[] = [];
  const add = (text: Text) => steps.push({ text });
  const saved = loss.databases.filter((one) => one.lastBackupAt !== null);
  const bare = loss.databases.filter((one) => one.lastBackupAt === null);
  if (saved.length)
    add(
      named(
        saved.map(({ id }) => nameOf(id)),
        'Restore {names} on another server, from the last backup',
        'Restore {names} and {more} more on another server, from the last backup',
        {},
      ),
    );
  if (bare.length)
    add(
      named(
        bare.map(({ id }) => nameOf(id)),
        'Create {names} again, empty',
        'Create {names} and {more} more again, empty',
        {},
      ),
    );
  // Those that would go to the same servers go in one step.
  const going = new Map<string, string[]>();
  for (const { id, recovery, servers } of loss.applications)
    if (recovery === 'redeploy' && servers.length) {
      const where = servers.map(({ name }) => name).join(', ');
      going.set(where, [...(going.get(where) ?? []), nameOf(id)]);
    }
  const volumes = new Map(loss.volumes.map((one) => [one.id, one]));
  for (const { id, recovery, volumes: mounted } of loss.applications)
    if (recovery === 'restore') {
      const held = mounted.flatMap((one) => volumes.get(one) ?? []);
      add({
        t: held.some(({ lastBackupAt }) => lastBackupAt !== null)
          ? 'Restore the files of {name} on another server, then deploy it'
          : 'Deploy {name} on another server, without its files',
        values: { name: nameOf(id) },
      });
    }
  for (const [servers, names] of going)
    add(
      named(
        names,
        'Deploy {names} again: there is room on {servers}',
        'Deploy {names} and {more} more again: there is room on {servers}',
        { servers },
      ),
    );
  for (const { id, recovery, refusal, state } of loss.applications)
    if (recovery === 'refused' && state === 'maintenance')
      add({
        t: 'End the maintenance of {name}, then deploy it again',
        values: { name: nameOf(id) },
      });
    else if (recovery === 'refused')
      steps.push({
        text: {
          t: 'Make room for {name}: no other server takes it now',
          values: { name: nameOf(id) },
        },
        ...(refusal ? { detail: deploymentError(refusal) } : {}),
      });
  // Nothing says where the records point: that is what to check.
  const hit = new Set(loss.applications.map(({ id }) => id));
  const hostnames = all
    .filter(({ id, servers }) => hit.has(id) && servers.some(({ id: on }) => on === loss.server.id))
    .flatMap(({ addresses }) => addresses.filter(({ automatic }) => !automatic))
    .map(({ hostname }) => hostname);
  if (hostnames.length)
    add(
      named(
        hostnames,
        'Check the DNS of {names}: it must no longer lead to {server}',
        'Check the DNS of {names} and {more} more: it must no longer lead to {server}',
        { server },
      ),
    );
  return steps;
}

/** The one change that would help most, and never one that is already made. */
function advice(
  loss: ServerLoss,
  byId: ReadonlyMap<string, Service>,
  now: number,
): LossView['advice'] {
  const data = [
    ...loss.databases.map(({ id, lastBackupAt }) => ({
      name: byId.get(id)?.name ?? '',
      link: byId.get(id)?.link,
      lastBackupAt,
    })),
    ...loss.volumes.flatMap(({ name, applicationId, lastBackupAt }) => {
      const owner = applicationId ? byId.get(applicationId) : undefined;
      return owner ? [{ name: `${owner.name} · ${name}`, link: owner.link, lastBackupAt }] : [];
    }),
  ];
  const age = (at: string | null) => (at === null ? Infinity : now - Date.parse(at));
  const worst = data.reduce<(typeof data)[number] | null>(
    (found, one) => (!found || age(one.lastBackupAt) > age(found.lastBackupAt) ? one : found),
    null,
  );
  if (worst?.link && age(worst.lastBackupAt) > 2 * HOUR)
    return {
      text: {
        t:
          worst.lastBackupAt === null
            ? 'Backing up {name} is what would help most: without a backup it never comes back.'
            : age(worst.lastBackupAt) > DAY * 2
              ? 'The last backup of {name} is old: backing it up every day would bring the loss down to one day at most.'
              : 'Backing up {name} every hour would bring the loss down to one hour at most.',
        values: { name: worst.name },
      },
      link: worst.link,
    };
  // One with volumes runs on one server alone (ADR 0038): a second replica is refused.
  const alone = loss.applications.find(
    ({ id, running, recovery }) =>
      running === 0 && recovery === 'redeploy' && !byId.get(id)?.volumes.length,
  );
  if (alone)
    return {
      text: {
        t: 'With a second replica on another server, {name} would go on answering.',
        values: { name: byId.get(alone.id)?.name ?? '' },
      },
      link: null,
    };
  return null;
}
