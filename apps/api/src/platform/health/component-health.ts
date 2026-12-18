import { connect } from 'node:net';

import { Injectable } from '@nestjs/common';

import { AppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';

/** What an external monitor reads (ADR 0037), in this order. */
export const COMPONENTS = [
  'database',
  'jobQueue',
  'registry',
  'victoriaLogs',
  'victoriaMetrics',
  'agentGateway',
] as const;

export type Component = (typeof COMPONENTS)[number];
export type ComponentState = 'ok' | 'failing';

/** Each probe gets this long: one hung dependency never holds the whole answer. */
const PROBE_TIMEOUT_MS = 3000;

/**
 * The state of each dependency of the control plane, for an external monitor (ADR 0037, section
 * 11). It says `ok` or `failing`, never why: no version, address or error text, which the monitor
 * has no use for and which would tell someone holding its token about the installation.
 */
@Injectable()
export class ComponentHealth {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  async check(): Promise<Record<Component, ComponentState>> {
    const probes: Record<Component, () => Promise<boolean>> = {
      database: () => this.prisma.ping(),
      jobQueue: () => this.queueKeepsUp(),
      // Distribution answers its API root with 200, or 401 when it asks for a token (ADR 0030).
      registry: () => answers(`${trimmed(this.config.get('REGISTRY_URL'))}/v2/`, [200, 401]),
      victoriaLogs: () => victoriaAnswers(this.config.get('VICTORIALOGS_URL')),
      victoriaMetrics: () => victoriaAnswers(this.config.get('VICTORIAMETRICS_URL')),
      agentGateway: () => listening(this.config.get('AGENT_GATEWAY_ADDR')),
    };
    const states = await Promise.all(
      COMPONENTS.map(
        async (component) =>
          [component, (await bounded(probes[component]())) ? 'ok' : 'failing'] as const,
      ),
    );
    return Object.fromEntries(states) as Record<Component, ComponentState>;
  }

  /**
   * The queue keeps up while no job has waited more than five minutes past its time: a job planned
   * for later is not late, and one waiting for its retry is once that time has passed.
   */
  private async queueKeepsUp(): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ late: boolean }[]>`
      SELECT coalesce(min(start_after) < now() - interval '5 minutes', false) AS late
      FROM shipkeep_jobs.job
      WHERE state IN ('created', 'retry')`;
    return rows.at(0)?.late === false;
  }
}

/** The probe's answer, or false once it fails or takes too long. */
async function bounded(probe: Promise<boolean>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([probe.catch(() => false), late]);
  } finally {
    clearTimeout(timer);
  }
}

function trimmed(url: string): string {
  return url.replace(/\/+$/, '');
}

function victoriaAnswers(url: string | undefined): Promise<boolean> {
  // An installation without it cannot keep logs or metrics: that is a failure too.
  return url === undefined ? Promise.resolve(false) : answers(`${trimmed(url)}/health`, [200]);
}

async function answers(url: string, statuses: readonly number[]): Promise<boolean> {
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  await response.body?.cancel();
  return statuses.includes(response.status);
}

/** Whether something accepts connections where the agent gateway listens. */
function listening(address: string): Promise<boolean> {
  const separator = address.lastIndexOf(':');
  // Connecting to 0.0.0.0, where the control plane listens, reaches this machine.
  const host = address.slice(0, separator);
  const port = Number(address.slice(separator + 1));
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: PROBE_TIMEOUT_MS });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => {
      done(true);
    });
    socket.once('timeout', () => {
      done(false);
    });
    socket.once('error', () => {
      done(false);
    });
  });
}
