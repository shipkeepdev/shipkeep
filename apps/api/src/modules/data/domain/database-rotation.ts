import type { StepOutcome } from '../../deployments/domain/pipeline';

import { walk } from './database-plan';

/** An application whose containers have, or are about to get, the login of a database. */
export interface DatabaseUser {
  readonly id: string;
  readonly name: string;
  /**
   * When the oldest of its placed replicas that refer to the database was placed; null without
   * one. A container made later has the login given then, whatever its deployment did since.
   */
  readonly replicasSince: Date | null;
  /** A deployment of it is under way, or puts its previous release back. */
  readonly deploying: boolean;
  /** Its last deployment asked by a rotation. */
  readonly rotation: { readonly startedAt: Date; readonly error: string | null } | null;
}

export interface RotationContext {
  readonly startedAt: Date;
  /** After a leak: the old password goes first, and the applications lose their connections. */
  readonly cuts: boolean;
  readonly logins: {
    /** A new one that no container gets yet: the engine may not know it. */
    readonly pending: boolean;
    /** Since when containers get the one in use. */
    readonly givenFrom: Date;
    /** One that a rotation replaced, which the engine still accepts. */
    readonly old: boolean;
  };
  readonly users: readonly DatabaseUser[];
  /** Why an application cannot be deployed again now, by id. */
  readonly refused: ReadonlyMap<string, string>;
  readonly steps: ReadonlyMap<string, StepOutcome>;
}

export type RotationDecision =
  | { readonly kind: 'wait' }
  /** Make the engine accept exactly these: all of them, the newest, or the one in use. */
  | { readonly kind: 'ask'; readonly key: string; readonly logins: 'all' | 'newest' | 'current' }
  /** The engine takes the new one: containers made from now on get it. */
  | { readonly kind: 'give' }
  | { readonly kind: 'deploy'; readonly applications: readonly string[] }
  /** The engine refuses the old one: it can be forgotten. */
  | { readonly kind: 'retired' }
  /** Without a failure, only the new password works. */
  | { readonly kind: 'settle'; readonly failure: string | null };

/** The keys of the step that removes the old login. */
const RETIRE = 'retire:';

/**
 * The next thing a rotation needs (ADR 0038, section 4). The engine accepts both passwords, then
 * each application whose containers have the old one is deployed again, then the old one goes: no
 * application loses a connection. One that cannot be deployed keeps the old password alive, and
 * the next rotation goes on from there. A pure function of what was observed, as `planDatabase`.
 */
export function planRotation(context: RotationContext, now: Date): RotationDecision {
  const { cuts, logins, users, steps, startedAt } = context;
  const set = walk({ steps, startedAt }, ['configure'], '', now);
  if (set.kind === 'wait') return set;
  if (set.kind === 'ask') return { kind: 'ask', key: set.key, logins: cuts ? 'newest' : 'all' };
  if (set.failure !== null)
    return {
      kind: 'settle',
      failure: cuts
        ? `The new password was not set, or its server did not say so. ${set.failure} Rotate it again.`
        : `The new password was not set, and the current one still works. ${set.failure}`,
    };
  if (logins.pending) return { kind: 'give' };

  const outdated = users.filter(
    ({ replicasSince }) => replicasSince !== null && replicasSince < logins.givenFrom,
  );
  const asked = (user: DatabaseUser) => user.rotation && user.rotation.startedAt >= startedAt;
  const applications = outdated
    .filter((user) => !user.deploying && !asked(user) && !context.refused.has(user.id))
    .map(({ id }) => id);
  if (applications.length) return { kind: 'deploy', applications };
  // Also one that does not serve yet: its containers may have been made with the old password.
  if (users.some(({ deploying }) => deploying)) return { kind: 'wait' };
  if (outdated.length) return { kind: 'settle', failure: incomplete(context, outdated) };
  if (!logins.old) return { kind: 'settle', failure: null };

  const since = steps.get(`${RETIRE}configure`)?.endedAt ?? now;
  const retired = walk({ steps, startedAt: since }, ['configure'], RETIRE, now);
  if (retired.kind === 'wait') return retired;
  if (retired.kind === 'ask') return { kind: 'ask', key: retired.key, logins: 'current' };
  if (retired.failure === null) return { kind: 'retired' };
  return {
    kind: 'settle',
    failure: `The previous password was not removed, and still works. ${retired.failure} Rotate again to remove it.`,
  };
}

function incomplete({ cuts, refused }: RotationContext, outdated: readonly DatabaseUser[]): string {
  const names = outdated.map(({ id, name, rotation }) => {
    const why = refused.get(id) ?? rotation?.error;
    return why ? `${name} (${why})` : name;
  });
  return cuts
    ? `The previous password no longer works, and these applications still use it: ${names.join(', ')}. Deploy them.`
    : `The previous password still works, since these applications use it: ${names.join(', ')}. Deploy them, then rotate again to remove it.`;
}
