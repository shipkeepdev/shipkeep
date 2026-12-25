import type { NodeReachability, Pairing, PairingServer } from './fleet-api';
import { closedTitle, silentPorts } from './server-reach';
import type { Text } from './server-view';

/** What the "Add a server" card is about (ADR 0043). */
export type PairingStage = 'command' | 'presents' | 'installing' | 'joined' | 'over';

export interface PairingView {
  readonly stage: PairingStage;
  readonly title: Text;
  /** Those that presented themselves and wait for an answer. */
  readonly waiting: readonly PairingServer[];
  /** The one that was accepted, whatever became of it. */
  readonly accepted: PairingServer | null;
}

const PRESENT: Readonly<Record<number, string>> = {
  1: 'A server presents itself',
  2: 'Two servers present themselves',
};

export function pairingView(pairing: Pairing | null): PairingView {
  const servers = pairing?.servers ?? [];
  const waiting = servers.filter(({ state }) => state === 'waiting');
  const accepted = servers.find(({ state }) => state === 'confirmed') ?? null;
  const name = { name: accepted?.name ?? '' };
  if (accepted?.nodeId)
    return { stage: 'joined', title: { t: '{name} is ready', values: name }, waiting, accepted };
  if (pairing?.state === 'ended' || pairing?.state === 'expired')
    return { stage: 'over', title: { t: 'This command is over' }, waiting, accepted };
  if (accepted)
    return {
      stage: 'installing',
      title: { t: 'Installing {name}', values: name },
      waiting,
      accepted,
    };
  if (waiting.length)
    return {
      stage: 'presents',
      title: { t: PRESENT[waiting.length] ?? 'Several servers present themselves' },
      waiting,
      accepted,
    };
  return { stage: 'command', title: { t: 'Add a server' }, waiting, accepted };
}

/** Why a pairing is over, and what stays on the server. */
export function overReason(pairing: Pairing): Text {
  const began = pairing.servers.find(({ step }) => step !== null);
  if (pairing.state === 'expired')
    return began
      ? {
          t: 'The hour to install {name} is over. What is already installed stays, and another command goes on from there.',
          values: { name: began.name ?? '' },
        }
      : { t: 'Its hour is over. Nothing was installed.' };
  // A server that was refused lost the name chosen for it: it goes by its own.
  if (began)
    return {
      t: 'You refused {name}. Its installation stops, and what is already installed stays.',
      values: { name: began.facts.hostname },
    };
  return pairing.attemptsLeft
    ? { t: 'You refused what answered it. Nothing was installed.' }
    : { t: 'Five codes were wrong, so it no longer works. Nothing was installed.' };
}

export interface PairingRow {
  readonly state: 'done' | 'now' | 'stopped' | 'todo' | 'warning';
  readonly text: Text;
  readonly detail?: Text;
  /** An address or a path, after the detail. */
  readonly code?: string;
}

const STEPS = [
  { step: 'docker', name: 'Docker', stopped: 'The installation stopped at Docker' },
  {
    step: 'caddy',
    name: 'Caddy, which serves your sites over HTTPS',
    stopped: 'The installation stopped at Caddy',
  },
  {
    step: 'builds',
    name: 'The tools that build your applications',
    stopped: 'The installation stopped at the tools that build your applications',
  },
  { step: 'agent', name: 'The agent connects', stopped: 'The installation stopped at the agent' },
] as const;

/**
 * The installation of an accepted server, step by step. `log` is where its script writes, on a server
 * that has no terminal to look at.
 */
export function installationRows({ step, stopped }: PairingServer, log?: string): PairingRow[] {
  // The installer asks every few seconds: until it says so, it is about to begin.
  const at = Math.max(
    0,
    STEPS.findIndex((one) => one.step === step),
  );
  return [
    { state: 'done', text: { t: 'Server accepted' } },
    ...STEPS.map((one, index): PairingRow => {
      if (index !== at) return { state: index < at ? 'done' : 'todo', text: { t: one.name } };
      return stopped
        ? {
            state: 'stopped',
            text: { t: one.stopped },
            ...(log
              ? { detail: { t: 'Its log says why:' }, code: log }
              : {
                  detail: {
                    t: 'Its terminal says why. Once that is settled, run the same command again: it goes on from here, without another confirmation.',
                  },
                }),
          }
        : { state: 'now', text: { t: one.name } };
    }),
  ];
}

/** Whether visitors reach a server that joined. `reach` is undefined while it is asked. */
export function reachRow(
  reach: NodeReachability | null | undefined,
  address: string | null,
): PairingRow {
  if (reach === undefined)
    return { state: 'now', text: { t: 'Checking that the internet reaches it' } };
  if (reach?.state === 'reached')
    return {
      state: 'done',
      text: { t: 'Reached from the internet, on ports 80 and 443' },
      ...(address ? { detail: { t: address } } : {}),
    };
  if (reach?.state === 'closed')
    return {
      state: 'warning',
      text: { t: closedTitle(silentPorts(reach)) },
      detail: {
        t: 'A firewall is the likely cause, most often the provider’s. Open TCP ports 80 and 443 there, then check again. Until then your applications run, but nobody reaches them.',
      },
    };
  if (reach?.state === 'not_asked')
    return {
      state: 'todo',
      text: { t: 'Not checked from the internet' },
      detail: { t: 'It has no public address. Its page takes one.' },
    };
  return {
    state: 'todo',
    text: { t: 'Not checked from the internet' },
    detail: { t: 'The check did not finish; try again in a moment' },
  };
}
