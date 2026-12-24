/**
 * How long people take from a new organization to their first application online, read from the
 * audit log of the installation and sent nowhere (#975).
 */

/** The steps on the way, in the order they usually come. */
export const JOURNEY_STEPS = [
  /** A command to add a server was asked for. */
  'server_asked',
  'server_ready',
  'application',
  'deployment',
  /** A first deployment succeeded. */
  'online',
] as const;
export type JourneyStep = (typeof JOURNEY_STEPS)[number];

export interface Journey {
  readonly id: string;
  readonly slug: string;
  readonly createdAt: Date;
  /** When each step was first reached; none for one that never was. */
  readonly reached: Readonly<Partial<Record<JourneyStep, Date>>>;
  /** Deployments that failed before the first one that succeeded, or until now without one. */
  readonly failedDeployments: number;
}

export const JOURNEY_HEADER = [
  'id',
  'slug',
  'created',
  ...JOURNEY_STEPS,
  'failed_deployments',
].join('\t');

/** One tab-separated line: each step in minutes since the organization was created, or `-`. */
export function journeyLine(journey: Journey): string {
  const minutes = JOURNEY_STEPS.map((step) => {
    const at = journey.reached[step];
    return at ? String(minutesBetween(journey.createdAt, at)) : '-';
  });
  return [
    journey.id,
    journey.slug.replace(/[\t\r\n]/g, ' '),
    journey.createdAt.toISOString(),
    ...minutes,
    String(journey.failedDeployments),
  ].join('\t');
}

/** Whole minutes, rounded down. Two clocks can disagree by an instant: never below zero. */
function minutesBetween(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / 60_000));
}
