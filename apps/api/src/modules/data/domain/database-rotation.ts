import type { RedeployRefusal } from '../../deployments/domain/databases';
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
  readonly redeploy: { readonly startedAt: Date; readonly error: string | null } | null;
}

/** What is left of a rotation that did not finish. */
export const ROTATION_PROBLEMS = [
  // The engine did not take the new password: the current one works.
  'password_not_set',
  // After a leak, its server did not say whether it did.
  'password_unknown',
  // The old password works, since these applications use it.
  'applications_left',
  // After a leak, it does not, and these applications still use it.
  'applications_cut',
  // No application uses it, and the engine did not remove it.
  'old_password_kept',
] as const;
/** Why an application still uses the old password. */
export const ROTATION_REASONS = ['deployment_failed', 'maintenance', 'quota', 'other'] as const;
/** What `rotationFailure` says in words, for an interface in another language. */
export interface RotationProblem {
  readonly code: (typeof ROTATION_PROBLEMS)[number];
  readonly applications: readonly {
    readonly name: string;
    readonly reason: (typeof ROTATION_REASONS)[number];
  }[];
  /** What its server answered, as a failed start says it; null for the applications' codes. */
  readonly detail: string | null;
}

/** A problem as stored; null when it is none of those this release writes. */
export function rotationProblem(value: unknown): RotationProblem | null {
  if (typeof value !== 'object' || value === null) return null;
  const { code, applications, detail } = value as Record<string, unknown>;
  const known = ROTATION_PROBLEMS.find((candidate) => candidate === code);
  if (!known) return null;
  return {
    code: known,
    applications: (Array.isArray(applications) ? (applications as unknown[]) : []).flatMap(
      (entry) => {
        const { name, reason } = (entry ?? {}) as Record<string, unknown>;
        return typeof name === 'string'
          ? [{ name, reason: ROTATION_REASONS.find((one) => one === reason) ?? 'other' }]
          : [];
      },
    ),
    detail: typeof detail === 'string' ? detail : null,
  };
}

export interface RotationContext {
  readonly startedAt: Date;
  /** After a leak: the old password goes first, and the applications lose their connections. */
  readonly cuts: boolean;
  /**
   * The server still works for the rotation this one took the place of. It may make the engine accept
   * the old password again, and the order of two actions is the server's: this one waits for it.
   */
  readonly replaces: boolean;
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
  readonly refused: ReadonlyMap<string, RedeployRefusal>;
  readonly steps: ReadonlyMap<string, StepOutcome>;
  /**
   * Where the engine changes no login while a backup reads the database: whether one does now, and when
   * the last one ended. Left out elsewhere, where both go on together.
   */
  readonly copy?: { readonly underway: boolean; readonly endedAt: Date | null } | undefined;
}

export type RotationDecision =
  | { readonly kind: 'wait' }
  /** The old password goes first: the backup that keeps it is given up. */
  | { readonly kind: 'give_up_copy' }
  /** Make the engine accept exactly these: all of them, the newest, or the one in use. */
  | { readonly kind: 'ask'; readonly key: string; readonly logins: 'all' | 'newest' | 'current' }
  /** The engine takes the new one: containers made from now on get it. */
  | { readonly kind: 'give' }
  | { readonly kind: 'deploy'; readonly applications: readonly string[] }
  /** The engine refuses the old one: it can be forgotten. */
  | { readonly kind: 'retired' }
  /** Without a failure, only the new password works. */
  | { readonly kind: 'settle'; readonly failure: null }
  | { readonly kind: 'settle'; readonly failure: string; readonly problem: RotationProblem };

/** The keys of the step that removes the old login. */
const RETIRE = 'retire:';

/**
 * The next thing a rotation needs (ADR 0038, section 4). The engine accepts both passwords, then
 * each application whose containers have the old one is deployed again, then the old one goes: no
 * application loses a connection. One that cannot be deployed keeps the old password alive, and
 * the next rotation goes on from there. A pure function of what was observed, as `planDatabase`.
 *
 * Where a backup and a change of the logins exclude each other, both changes wait for its end, however
 * long it lasts, but after a leak: the backup is then given up.
 */
export function planRotation(context: RotationContext, now: Date): RotationDecision {
  const { cuts, logins, users, steps, startedAt } = context;
  if (context.replaces) return { kind: 'wait' };
  const { copy } = context;
  // The time an engine has to answer is counted from when it could be asked.
  const from = (time: Date) => {
    if (copy?.underway) return now;
    return copy?.endedAt && copy.endedAt > time ? copy.endedAt : time;
  };
  const set = walk({ steps, startedAt: from(startedAt) }, ['configure'], '', now);
  if (set.kind === 'wait') return set;
  if (set.kind === 'ask' && copy?.underway) return { kind: cuts ? 'give_up_copy' : 'wait' };
  if (set.kind === 'ask') return { kind: 'ask', key: set.key, logins: cuts ? 'newest' : 'all' };
  if (set.failure !== null)
    return {
      kind: 'settle',
      problem: {
        code: cuts ? 'password_unknown' : 'password_not_set',
        applications: [],
        detail: set.failure,
      },
      failure: cuts
        ? `The new password was not set, or its server did not say so. ${set.failure} Rotate it again.`
        : `The new password was not set, and the current one still works. ${set.failure}`,
    };
  if (logins.pending) return { kind: 'give' };

  const outdated = users.filter(
    ({ replicasSince }) => replicasSince !== null && replicasSince < logins.givenFrom,
  );
  const asked = (user: DatabaseUser) => user.redeploy && user.redeploy.startedAt >= startedAt;
  const applications = outdated
    .filter((user) => !user.deploying && !asked(user) && !context.refused.has(user.id))
    .map(({ id }) => id);
  if (applications.length) return { kind: 'deploy', applications };
  // Also one that does not serve yet: its containers may have been made with the old password.
  if (users.some(({ deploying }) => deploying)) return { kind: 'wait' };
  if (outdated.length) return { kind: 'settle', ...incomplete(context, outdated) };
  if (!logins.old) return { kind: 'settle', failure: null };

  const since = steps.get(`${RETIRE}configure`)?.endedAt ?? now;
  const retired = walk({ steps, startedAt: from(since) }, ['configure'], RETIRE, now);
  if (retired.kind === 'wait' || (retired.kind === 'ask' && copy?.underway))
    return { kind: 'wait' };
  if (retired.kind === 'ask') return { kind: 'ask', key: retired.key, logins: 'current' };
  if (retired.failure === null) return { kind: 'retired' };
  return {
    kind: 'settle',
    problem: { code: 'old_password_kept', applications: [], detail: retired.failure },
    failure: `The previous password was not removed, and still works. ${retired.failure} Rotate again to remove it.`,
  };
}

function incomplete(
  { cuts, refused }: RotationContext,
  outdated: readonly DatabaseUser[],
): { readonly failure: string; readonly problem: RotationProblem } {
  const left = outdated.map(({ id, name, redeploy }) => {
    const refusal = refused.get(id);
    return {
      name,
      reason: refusal?.reason ?? ('deployment_failed' as const),
      why: refusal?.message ?? redeploy?.error,
    };
  });
  const names = left.map(({ name, why }) => (why ? `${name} (${why})` : name)).join(', ');
  return {
    problem: {
      code: cuts ? 'applications_cut' : 'applications_left',
      applications: left.map(({ name, reason }) => ({ name, reason })),
      detail: null,
    },
    failure: cuts
      ? `The previous password no longer works, and these applications still use it: ${names}. Deploy them.`
      : `The previous password still works, since these applications use it: ${names}. Deploy them, then rotate again to remove it.`,
  };
}
